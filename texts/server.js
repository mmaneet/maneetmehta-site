import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createAuth, limitFailures, same } from './auth.js';

const DATA = process.env.DATA_DIR || '/data', CHUNKS = `${DATA}/chunks`, TOKEN = `${DATA}/upload-token`;
fs.mkdirSync(CHUNKS, { recursive: true, mode: 0o700 });

// ---------- the key ----------
// 32 bytes of X25519 private key, then a secret shared with the Mac. auth.js makes it at setup and
// stores it only locked. The Mac gets the public half, so it can add messages but not open them.
const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex'); // the header Node wants before a raw key
function syncKey(key) {
  const secret = key.subarray(32), pub = crypto.createPublicKey(crypto.createPrivateKey({ key: Buffer.concat([PKCS8, key.subarray(0, 32)]), format: 'der', type: 'pkcs8' }));
  const body = Buffer.concat([Buffer.from(pub.export({ format: 'jwk' }).x, 'base64url'), secret]);
  return Buffer.concat([body, crypto.createHash('sha256').update(body).digest().subarray(0, 4)]).toString('base64url');
}
const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const auth = createAuth({
  service: 'texts', title: 'Texts', access: 'read your text messages', dir: DATA, sealed: true,
  setupInfo(key) {
    fs.writeFileSync(TOKEN, sha(crypto.createHmac('sha256', key.subarray(32)).update('upload').digest('base64url')), { mode: 0o600 });
    return { text: 'Paste this into the iMessage Context extension on your Mac. It can add messages, not read them.', button: 'Copy sync key', copy: syncKey(key) };
  },
});

// ---------- the messages ----------
// store.py holds them, readable, in its memory. It starts when an agent brings the key and is
// stopped after ten quiet minutes, so nothing readable stays behind. One JSON line per request.
const { about, tools } = JSON.parse(execFileSync('python3', ['store.py', '--describe'], { cwd: import.meta.dirname }));
let store;
function unlock(key) {
  if (store && crypto.timingSafeEqual(store.key, key)) return store;
  store?.stop();
  const child = spawn('python3', ['store.py'], { cwd: import.meta.dirname, stdio: ['pipe', 'pipe', 'inherit'] }), waiting = new Map();
  let next = 0, timer;
  const me = {
    key: Buffer.from(key),
    ask: (method, params = {}) => new Promise((resolve, reject) => {
      waiting.set(++next, [resolve, reject]);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: next, method, params }) + '\n');
    }),
    stop() { if (store === me) store = undefined; clearTimeout(timer); me.key.fill(0); child.kill('SIGKILL') },
    keep() { clearTimeout(timer); timer = setTimeout(() => waiting.size ? me.keep() : me.stop(), Number(process.env.LOCK_AFTER_MS) || 600_000) },
  };
  child.stdin.on('error', () => {});
  child.on('exit', () => { me.stop(); for (const [, reject] of waiting.values()) reject(new Error('The store stopped. Try again.')); waiting.clear() });
  createInterface({ input: child.stdout }).on('line', line => {
    const { id, result, error } = JSON.parse(line), [resolve, reject] = waiting.get(id);
    waiting.delete(id);
    error ? reject(new Error(error.message)) : resolve(result);
  });
  child.stdin.write(key.toString('base64') + '\n');
  me.keep();
  me.ready = me.ask('store/ready');
  me.ready.catch(() => {});
  return store = me;
}
async function callTool(key, name, args) {
  const open = unlock(key);
  await open.ready;
  open.keep();
  return open.ask('tools/call', { name, arguments: args });
}

const app = express().disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Robots-Tag': 'noindex, nofollow, noarchive', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff',
  });
  next();
});
app.use(auth.router);

app.all('/texts/mcp', auth.requireAgent, express.json({ limit: '1mb' }), async (req, res) => {
  if (req.method !== 'POST') return res.sendStatus(405);
  const { key, name: agent } = req.auth.extra;
  const mcp = new Server(about.serverInfo, { capabilities: { tools: {} }, instructions: about.instructions });
  mcp.setRequestHandler(ListToolsRequestSchema, () => tools);
  mcp.setRequestHandler(CallToolRequestSchema, ({ params: { name, arguments: args } }) => {
    auth.log(agent, tools.tools.some(t => t.name === name) ? `used ${name}` : 'asked for an unknown tool');
    return callTool(key, name, args);
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => mcp.close());
  await mcp.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

// ---------- uploads from the Mac ----------
// Chunks arrive already locked and are stored as they come, as <name>.<hash>. This side can't open
// them. The upload token is stored as a hash and allows nothing else.
const chunks = () => fs.readdirSync(CHUNKS).filter(f => /^(meta|\d+)\.[0-9a-f]{32}$/.test(f)).map(f => f.split('.'));
const steps = {
  manifest: () => Object.fromEntries(chunks()),
  put({ name, hash, box }) {
    if (!/^(meta|\d{1,12})$/.test(name) || !(hash === null || /^[0-9a-f]{32}$/.test(hash) && typeof box === 'string')) return;
    if (hash) {
      fs.writeFileSync(`${CHUNKS}/tmp`, Buffer.from(box, 'base64'), { mode: 0o600, flush: true });
      fs.renameSync(`${CHUNKS}/tmp`, `${CHUNKS}/${name}.${hash}`);
    }
    for (const [n, h] of chunks()) if (n === name && h !== hash) fs.unlinkSync(`${CHUNKS}/${n}.${h}`);
    store?.ask('store/changed', { name, hash }).catch(() => {});
    return { ok: true };
  },
  done() { fs.writeFileSync(`${DATA}/last`, ''); return { ok: true } },
};
app.post('/texts/sync/:step', limitFailures(), (req, res, next) => {
  const given = (req.get('authorization') || '').replace(/^Bearer /, '');
  if (fs.existsSync(TOKEN) && same(sha(given), fs.readFileSync(TOKEN, 'utf8'))) return next();
  auth.refused('wrong sync key', req);
  res.sendStatus(401);
}, express.json({ limit: '50mb' }), (req, res) => {
  const answer = Object.hasOwn(steps, req.params.step) && steps[req.params.step](req.body ?? {});
  answer ? res.json(answer) : res.sendStatus(400);
});

app.use((req, res) => res.sendStatus(404));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (!err.status) console.error(err.message);
  res.sendStatus(err.status || 500);
});

// Railway's private network is IPv6, so listen on ::
app.listen(process.env.PORT || 3000, process.env.HOST || '::', err => {
  if (err) throw err;
  console.log('texts is up');
});
