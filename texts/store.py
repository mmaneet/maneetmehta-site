"""The hosted half of iMessage Context. Same tools as core.py, but the in-memory copy is filled
from chunks the Mac locked and uploaded, not from chat.db. The key that opens them arrives on
stdin when an approved agent asks for something, is never written down, and goes with the process
when server.js stops it. Without it the files on the volume can't be read."""
import base64, gzip, json, os, sqlite3, sys, time
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
import core

DATA = os.environ.get("DATA_DIR", "/data")
CHUNKS = os.path.join(DATA, "chunks"); NOTES = os.path.join(DATA, "notes")
META = ("people", "conversations", "members", "handle_person", "chat_conv")

class Keys:
    """key: 32 bytes of private key, then the secret shared with the Mac. See core.SyncKey."""
    def __init__(self, key):
        self.private = X25519PrivateKey.from_private_bytes(key[:32]); self.salt = core.hmac.new(key[32:], b"lock", core.hashlib.sha256).digest()
        self.public = self.private.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw); self.notes = ChaCha20Poly1305(core.hkdf(key[:32], b"", b"texts-notes"))
    def open(self, name, h, box):
        there = box[:32]; key = core.hkdf(self.private.exchange(X25519PublicKey.from_public_bytes(there)), self.salt, b"texts-chunk" + there + self.public)
        return json.loads(gzip.decompress(ChaCha20Poly1305(key).decrypt(bytes(12), box[32:], ("%s|%s" % (name, h)).encode())))
    def read_notes(self):
        try:
            with open(NOTES, "rb") as f: b = f.read()
            return json.loads(self.notes.decrypt(b[:12], b[12:], b"notes"))
        except (OSError, InvalidTag, ValueError): return {}
    def write_notes(self, d):
        nonce = os.urandom(12)
        with open(NOTES + ".tmp", "wb") as f: f.write(nonce + self.notes.encrypt(nonce, json.dumps(d, ensure_ascii=False).encode(), b"notes")); f.flush(); os.fsync(f.fileno())
        os.replace(NOTES + ".tmp", NOTES)

class Store(core.Mirror):
    def __init__(self, keys):
        super().__init__()
        self.keys = keys; self.meta = {}; self.bad = 0
        self.db = sqlite3.connect(":memory:", check_same_thread=False)
        self.db.row_factory = sqlite3.Row; self.db.executescript(core.SCHEMA)
    def start(self):
        have = dict(sorted((f.split(".") for f in os.listdir(CHUNKS) if f.count(".") == 1), key=lambda x: float("-inf") if x[0] == "meta" else -int(x[0])))
        for name, h in have.items():
            try: self.changed({"name": name, "hash": h})
            except Exception as e: self.bad += 1; core.log("chunk", name, "could not be loaded:", type(e).__name__)
        self.done = True; core.log("unlocked", len(have) - self.bad, "chunks" + (", could not open %d" % self.bad if self.bad else ""))
    def changed(self, p):
        """A chunk was replaced or, without a hash, removed."""
        name, h = p["name"], p.get("hash"); data = {}
        if h:
            try:
                with open(os.path.join(CHUNKS, name + "." + h), "rb") as f: data = self.keys.open(name, h, f.read())
            except FileNotFoundError: return {}  # replaced again already; that change follows
            except Exception as e: self.bad += 1; core.log("chunk", name, "could not be opened:", type(e).__name__); return {}
        with self.lock, self.db:
            if name == "meta": self.meta = data; self.load_people(); return {}
            lo = int(name) * core.CHUNK; hi = lo + core.CHUNK; mine = lambda t: [r for r in data.get(t, []) if lo <= r[0] < hi]
            self.drop([r[0] for r in self.db.execute("SELECT id FROM msg WHERE id>=? AND id<?", (lo, hi))])
            self.db.execute("DELETE FROM react WHERE id>=? AND id<?", (lo, hi))
            self.db.executemany("INSERT INTO msg VALUES(?,?,?,?,?,?,?,?,?,?)", mine("msg"))
            self.db.executemany("INSERT INTO fts(rowid,text) VALUES(?,?)", [(r[0], r[6]) for r in mine("msg")])
            self.db.executemany("INSERT INTO react VALUES(?,?,?,?,?,?)", mine("react"))
            self.db.executemany("INSERT INTO codes VALUES(?,?)", mine("codes"))
        return {}
    def load_people(self):
        for t in META:
            self.db.execute("DELETE FROM " + t); rows = self.meta.get(t, [])
            if rows: self.db.executemany("INSERT INTO %s VALUES(%s)" % (t, ",".join("?" * len(rows[0]))), rows)
        notes = core.read_notes()
        for p in self.db.execute("SELECT id, handles, aliases, note FROM people").fetchall() if notes else []:
            for n in (notes[h] for h in (p["handles"] or "").split(", ") if h in notes):
                al = [a for a in (p["aliases"] or "").split(", ") if a]
                self.db.execute("UPDATE people SET aliases=?, note=? WHERE id=?", (", ".join(al + [a for a in n["aliases"] if a not in al]), n["note"] or p["note"], p["id"]))
        self.db.commit()
    def ready(self, _):
        """Answers once everything is loaded, or after 25 seconds with what there is."""
        stop = time.time() + 25
        while not self.done and time.time() < stop: time.sleep(0.02)
        return {}
    @property
    def last(self):
        try: return os.stat(os.path.join(DATA, "last")).st_mtime
        except OSError: return 0
    def sync(self):
        if self.done and not self.meta:
            raise core.Friendly("The stored texts don't open with this key. Paste a new sync key into the Mac extension." if self.bad else
                                "Nothing has been synced yet. Set the sync address and key in the iMessage Context extension on the Mac.")
    def codes_on(self): return bool(self.meta.get("login_codes"))
    def unread(self): return self.meta.get("unread", [])
    def health(self):
        return ["last sync from the Mac: " + (core.stamp(self.last) if self.last else "first sync still running"), "login_codes tool: " + ("on" if self.codes_on() else "off")] \
            + (["chunks that could not be opened: %d" % self.bad] if self.bad else [])
    def coverage(self):
        if not self.done: return "\n(Still unlocking older history; ask again in a few seconds.)"
        last = self.last
        if not last: return "\n(The first sync from the Mac is still running, so older messages may be missing.)"
        old = time.time() - last
        return "" if old < 900 else "\n(Synced from the Mac %s ago, at %s. Anything newer is not here yet.)" % ("%d min" % (old / 60) if old < 7200 else "%d h" % (old / 3600) if old < 172800 else "%d days" % (old / 86400), core.stamp(last))

core.INSTRUCTIONS += "\nThis is a copy synced from the user's Mac, so the newest texts can lag; results say when the last sync is old."
if __name__ == "__main__":
    if "--describe" in sys.argv: print(json.dumps({"about": core.handle({"method": "initialize"}), "tools": core.handle({"method": "tools/list"})}))
    else:
        keys = Keys(base64.b64decode(sys.stdin.buffer.readline()))
        core.read_notes, core.write_notes = keys.read_notes, keys.write_notes
        core.M = Store(keys)
        core.EXTRA = {"store/ready": core.M.ready, "store/changed": core.M.changed}
        core.serve()
