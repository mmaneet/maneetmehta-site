// One password and signed tokens. Nothing is stored, so there are no auth tables for the
// agent to see or break, and logins survive a redeploy. Changing PASSWORD signs everyone out.
import crypto from 'node:crypto';
import { InvalidClientMetadataError, InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

const { SECRET, PASSWORD } = process.env;
if (!SECRET || !PASSWORD) throw new Error('SECRET and PASSWORD must be set');

export const BASE = process.env.BASE_URL || 'https://maneetmehta.com';
export const ISSUER = `${BASE}/health`;
export const RESOURCE = `${BASE}/health/mcp`;
const HOUR = 3600, YEAR = 365 * 24 * HOUR;

const hmac = (key, text) => crypto.createHmac('sha256', key).update(String(text)).digest('base64url');
export const same = (a, b) => crypto.timingSafeEqual(Buffer.from(hmac(SECRET, a)), Buffer.from(hmac(SECRET, b)));
// Registered clients outlive a password change; everything else is tied to the password.
const mac = (use, body) => hmac(SECRET + (use === 'client' ? '' : PASSWORD), `${use}.${body}`);
const now = () => Math.floor(Date.now() / 1000);

export const isPassword = text => same(text, PASSWORD);
export const sign = (use, seconds, data = {}) => {
  const body = Buffer.from(JSON.stringify({ ...data, exp: now() + seconds })).toString('base64url');
  return `${body}.${mac(use, body)}`;
};
export const verify = (use, token) => {
  const [body, signature] = String(token).split('.');
  if (!signature || !same(signature, mac(use, body))) return;
  const data = JSON.parse(Buffer.from(body, 'base64url'));
  if (data.exp > now()) return data;
};

const escape = text => String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
export const passwordForm = ({ title, text = '', action, hidden = {}, button, wrong }) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><link rel="stylesheet" href="/style.css?v=2">
<script>try { const t = localStorage.theme; if (t) document.documentElement.dataset.theme = t } catch {}</script>
<style>input, button { font: inherit; padding: .5rem .75rem; border: 1px solid var(--rule); border-radius: 6px; background: none; color: var(--fg) }
input { width: 100%; margin: 0 0 .75rem } button { cursor: pointer } code { overflow-wrap: anywhere }</style></head>
<body><main class="page-shell"><form class="content-block" method="post" action="${action}">
<h1 class="site-title">${title}</h1>${text}
${Object.entries(hidden).map(([k, v]) => `<input type="hidden" name="${escape(k)}" value="${escape(v)}">`).join('')}
<input type="password" name="password" aria-label="Password" placeholder="password" autocomplete="current-password" required autofocus>
${wrong ? '<p role="alert">Wrong password.</p>' : ''}<button>${button}</button>
</form></main></body></html>`;

// Claude's hosted apps, or a loopback address on any port for Claude Code. Nothing else.
const allowedRedirect = uri => {
  if (uri === 'https://claude.ai/api/mcp/auth_callback') return true;
  const { protocol, hostname } = new URL(uri);
  return protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
};

const usedCodes = new Set();
const short = client => client.client_id.split('.')[1];
const issue = client => ({
  token_type: 'bearer',
  expires_in: HOUR,
  access_token: sign('access', HOUR, { aud: RESOURCE, client: short(client) }),
  refresh_token: sign('refresh', YEAR, { client: short(client), id: crypto.randomUUID() }),
});
const readCode = (client, code) => {
  const data = verify('code', code);
  if (!data || data.client !== short(client) || usedCodes.has(data.id)) throw new InvalidGrantError('Invalid or expired code');
  return data;
};

// The MCP SDK validates requests, PKCE and redirect URIs, and calls these.
export const provider = {
  clientsStore: {
    // The client id is the signed registration itself. All clients are public: PKCE, no secret.
    registerClient({ client_secret, client_secret_expires_at, ...client }) {
      if (!client.redirect_uris.length || !client.redirect_uris.every(allowedRedirect)) throw new InvalidClientMetadataError('redirect_uri not allowed');
      return { ...client, token_endpoint_auth_method: 'none', client_id: sign('client', 50 * YEAR, { redirect_uris: client.redirect_uris }) };
    },
    getClient(client_id) {
      const client = verify('client', client_id);
      return client && { client_id, redirect_uris: client.redirect_uris };
    },
  },
  authorize(client, params, res) {
    const { method, body, query } = res.req;
    const { password, ...hidden } = method === 'POST' ? body : query;
    if (method !== 'POST' || !isPassword(password)) {
      return res.status(method === 'POST' ? 401 : 200).send(passwordForm({
        title: 'Connect to health', action: '/health/authorize', hidden, button: 'Allow', wrong: method === 'POST',
        text: `<p>This gives full access to your health data to whatever is at:</p><p><strong>${escape(new URL(params.redirectUri).host)}</strong><br><code>${escape(params.redirectUri)}</code></p>`,
      }));
    }
    const to = new URL(params.redirectUri);
    to.searchParams.set('code', sign('code', 300, { id: crypto.randomUUID(), client: short(client), challenge: params.codeChallenge, redirect: params.redirectUri }));
    if (params.state !== undefined) to.searchParams.set('state', params.state);
    res.redirect(302, to.href);
  },
  challengeForAuthorizationCode: async (client, code) => readCode(client, code).challenge,
  async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
    const data = readCode(client, code);
    if (redirectUri && redirectUri !== data.redirect) throw new InvalidGrantError('redirect_uri does not match');
    usedCodes.add(data.id);
    setTimeout(() => usedCodes.delete(data.id), 600_000).unref();
    return issue(client);
  },
  async exchangeRefreshToken(client, token) {
    if (verify('refresh', token)?.client !== short(client)) throw new InvalidGrantError('Invalid or expired refresh token');
    return issue(client);
  },
  async verifyAccessToken(token) {
    const data = verify('access', token);
    if (!data) throw new InvalidTokenError('Invalid or expired token');
    return { token, clientId: data.client, scopes: [], expiresAt: data.exp, resource: new URL(data.aud) };
  },
};

export const authServerMetadata = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  registration_endpoint: `${ISSUER}/register`,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
};
export const resourceMetadata = { resource: RESOURCE, authorization_servers: [ISSUER], bearer_methods_supported: ['header'], resource_name: 'Health' };
