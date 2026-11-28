// OAuth 2.1 + Dynamic Client Registration para break-mcp.
// Permite que claude.ai web registre y conecte el MCP automaticamente via popup OAuth.
// Mantiene backcompat: el middleware /mcp sigue aceptando Bearer <hex> legacy de Claude Code CLI.
import { Router } from 'express';
import express from 'express';
import { randomBytes, randomUUID, createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSessionCookie } from './web/session.js';
import { getUserById } from './users.js';
import { esc } from './web/pages/common.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLIENTS_FILE = process.env.OAUTH_CLIENTS_FILE || resolve(__dirname, '..', 'config', 'oauth_clients.json');
const ACCESS_TTL = 24 * 3600; // 24h

function getBaseUrl() {
  if (process.env.MCP_URL) return process.env.MCP_URL.replace(/\/+$/, '');
  return 'https://mcp.breakmkt.com.ar';
}

function getSecret() {
  return process.env.MCP_JWT_SECRET || process.env.MCP_SESSION_SECRET;
}

// ---- JWT HS256 minimo ----
function b64url(buf) { return Buffer.from(buf).toString('base64url'); }
function b64urlDecode(s) { return Buffer.from(s, 'base64url'); }

function signJWT(payload) {
  const secret = getSecret();
  if (!secret) throw new Error('No JWT secret configured');
  const header = { alg: 'HS256', typ: 'JWT' };
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const input = `${h}.${p}`;
  const sig = createHmac('sha256', secret).update(input).digest();
  return `${input}.${b64url(sig)}`;
}

export function verifyAccessToken(token) {
  const secret = getSecret();
  if (!secret || !token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  const expected = b64url(createHmac('sha256', secret).update(`${h}.${p}`).digest());
  try {
    const a = Buffer.from(s); const b = Buffer.from(expected);
    if (a.length !== b.length) return null;
    if (!timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(b64urlDecode(p).toString('utf8'));
    if (payload.exp && Math.floor(Date.now() / 1000) > payload.exp) return null;
    return payload;
  } catch { return null; }
}

// ---- Clientes dinamicos (persistentes en JSON) ----
let _clientsCache = null;
function loadClients() {
  if (_clientsCache) return _clientsCache;
  if (!existsSync(CLIENTS_FILE)) {
    _clientsCache = { clients: {} };
    return _clientsCache;
  }
  try { _clientsCache = JSON.parse(readFileSync(CLIENTS_FILE, 'utf8')) || { clients: {} }; }
  catch { _clientsCache = { clients: {} }; }
  if (!_clientsCache.clients) _clientsCache.clients = {};
  return _clientsCache;
}
function persistClients() {
  if (!_clientsCache) return;
  mkdirSync(dirname(CLIENTS_FILE), { recursive: true });
  writeFileSync(CLIENTS_FILE, JSON.stringify(_clientsCache, null, 2));
}
function getClient(id) {
  const d = loadClients();
  return (id && d.clients[id]) || null;
}
function saveClient(client) {
  const d = loadClients();
  d.clients[client.client_id] = client;
  persistClients();
}

// ---- Authorization codes (in-memory, single-use, TTL 10 min) ----
const _codes = new Map();
function saveCode(code, data) { _codes.set(code, data); }
function getCode(code) {
  const d = _codes.get(code);
  if (!d) return null;
  if (d.expires_at < Date.now()) { _codes.delete(code); return null; }
  return d;
}
function consumeCode(code) { _codes.delete(code); }
setInterval(() => {
  const now = Date.now();
  for (const [code, d] of _codes.entries()) if (d.expires_at < now) _codes.delete(code);
}, 60_000).unref();

// ---- PKCE S256 ----
function verifyPKCE(verifier, challenge) {
  if (!verifier || !challenge) return false;
  const hash = createHash('sha256').update(verifier).digest('base64url');
  // timingSafe comparison
  const a = Buffer.from(hash); const b = Buffer.from(challenge);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ---- Consent HTML ----
function renderConsent({ user, client, params }) {
  const hidden = ['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'code_challenge', 'code_challenge_method']
    .map(k => `<input type="hidden" name="${k}" value="${esc(params[k] || '')}">`).join('');
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Autorizar · Break MCP</title>
<style>
  :root{--ink:#111827;--muted:#6B7280;--line:#E5E7EB;--soft:#F3F4F6;--card:#FFFFFF;--pink:#E13B7D;--pink-soft:#FDF2F8;--grad:linear-gradient(90deg,#0087F2 0%,#BF4FCD 55%,#E13B7D 100%)}
  *{box-sizing:border-box}
  html,body{margin:0;padding:0;background:var(--soft);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,sans-serif;color:var(--ink);min-height:100vh;display:flex;align-items:center;justify-content:center}
  .card{background:var(--card);border-radius:16px;max-width:460px;width:100%;margin:1rem;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.08)}
  .bar{height:6px;background:var(--grad)}
  .body{padding:28px 32px}
  .kicker{font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:var(--muted);font-weight:600;padding-bottom:14px;border-bottom:1px solid var(--line)}
  h1{margin:18px 0 8px;font-size:22px;letter-spacing:-0.3px}
  .who{color:var(--muted);font-size:13px;margin:0 0 20px}
  .who b{color:var(--ink)}
  .box{background:var(--soft);border-radius:10px;padding:14px 16px;margin:0 0 20px}
  .box .lbl{font-size:11px;letter-spacing:.5px;text-transform:uppercase;color:var(--muted);font-weight:600;margin-bottom:4px}
  .box .val{font-size:14px;font-weight:600;color:var(--ink)}
  ul.scope{margin:8px 0 20px;padding:0;list-style:none}
  ul.scope li{padding:8px 0;border-bottom:1px solid var(--line);font-size:13px;color:var(--ink)}
  ul.scope li:last-child{border-bottom:0}
  ul.scope .dot{display:inline-block;width:6px;height:6px;border-radius:100px;background:var(--pink);margin-right:10px;vertical-align:middle}
  .btns{display:flex;gap:10px;margin-top:8px}
  button{flex:1;padding:12px 18px;border-radius:10px;font:600 14px/1 'Inter',sans-serif;cursor:pointer;border:0;letter-spacing:.2px}
  button.approve{background:var(--grad);color:#fff}
  button.deny{background:var(--card);color:var(--muted);border:1px solid var(--line)}
  button.deny:hover{color:var(--ink);border-color:var(--ink)}
</style></head>
<body>
<div class="card">
  <div class="bar"></div>
  <form method="POST" action="/oauth/authorize" class="body">
    <div class="kicker">Break · MCP · Autorizar aplicacion</div>
    <h1>¿Autorizar acceso?</h1>
    <p class="who">Ingresas como <b>${esc(user.name || user.id)}</b></p>
    <div class="box">
      <div class="lbl">Aplicacion</div>
      <div class="val">${esc(client.client_name || 'Cliente OAuth')}</div>
    </div>
    <div class="lbl" style="font-size:11px;letter-spacing:.5px;text-transform:uppercase;color:#6B7280;font-weight:600;margin:0 0 6px">Permisos solicitados</div>
    <ul class="scope">
      <li><span class="dot"></span>Acceder a las herramientas del MCP de Break con tu identidad</li>
      <li><span class="dot"></span>Ver y modificar datos segun el rol de tu usuario (${esc(user.role)})</li>
    </ul>
    ${hidden}
    <div class="btns">
      <button type="submit" name="action" value="deny" class="deny">Rechazar</button>
      <button type="submit" name="action" value="approve" class="approve">Autorizar</button>
    </div>
  </form>
</div>
</body></html>`;
}

// ---- Router ----
export function createOAuthRouter() {
  const router = Router();
  const baseUrl = getBaseUrl();

  // Discovery
  router.get('/.well-known/oauth-protected-resource', (_req, res) => {
    res.json({
      resource: `${baseUrl}/mcp`,
      authorization_servers: [baseUrl],
      scopes_supported: ['mcp'],
      bearer_methods_supported: ['header'],
    });
  });

  router.get('/.well-known/oauth-authorization-server', (_req, res) => {
    res.json({
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/oauth/authorize`,
      token_endpoint: `${baseUrl}/oauth/token`,
      registration_endpoint: `${baseUrl}/oauth/register`,
      scopes_supported: ['mcp'],
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    });
  });

  // Dynamic Client Registration (RFC 7591)
  router.post('/oauth/register', express.json({ limit: '32kb' }), (req, res) => {
    const body = req.body || {};
    const redirects = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.filter(u => typeof u === 'string' && /^https?:\/\//.test(u)).slice(0, 10)
      : [];
    if (!redirects.length) {
      return res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'at least one https redirect_uri required' });
    }
    const client = {
      client_id: randomUUID(),
      client_name: String(body.client_name || 'MCP OAuth Client').slice(0, 200),
      redirect_uris: redirects,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      scope: 'mcp',
      client_id_issued_at: Math.floor(Date.now() / 1000),
    };
    saveClient(client);
    console.log(`OAuth client registered: ${client.client_id} name="${client.client_name}" redirects=${JSON.stringify(redirects)}`);
    res.status(201).json(client);
  });

  // GET /oauth/authorize - validations + login redirect + consent screen
  router.get('/oauth/authorize', (req, res) => {
    const q = req.query || {};
    if (q.response_type !== 'code') return res.status(400).send('response_type must be code');
    if (!q.code_challenge || q.code_challenge_method !== 'S256') return res.status(400).send('PKCE S256 required (code_challenge + code_challenge_method=S256)');
    const client = getClient(String(q.client_id || ''));
    if (!client) return res.status(400).send('unknown client_id');
    if (!client.redirect_uris.includes(String(q.redirect_uri || ''))) return res.status(400).send('redirect_uri not registered for this client');

    const session = readSessionCookie(req);
    if (!session) {
      const next = encodeURIComponent(req.originalUrl);
      return res.redirect(`/login?next=${next}`);
    }
    const user = getUserById(session.userId);
    if (!user || user.active === false) {
      const next = encodeURIComponent(req.originalUrl);
      return res.redirect(`/login?next=${next}`);
    }
    res.set('Content-Type', 'text/html; charset=utf-8').send(renderConsent({ user, client, params: q }));
  });

  // POST /oauth/authorize - process approve/deny
  router.post('/oauth/authorize', express.urlencoded({ extended: false, limit: '16kb' }), (req, res) => {
    const b = req.body || {};
    const session = readSessionCookie(req);
    if (!session) return res.status(401).send('not logged in');

    const client = getClient(String(b.client_id || ''));
    if (!client) return res.status(400).send('unknown client_id');
    const redirect_uri = String(b.redirect_uri || '');
    if (!client.redirect_uris.includes(redirect_uri)) return res.status(400).send('redirect_uri not registered');

    const state = b.state ? String(b.state) : '';
    let target;
    try { target = new URL(redirect_uri); } catch { return res.status(400).send('invalid redirect_uri'); }

    if (b.action === 'deny') {
      target.searchParams.set('error', 'access_denied');
      if (state) target.searchParams.set('state', state);
      return res.redirect(target.toString());
    }

    const code = randomBytes(32).toString('base64url');
    saveCode(code, {
      user_id: session.userId,
      client_id: client.client_id,
      redirect_uri,
      code_challenge: String(b.code_challenge || ''),
      scope: String(b.scope || 'mcp'),
      expires_at: Date.now() + 10 * 60 * 1000,
    });
    target.searchParams.set('code', code);
    if (state) target.searchParams.set('state', state);
    res.redirect(target.toString());
  });

  // POST /oauth/token
  router.post('/oauth/token', express.urlencoded({ extended: false, limit: '16kb' }), (req, res) => {
    const b = req.body || {};
    if (b.grant_type !== 'authorization_code') {
      return res.status(400).json({ error: 'unsupported_grant_type', error_description: 'only authorization_code supported' });
    }
    const codeData = getCode(String(b.code || ''));
    if (!codeData) return res.status(400).json({ error: 'invalid_grant', error_description: 'code expired or invalid' });
    consumeCode(String(b.code));
    if (codeData.client_id !== String(b.client_id || '')) {
      return res.status(400).json({ error: 'invalid_grant', error_description: 'client_id mismatch' });
    }
    if (codeData.redirect_uri !== String(b.redirect_uri || '')) {
      return res.status(400).json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
    }
    if (!verifyPKCE(String(b.code_verifier || ''), codeData.code_challenge)) {
      return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE code_verifier failed' });
    }
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iss: baseUrl,
      sub: codeData.user_id,
      aud: 'mcp',
      client_id: codeData.client_id,
      scope: codeData.scope,
      iat: now,
      exp: now + ACCESS_TTL,
      jti: randomUUID(),
    };
    const access_token = signJWT(payload);
    console.log(`OAuth token issued: sub=${codeData.user_id} client=${codeData.client_id} jti=${payload.jti}`);
    res.json({
      access_token,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL,
      scope: codeData.scope,
    });
  });

  return router;
}
