import express from 'express';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { authorizationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { BASE, RESOURCE, authServerMetadata, provider, resourceMetadata, same } from './auth.js';

const { SYNC_TOKEN, PASSWORD, SECRET } = process.env;
for (const [name, value, min] of [['SYNC_TOKEN', SYNC_TOKEN, 32], ['SECRET', SECRET, 32], ['PASSWORD', PASSWORD, 12]])
  if (!value || value.length < min) throw new Error(`${name} must be at least ${min} characters`);

// store.py holds the messages and answers one JSON line per request. If it dies, so does this
// process, and Railway restarts both.
const store = spawn('python3', ['store.py'], { cwd: import.meta.dirname, stdio: ['pipe', 'pipe', 'inherit'] });
store.on('exit', code => { console.error('store exited', code); process.exit(1); });
const waiting = new Map();
let next = 0;
createInterface({ input: store.stdout }).on('line', line => {
  const { id, result, error } = JSON.parse(line);
  const [resolve, reject] = waiting.get(id);
  waiting.delete(id);
  error ? reject(new Error(error.message)) : resolve(result);
});
const ask = (method, params = {}) => new Promise((resolve, reject) => {
  waiting.set(++next, [resolve, reject]);
  store.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: next, method, params }) + '\n');
});
const about = await ask('initialize');

const app = express().disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Robots-Tag': 'noindex, nofollow, noarchive', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff',
  });
  next();
});

// Wrong passwords and wrong sync tokens: 10 per address every 15 minutes. Railway's edge sets X-Real-IP.
const guard = () => rateLimit({
  windowMs: 900_000, limit: 10, skipSuccessfulRequests: true, validate: false,
  requestWasSuccessful: (req, res) => res.statusCode !== 401,
  skip: req => req.method !== 'POST', keyGenerator: req => ipKeyGenerator(req.get('x-real-ip') || req.ip),
});

// OAuth and MCP, the same way /health does it
const RESOURCE_METADATA = '/.well-known/oauth-protected-resource/texts/mcp';
app.use('/.well-known/oauth-authorization-server/texts', metadataHandler(authServerMetadata));
app.use(RESOURCE_METADATA, metadataHandler(resourceMetadata));
app.use('/texts/register', clientRegistrationHandler({ clientsStore: provider.clientsStore, rateLimit: false }));
app.use('/texts/authorize', guard(), authorizationHandler({ provider, rateLimit: false }));
app.use('/texts/token', tokenHandler({ provider, rateLimit: false }));
app.all('/texts/mcp',
  requireBearerAuth({ verifier: provider, expectedResource: RESOURCE, resourceMetadataUrl: `${BASE}${RESOURCE_METADATA}` }),
  express.json({ limit: '1mb' }), async (req, res) => {
    if (req.method !== 'POST') return res.sendStatus(405);
    const mcp = new Server(about.serverInfo, { capabilities: { tools: {} }, instructions: about.instructions });
    mcp.setRequestHandler(ListToolsRequestSchema, () => ask('tools/list'));
    mcp.setRequestHandler(CallToolRequestSchema, ({ params: { name, arguments: args } }) => ask('tools/call', { name, arguments: args }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => mcp.close());
    await mcp.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

// The Mac pushes here. This token can add and replace messages but never read them back.
app.post('/texts/sync/:step', guard(), (req, res, next) =>
  same(req.get('authorization') || '', `Bearer ${SYNC_TOKEN}`) ? next() : res.sendStatus(401),
express.json({ limit: '50mb' }), async (req, res) => {
  if (!['manifest', 'put', 'done'].includes(req.params.step)) return res.sendStatus(404);
  res.json(await ask(`sync/${req.params.step}`, req.body));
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
