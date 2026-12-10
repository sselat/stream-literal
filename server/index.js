const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
require('dotenv').config();
const { setupTimestampedConsole } = require('./utils/logger');
setupTimestampedConsole();

const authRoutes = require('./routes/auth');
const { authMiddleware } = require('./middleware/auth');
const { setupSignaling } = require('./sockets/signaling');

const app = express();
const server = http.createServer(app);

// Socket.io with permissive CORS and resilient timeouts for local and tunnel access
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  },
  pingTimeout: 60000,
  pingInterval: 25000
});

// CORS middleware for REST API
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

// JSON and URL-encoded body parsing
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve frontend static assets from client/
const clientPath = path.join(__dirname, '..', 'client');
app.use(express.static(clientPath));

// Health check endpoint para ping e auto-descoberta
app.get('/api/health', (req, res) => {
  res.json({ ok: true, name: 'stream-literal', timestamp: Date.now() });
});

// ICE Servers (STUN padrão + TURN dinâmico via Cloudflare / Metered / manual para furar CGNAT)
const DEFAULT_STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' }
];

// Cache de credenciais TURN por 12h (TTL da Cloudflare é 24h -> garante mínimo de 12h restantes)
const TURN_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
let cachedTurnPayload = null;
let cachedTurnTimestamp = 0;

app.get('/api/ice-servers', authMiddleware, async (req, res) => {
  const forceRefresh = req.query.refresh === '1';
  if (!forceRefresh && cachedTurnPayload && (Date.now() - cachedTurnTimestamp) < TURN_CACHE_TTL_MS) {
    return res.json(cachedTurnPayload);
  }

  const iceServers = [...DEFAULT_STUN_SERVERS];
  let hasTurn = false;
  let provider = 'stun-only';

  // 1. Cloudflare Calls TURN (1 TB/mês gratuito, credenciais efêmeras por sessão)
  const cfKeyId = process.env.CLOUDFLARE_TURN_KEY_ID?.trim();
  const cfApiToken = process.env.CLOUDFLARE_TURN_API_TOKEN?.trim();
  if (cfKeyId && cfApiToken) {
    try {
      const cfRes = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${cfKeyId}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${cfApiToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ ttl: 86400 }),
          signal: AbortSignal.timeout(5000)
        }
      );

      if (cfRes.ok) {
        const data = await cfRes.json();
        const cfServers = Array.isArray(data.iceServers)
          ? data.iceServers
          : (data.iceServers ? [data.iceServers] : []);
        if (cfServers.length > 0) {
          iceServers.push(...cfServers);
          hasTurn = true;
          provider = 'cloudflare';
        }
      } else {
        console.warn(`⚠️ [TURN/Cloudflare] Falha ao gerar credenciais: HTTP ${cfRes.status}`);
      }
    } catch (err) {
      console.warn(`⚠️ [TURN/Cloudflare] Erro de rede ao consultar TURN: ${err.message}`);
    }
  }

  // 2. Metered.ca TURN (opcional)
  const meteredApp = process.env.METERED_APP_NAME?.trim();
  const meteredKey = process.env.METERED_API_KEY?.trim();
  if (!hasTurn && meteredApp && meteredKey) {
    try {
      const mRes = await fetch(
        `https://${meteredApp}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(meteredKey)}`,
        { signal: AbortSignal.timeout(5000) }
      );
      if (mRes.ok) {
        const mServers = await mRes.json();
        if (Array.isArray(mServers) && mServers.length > 0) {
          iceServers.push(...mServers);
          hasTurn = true;
          provider = 'metered';
        }
      }
    } catch (err) {
      console.warn(`⚠️ [TURN/Metered] Erro ao consultar credenciais: ${err.message}`);
    }
  }

  // 3. TURN estático/manual (opcional via TURN_URL, TURN_USERNAME, TURN_CREDENTIAL)
  const manualTurnUrl = process.env.TURN_URL?.trim();
  if (!hasTurn && manualTurnUrl) {
    const entry = {
      urls: manualTurnUrl.split(',').map((u) => u.trim()).filter(Boolean)
    };
    if (process.env.TURN_USERNAME) entry.username = process.env.TURN_USERNAME.trim();
    if (process.env.TURN_CREDENTIAL) entry.credential = process.env.TURN_CREDENTIAL.trim();
    iceServers.push(entry);
    hasTurn = true;
    provider = 'manual';
  }

  const payload = { iceServers, hasTurn, provider };
  if (hasTurn) {
    cachedTurnPayload = payload;
    cachedTurnTimestamp = Date.now();
  }

  res.json(payload);
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/admin', authRoutes);

// Setup WebRTC signaling
setupSignaling(io);

// SPA fallback: any other request returns client/index.html
app.use((req, res) => {
  res.sendFile(path.join(clientPath, 'index.html'));
});

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n❌ [ERRO FATAL] A porta ${PORT} já está sendo usada por outro processo.`);
    console.error(`   Feche o outro terminal aberto ou finalize o processo node no Gerenciador de Tarefas.\n`);
    process.exit(1);
  } else {
    console.error('❌ [ERRO NO SERVIDOR]:', err);
  }
});

// Encerramento gracioso para liberar a porta no Windows imediatamente
process.on('SIGINT', () => {
  console.log('\n🛑 Encerrando servidor e liberando portas...');
  server.close(() => process.exit(0));
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});

server.listen(PORT, HOST, () => {
  console.log('====================================================');
  console.log(`🚀 [STREAM LITERAL] Servidor iniciado com sucesso!`);
  console.log(`🌐 Acesso Local:     http://localhost:${PORT}`);
  console.log(`🌐 Acesso Rede IPv4: http://127.0.0.1:${PORT}`);
  console.log(`🔒 Para acesso externo seguro, use Cloudflare Tunnel`);
  console.log('====================================================');
});
