import express from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { createAuth } from './auth.js';
import { BACKUP_DIR, lastBackup, rows, sql, startBackups } from './db.js';
import { handleMcp } from './mcp.js';
import { hasToken, logSync, receiveHealth, widget } from './phone.js';
import { findUpload, readPhoto, savePhoto, takeUpload } from './photos.js';
import { today } from './today.js';

const app = express().disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Robots-Tag': 'noindex, nofollow, noarchive', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff',
  });
  next();
});

// Passkey sign-in for the page and for agents. Its files sit on the volume, where SQL can't reach.
const auth = createAuth({ service: 'health', title: 'Health', access: 'read and change your health data', dir: `${BACKUP_DIR}/auth`, root: true });
app.use(auth.router);
app.all('/health/mcp', auth.requireAgent, express.json({ limit: '20mb' }), (req, res) => {
  for (const m of [req.body].flat()) if (m?.method === 'tools/call') auth.log(req.auth.extra.name, `used ${/^\w{1,40}$/.exec(m.params?.name)?.[0] ?? 'an unknown tool'}`);
  return handleMcp(req, res);
});

// Photo uploads by the agent: the link is the key. The page's own uploads are further down.
const photo = express.raw({ type: () => true, limit: '20mb' });
app.put('/health/upload/:token', findUpload, photo, takeUpload);

// iPhone: each has its own token. Rejected syncs are logged too, up to a limit per address.
app.get('/health/widget', widget);
const strangers = rateLimit({ windowMs: 900_000, limit: 30, validate: false, keyGenerator: req => ipKeyGenerator(req.get('x-real-ip') || req.ip) }); // Railway's edge sets X-Real-IP
app.post('/health/apple', (req, res, next) => hasToken(req, 'APPLE_HEALTH_TOKEN') ? next() : strangers(req, res, async () => {
  const from = /shortcut/i.test(req.get('user-agent')) ? 'from Shortcuts' : 'not from Shortcuts';
  await logSync(false, `Rejected: ${req.get('authorization') ? 'wrong' : 'no'} token, ${from}.`).catch(() => {}); // the limiter does not catch errors, so this must
  res.status(401).type('text').send('Rejected: wrong or missing token.');
}), express.text({ type: () => true, limit: '5mb' }), receiveHealth);

// Page: everything below needs a browser signed in with the passkey
app.use('/health', auth.requireBrowser, express.json());

app.get('/health', (req, res) => res.sendFile('page.html', { root: import.meta.dirname, cacheControl: false }));
for (const file of ['chart.js/dist/chart.umd.min.js', 'chartjs-adapter-date-fns/dist/chartjs-adapter-date-fns.bundle.min.js'])
  app.get(`/health/${file.split('/').pop()}`, (req, res) => res.sendFile(file, { root: `${import.meta.dirname}/node_modules`, maxAge: '1d' }));

// Big files: the browser keeps a copy and only asks whether it changed.
const keep = (req, res, next) => { res.set('Cache-Control', 'private, no-cache'); next() };
for (const file of ['body.glb', 'body.LICENSE.md', 'body3d.js', 'lifts.js']) app.get(`/health/${file}`, keep, (req, res) => res.sendFile(file, { root: import.meta.dirname, cacheControl: false }));
app.use('/health/three', keep, express.static(`${import.meta.dirname}/node_modules/three`, { cacheControl: false }));

app.get('/health/today', async (req, res) => res.json(await today()));
app.get('/health/lifts', async (req, res) => {
  const [sets, exercises] = await Promise.all([
    rows("select id, at, data from entries where kind = 'set' and data ? 'exercise' order by at, id"),
    rows('select name, muscles from exercises'),
  ]);
  res.json({ sets, exercises });
});
app.get('/health/data', async (req, res) => {
  const [entries, notes, charts, backup, photos, syncs] = await Promise.all([
    rows('select * from entries order by at desc, id desc limit $1', [Number(req.query.entries) || 50]),
    rows('select name, body from notes order by name'),
    rows('select * from charts order by position, id'),
    lastBackup(),
    rows("select id, (at at time zone 'America/New_York')::date as day, kind, note from photos order by at desc, id desc"),
    rows('select at, ok, detail from health_sync_log order by at desc limit 30'),
  ]);
  res.json({ entries, notes, charts, backup, photos, syncs });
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
app.post('/health/photos', photo, async (req, res) => res.status(201).json(await savePhoto(req.body, req.query)));
app.get('/health/photos/:id', keep, async (req, res) => {
  const size = Number(req.query.size) || 0;
  res.set('ETag', `"${req.params.id}-${size}"`);
  if (req.fresh) return res.sendStatus(304);
  const { photo, data } = await readPhoto(req.params.id, Math.min(size, 2400));
  res.type(photo.mime_type).send(data);
});
app.get('/health/widget.js', (req, res) => res.type('text').sendFile('scriptable-widget.js', { root: import.meta.dirname, cacheControl: false }));
app.use((err, req, res, next) => res.headersSent ? next(err) : res.status(err.status || 500).json({ error: err.message }));

// Railway's private network is IPv6, so listen on ::
app.listen(process.env.PORT || 3000, process.env.HOST || '::', err => {
  if (err) throw err;
  console.log('health is up');
});
startBackups();
