import express from 'express';
import http from 'http';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import { EDRWebSocketGateway } from './gateway/wsServer.js';
import { db } from './db/index.js';
import { readAndDecryptFile } from './utils/crypto.js';
import { createDeviceRouter } from './routes/deviceRoutes.js';
import { createPolicyRouter } from './routes/policyRoutes.js';
import { createCommandRouter } from './routes/commandRoutes.js';
import { createLogRouter } from './routes/logRoutes.js';
import { createUsageRouter } from './routes/usageRoutes.js';
import { createLogoRouter } from './routes/logoRoutes.js';
import { createUpdateRouter } from './routes/updateRoutes.js';
import { createVaultRouter } from './routes/vaultRoutes.js';
import { createCallLogRouter } from './routes/callLogRoutes.js';
import { createAuthRouter } from './routes/authRoutes.js';

dotenv.config();
// Load .env explicitly from current directory, backend directory, or project root
const candidateEnvFiles = [
  path.resolve(process.cwd(), '.env'),
  path.resolve(process.cwd(), 'backend', '.env'),
  path.resolve(process.cwd(), '..', '.env'),
];
for (const envPath of candidateEnvFiles) {
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath, override: false });
  }
}

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

// Ensure upload directories exist
const UPLOADS_DIR = path.resolve(process.cwd(), 'uploads');
const PHOTOS_DIR = path.join(UPLOADS_DIR, 'photos');
if (!fs.existsSync(PHOTOS_DIR)) {
  fs.mkdirSync(PHOTOS_DIR, { recursive: true });
}

// Middleware
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
// Encrypted uploads middleware: files stored on disk are AES-256-GCM encrypted.
// When requested, they are decrypted in transient RAM and served to authorized clients with Range support.
app.use('/uploads', (req, res, next) => {
  const relPath = decodeURIComponent(req.path);
  const targetPath = path.join(UPLOADS_DIR, relPath);
  if (fs.existsSync(targetPath) && fs.statSync(targetPath).isFile()) {
    try {
      const decrypted = readAndDecryptFile(targetPath);
      const ext = path.extname(targetPath).toLowerCase();
      let contentType = 'application/octet-stream';

      if (ext === '.jpg' || ext === '.jpeg') {
        contentType = 'image/jpeg';
      } else if (ext === '.png') {
        contentType = 'image/png';
      } else if (ext === '.mp4') {
        contentType = 'video/mp4';
      } else if (ext === '.webm') {
        contentType = 'video/webm';
      } else if (ext === '.m4a') {
        contentType = 'audio/mp4';
      } else if (ext === '.aac') {
        contentType = 'audio/aac';
      } else if (ext === '.mp3') {
        contentType = 'audio/mpeg';
      } else if (ext === '.wav') {
        contentType = 'audio/wav';
      } else if (ext === '.3gp') {
        contentType = 'audio/3gpp';
      } else if (ext === '.ogg') {
        contentType = 'audio/ogg';
      }

      res.setHeader('Content-Type', contentType);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'no-store');

      const total = decrypted.length;
      const range = req.headers.range;

      if (range) {
        const match = range.match(/bytes=(\d*)-(\d*)/);
        if (match) {
          const start = match[1] ? parseInt(match[1], 10) : 0;
          const end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
          if (start < total && start <= end) {
            const chunk = decrypted.subarray(start, end + 1);
            res.status(206);
            res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
            res.setHeader('Content-Length', chunk.length);
            return res.send(chunk);
          }
        }
      }

      res.setHeader('Content-Length', total);
      return res.send(decrypted);
    } catch (err: any) {
      console.warn('[Uploads] Error decrypting on-the-fly:', err.message);
      return next();
    }
  }
  next();
}, express.static(UPLOADS_DIR));

// Initialize WebSocket Gateway
const wsGateway = new EDRWebSocketGateway(server);

// Routes
app.use('/api/devices', createDeviceRouter(wsGateway));
app.use('/api/policies', createPolicyRouter(wsGateway));
app.use('/api/commands', createCommandRouter(wsGateway));
app.use('/api/logs', createLogRouter(wsGateway));
app.use('/api/usage', createUsageRouter(wsGateway));
app.use('/api/logos', createLogoRouter());
app.use('/api/updates', createUpdateRouter(wsGateway));
app.use('/api/vault', createVaultRouter());
app.use('/api/call-logs', createCallLogRouter(wsGateway));
app.use('/api/auth', createAuthRouter());

// Health Check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'HEALTHY',
    service: 'EDR Central Backend',
    persistence: db.isRemotePersistenceActive() ? 'mongodb' : 'local_json',
    timestamp: new Date().toISOString(),
  });
});

// Serve built Dashboard frontend (single URL deployment)
const candidateDashboardDirs = [
  path.resolve(process.cwd(), '..', 'management-dashboard', 'dist'),
  path.resolve(process.cwd(), 'client-dist'),
  path.resolve(process.cwd(), 'public'),
];

for (const d of candidateDashboardDirs) {
  if (fs.existsSync(d) && fs.existsSync(path.join(d, 'index.html'))) {
    app.use(express.static(d, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('Expires', '0');
        }
      }
    }));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/uploads') || req.path.startsWith('/ws')) {
        return next();
      }
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(d, 'index.html'));
    });
    console.log(`[Dashboard] Serving static frontend from: ${d}`);
    break;
  }
}

// Start Server after hydrating persistent database (if configured)
async function startServer() {
  await db.initRemotePersistence();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`===================================================`);
    console.log(`🛡️  Android EDR Central Server is LIVE`);
    console.log(`📡 HTTP API:      http://localhost:${PORT}/api`);
    console.log(`⚡ WebSocket Bus: ws://localhost:${PORT}/ws`);
    console.log(`💾 Persistence:   ${db.isRemotePersistenceActive() ? 'MongoDB (Persistent)' : 'Local JSON'}`);
    console.log(`===================================================`);
  });
}

process.on('SIGTERM', async () => {
  await db.flushRemotePersistence();
  process.exit(0);
});
process.on('SIGINT', async () => {
  await db.flushRemotePersistence();
  process.exit(0);
});

void startServer();

export { app, server, wsGateway };

