import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { createApiApp } from './src/server/app.ts';
import { EdgeManager } from './src/server/edge/manager.ts';
import { Outbound, backup } from './src/server/outbound.ts';
import { vapidSender } from './src/server/push.ts';
import { Persistence } from './src/server/persist.ts';
import { AppStore } from './src/server/store.ts';

// Always bind to port 3000 by default (AI Studio nginx proxies to 3000 while PORT env may be 8080)
const PORT = Number(process.env.APP_PORT || 3000);

const DISABLE_HMR_VITE_CLIENT_SHIM = `
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else {
    style.textContent = content;
  }
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    document.head.removeChild(style);
    sheetsMap.delete(id);
  }
}
export function injectQuery(url) {
  return url;
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export class ErrorOverlay extends HTMLElement {}
`;

async function startServer() {
  const store = new AppStore(process.env.FEATURE_STATUS_FILE ? path.resolve(process.env.FEATURE_STATUS_FILE) : undefined);

  // Lưu trạng thái ra đĩa (bật khi chạy camera thật hoặc đặt PERSIST_DIR) để khởi động lại không mất dữ liệu
  const edgeEnabled = process.env.EDGE_ENABLED === 'true';
  const persistDir = process.env.PERSIST_DIR || (edgeEnabled ? 'data' : '');
  const persistence = persistDir ? new Persistence(path.resolve(persistDir)) : null;
  if (persistence) {
    const restored = persistence.load(store);
    console.log(restored ? `[persist] Đã nạp trạng thái từ ${persistence.file}` : `[persist] Chưa có trạng thái cũ, dùng ${persistence.file}`);
    persistence.start(store);
  }

  // Edge: camera IP thật (RTSP) → che riêng tư → xem trực tiếp → phát hiện → bằng chứng
  let edge: EdgeManager | undefined;
  if (edgeEnabled) {
    edge = new EdgeManager(store, {
      dataDir: path.resolve(persistDir || 'data'),
      configPath: path.resolve(process.env.EDGE_CONFIG || 'config/cameras.json'),
      secretsPath: path.resolve(process.env.EDGE_SECRETS || 'secrets/cameras.json'),
      modelPath: path.resolve(process.env.EDGE_MODEL || 'models/yolox_nano.onnx'),
      ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
      detectFps: Number(process.env.EDGE_DETECT_FPS || 4),
    });
    await edge.start();
    console.log('[edge] Đã khởi động Ingest cho', [...edge.runtimes.keys()].join(', '));
  }

  const env = process.env;
  new Outbound(store, {
    push: vapidSender(env),
    sirenUrl: env.SIREN_WEBHOOK_URL, secondUrl: env.SECOND_CHANNEL_WEBHOOK_URL,
    heartbeatUrl: env.HEARTBEAT_URL, token: env.OUTBOUND_TOKEN, schoolCode: env.SCHOOL_CODE,
  }).start();
  if (persistence && env.BACKUP_DIR && env.BACKUP_KEY) {
    const runBackup = () => {
      try { persistence.save(store); backup(persistence.file, env.BACKUP_DIR!, env.BACKUP_KEY!); }
      catch (e) { console.error('[backup] THẤT BẠI:', (e as Error).message); }
    };
    runBackup();
    setInterval(runBackup, 24 * 3600_000).unref();
  }

  const app = createApiApp(store, { edge });

  const shutdown = () => {
    console.log('Đang tắt...');
    edge?.stop();
    persistence?.stop(store);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: !hmrDisabled,
        ws: hmrDisabled ? false : undefined,
      },
      appType: 'spa',
    });

    if (hmrDisabled) {
      app.get('/@vite/client', (_req, res) => {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(DISABLE_HMR_VITE_CLIENT_SHIM);
      });
    }

    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`SchoolWatch VN server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
