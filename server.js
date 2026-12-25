import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

export const VERSION = '1.0.0';
const ALLOWED_TTLS = new Set([600, 3600, 43200, 86400]);
const ATTACHMENT_MAX_TTL = 43200; // 12 h
const DEFAULT_TTL = 86400; // 24 h
const MAX_TEXT_LENGTH = 20000;
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function applyBaseHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' blob: data:; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function sendEmpty(res, status = 204) {
  res.writeHead(status, { 'Cache-Control': 'no-store' });
  res.end();
}

function normalizeCode(value) {
  return typeof value === 'string' && /^\d{4}$/.test(value) ? value : null;
}

function validateDeviceId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{6,80}$/.test(value)) {
    throw new HttpError(400, 'INVALID_DEVICE', 'Identifiant d’appareil invalide.');
  }
  return value;
}

function sanitizeFileName(input) {
  let name = String(input || '')
    .normalize('NFC')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[\\/]/g, '-')
    .trim();
  if (!name || name === '.' || name === '..') name = 'fichier';
  if (name.length > 180) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
    name = name.slice(0, 180 - ext.length) + ext;
  }
  return name;
}

function formatMo(bytes) {
  return `${Math.round(bytes / (1024 * 1024))} Mo`;
}

function encodeRFC5987(value) {
  return encodeURIComponent(value).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function contentDisposition(disposition, fileName) {
  const ascii = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_') || 'fichier';
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeRFC5987(fileName)}`;
}

async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Requête trop volumineuse.');
    }
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed;
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'Requête invalide.');
  }
}

export function createClipServer(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || '/app/data');
  const uploadsDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });

  const now = options.now || (() => Date.now());
  const defaultTtl = options.defaultTtl === undefined ? DEFAULT_TTL : options.defaultTtl;
  const maxFileBytes = options.maxFileBytes ?? Math.max(1, Number(process.env.MAX_FILE_MB || 50)) * 1024 * 1024;
  const maxRoomBytes = options.maxRoomBytes ?? Math.max(1, Number(process.env.MAX_ROOM_MB || 500)) * 1024 * 1024;
  const maxTextLength = options.maxTextLength ?? MAX_TEXT_LENGTH;
  const quiet = options.quiet ?? process.env.NODE_ENV === 'test';

  const db = new DatabaseSync(path.join(dataDir, 'clip.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS rooms (
      code TEXT PRIMARY KEY CHECK (length(code) = 4),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      ttl_seconds INTEGER,
      expires_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
      device_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('text', 'image', 'file')),
      text TEXT,
      file_name TEXT,
      storage_name TEXT,
      file_size INTEGER,
      mime TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_code, created_at);
    CREATE INDEX IF NOT EXISTS idx_rooms_expires ON rooms(expires_at);
  `);

  const q = {
    getRoom: db.prepare('SELECT * FROM rooms WHERE code = ?'),
    insertRoom: db.prepare('INSERT INTO rooms (code, created_at, updated_at, ttl_seconds, expires_at) VALUES (?, ?, ?, ?, ?)'),
    touchRoom: db.prepare('UPDATE rooms SET updated_at = ? WHERE code = ?'),
    updateTtl: db.prepare('UPDATE rooms SET ttl_seconds = ?, expires_at = ?, updated_at = ? WHERE code = ?'),
    deleteRoom: db.prepare('DELETE FROM rooms WHERE code = ?'),
    expiredRooms: db.prepare('SELECT code FROM rooms WHERE expires_at IS NOT NULL AND expires_at <= ?'),
    insertMessage: db.prepare(`INSERT INTO messages
      (id, room_code, device_id, kind, text, file_name, storage_name, file_size, mime, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    messages: db.prepare('SELECT * FROM messages WHERE room_code = ? ORDER BY created_at ASC, id ASC'),
    getMessage: db.prepare('SELECT * FROM messages WHERE id = ? AND room_code = ?'),
    attachmentNames: db.prepare('SELECT storage_name FROM messages WHERE room_code = ? AND storage_name IS NOT NULL'),
    countAttachments: db.prepare("SELECT COUNT(*) AS n FROM messages WHERE room_code = ? AND kind IN ('image', 'file')"),
    roomBytes: db.prepare('SELECT COALESCE(SUM(file_size), 0) AS total FROM messages WHERE room_code = ? AND file_size IS NOT NULL')
  };

  const sseClients = new Map(); // code -> Set<ServerResponse>

  function getRoom(code) {
    return q.getRoom.get(code) || null;
  }

  function hasAttachments(code) {
    const row = q.countAttachments.get(code);
    return Number(row?.n || 0) > 0;
  }

  function roomBytes(code) {
    const row = q.roomBytes.get(code);
    return Number(row?.total || 0);
  }

  function serializeMessage(row) {
    const msg = {
      id: row.id,
      deviceId: row.device_id,
      kind: row.kind,
      text: row.text || '',
      createdAt: row.created_at,
      attachment: null
    };
    if (row.kind !== 'text' && row.storage_name) {
      msg.attachment = {
        url: `/api/rooms/${row.room_code}/attachments/${row.id}`,
        downloadUrl: `/api/rooms/${row.room_code}/attachments/${row.id}?download=1`,
        name: row.file_name,
        size: row.file_size,
        mime: row.mime
      };
    }
    return msg;
  }

  function snapshotFor(code) {
    const room = getRoom(code);
    if (!room) return null;
    const messages = q.messages.all(code).map(serializeMessage);
    return {
      room: {
        code: room.code,
        ttlSeconds: room.ttl_seconds,
        expiresAt: room.expires_at,
        createdAt: room.created_at,
        hasAttachments: hasAttachments(code)
      },
      messages,
      serverTime: now()
    };
  }

  function sseWrite(res, event, payload) {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      // The connection disappeared between two writes.
    }
  }

  function broadcast(code) {
    const set = sseClients.get(code);
    if (!set || set.size === 0) return;
    const snap = snapshotFor(code);
    if (!snap) return;
    for (const res of [...set]) sseWrite(res, 'snapshot', snap);
  }

  async function expireRoom(code) {
    const room = getRoom(code);
    if (!room) return false;
    const files = q.attachmentNames.all(code).map((r) => r.storage_name).filter(Boolean);
    const clients = sseClients.get(code);
    sseClients.delete(code);
    q.deleteRoom.run(code);
    await Promise.all(files.map((name) => fsp.rm(path.join(uploadsDir, name), { force: true }).catch(() => {})));

    if (clients) {
      for (const res of clients) {
        sseWrite(res, 'expired', { code, at: now() });
        const t = setTimeout(() => {
          try { res.end(); } catch { /* already closed */ }
        }, 1000);
        t.unref?.();
      }
    }
    return true;
  }

  async function cleanupExpired() {
    const rows = q.expiredRooms.all(now());
    let count = 0;
    for (const row of rows) {
      if (await expireRoom(row.code)) count++;
    }
    return count;
  }

  async function ensureRoom(code) {
    let room = getRoom(code);
    if (room && room.expires_at !== null && room.expires_at <= now()) {
      await expireRoom(code);
      room = null;
    }
    if (!room) {
      const t = now();
      const expires = defaultTtl === null ? null : t + defaultTtl * 1000;
      q.insertRoom.run(code, t, t, defaultTtl, expires);
      room = getRoom(code);
    }
    return room;
  }

  function listMessage(code) {
    return snapshotFor(code);
  }

  async function handleUpload(req, res, url, code) {
    const deviceId = validateDeviceId(url.searchParams.get('deviceId'));
    const caption = String(url.searchParams.get('text') || '').replace(/\r\n/g, '\n').trim();
    if (caption.length > maxTextLength) {
      throw new HttpError(413, 'TEXT_TOO_LONG', `Message trop long (${maxTextLength} caractères maximum).`);
    }
    const rawName = req.headers['x-file-name'];
    if (!rawName) throw new HttpError(400, 'FILE_NAME_MISSING', 'Nom de fichier manquant.');
    let decodedName;
    try { decodedName = decodeURIComponent(String(rawName)); } catch { decodedName = String(rawName); }
    const fileName = sanitizeFileName(decodedName);
    const mime = (String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim().toLowerCase()) || 'application/octet-stream';
    const kind = IMAGE_MIMES.has(mime) ? 'image' : 'file';

    const room = await ensureRoom(code);
    const used = roomBytes(code);
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > 0) {
      if (contentLength > maxFileBytes) {
        req.resume();
        throw new HttpError(413, 'FILE_TOO_LARGE', `Fichier trop volumineux : maximum ${formatMo(maxFileBytes)}.`);
      }
      if (used + contentLength > maxRoomBytes) {
        req.resume();
        throw new HttpError(413, 'ROOM_FULL', `Espace de la conversation plein (${formatMo(maxRoomBytes)} maximum).`);
      }
    }

    const id = randomUUID();
    const tmp = path.join(uploadsDir, `${id}.part`);
    const finalPath = path.join(uploadsDir, id);
    const fh = await fsp.open(tmp, 'wx');
    let size = 0;
    let tooBig = false;
    let roomFull = false;
    try {
      for await (const chunk of req) {
        if (tooBig || roomFull) continue;
        size += chunk.length;
        if (size > maxFileBytes) { tooBig = true; continue; }
        if (used + size > maxRoomBytes) { roomFull = true; continue; }
        await fh.write(chunk);
      }
    } catch (err) {
      await fh.close().catch(() => {});
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    await fh.close();

    if (tooBig) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw new HttpError(413, 'FILE_TOO_LARGE', `Fichier trop volumineux : maximum ${formatMo(maxFileBytes)}.`);
    }
    if (roomFull) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw new HttpError(413, 'ROOM_FULL', `Espace de la conversation plein (${formatMo(maxRoomBytes)} maximum).`);
    }
    if (size === 0) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw new HttpError(400, 'EMPTY_FILE', 'Le fichier est vide.');
    }

    let renamed = false;
    try {
      await fsp.rename(tmp, finalPath);
      renamed = true;
      const ts = now();
      if (room.ttl_seconds === null || room.ttl_seconds > ATTACHMENT_MAX_TTL) {
        q.updateTtl.run(ATTACHMENT_MAX_TTL, ts + ATTACHMENT_MAX_TTL * 1000, ts, code);
      } else {
        q.touchRoom.run(ts, code);
      }
      q.insertMessage.run(id, code, deviceId, kind, caption || null, fileName, id, size, mime, ts);
      broadcast(code);
      sendJson(res, 201, snapshotFor(code));
    } catch (err) {
      if (renamed) await fsp.rm(finalPath, { force: true }).catch(() => {});
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  async function handleAttachmentGet(req, res, url, code, id) {
    await ensureRoom(code);
    const msg = q.getMessage.get(id, code);
    if (!msg || !msg.storage_name) throw new HttpError(404, 'NOT_FOUND', 'Fichier introuvable.');
    const filePath = path.join(uploadsDir, msg.storage_name);
    let stat;
    try { stat = await fsp.stat(filePath); } catch { throw new HttpError(404, 'NOT_FOUND', 'Fichier introuvable.'); }
    const download = url.searchParams.get('download') === '1' || msg.kind !== 'image';
    res.setHeader('Content-Type', msg.mime || 'application/octet-stream');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Content-Disposition', contentDisposition(download ? 'attachment' : 'inline', msg.file_name || 'fichier'));
    res.writeHead(200);
    if (req.method === 'HEAD') { res.end(); return; }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => { try { res.destroy(); } catch { /* noop */ } });
    stream.pipe(res);
  }

  async function handleEvents(req, res, code) {
    await ensureRoom(code);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders?.();
    req.socket.setTimeout(0);
    res.write('retry: 2000\n\n');
    let set = sseClients.get(code);
    if (!set) { set = new Set(); sseClients.set(code, set); }
    set.add(res);
    sseWrite(res, 'snapshot', snapshotFor(code));
    res.on('close', () => {
      const current = sseClients.get(code);
      if (!current) return;
      current.delete(res);
      if (current.size === 0) sseClients.delete(code);
    });
  }

  async function handleApi(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'api') throw new HttpError(404, 'NOT_FOUND', 'Ressource introuvable.');

    if (parts.length === 2 && parts[1] === 'health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Méthode non autorisée.');
      sendJson(res, 200, { ok: true, service: 'clip', version: VERSION, time: now() });
      return;
    }

    if (parts[1] !== 'rooms' || parts.length < 3) throw new HttpError(404, 'NOT_FOUND', 'Ressource introuvable.');
    const code = normalizeCode(parts[2]);
    if (!code) throw new HttpError(400, 'INVALID_CODE', 'Le code doit contenir 4 chiffres.');
    const sub = parts[3] || null;

    if (!sub) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        await ensureRoom(code);
        sendJson(res, 200, listMessage(code));
        return;
      }
      if (req.method === 'PATCH') {
        const body = await readJsonBody(req);
        if (!Object.prototype.hasOwnProperty.call(body, 'ttlSeconds')) {
          throw new HttpError(400, 'MISSING_TTL', 'Durée de vie manquante.');
        }
        let ttl = body.ttlSeconds;
        if (ttl === 'never') ttl = null;
        if (ttl === null) {
          // valid: no expiry
        } else {
          ttl = Number(ttl);
          if (!ALLOWED_TTLS.has(ttl)) throw new HttpError(400, 'INVALID_TTL', 'Durée de vie invalide.');
        }
        const room = await ensureRoom(code);
        if (hasAttachments(code) && (ttl === null || ttl > ATTACHMENT_MAX_TTL)) {
          throw new HttpError(409, 'ATTACHMENT_TTL_LIMIT', 'Cette conversation contient une pièce jointe : durée maximale 12 h.');
        }
        const ts = now();
        const expires = ttl === null ? null : ts + ttl * 1000;
        q.updateTtl.run(ttl, expires, ts, code);
        broadcast(code);
        sendJson(res, 200, { ...snapshotFor(code), room: { ...snapshotFor(code).room, previousCreatedAt: room.created_at } });
        return;
      }
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Méthode non autorisée.');
    }

    if (sub === 'events' && parts.length === 4) {
      if (req.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Méthode non autorisée.');
      await handleEvents(req, res, code);
      return;
    }

    if (sub === 'messages' && parts.length === 4) {
      if (req.method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Méthode non autorisée.');
      const body = await readJsonBody(req);
      const deviceId = validateDeviceId(body.deviceId);
      const text = typeof body.text === 'string' ? body.text.replace(/\r\n/g, '\n').trim() : '';
      if (!text) throw new HttpError(400, 'EMPTY_MESSAGE', 'Le message est vide.');
      if (text.length > maxTextLength) throw new HttpError(413, 'TEXT_TOO_LONG', `Message trop long (${maxTextLength} caractères maximum).`);
      await ensureRoom(code);
      const id = randomUUID();
      const ts = now();
      q.insertMessage.run(id, code, deviceId, 'text', text, null, null, null, null, ts);
      q.touchRoom.run(ts, code);
      broadcast(code);
      sendJson(res, 201, snapshotFor(code));
      return;
    }

    if (sub === 'attachments' && parts.length === 4) {
      if (req.method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Méthode non autorisée.');
      await handleUpload(req, res, url, code);
      return;
    }

    if (sub === 'attachments' && parts.length === 5) {
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Méthode non autorisée.');
      const id = parts[4];
      if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) throw new HttpError(404, 'NOT_FOUND', 'Fichier introuvable.');
      await handleAttachmentGet(req, res, url, code, id);
      return;
    }

    throw new HttpError(404, 'NOT_FOUND', 'Ressource introuvable.');
  }

  const staticFiles = new Map([
    ['/style.css', ['style.css', 'text/css; charset=utf-8', 'no-cache']],
    ['/gate.js', ['gate.js', 'text/javascript; charset=utf-8', 'no-cache']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8', 'no-cache']],
    ['/favicon.svg', ['favicon.svg', 'image/svg+xml', 'public, max-age=86400']]
  ]);

  async function servePublic(req, res, fileName, contentType, cacheControl) {
    const data = await fsp.readFile(path.join(PUBLIC_DIR, fileName));
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': data.length,
      'Cache-Control': cacheControl
    });
    if (req.method === 'HEAD') res.end();
    else res.end(data);
  }

  async function handleWeb(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Méthode non autorisée.');
    if (pathname === '/' || pathname === '/index.html') {
      await servePublic(req, res, 'index.html', 'text/html; charset=utf-8', 'no-store');
      return;
    }
    const staticEntry = staticFiles.get(pathname);
    if (staticEntry) {
      await servePublic(req, res, staticEntry[0], staticEntry[1], staticEntry[2]);
      return;
    }
    if (/^\/\d{4}$/.test(pathname)) {
      const code = pathname.slice(1);
      await ensureRoom(code);
      await servePublic(req, res, 'room.html', 'text/html; charset=utf-8', 'no-store');
      return;
    }
    if (pathname === '/favicon.ico') { sendEmpty(res, 204); return; }
    throw new HttpError(404, 'NOT_FOUND', 'Page introuvable.');
  }

  async function handleRequest(req, res) {
    applyBaseHeaders(res);
    const url = new URL(req.url || '/', 'http://clip.local');
    try {
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
      } else {
        await handleWeb(req, res, url.pathname);
      }
    } catch (err) {
      if (res.headersSent) {
        try { res.end(); } catch { /* noop */ }
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.code, message: err.message });
      } else {
        console.error('[clip] erreur interne :', err);
        sendJson(res, 500, { error: 'SERVER_ERROR', message: 'Erreur interne du serveur.' });
      }
    }
  }

  const server = http.createServer((req, res) => {
    if (!quiet) {
      const started = Date.now();
      res.on('finish', () => {
        console.log(`${req.method} ${req.url} -> ${res.statusCode} (${Date.now() - started} ms)`);
      });
    }
    handleRequest(req, res).catch((err) => {
      console.error('[clip] erreur non gérée :', err);
      if (!res.headersSent) sendJson(res, 500, { error: 'SERVER_ERROR', message: 'Erreur interne du serveur.' });
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 65000;
  server.keepAliveTimeout = 65000;

  const heartbeat = setInterval(() => {
    for (const set of sseClients.values()) {
      for (const res of set) {
        if (res.writableEnded || res.destroyed) continue;
        try { res.write(': ping\n\n'); } catch { /* noop */ }
      }
    }
  }, 20000);
  heartbeat.unref?.();

  const cleanupTimer = setInterval(() => {
    cleanupExpired().catch((err) => console.error('[clip] nettoyage :', err));
  }, 10000);
  cleanupTimer.unref?.();

  // Clean rooms that expired while the server was stopped.
  cleanupExpired().catch((err) => console.error('[clip] nettoyage initial :', err));

  async function close() {
    clearInterval(heartbeat);
    clearInterval(cleanupTimer);
    for (const set of sseClients.values()) {
      for (const res of set) {
        try { res.end(); } catch { /* noop */ }
      }
    }
    sseClients.clear();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
    db.close();
  }

  return { server, db, close, cleanupExpired, expireRoom, ensureRoom };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const app = createClipServer();
  app.server.listen(port, '0.0.0.0', () => {
    console.log(`Clip ${VERSION} écoute sur le port ${port}`);
  });
  const shutdown = async (signal) => {
    console.log(`Clip : arrêt demandé (${signal})`);
    try { await app.close(); } catch (err) { console.error(err); }
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
