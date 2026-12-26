// Passkey sign-in, shared by health/ and texts/. Keep the two copies identical.
//
// There is no password. The owner's passkey (Face ID or Touch ID) approves each agent, and every
// agent gets its own record here: one-time refresh tokens, an expiry, a Remove button and a log.
//
// With `sealed`, the service also has a key that nothing on the server can open by itself. It is
// stored only as copies locked by the passkey and by each agent's tokens, and tokens are stored
// only as hashes. So the disk and the variables together open nothing: it takes the passkey, or a
// token held by an agent the passkey approved.
import crypto from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { authorizationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { InvalidClientMetadataError, InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

export const BASE = process.env.BASE_URL || 'https://maneetmehta.com';
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const IDLE = 30 * DAY; // an agent or browser unused this long has to be approved again
const GRACE = MINUTE; // a refresh whose answer got lost may be retried this long

const random = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const sha = text => crypto.createHash('sha256').update(text).digest('base64url');
const compareKey = crypto.randomBytes(32);
const digest = text => crypto.createHmac('sha256', compareKey).update(String(text)).digest();
export const same = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));

// Lock a key with a secret: AES-256-GCM under HKDF(secret). The label ties a copy to its one use.
const lockKey = (secret, label) => Buffer.from(crypto.hkdfSync('sha256', secret, '', label, 32));
function lock(secret, label, data) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', lockKey(secret, label), iv);
  return Buffer.concat([iv, c.update(data), c.final(), c.getAuthTag()]).toString('base64url');
}
function unlock(secret, label, box) {
  const b = Buffer.from(box, 'base64url'), d = crypto.createDecipheriv('aes-256-gcm', lockKey(secret, label), b.subarray(0, 12), { authTagLength: 16 });
  d.setAuthTag(b.subarray(-16));
  return Buffer.concat([d.update(b.subarray(12, -16)), d.final()]);
}

const escape = text => String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const addressOf = req => ipKeyGenerator(req.get('x-real-ip') || req.ip); // Railway's edge sets X-Real-IP
export const limitFailures = () => rateLimit({
  windowMs: 15 * MINUTE, limit: 10, skipSuccessfulRequests: true, validate: false,
  requestWasSuccessful: (req, res) => res.statusCode !== 401, keyGenerator: addressOf,
});

// Claude's hosted apps, or a loopback address on any port for Claude Code. Nothing else.
const allowedRedirect = uri => {
  if (uri === 'https://claude.ai/api/mcp/auth_callback') return true;
  const { protocol, hostname } = new URL(uri);
  return protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
};

// service: 'texts', the path it lives under. title: shown on its pages. access: what an agent gets.
// dir: where auth.json and access.log go. sealed: see above. setupInfo(key): shown after Face ID.
// root: also answer discovery requests that name no service.
export function createAuth({ service, title, access, dir, sealed = false, setupInfo, root = false }) {
  const ISSUER = `${BASE}/${service}`, RESOURCE = `${ISSUER}/mcp`, PAGE = `/${service}/agents`;
  const rpID = new URL(BASE).hostname, origin = new URL(BASE).origin, FILE = `${dir}/auth.json`, LOG = `${dir}/access.log`;
  const label = use => `${service}:${use}`;

  // ---------- what is stored ----------
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const state = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : { signing: random(), passkey: null, grants: {} };
  function save() {
    fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(state), { mode: 0o600, flush: true });
    fs.renameSync(`${FILE}.tmp`, FILE);
  }
  save();

  // Who did what and when. Never what was asked or answered.
  let refusals = 0, refusalDay = 0;
  function log(who, what, req) {
    try {
      if (fs.existsSync(LOG) && fs.statSync(LOG).size > 2_000_000) fs.renameSync(LOG, `${LOG}.1`);
      fs.appendFileSync(LOG, JSON.stringify({ at: new Date(), who, what, from: req && addressOf(req) }) + '\n', { mode: 0o600 });
    } catch (e) { console.error('access log:', e.code) }
  }
  function refused(what, req) { // capped, so a flood of refusals can't push the real history out
    const today = Math.floor(Date.now() / DAY);
    if (today !== refusalDay) { refusalDay = today; refusals = 0 }
    if (++refusals <= 200) log('Refused', what, req);
  }
  const recent = () => {
    const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
    const merged = []; // the same thing many times in a row is one line with a count
    for (const line of [...read(`${LOG}.1`), ...read(LOG)].reverse()) {
      let e;
      try { e = JSON.parse(line) } catch { continue } // cut short by a restart or a full disk
      const last = merged.at(-1);
      if (last && last.who === e.who && last.what === e.what && last.from === e.from) last.times++;
      else if (merged.push({ ...e, times: 1 }) > 200) break;
    }
    return merged.slice(0, 200);
  };

  // ---------- signed notes to self: client ids, passkey challenges, approval requests ----------
  const mac = (use, body) => crypto.createHmac('sha256', state.signing).update(`${label(use)}.${body}`).digest('base64url');
  const sign = (use, ms, data = {}) => {
    const body = Buffer.from(JSON.stringify({ ...data, exp: Date.now() + ms })).toString('base64url');
    return `${body}.${mac(use, body)}`;
  };
  const verify = (use, text) => {
    const [body, signature] = String(text).split('.');
    if (!signature || !same(signature, mac(use, body))) return;
    const data = JSON.parse(Buffer.from(body, 'base64url'));
    if (data.exp > Date.now()) return data;
  };

  // ---------- the passkey ----------
  let setupCode;
  if (!state.passkey) {
    setupCode = random(16);
    console.log(`No passkey yet. Open this once to add yours: ${BASE}${PAGE}#setup=${setupCode}`);
  }
  const usedChallenges = new Map(), boot = random(8); // a restart forgets used challenges, so it voids them all
  const PRF_SALT = crypto.createHash('sha256').update(label('passkey-key')).digest('base64url');
  // A challenge is good once, for five minutes, and for one purpose: a Face ID given to look at
  // this page can't be used to approve an agent.
  const challengeFor = purpose => Buffer.from(sign('challenge', 5 * MINUTE, { id: random(16), purpose, boot })).toString('base64url');
  const takeChallenge = purpose => challenge => {
    const data = verify('challenge', Buffer.from(challenge, 'base64url').toString());
    if (!data || data.purpose !== purpose || data.boot !== boot || usedChallenges.has(data.id)) return false;
    for (const [id, exp] of usedChallenges) if (exp < Date.now()) usedChallenges.delete(id);
    usedChallenges.set(data.id, data.exp);
    return true;
  };
  const signInOptions = purpose => ({
    challenge: challengeFor(purpose), rpId: rpID, userVerification: 'required', timeout: 5 * MINUTE,
    allowCredentials: [{ type: 'public-key', id: state.passkey.id }], prf: sealed ? PRF_SALT : undefined,
  });
  const refuse = (status, message) => { throw Object.assign(new Error(message), { status, expose: true }) };

  // Checks a passkey signature. Returns the service's key when sealed, otherwise an empty one.
  async function checkPasskey(purpose, { response, prf } = {}) {
    if (!state.passkey) refuse(400, 'No passkey has been set up yet.');
    const { id, publicKey, counter } = state.passkey;
    const result = await verifyAuthenticationResponse({
      response, expectedChallenge: takeChallenge(purpose), expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
      credential: { id, publicKey: Buffer.from(publicKey, 'base64url'), counter },
    }).catch(() => ({}));
    if (!result.verified) refuse(401, 'That passkey was not accepted. Reload and try again.');
    state.passkey.counter = result.authenticationInfo.newCounter;
    if (!sealed) return Buffer.alloc(0);
    try { return unlock(Buffer.from(prf, 'base64url'), label('passkey'), state.passkey.key) } catch {
      refuse(400, 'The passkey is right, but this device did not return its encryption key. Open this page on your own iPhone or Mac instead of scanning a QR code.');
    }
  }

  // ---------- agents and browsers ----------
  const alive = grant => grant && grant.seen + IDLE > Date.now();
  function prune() { for (const [id, grant] of Object.entries(state.grants)) if (!alive(grant)) { log(grant.name, 'expired after 30 days unused'); delete state.grants[id] } }
  // A token is <record id>.<secret>. The record keeps the secret's hash and the key locked with it.
  const mint = (id, use, key, ms) => {
    const secret = random();
    return { token: `${id}.${secret}`, entry: { hash: sha(secret), key: lock(secret, label(`${use}:${id}`), key), exp: Date.now() + ms } };
  };
  const open = (id, use, secret, entry) => {
    if (!secret || !entry?.key || entry.exp < Date.now() || !same(sha(secret), entry.hash)) return;
    try { return unlock(secret, label(`${use}:${id}`), entry.key) } catch {}
  };
  const split = token => { const [id, secret] = String(token).split('.'); return [id, secret, Object.hasOwn(state.grants, id) ? state.grants[id] : undefined] };
  function newGrant(data) {
    prune();
    const id = random(12);
    state.grants[id] = { created: Date.now(), seen: Date.now(), access: [], ...data };
    return id;
  }
  function issue(id, key) {
    const grant = state.grants[id], access = mint(id, 'access', key, HOUR), refresh = mint(id, 'refresh', key, IDLE);
    grant.access = [...grant.access.filter(e => e.exp > Date.now()), access.entry].slice(-5);
    refresh.token += `.${mac('refresh', refresh.token)}`;
    grant.refresh = refresh.entry; grant.seen = Date.now();
    save();
    return { token_type: 'bearer', expires_in: HOUR / 1000, access_token: access.token, refresh_token: refresh.token };
  }

  // ---------- OAuth: the MCP SDK validates requests, PKCE and redirect URIs, and calls these ----------
  const codes = new Map(); // approved, not yet collected: five minutes, one use, memory only
  const clientOf = client => sha(client.client_id);
  const readCode = (client, code) => {
    const data = codes.get(sha(code));
    if (!data || data.exp < Date.now() || data.client !== clientOf(client)) throw new InvalidGrantError('Invalid or expired code');
    return data;
  };
  const provider = {
    clientsStore: {
      // The client id is the signed registration itself. All clients are public: PKCE, no secret.
      registerClient({ client_secret, client_secret_expires_at, ...client }) {
        if (!client.redirect_uris.length || !client.redirect_uris.every(allowedRedirect)) throw new InvalidClientMetadataError('redirect_uri not allowed');
        const name = String(client.client_name || 'Claude').slice(0, 60);
        return { ...client, token_endpoint_auth_method: 'none', client_id: sign('client', 50 * 365 * DAY, { redirect_uris: client.redirect_uris, name }) };
      },
      getClient(client_id) {
        const client = verify('client', client_id);
        return client && { client_id, redirect_uris: client.redirect_uris, client_name: client.name };
      },
    },
    authorize(client, params, res) {
      const ticket = sign('approve', 10 * MINUTE, { client: clientOf(client), challenge: params.codeChallenge, redirect: params.redirectUri, state: params.state });
      page(res, `Connect to ${title.toLowerCase()}`, `<p>This lets an agent ${access}. It will sign in at:</p>
        <p><strong>${escape(new URL(params.redirectUri).host)}</strong><br><code>${escape(params.redirectUri)}</code></p>
        <p>Only continue if you just started this yourself.</p>
        <label for="name">Name, so you can recognise it later</label><input id="name" maxlength="60" value="${escape(client.client_name || 'Claude')}">
        <button id="go">Allow with Face ID or Touch ID</button>`, { mode: 'approve', ticket });
    },
    challengeForAuthorizationCode: async (client, code) => readCode(client, code).challenge,
    async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
      const data = readCode(client, code);
      if (redirectUri && redirectUri !== data.redirect) throw new InvalidGrantError('redirect_uri does not match');
      codes.delete(sha(code));
      const id = newGrant({ kind: 'agent', name: data.name, at: new URL(data.redirect).host, client: data.client });
      log(data.name, 'connected');
      return issue(id, data.key);
    },
    // Each refresh token works once. It carries our signature, so an old one is recognised however
    // long ago it was used: then someone has a copy, and that agent is cut off.
    async exchangeRefreshToken(client, token) {
      const [id, secret, grant] = split(token), signature = String(token).split('.')[2], bad = () => new InvalidGrantError('Invalid or expired refresh token');
      if (!alive(grant) || grant.client !== clientOf(client) || !signature || !same(signature, mac('refresh', `${id}.${secret}`))) throw bad();
      const key = open(id, 'refresh', secret, grant.refresh);
      if (key) {
        const used = grant.refresh, reply = issue(id, key);
        // Kept for a minute, locked with the used token: a retry, or a second session, gets the same answer.
        grant.answer = { hash: used.hash, exp: Date.now() + GRACE, reply: lock(secret, label(`reply:${id}`), JSON.stringify(reply)) };
        save();
        return reply;
      }
      if (grant.answer?.exp > Date.now() && same(sha(secret), grant.answer.hash)) return JSON.parse(unlock(secret, label(`reply:${id}`), grant.answer.reply));
      if (!same(sha(secret), grant.refresh.hash)) {
        delete state.grants[id]; save();
        log(grant.name, 'CUT OFF: an old refresh token was used again, so a copy may have leaked');
      }
      throw bad();
    },
    async verifyAccessToken(token) {
      const [id, secret, grant] = split(token);
      const key = alive(grant) && secret && open(id, 'access', secret, grant.access.find(e => same(e.hash, sha(secret))));
      if (!key) throw new InvalidTokenError('Invalid or expired token');
      if (Date.now() - grant.seen > HOUR) { grant.seen = Date.now(); save() }
      const { exp } = grant.access.find(e => same(e.hash, sha(secret)));
      return { token, clientId: id, scopes: [], expiresAt: Math.floor(exp / 1000), resource: new URL(RESOURCE), extra: { key, name: grant.name } };
    },
  };

  // ---------- pages ----------
  const STYLE = `input, button { font: inherit; padding: .5rem .75rem; border: 1px solid var(--rule); border-radius: 6px; background: none; color: var(--fg) }
    input { width: 100%; margin: .25rem 0 .75rem } button { cursor: pointer } code { overflow-wrap: anywhere } li { margin: 0 0 .75rem } li button { margin-left: .5rem; padding: .1rem .5rem } [hidden] { display: none }`;
  function page(res, heading, html, data) {
    const nonce = random(16);
    res.set('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'self' 'nonce-${nonce}'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
    res.send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(heading)}</title><link rel="stylesheet" href="/style.css?v=2">
<script nonce="${nonce}">try { const t = localStorage.theme; if (t) document.documentElement.dataset.theme = t } catch {}</script>
<style nonce="${nonce}">${STYLE}</style></head>
<body><main class="page-shell"><div class="content-block"><h1 class="site-title">${escape(heading)}</h1>${html}<p id="said" role="alert"></p></div></main>
<script nonce="${nonce}">const PAGE = ${JSON.stringify({ path: PAGE, ...data }).replaceAll('<', '\\u003c')};
(${browser})()</script></body></html>`);
  }
  const signInPage = (res, status = 200) => page(res.status(status), title, state.passkey ? '<button id="go">Sign in with Face ID or Touch ID</button>' : NOT_YET, { mode: 'signin', home: `/${service}` });
  const NOT_YET = '<p>No passkey has been set up yet. The setup link is in this service\'s deploy logs on Railway.</p>';

  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const router = express.Router();
  const guard = limitFailures(), json = express.json({ limit: '100kb' });
  const PURPOSES = { approve: body => `approve:${sha(String(body.ticket))}`, signin: () => 'signin', agents: () => 'agents' };

  router.get(PAGE, (req, res) => page(res, `${title}: agents`, state.passkey ? `<div id="locked"><p>See which agents are connected, remove one, and check what they did.</p><button id="go">Unlock with Face ID or Touch ID</button></div>
    <div id="open" hidden><h2>Connected</h2><ul id="grants"></ul><div id="info"></div><h2>Recent activity</h2><ul id="log"></ul></div>`
    : `<div id="first" hidden><p>Add the passkey that will guard this service. You will be asked for Face ID or Touch ID twice.</p><button id="go">Set up passkey</button></div><div id="nocode" hidden>${NOT_YET}</div>
    <div id="open" hidden><p>Your passkey is set up.</p><ul id="grants" hidden></ul><div id="info"></div><ul id="log" hidden></ul></div>`, { mode: state.passkey ? 'agents' : 'setup' }));

  router.post(`${PAGE}/options`, json, (req, res) => {
    const purpose = PURPOSES[req.body?.purpose];
    if (!purpose || !state.passkey) return res.status(400).json({ error: 'No passkey has been set up yet.' });
    res.json(signInOptions(purpose(req.body)));
  });

  // First passkey: needs the one-time code from the deploy logs. Afterwards this is closed for good.
  const checkSetup = body => { if (state.passkey || !setupCode || !same(body?.code, setupCode)) refuse(401, 'This setup link was used or has been replaced. The newest one is in the deploy logs.') };
  let candidate;
  router.post(`${PAGE}/setup/options`, guard, json, wrap(async (req, res) => {
    checkSetup(req.body);
    const options = await generateRegistrationOptions({
      rpName: `${rpID} ${title.toLowerCase()}`, rpID, userName: `${title} on ${rpID}`, userID: crypto.randomBytes(16), attestationType: 'none',
      challenge: Buffer.from(sign('challenge', 5 * MINUTE, { id: random(16), purpose: 'setup', boot })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    res.json({ ...options, prf: sealed ? PRF_SALT : undefined });
  }));
  router.post(`${PAGE}/setup/passkey`, guard, json, wrap(async (req, res) => {
    checkSetup(req.body);
    const { verified, registrationInfo } = await verifyRegistrationResponse({
      response: req.body.response, expectedChallenge: takeChallenge('setup'), expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
    }).catch(() => ({}));
    if (!verified) refuse(400, 'That passkey could not be added. Try again.');
    const { id, publicKey, counter } = registrationInfo.credential;
    candidate = { id, publicKey: Buffer.from(publicKey).toString('base64url'), counter };
    res.json({ challenge: challengeFor('confirm'), rpId: rpID, userVerification: 'required', timeout: 5 * MINUTE, allowCredentials: [{ type: 'public-key', id }], prf: sealed ? PRF_SALT : undefined });
  }));
  // The second Face ID proves the passkey works, and gives the key that locks the service's own.
  router.post(`${PAGE}/setup/confirm`, guard, json, wrap(async (req, res) => {
    checkSetup(req.body);
    if (!candidate) refuse(400, 'Start again: reload the setup link.');
    const { verified } = await verifyAuthenticationResponse({
      response: req.body.response, expectedChallenge: takeChallenge('confirm'), expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
      credential: { ...candidate, publicKey: Buffer.from(candidate.publicKey, 'base64url') },
    }).catch(() => ({}));
    if (!verified) refuse(401, 'That passkey was not accepted. Try again.');
    let key = Buffer.alloc(0);
    if (sealed) {
      const prf = Buffer.from(req.body.prf || '', 'base64url');
      if (prf.length !== 32) refuse(400, 'This passkey cannot hold an encryption key. Use iCloud Keychain on iOS 18 or macOS 15 or newer, on the device itself.');
      key = crypto.randomBytes(64);
      candidate.key = lock(prf, label('passkey'), key);
    }
    state.passkey = candidate; state.grants = {}; setupCode = candidate = undefined;
    save(); log('You', 'set up the passkey', req);
    res.json(overview(key));
  }));

  router.post(`${PAGE}/approve`, guard, json, wrap(async (req, res) => {
    const ticket = verify('approve', req.body?.ticket);
    if (!ticket) refuse(400, 'This request expired. Start again from the app.');
    const key = await checkPasskey(PURPOSES.approve(req.body), req.body), code = random();
    for (const [k, c] of codes) if (c.exp < Date.now()) codes.delete(k);
    const name = String(req.body.name || 'Claude').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Claude';
    codes.set(sha(code), { ...ticket, name, key, exp: Date.now() + 5 * MINUTE });
    log('You', `approved ${name}`, req);
    const to = new URL(ticket.redirect);
    to.searchParams.set('code', code);
    if (ticket.state !== undefined) to.searchParams.set('state', ticket.state);
    res.json({ go: to.href });
  }));

  // The agents page has no cookie: each visit needs a new Face ID, and Remove works for 15 minutes.
  const overview = key => ({
    session: sign('agents', 15 * MINUTE), info: setupInfo?.(key),
    grants: Object.entries(state.grants).filter(([, g]) => alive(g)).map(([id, g]) => ({ id, name: g.name, kind: g.kind, at: g.at, created: g.created, seen: g.seen })),
    log: recent(),
  });
  router.post(`${PAGE}/unlock`, guard, json, wrap(async (req, res) => {
    const key = await checkPasskey('agents', req.body);
    log('You', 'opened the agents page', req);
    res.json(overview(key));
  }));
  router.post(`${PAGE}/remove`, guard, json, (req, res) => {
    if (!verify('agents', req.body?.session)) return res.status(401).json({ error: 'Unlock the page again first.' });
    const grant = Object.hasOwn(state.grants, req.body.id) && state.grants[req.body.id];
    if (grant) { delete state.grants[req.body.id]; save(); log('You', `removed ${grant.name}`, req) }
    res.json({ ok: true });
  });

  // ---------- a signed-in browser, for services with a page of their own ----------
  const COOKIE = `${service}_session`;
  const setCookie = (res, token) => res.cookie(COOKIE, token, { path: `/${service}`, maxAge: IDLE, httpOnly: true, secure: BASE.startsWith('https:'), sameSite: 'lax' });
  router.post(`${PAGE}/signin`, guard, json, wrap(async (req, res) => {
    await checkPasskey('signin', req.body);
    const id = newGrant({ kind: 'browser', name: /iPhone|iPad|Macintosh|Android|Windows/.exec(req.get('user-agent'))?.[0].replace('Macintosh', 'Mac').concat(' browser') ?? 'Browser' }), secret = random();
    state.grants[id].hash = sha(secret);
    save(); log(state.grants[id].name, 'signed in', req);
    setCookie(res, `${id}.${secret}`).json({ ok: true });
  }));
  // Refusals above become short JSON messages; anything unexpected goes on to the service's own handler.
  router.use(PAGE, (err, req, res, next) => {
    if (!err.expose || res.headersSent) return next(err);
    if (err.status === 401) refused(err.message, req);
    res.status(err.status).json({ error: err.message });
  });
  function requireBrowser(req, res, next) {
    const token = new RegExp(`(?:^|; )${COOKIE}=([^;]+)`).exec(req.headers.cookie)?.[1], [, secret, grant] = split(token);
    if (alive(grant) && grant.kind === 'browser' && secret && same(sha(secret), grant.hash)) {
      if (Date.now() - grant.seen > HOUR) { grant.seen = Date.now(); save(); setCookie(res, token) }
      return next();
    }
    req.method === 'GET' && req.path === '/' ? signInPage(res, 401) : res.sendStatus(401);
  }

  // ---------- routes ----------
  const RESOURCE_META = '/.well-known/oauth-protected-resource', META = `${RESOURCE_META}/${service}/mcp`;
  const paths = (path, end) => root ? [`${path}${end}`, path] : `${path}${end}`;
  router.use(paths('/.well-known/oauth-authorization-server', `/${service}`), metadataHandler({
    issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, registration_endpoint: `${ISSUER}/register`,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
  }));
  router.use(paths(RESOURCE_META, `/${service}/mcp`), metadataHandler({ resource: RESOURCE, authorization_servers: [ISSUER], bearer_methods_supported: ['header'], resource_name: title }));
  router.use(`/${service}/register`, clientRegistrationHandler({ clientsStore: provider.clientsStore, rateLimit: false }));
  router.use(`/${service}/authorize`, authorizationHandler({ provider, rateLimit: false }));
  router.use(`/${service}/token`, tokenHandler({ provider, rateLimit: false }));

  return {
    router, requireBrowser, log, refused,
    requireAgent: requireBearerAuth({ verifier: provider, expectedResource: RESOURCE, resourceMetadataUrl: `${BASE}${META}` }),
  };
}

// Runs in the browser: sent as text by page(), so it can use nothing from this file.
function browser() {
  const $ = id => document.getElementById(id), said = text => { $('said').textContent = text };
  const bytes = s => Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
  const text = b => b ? btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '') : undefined;
  const post = async (path, body) => {
    const res = await fetch(PAGE.path + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || (res.status === 429 ? 'Too many failed tries. Wait 15 minutes.' : 'Something went wrong.'));
    return data;
  };
  const extensions = o => o.prf ? { prf: { eval: { first: bytes(o.prf) } } } : {};
  const pack = c => ({
    id: c.id, rawId: text(c.rawId), type: c.type, clientExtensionResults: {}, authenticatorAttachment: c.authenticatorAttachment ?? undefined,
    response: Object.fromEntries(['clientDataJSON', 'attestationObject', 'authenticatorData', 'signature', 'userHandle'].filter(k => c.response[k]).map(k => [k, text(c.response[k])])),
  });
  async function faceId(o) {
    const c = await navigator.credentials.get({ publicKey: {
      challenge: bytes(o.challenge), rpId: o.rpId, userVerification: o.userVerification, timeout: o.timeout,
      allowCredentials: o.allowCredentials.map(a => ({ ...a, id: bytes(a.id) })), extensions: extensions(o),
    } });
    return { response: pack(c), prf: text(c.getClientExtensionResults().prf?.results?.first) };
  }
  const when = t => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const add = (list, line) => { const li = document.createElement('li'); li.textContent = line; list.append(li); return li };
  function show(o) {
    for (const id of ['locked', 'first']) if ($(id)) $(id).hidden = true;
    $('open').hidden = false;
    for (const g of o.grants) {
      const li = add($('grants'), `${g.name}${g.at ? ` (${g.at})` : ''}, connected ${when(g.created)}, last used ${when(g.seen)}`), b = document.createElement('button');
      b.textContent = 'Remove';
      b.onclick = () => post('/remove', { session: o.session, id: g.id }).then(() => li.remove(), e => said(e.message));
      li.append(b);
    }
    if (!o.grants.length) add($('grants'), 'Nothing is connected.');
    for (const e of o.log) add($('log'), `${when(e.at)}: ${e.who}, ${e.what}${e.times > 1 ? `, ${e.times} times` : ''}${e.from ? ` (${e.from})` : ''}`);
    if (o.info) {
      const p = document.createElement('p'), b = document.createElement('button');
      p.textContent = o.info.text; b.textContent = o.info.button;
      b.onclick = () => navigator.clipboard.writeText(o.info.copy).then(() => { b.textContent = 'Copied' }, () => said('Could not copy.'));
      $('info').append(p, b);
    }
  }
  const steps = {
    async setup() {
      const code = new URLSearchParams(location.hash.slice(1)).get('setup'), o = await post('/setup/options', { code });
      const made = await navigator.credentials.create({ publicKey: {
        rp: o.rp, user: { ...o.user, id: bytes(o.user.id) }, challenge: bytes(o.challenge), pubKeyCredParams: o.pubKeyCredParams,
        timeout: o.timeout, authenticatorSelection: o.authenticatorSelection, attestation: o.attestation, extensions: extensions(o),
      } });
      const next = await post('/setup/passkey', { code, response: pack(made) });
      said('Once more, to check that it works.');
      const done = await post('/setup/confirm', { code, ...await faceId(next) });
      history.replaceState(null, '', location.pathname); said(''); show(done);
    },
    async approve() {
      const o = await post('/options', { purpose: 'approve', ticket: PAGE.ticket });
      location.href = (await post('/approve', { ticket: PAGE.ticket, name: $('name').value, ...await faceId(o) })).go;
    },
    async signin() { await post('/signin', await faceId(await post('/options', { purpose: 'signin' }))); location.href = PAGE.home },
    async agents() { show(await post('/unlock', await faceId(await post('/options', { purpose: 'agents' })))) },
  };
  if (PAGE.mode === 'setup') $(location.hash.startsWith('#setup=') ? 'first' : 'nocode').hidden = false;
  if ($('go')) $('go').onclick = async () => {
    said(''); $('go').disabled = true;
    try { await steps[PAGE.mode]() } catch (e) { said(e.name === 'NotAllowedError' ? 'Cancelled or timed out. Try again.' : e.message) }
    if ($('go')) $('go').disabled = false;
  };
}
