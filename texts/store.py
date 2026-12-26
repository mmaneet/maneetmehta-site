"""The hosted half of iMessage Context. Same tools as core.py, but the in-memory copy is filled
from chunks the Mac uploads instead of from chat.db. Chunks are kept on the volume encrypted
with a key derived from SECRET; plaintext exists only in memory. If SECRET changes, old
chunks can't be read, are ignored, and the Mac uploads them again."""
import base64, hashlib, json, os, sqlite3, threading, time
from cryptography.fernet import Fernet, InvalidToken
import core

DATA = os.environ.get("DATA_DIR", "/data")
BOX = Fernet(base64.urlsafe_b64encode(hashlib.sha256(b"texts-data:" + os.environ["SECRET"].encode()).digest()))
META = ("people", "conversations", "members", "handle_person", "chat_conv")

def save(name, obj):
    path = os.path.join(DATA, name)
    with open(path + ".tmp", "wb") as f:
        f.write(BOX.encrypt(json.dumps(obj, ensure_ascii=False).encode())); f.flush(); os.fsync(f.fileno())
    os.replace(path + ".tmp", path)

def load(name):
    try:
        with open(os.path.join(DATA, name), "rb") as f: return json.loads(BOX.decrypt(f.read()))
    except (OSError, InvalidToken, ValueError): return None

class Store(core.Mirror):
    def __init__(self):
        super().__init__()
        os.makedirs(DATA, mode=0o700, exist_ok=True)
        self.db = sqlite3.connect(":memory:", check_same_thread=False)
        self.db.row_factory = sqlite3.Row; self.db.executescript(core.SCHEMA)
        self.hashes = {}; self.meta = {}; self.last = load("last") or 0
    def start(self):
        for f in sorted((f for f in os.listdir(DATA) if f == "meta" or f.isdigit()), key=lambda f: float("-inf") if f == "meta" else -int(f)):
            got = load(f)
            if got:
                with self.lock: self.apply(f, got["hash"], got["data"])
        self.done = True; core.log("loaded", len(self.hashes), "chunks")
    def apply(self, name, h, data):
        with self.db:
            if name == "meta": self.meta = data; self.load_people()
            else:
                lo = int(name) * core.CHUNK; hi = lo + core.CHUNK
                self.drop([r[0] for r in self.db.execute("SELECT id FROM msg WHERE id>=? AND id<?", (lo, hi))])
                self.db.execute("DELETE FROM react WHERE id>=? AND id<?", (lo, hi))
                rows = [r for r in (data or {}).get("msg", []) if lo <= r[0] < hi]
                self.db.executemany("INSERT INTO msg VALUES(?,?,?,?,?,?,?,?,?,?)", rows)
                self.db.executemany("INSERT INTO fts(rowid,text) VALUES(?,?)", [(r[0], r[6]) for r in rows])
                self.db.executemany("INSERT INTO react VALUES(?,?,?,?,?,?)", [r for r in (data or {}).get("react", []) if lo <= r[0] < hi])
        if h: self.hashes[name] = h
        else: self.hashes.pop(name, None)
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
    def sync(self):
        if self.done and not self.meta: raise core.Friendly("Nothing has been synced yet. Set the sync address and token in the iMessage Context extension on the Mac.")
    def unread(self): return self.meta.get("unread", [])
    def health(self): return ["last sync from the Mac: " + (core.stamp(self.last) if self.last else "first sync still running")]
    def coverage(self):
        if not self.done: return "\n(The server just restarted and is still loading older history; ask again in a few seconds.)"
        if not self.last: return "\n(The first sync from the Mac is still running, so older messages may be missing.)"
        old = time.time() - self.last
        return "" if old < 900 else "\n(Synced from the Mac %s ago, at %s. Anything newer is not here yet.)" % ("%d min" % (old / 60) if old < 7200 else "%d h" % (old / 3600) if old < 172800 else "%d days" % (old / 86400), core.stamp(self.last))
    # private methods, reachable only through /sync with the sync token
    def put(self, p):
        name = str(p["name"])
        if name != "meta" and not name.isdigit(): raise ValueError("bad chunk name")
        with self.lock:
            self.apply(name, p.get("hash"), p.get("data"))
            if p.get("hash"): save(name, {"hash": p["hash"], "data": p["data"]})
            else:
                try: os.unlink(os.path.join(DATA, name))
                except FileNotFoundError: pass
        return {"ok": True}
    def manifest(self, _):
        while not self.done: time.sleep(0.1)
        return dict(self.hashes)
    def finish(self, _): self.last = time.time(); save("last", self.last); return {"ok": True}

core.read_notes = lambda: load("notes") or {}
core.write_notes = lambda d: save("notes", d)
core.M = Store()
core.EXTRA = {"sync/manifest": core.M.manifest, "sync/put": core.M.put, "sync/done": core.M.finish}
core.INSTRUCTIONS += "\nThis is a copy synced from the user's Mac, so the newest texts can lag; results say when the last sync is old."
if __name__ == "__main__": core.serve()
