import express from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { authorizationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { BASE, RESOURCE, authServerMetadata, isPassword, passwordForm, provider, resourceMetadata, sign, verify } from './auth.js';
import { lastBackup, rows, sql, startBackups } from './db.js';
import { handleMcp } from './mcp.js';

const app = express().disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Robots-Tag': 'noindex, nofollow, noarchive', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff',
  });
  next();
});

// Wrong passwords: 10 per address every 15 minutes. Railway's edge sets X-Real-IP.
const guard = rateLimit({
  windowMs: 900_000, limit: 10, skipSuccessfulRequests: true, validate: false,
  skip: req => req.method !== 'POST', keyGenerator: req => ipKeyGenerator(req.get('x-real-ip') || req.ip),
});

// OAuth and MCP
const RESOURCE_METADATA = '/.well-known/oauth-protected-resource';
app.use(['/.well-known/oauth-authorization-server/health', '/.well-known/oauth-authorization-server'], metadataHandler(authServerMetadata));
app.use([`${RESOURCE_METADATA}/health/mcp`, RESOURCE_METADATA], metadataHandler(resourceMetadata));
app.use('/health/register', clientRegistrationHandler({ clientsStore: provider.clientsStore, rateLimit: false }));
app.use('/health/authorize', guard, authorizationHandler({ provider, rateLimit: false }));
app.use('/health/token', tokenHandler({ provider, rateLimit: false }));
app.all('/health/mcp',
  requireBearerAuth({ verifier: provider, expectedResource: RESOURCE, resourceMetadataUrl: `${BASE}${RESOURCE_METADATA}/health/mcp` }),
  express.json({ limit: '20mb' }), handleMcp);

// Page: everything below needs the cookie
const YEAR = 365 * 24 * 3600;
const signIn = res => res.cookie('health', sign('page', YEAR), { path: '/health', maxAge: YEAR * 1000, httpOnly: true, secure: true, sameSite: 'lax' });
const login = wrong => passwordForm({ title: 'Health', action: '/health/login', button: 'Sign in', wrong });
app.post('/health/login', guard, express.urlencoded({ extended: false }), (req, res) =>
  isPassword(req.body?.password) ? signIn(res).redirect(303, '/health') : res.status(401).send(login(true)));
app.use('/health', (req, res, next) => {
  if (verify('page', /(?:^|; )health=([^;]+)/.exec(req.headers.cookie)?.[1])) return next();
  req.method === 'GET' && req.path === '/' ? res.status(401).send(login()) : res.sendStatus(401);
}, express.json());

app.get('/health', (req, res) => signIn(res).sendFile('page.html', { root: import.meta.dirname, cacheControl: false }));
for (const file of ['chart.js/dist/chart.umd.min.js', 'chartjs-adapter-date-fns/dist/chartjs-adapter-date-fns.bundle.min.js'])
  app.get(`/health/${file.split('/').pop()}`, (req, res) => res.sendFile(file, { root: `${import.meta.dirname}/node_modules`, maxAge: '1d' }));

// Big files: the browser keeps a copy and only asks whether it changed.
const keep = (req, res, next) => { res.set('Cache-Control', 'private, no-cache'); next() };
for (const file of ['body.glb', 'body.LICENSE.md', 'body3d.js', 'lifts.js']) app.get(`/health/${file}`, keep, (req, res) => res.sendFile(file, { root: import.meta.dirname, cacheControl: false }));
app.use('/health/three', keep, express.static(`${import.meta.dirname}/node_modules/three`, { cacheControl: false }));

app.get('/health/lifts', async (req, res) => {
  const [sets, exercises] = await Promise.all([
    rows("select id, at, data from entries where kind = 'set' and data ? 'exercise' order by at, id"),
    rows('select name, muscles from exercises'),
  ]);
  res.json({ sets, exercises });
});
app.get('/health/data', async (req, res) => {
  const [entries, notes, charts, backup] = await Promise.all([
    rows('select * from entries order by at desc, id desc limit $1', [Number(req.query.entries) || 50]),
    rows('select name, body from notes order by name'),
    rows('select * from charts order by position, id'),
    lastBackup(),
  ]);
  res.json({ entries, notes, charts, backup });
});
app.get('/health/charts/:id', async (req, res) => {
  const chart = await rows('select sql from charts where id = $1', [req.params.id]);
  res.json(chart.error ? chart : await rows(chart[0]?.sql));
});
app.post('/health/entries', async (req, res) => {
  await sql(`insert into entries (kind, text) values ('raw', $1)`, [req.body.text]);
  res.sendStatus(204);
});
app.put('/health/entries/:id', async (req, res) => {
  const { at, kind, text, data } = req.body;
  await sql('update entries set at = $2, kind = $3, text = $4, data = $5 where id = $1', [req.params.id, at, kind, text, JSON.stringify(data)]);
  res.sendStatus(204);
});
app.delete('/health/entries/:id', async (req, res) => {
  await sql('delete from entries where id = $1', [req.params.id]);
  res.sendStatus(204);
});
app.put('/health/notes/:name', async (req, res) => {
  await sql('update notes set body = $2 where name = $1', [req.params.name, req.body.body]);
  res.sendStatus(204);
});
app.use((err, req, res, next) => res.headersSent ? next(err) : res.status(err.status || 500).json({ error: err.message }));

// Railway's private network is IPv6, so listen on ::
app.listen(process.env.PORT || 3000, process.env.HOST || '::', err => {
  if (err) throw err;
  console.log('health is up');
});
startBackups();
