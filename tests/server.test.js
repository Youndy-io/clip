import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createClipServer } from '../server.js';

async function start(options = {}) {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'clip-test-'));
  let now = 1_800_000_000_000;
  const app = createClipServer({ dataDir, now: () => now, quiet: true, ...options });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return {
    app, base, dataDir,
    get now() { return now; },
    advance(ms) { now += ms; },
    async stop() {
      try { await app.close(); } catch { /* already closed */ }
      await fsp.rm(dataDir, { recursive: true, force: true });
    }
  };
}

async function getJson(url, init) {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

test('accueil sobre et création automatique de la salle', async (t) => {
  const s = await start();
  t.after(() => s.stop());

  const home = await fetch(`${s.base}/`);
  assert.equal(home.status, 200);
  const homeHtml = await home.text();
  assert.match(homeHtml, /Code d’accès/);
  assert.match(homeHtml, /Entrez le code à 4 chiffres/);
  assert.doesNotMatch(homeHtml, /invent/i);

  const page = await fetch(`${s.base}/4821`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Conversation/);

  const { res, data } = await getJson(`${s.base}/api/rooms/4821`);
  assert.equal(res.status, 200);
  assert.equal(data.room.code, '4821');
  assert.equal(data.room.ttlSeconds, 86400);
  assert.equal(data.room.expiresAt, s.now + 86400 * 1000);
  assert.equal(data.room.hasAttachments, false);
  assert.deepEqual(data.messages, []);
});

test('texte : envoi, conservation et validation', async (t) => {
  const s = await start();
  t.after(() => s.stop());

  const deviceId = 'device-test-1';
  const { res, data } = await getJson(`${s.base}/api/rooms/4821/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId, text: 'Bonjour\nlien https://example.fr/a.' })
  });
  assert.equal(res.status, 201);
  assert.equal(data.messages.length, 1);
  assert.equal(data.messages[0].kind, 'text');
  assert.equal(data.messages[0].deviceId, deviceId);
  assert.equal(data.messages[0].text, 'Bonjour\nlien https://example.fr/a.');

  const again = await getJson(`${s.base}/api/rooms/4821`);
  assert.equal(again.data.messages.length, 1);

  const empty = await getJson(`${s.base}/api/rooms/4821/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId, text: '   ' })
  });
  assert.equal(empty.res.status, 400);

  const badDevice = await getJson(`${s.base}/api/rooms/4821/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: 'x', text: 'test' })
  });
  assert.equal(badDevice.res.status, 400);

  const badCode = await getJson(`${s.base}/api/rooms/abcd`);
  assert.equal(badCode.res.status, 400);
});

test('durée de vie : réglages et expiration sans pièce jointe', async (t) => {
  const s = await start();
  t.after(() => s.stop());
  const url = `${s.base}/api/rooms/4321`;

  const noExpiry = await getJson(url, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttlSeconds: null })
  });
  assert.equal(noExpiry.res.status, 200);
  assert.equal(noExpiry.data.room.ttlSeconds, null);
  assert.equal(noExpiry.data.room.expiresAt, null);

  const tenMin = await getJson(url, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttlSeconds: 600 })
  });
  assert.equal(tenMin.res.status, 200);
  assert.equal(tenMin.data.room.ttlSeconds, 600);
  assert.equal(tenMin.data.room.expiresAt, s.now + 600 * 1000);

  const invalid = await getJson(url, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttlSeconds: 123 })
  });
  assert.equal(invalid.res.status, 400);
});

test('pièce jointe : upload, passe à 12 h, téléchargement et plafond', async (t) => {
  const s = await start();
  t.after(() => s.stop());
  const code = '1234';
  const url = `${s.base}/api/rooms/${code}`;

  await getJson(url, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttlSeconds: null })
  });

  const content = Buffer.from('contenu pdf de test');
  const deviceId = 'device-test-1';
  const uploadUrl = `${url}/attachments?deviceId=${deviceId}&text=${encodeURIComponent('Le plan')}`;
  const { res, data } = await getJson(uploadUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/pdf', 'X-File-Name': encodeURIComponent('Plan salle B.pdf') },
    body: content
  });
  assert.equal(res.status, 201);
  assert.equal(data.room.ttlSeconds, 43200);
  assert.equal(data.room.hasAttachments, true);
  assert.ok(data.room.expiresAt > s.now);
  const msg = data.messages[0];
  assert.equal(msg.kind, 'file');
  assert.equal(msg.text, 'Le plan');
  assert.equal(msg.attachment.name, 'Plan salle B.pdf');
  assert.equal(msg.attachment.size, content.length);
  assert.equal(msg.attachment.mime, 'application/pdf');

  const fileRes = await fetch(`${s.base}${msg.attachment.url}`);
  assert.equal(fileRes.status, 200);
  assert.equal(await fileRes.text(), 'contenu pdf de test');
  assert.match(fileRes.headers.get('content-disposition') || '', /^attachment;/);
  assert.equal(fileRes.headers.get('x-content-type-options'), 'nosniff');

  const nullAgain = await getJson(url, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttlSeconds: null })
  });
  assert.equal(nullAgain.res.status, 409);
  assert.equal(nullAgain.data.error, 'ATTACHMENT_TTL_LIMIT');

  const dayAgain = await getJson(url, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttlSeconds: 86400 })
  });
  assert.equal(dayAgain.res.status, 409);

  const shorter = await getJson(url, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttlSeconds: 3600 })
  });
  assert.equal(shorter.res.status, 200);
  assert.equal(shorter.data.room.ttlSeconds, 3600);
});

test('image : type image, affichage en ligne et téléchargement', async (t) => {
  const s = await start();
  t.after(() => s.stop());
  const code = '8888';
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const { res, data } = await getJson(`${s.base}/api/rooms/${code}/attachments?deviceId=device-test-1`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-File-Name': encodeURIComponent('capture.png') },
    body: png
  });
  assert.equal(res.status, 201);
  assert.equal(data.room.ttlSeconds, 43200);
  const msg = data.messages[0];
  assert.equal(msg.kind, 'image');
  const inline = await fetch(`${s.base}${msg.attachment.url}`);
  assert.equal(inline.status, 200);
  assert.match(inline.headers.get('content-disposition') || '', /^inline;/);
  const download = await fetch(`${s.base}${msg.attachment.downloadUrl}`);
  assert.match(download.headers.get('content-disposition') || '', /^attachment;/);
  assert.equal(Buffer.from(await download.arrayBuffer()).length, png.length);
});

test('expiration : efface les messages et les fichiers, puis le code repart à vide', async (t) => {
  const s = await start();
  t.after(() => s.stop());
  const code = '5555';
  const url = `${s.base}/api/rooms/${code}`;
  const tenMin = await getJson(url, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttlSeconds: 600 })
  });
  assert.equal(tenMin.res.status, 200);
  const upload = await getJson(`${url}/attachments?deviceId=device-test-1`, {
    method: 'POST', headers: { 'Content-Type': 'application/pdf', 'X-File-Name': encodeURIComponent('tmp.pdf') },
    body: Buffer.from('abcdef')
  });
  assert.equal(upload.res.status, 201);
  const fileUrl = upload.data.messages[0].attachment.url;

  s.advance(601 * 1000);
  const removed = await s.app.cleanupExpired();
  assert.equal(removed, 1);
  const gone = await fetch(`${s.base}${fileUrl}`);
  assert.equal(gone.status, 404);
  const files = await fsp.readdir(path.join(s.dataDir, 'uploads'));
  assert.deepEqual(files, []);

  const fresh = await getJson(url);
  assert.equal(fresh.res.status, 200);
  assert.equal(fresh.data.messages.length, 0);
  assert.equal(fresh.data.room.ttlSeconds, 86400);
});

test('fichier trop volumineux refusé sans laisser de résidu', async (t) => {
  const s = await start({ maxFileBytes: 10 });
  t.after(() => s.stop());
  const { res, data } = await getJson(`${s.base}/api/rooms/9999/attachments?deviceId=device-test-1`, {
    method: 'POST', headers: { 'Content-Type': 'application/pdf', 'X-File-Name': 'trop.pdf' },
    body: Buffer.alloc(20, 1)
  });
  assert.equal(res.status, 413);
  assert.equal(data.error, 'FILE_TOO_LARGE');
  const files = await fsp.readdir(path.join(s.dataDir, 'uploads'));
  assert.deepEqual(files, []);
});

test('SSE : snapshot initial puis message en direct', { timeout: 8000 }, async (t) => {
  const s = await start();
  const ac = new AbortController();
  t.after(async () => {
    try { ac.abort(); } catch { /* ignore */ }
    await s.stop();
  });
  const res = await fetch(`${s.base}/api/rooms/7777/events`, { signal: ac.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
  assert.equal(res.headers.get('x-accel-buffering'), 'no');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  async function readUntil(needle) {
    while (!buffer.includes(needle)) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    assert.ok(buffer.includes(needle), `événement SSE attendu : ${needle}`);
  }

  await readUntil('event: snapshot');
  const post = await fetch(`${s.base}/api/rooms/7777/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: 'device-test-1', text: 'Bonjour SSE' })
  });
  assert.equal(post.status, 201);
  await readUntil('Bonjour SSE');
  ac.abort();
});
