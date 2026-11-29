import express from 'express';
import cookieParser from 'cookie-parser';
import { randomUUID } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from './server.js';
import { verifyToken, getUserById } from './users.js';
import { createWebRouter } from './web/routes.js';
import { createPublicReportsRouter } from './web/publicReports.js';
import { startKommoFormRebuilder } from './services/kommo-form-rebuilder.js';
import { createOAuthRouter, verifyAccessToken } from './oauth.js';

const PORT = Number(process.env.PORT) || 3000;

const app = express();
app.use(cookieParser());

// CORS permisivo para endpoints OAuth + MCP (los consume claude.ai cross-origin).
// Se aplica a todas las rutas; las de admin/web igual requieren cookie same-origin, no las afecta.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, MCP-Protocol-Version, Mcp-Session-Id, Accept');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate');
  res.setHeader('Access-Control-Max-Age', '3600');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use('/public', express.static('public', { maxAge: '7d' }));
app.use('/notificacion', express.static('notificacion', { maxAge: '7d', index: 'index.html' }));

app.get('/health', (_req, res) => res.json({ ok: true }));

// OAuth 2.1 + Dynamic Client Registration (debe ir ANTES del createWebRouter porque monta rutas en la raiz)
app.use(createOAuthRouter());

app.use(createWebRouter());
app.use(createPublicReportsRouter());

app.use('/mcp', express.json({ limit: '2mb' }));

function authenticate(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return null;
  // JWT nuevo (tiene 3 partes separadas por "."): emitido por /oauth/token
  if (token.split('.').length === 3) {
    const payload = verifyAccessToken(token);
    if (payload && payload.sub) {
      const user = getUserById(payload.sub);
      if (user && user.active !== false) return user;
    }
  }
  // Fallback: Bearer legacy en hex (Claude Code CLI + archivos .md ya repartidos)
  return verifyToken(token);
}

const requireAuth = (req, res, next) => {
  const user = authenticate(req);
  if (!user) {
    // RFC 9728: señala el recurso protegido para que clientes MCP descubran el auth server
    const base = (process.env.MCP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    res.set('WWW-Authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`);
    return res.status(401).json({ error: 'unauthorized' });
  }
  req.mcpUser = user;
  next();
};

const transports = new Map();
const sessionUsers = new Map();

app.post('/mcp', requireAuth, async (req, res) => {
  const sessionId = req.headers['mcp-session-id'];
  let transport;

  if (sessionId && transports.has(sessionId)) {
    const owner = sessionUsers.get(sessionId);
    if (owner !== req.mcpUser.id) {
      return res.status(403).json({ error: 'session belongs to another user' });
    }
    transport = transports.get(sessionId);
  } else if (!sessionId && isInitializeRequest(req.body)) {
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        transports.set(sid, transport);
        sessionUsers.set(sid, req.mcpUser.id);
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) {
        transports.delete(transport.sessionId);
        sessionUsers.delete(transport.sessionId);
      }
    };
    const server = createServer({ user: req.mcpUser });
    await server.connect(transport);
  } else {
    return res.status(400).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Bad Request: no valid session' },
      id: null,
    });
  }

  await transport.handleRequest(req, res, req.body);
});

const handleSessionRequest = async (req, res) => {
  const sessionId = req.headers['mcp-session-id'];
  if (!sessionId || !transports.has(sessionId)) {
    return res.status(400).send('Invalid or missing session ID');
  }
  if (sessionUsers.get(sessionId) !== req.mcpUser.id) {
    return res.status(403).send('session belongs to another user');
  }
  await transports.get(sessionId).handleRequest(req, res);
};

app.get('/mcp', requireAuth, handleSessionRequest);
app.delete('/mcp', requireAuth, handleSessionRequest);

app.listen(PORT, () => {
  console.log(`break-mcp listening on :${PORT}`);
  startKommoFormRebuilder();
});
