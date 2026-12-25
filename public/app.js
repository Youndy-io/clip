(() => {
  'use strict';

  const code = decodeURIComponent(location.pathname.replace(/^\/+|\/+$/g, ''));
  if (!/^\d{4}$/.test(code)) { location.replace('/'); return; }

  const MAX_FILE_BYTES = 50 * 1024 * 1024;
  const ATTACHMENT_MAX_TTL = 43200;
  const $ = (id) => document.getElementById(id);
  const els = {
    sideCode: $('sideCode'),
    mobileCode: $('mobileCode'),
    chatTitle: $('chatTitle'),
    urlText: $('urlText'),
    copyUrlBtn: $('copyUrlBtn'),
    newCodeBtn: $('newCodeBtn'),
    lifeText: $('lifeText'),
    lifeBar: $('lifeBar'),
    sideNote: $('sideNote'),
    messages: $('messages'),
    composer: $('composer'),
    input: $('input'),
    sendBtn: $('sendBtn'),
    sendLabel: $('sendLabel'),
    attachBtn: $('attachBtn'),
    captureBtn: $('captureBtn'),
    fileInput: $('fileInput'),
    pending: $('pending'),
    pendingIcon: $('pendingIcon'),
    pendingName: $('pendingName'),
    pendingMeta: $('pendingMeta'),
    pendingRemove: $('pendingRemove'),
    toasts: $('toasts'),
    expiredOverlay: $('expiredOverlay')
  };

  const ICONS = {
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V5.5A2.5 2.5 0 0 1 7.5 3H17"/></svg>',
    download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11"/><path d="m7.5 11.5 4.5 4.5 4.5-4.5"/><path d="M5 20h14"/></svg>'
  };

  function randomId() {
    try {
      if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
    } catch { /* ignore */ }
    return 'd-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }

  function getDeviceId() {
    const key = 'clip.deviceId';
    try {
      let id = localStorage.getItem(key);
      if (!id) { id = randomId(); localStorage.setItem(key, id); }
      return id;
    } catch { /* private mode */ }
    try {
      let id = sessionStorage.getItem(key);
      if (!id) { id = randomId(); sessionStorage.setItem(key, id); }
      return id;
    } catch { /* no storage */ }
    return randomId();
  }

  const deviceId = getDeviceId();

  let room = null;
  let messages = [];
  let clockOffset = 0;
  let eventSource = null;
  let expired = false;
  let firstSnapshot = true;
  let sending = false;
  let pending = null;
  let ttlBusy = false;

  const pad2 = (n) => String(n).padStart(2, '0');

  function formatTime(ms) {
    return new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  }

  function formatFileSize(bytes) {
    if (bytes < 1024) return `${bytes} o`;
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} Ko`;
    return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} Mo`;
  }

  function fileExt(name) {
    if (!name || !name.includes('.')) return '';
    return name.split('.').pop().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  }

  function fileTypeLabel(att) {
    return fileExt(att.name) || (att.mime ? att.mime.split('/').pop().toUpperCase().slice(0, 6) : 'FICHIER');
  }

  function toast(message) {
    if (!message) return;
    const node = document.createElement('div');
    node.className = 'toast';
    node.textContent = message;
    els.toasts.appendChild(node);
    setTimeout(() => node.remove(), 4500);
  }

  function setLive(ok) {
    document.querySelectorAll('.js-live').forEach((el) => {
      el.classList.toggle('off', !ok);
      const label = el.querySelector('.live-label');
      if (label) label.textContent = ok ? 'En direct' : 'Reconnexion…';
    });
  }

  function formatRemaining(ms) {
    const sec = Math.max(0, Math.ceil(ms / 1000));
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (d > 0) return `${d} j ${h} h`;
    if (h > 0) return `${h} h ${pad2(m)} min`;
    if (m > 0) return `${m} min ${pad2(s)} s`;
    return `${s} s`;
  }

  function updateLife() {
    if (!room) return;
    if (room.expiresAt === null) {
      els.lifeText.textContent = 'Sans expiration';
      els.lifeBar.style.width = '100%';
      return;
    }
    const remains = room.expiresAt - (Date.now() + clockOffset);
    if (remains <= 0) {
      els.lifeText.textContent = 'Expiration en cours…';
      els.lifeBar.style.width = '0%';
      return;
    }
    els.lifeText.textContent = `S’efface dans ${formatRemaining(remains)}`;
    const total = (room.ttlSeconds || 86400) * 1000;
    els.lifeBar.style.width = `${Math.max(0, Math.min(100, (remains / total) * 100))}%`;
  }

  function renderTtl() {
    if (!room) return;
    const ttl = room.ttlSeconds;
    const limited = Boolean(pending) || room.hasAttachments;
    document.querySelectorAll('.chip[data-ttl]').forEach((chip) => {
      const raw = chip.dataset.ttl;
      const value = raw === 'never' ? null : Number(raw);
      const active = (value === null && ttl === null) || (value !== null && value === ttl);
      chip.classList.toggle('active', active);
      if (value === null) {
        chip.hidden = limited;
        chip.disabled = limited || ttlBusy;
      } else {
        chip.disabled = ttlBusy || (limited && value > ATTACHMENT_MAX_TTL);
      }
    });

    let note;
    let warn = false;
    if (pending) {
      note = 'Pièce jointe en attente : la durée maximale repasse à 12 h. L’option sans expiration est masquée.';
      warn = true;
    } else if (room.hasAttachments) {
      note = 'Cette conversation contient une pièce jointe : durée maximale 12 h.';
      warn = true;
    } else if (room.ttlSeconds === null) {
      note = 'Cette conversation ne s’efface pas automatiquement.';
    } else {
      note = 'Toute la conversation s’efface à l’échéance.';
    }
    els.sideNote.textContent = note;
    els.sideNote.classList.toggle('warn', warn);
    updateLife();
  }

  function updateStatic() {
    const digits = code.split('');
    Array.from(els.sideCode.children).forEach((span, i) => { span.textContent = digits[i] || ''; });
    els.mobileCode.textContent = code;
    els.chatTitle.textContent = `Code ${code}`;
    els.urlText.textContent = `${location.host}/${code}`;
    document.title = `clip — code ${code}`;
  }

  function isNearBottom() {
    return window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 180;
  }

  function scrollBottom(smooth = false) {
    requestAnimationFrame(() => {
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    });
  }

  function dayLabel(date) {
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    const same = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    if (same(date, today)) return 'Aujourd’hui';
    if (same(date, yesterday)) return 'Hier';
    const options = { day: 'numeric', month: 'long' };
    if (date.getFullYear() !== today.getFullYear()) options.year = 'numeric';
    const label = date.toLocaleDateString('fr-FR', options);
    return label.charAt(0).toUpperCase() + label.slice(1);
  }

  function appendTextWithLinks(container, text) {
    const urlRe = /(https?:\/\/[^\s<>"']+)/gi;
    let last = 0;
    let match;
    while ((match = urlRe.exec(text))) {
      if (match.index > last) container.appendChild(document.createTextNode(text.slice(last, match.index)));
      let raw = match[0];
      const trailingMatch = raw.match(/[.,;:!?)\]]+$/);
      const trailing = trailingMatch ? trailingMatch[0] : '';
      if (trailing) raw = raw.slice(0, raw.length - trailing.length);
      if (raw.length > 8) {
        const a = document.createElement('a');
        a.href = raw;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = raw;
        container.appendChild(a);
      } else {
        container.appendChild(document.createTextNode(raw));
      }
      if (trailing) container.appendChild(document.createTextNode(trailing));
      last = urlRe.lastIndex;
    }
    if (last < text.length) container.appendChild(document.createTextNode(text.slice(last)));
  }

  async function writeClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (!ok) throw new Error('copy-failed');
  }

  function actDone(btn, label) {
    if (!btn) return;
    const span = btn.querySelector('.act-label');
    if (!span) return;
    const original = btn.dataset.label || span.textContent;
    btn.dataset.label = original;
    span.textContent = label;
    btn.classList.add('done');
    clearTimeout(btn._doneTimer);
    btn._doneTimer = setTimeout(() => {
      span.textContent = original;
      btn.classList.remove('done');
    }, 1600);
  }

  async function copyText(text, btn) {
    try {
      await writeClipboard(text);
      actDone(btn, 'Copié');
    } catch {
      toast('Copie impossible sur cet appareil.');
    }
  }

  async function copyImage(url, btn) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error('fetch');
      const blob = await res.blob();
      if (!navigator.clipboard || typeof ClipboardItem === 'undefined' || !window.isSecureContext) throw new Error('unsupported');
      await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
      actDone(btn, 'Image copiée');
    } catch {
      toast('Copie d’image non prise en charge ici. Utilisez « Télécharger ».');
    }
  }

  function actButton(icon, label, onClick) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'act';
    btn.dataset.label = label;
    btn.innerHTML = ICONS[icon] + '<span class="act-label"></span>';
    btn.querySelector('.act-label').textContent = label;
    btn.addEventListener('click', onClick);
    return btn;
  }

  function downloadLink(label, url, name) {
    const a = document.createElement('a');
    a.className = 'act';
    a.href = url;
    a.download = name || 'fichier';
    a.dataset.label = label;
    a.innerHTML = ICONS.download + '<span class="act-label"></span>';
    a.querySelector('.act-label').textContent = label;
    return a;
  }

  function buildFileCard(att) {
    const wrap = document.createElement('div');
    wrap.className = 'file';
    const ico = document.createElement('div');
    ico.className = 'file-ico';
    ico.textContent = fileTypeLabel(att);
    const info = document.createElement('div');
    const name = document.createElement('div');
    name.className = 'fname';
    name.textContent = att.name || 'fichier';
    const sub = document.createElement('div');
    sub.className = 'fsub';
    sub.textContent = `${fileTypeLabel(att)} · ${formatFileSize(att.size)}`;
    info.append(name, sub);
    wrap.append(ico, info);
    return wrap;
  }

  function buildMessage(m) {
    const article = document.createElement('article');
    article.className = 'msg' + (m.deviceId === deviceId ? ' me' : '');
    article.dataset.id = m.id;

    if (m.kind === 'image' && m.attachment) {
      const link = document.createElement('a');
      link.className = 'shot-link';
      link.href = m.attachment.url;
      link.target = '_blank';
      link.rel = 'noopener';
      const img = document.createElement('img');
      img.className = 'shot';
      img.src = m.attachment.url;
      img.alt = 'Capture d’écran : ' + (m.attachment.name || 'image');
      img.loading = 'lazy';
      img.draggable = false;
      link.appendChild(img);
      article.appendChild(link);
    } else if (m.kind === 'file' && m.attachment) {
      article.appendChild(buildFileCard(m.attachment));
    }

    if (m.text) {
      const p = document.createElement('p');
      if (m.kind !== 'text') p.className = 'caption';
      appendTextWithLinks(p, m.text);
      article.appendChild(p);
    }

    if (!m.text && m.kind === 'text') return article;

    const footer = document.createElement('footer');
    footer.className = 'msg-foot';
    const time = document.createElement('time');
    time.dateTime = new Date(m.createdAt).toISOString();
    time.textContent = formatTime(m.createdAt);
    const acts = document.createElement('div');
    acts.className = 'acts';

    if (m.kind === 'text') {
      acts.appendChild(actButton('copy', 'Copier', (event) => copyText(m.text || '', event.currentTarget)));
    } else if (m.kind === 'image' && m.attachment) {
      acts.appendChild(actButton('copy', 'Copier l’image', (event) => copyImage(m.attachment.url, event.currentTarget)));
      acts.appendChild(downloadLink('Télécharger', m.attachment.downloadUrl, m.attachment.name));
    } else if (m.kind === 'file' && m.attachment) {
      acts.appendChild(downloadLink('Télécharger', m.attachment.downloadUrl, m.attachment.name));
    }

    footer.append(time, acts);
    article.appendChild(footer);
    return article;
  }

  function renderMessages(stick) {
    const el = els.messages;
    el.innerHTML = '';
    if (messages.length === 0) {
      const tpl = document.getElementById('emptyTpl');
      if (tpl) el.appendChild(tpl.content.cloneNode(true));
      return;
    }
    let lastDay = null;
    for (const m of messages) {
      const day = new Date(m.createdAt).toDateString();
      if (day !== lastDay) {
        lastDay = day;
        const sep = document.createElement('p');
        sep.className = 'date-sep';
        sep.textContent = dayLabel(new Date(m.createdAt));
        el.appendChild(sep);
      }
      el.appendChild(buildMessage(m));
    }
    if (stick) scrollBottom(false);
  }

  function applySnapshot(snap, options = {}) {
    if (!snap || !snap.room) return;
    const wasNear = isNearBottom();
    const previousCount = messages.length;
    room = snap.room;
    messages = Array.isArray(snap.messages) ? snap.messages : [];
    clockOffset = (snap.serverTime || Date.now()) - Date.now();
    updateStatic();
    renderTtl();
    const stick = Boolean(options.initial) || wasNear;
    renderMessages(stick);
    if (options.initial || (previousCount === 0 && messages.length > 0 && stick)) scrollBottom(false);
  }

  function setExpired() {
    if (expired) return;
    expired = true;
    if (eventSource) { eventSource.close(); eventSource = null; }
    setLive(false);
    els.expiredOverlay.hidden = false;
    els.sendBtn.disabled = true;
    els.input.disabled = true;
    els.attachBtn.disabled = true;
    els.captureBtn.disabled = true;
  }

  function connectEvents() {
    if (eventSource) eventSource.close();
    eventSource = new EventSource(`/api/rooms/${code}/events`);
    eventSource.addEventListener('open', () => setLive(true));
    eventSource.addEventListener('snapshot', (event) => {
      if (expired) return;
      try { applySnapshot(JSON.parse(event.data)); } catch { /* ignore malformed event */ }
    });
    eventSource.addEventListener('expired', () => setExpired());
    eventSource.onerror = () => setLive(false);
  }

  async function loadRoom() {
    try {
      const res = await fetch(`/api/rooms/${code}`, { cache: 'no-store' });
      if (!res.ok) throw new Error('load');
      applySnapshot(await res.json(), { initial: true });
      firstSnapshot = false;
      connectEvents();
    } catch {
      setLive(false);
      els.messages.innerHTML = '';
      const loading = document.createElement('div');
      loading.className = 'loading';
      loading.textContent = 'Impossible d’ouvrir la conversation. Rechargez la page.';
      els.messages.appendChild(loading);
    }
  }

  async function changeTtl(ttlSeconds, options = {}) {
    if (!room || ttlBusy || expired) return false;
    ttlBusy = true;
    renderTtl();
    try {
      const res = await fetch(`/api/rooms/${code}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttlSeconds })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'Impossible de changer la durée.');
      applySnapshot(data);
      return true;
    } catch (err) {
      if (!options.quietError) toast(err.message || 'Impossible de changer la durée.');
      return false;
    } finally {
      ttlBusy = false;
      renderTtl();
    }
  }

  function clearPending(revoke = true) {
    if (revoke && pending?.previewUrl) {
      try { URL.revokeObjectURL(pending.previewUrl); } catch { /* ignore */ }
    }
    pending = null;
  }

  function updateSendState() {
    const hasText = els.input.value.trim().length > 0;
    els.sendBtn.disabled = sending || expired || (!hasText && !pending);
    els.input.disabled = sending || expired;
    els.attachBtn.disabled = sending || expired;
    els.captureBtn.disabled = sending || expired;
  }

  function autoGrow() {
    els.input.style.height = 'auto';
    const height = Math.min(160, Math.max(40, els.input.scrollHeight));
    els.input.style.height = `${height}px`;
  }

  function renderPending() {
    if (!pending) {
      els.pending.hidden = true;
      els.input.placeholder = 'Écrivez ou collez ici…';
      updateSendState();
      if (room) renderTtl();
      return;
    }
    const file = pending.file;
    els.pending.hidden = false;
    els.input.placeholder = 'Ajouter un mot (facultatif)…';
    els.pendingName.textContent = file.name || 'fichier';
    const isImage = Boolean(file.type && file.type.startsWith('image/'));
    els.pendingMeta.textContent = `${isImage ? 'Image' : (fileExt(file.name) || 'Fichier')} · ${formatFileSize(file.size)}`;
    els.pendingIcon.innerHTML = '';
    if (pending.previewUrl) {
      const img = document.createElement('img');
      img.src = pending.previewUrl;
      img.alt = '';
      els.pendingIcon.appendChild(img);
    } else {
      els.pendingIcon.textContent = fileExt(file.name) || 'FICHIER';
    }
    updateSendState();
    if (room) renderTtl();
  }

  async function setPending(file) {
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      toast(`Fichier trop volumineux : ${formatFileSize(MAX_FILE_BYTES)} maximum.`);
      return;
    }
    clearPending(true);
    const previewUrl = file.type && file.type.startsWith('image/') ? URL.createObjectURL(file) : null;
    pending = { file, previewUrl };
    renderPending();
    if (room && (room.ttlSeconds === null || room.ttlSeconds > ATTACHMENT_MAX_TTL)) {
      const ok = await changeTtl(ATTACHMENT_MAX_TTL, { quietError: true });
      if (!ok && !expired) {
        toast('La pièce jointe impose une durée maximale de 12 h.');
      }
    }
  }

  function clipboardFileName(mime) {
    const extMap = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/bmp': 'bmp' };
    const ext = extMap[mime] || (mime.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '').slice(0, 6) || 'png';
    const d = new Date();
    const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
    return `capture-${stamp}.${ext}`;
  }

  function clipboardImageFile(blob, mime) {
    return new File([blob], clipboardFileName(mime), { type: mime || 'image/png', lastModified: Date.now() });
  }

  async function pasteFromClipboard() {
    if (expired) return;
    if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
      toast('Copiez l’image puis utilisez Ctrl + V (ou un appui long) dans le champ de texte.');
      els.input.focus();
      return;
    }
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const type = item.types.find((t) => t.startsWith('image/'));
        if (type) {
          const blob = await item.getType(type);
          await setPending(clipboardImageFile(blob, type));
          return;
        }
      }
      toast('Aucune image dans le presse-papiers.');
    } catch {
      toast('Accès au presse-papiers refusé. Utilisez Ctrl + V pour coller la capture.');
      els.input.focus();
    }
  }

  async function submitMessage() {
    if (sending || expired) return;
    const text = els.input.value.trim();
    const attachment = pending;
    if (!text && !attachment) return;

    sending = true;
    els.sendLabel.textContent = 'Envoi…';
    updateSendState();

    try {
      let res;
      if (attachment) {
        const params = new URLSearchParams({ deviceId, text });
        res = await fetch(`/api/rooms/${code}/attachments?${params.toString()}`, {
          method: 'POST',
          headers: {
            'Content-Type': attachment.file.type || 'application/octet-stream',
            'X-File-Name': encodeURIComponent(attachment.file.name || 'fichier')
          },
          body: attachment.file
        });
      } else {
        res = await fetch(`/api/rooms/${code}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId, text })
        });
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'Envoi impossible. Réessayez.');
      els.input.value = '';
      clearPending(true);
      renderPending();
      autoGrow();
      applySnapshot(data);
      scrollBottom(true);
      if (window.matchMedia('(pointer: fine)').matches) els.input.focus();
    } catch (err) {
      toast(err.message || 'Envoi impossible. Réessayez.');
    } finally {
      sending = false;
      els.sendLabel.textContent = 'Envoyer';
      updateSendState();
    }
  }

  function makeRandomCode() {
    let next = code;
    while (next === code) next = pad2(Math.floor(Math.random() * 100)) + pad2(Math.floor(Math.random() * 100));
    return next;
  }

  document.querySelectorAll('.chip[data-ttl]').forEach((chip) => {
    chip.addEventListener('click', () => {
      if (!room || ttlBusy || expired) return;
      const raw = chip.dataset.ttl;
      const value = raw === 'never' ? null : Number(raw);
      if (pending && (value === null || value > ATTACHMENT_MAX_TTL)) {
        toast('Avec une pièce jointe, la durée maximale est de 12 h.');
        return;
      }
      if (room.hasAttachments && (value === null || value > ATTACHMENT_MAX_TTL)) {
        toast('Cette conversation contient une pièce jointe : durée maximale 12 h.');
        return;
      }
      if ((value === null && room.ttlSeconds === null) || value === room.ttlSeconds) return;
      changeTtl(value);
    });
  });

  els.copyUrlBtn.addEventListener('click', async () => {
    try {
      await writeClipboard(`${location.origin}/${code}`);
      toast('Lien copié.');
    } catch {
      toast('Copie impossible sur cet appareil.');
    }
  });

  els.newCodeBtn.addEventListener('click', () => { window.location.assign('/' + makeRandomCode()); });

  els.composer.addEventListener('submit', (event) => {
    event.preventDefault();
    submitMessage();
  });

  els.input.addEventListener('input', () => {
    autoGrow();
    updateSendState();
  });

  els.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!els.sendBtn.disabled) submitMessage();
    }
  });

  els.attachBtn.addEventListener('click', () => { if (!expired) els.fileInput.click(); });
  els.fileInput.addEventListener('change', () => {
    const file = els.fileInput.files && els.fileInput.files[0];
    els.fileInput.value = '';
    if (file) setPending(file);
  });
  els.captureBtn.addEventListener('click', pasteFromClipboard);
  els.pendingRemove.addEventListener('click', () => {
    if (sending) return;
    clearPending(true);
    renderPending();
  });

  window.addEventListener('paste', (event) => {
    if (expired || sending) return;
    const items = event.clipboardData?.items ? Array.from(event.clipboardData.items) : [];
    const imageItem = items.find((item) => item.kind === 'file' && item.type && item.type.startsWith('image/'));
    if (!imageItem) return;
    const file = imageItem.getAsFile();
    if (!file) return;
    event.preventDefault();
    setPending(clipboardImageFile(file, file.type));
  });

  window.addEventListener('dragover', (event) => {
    if (event.dataTransfer?.types?.includes('Files')) event.preventDefault();
  });

  window.addEventListener('drop', (event) => {
    if (expired || sending) return;
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    event.preventDefault();
    setPending(files[0]);
  });

  window.addEventListener('beforeunload', () => {
    if (pending?.previewUrl) {
      try { URL.revokeObjectURL(pending.previewUrl); } catch { /* ignore */ }
    }
  });

  updateStatic();
  updateSendState();
  setInterval(updateLife, 1000);
  loadRoom();
})();
