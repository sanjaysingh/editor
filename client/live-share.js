(function(){
  // Preserve original network constructors before app.js overrides
  const OriginalFetch = window.__origFetch || window.fetch?.bind(window);
  const OriginalWebSocket = window.__origWebSocket || window.WebSocket;

  const cryptoApi = typeof LiveShareCrypto !== 'undefined' ? LiveShareCrypto : null;
  if (!cryptoApi) {
    console.warn('Live share: crypto utilities failed to load');
    return;
  }
  const generateEncryptionKey = cryptoApi.generateEncryptionKey;
  const normalizeEncryptionKey = cryptoApi.normalizeEncryptionKey;
  const validateEncryptionKey = cryptoApi.validateEncryptionKey;
  const extractKeyForCrypto = cryptoApi.extractKeyForCrypto;
  const _encrypt = cryptoApi.encrypt;
  const _decrypt = cryptoApi.decrypt;
  const encrypt = (plaintext, passphrase) => _encrypt(plaintext, extractKeyForCrypto(passphrase));
  const decrypt = (cipher, passphrase) => _decrypt(cipher, extractKeyForCrypto(passphrase));

  const utils = typeof LiveShareUtils !== 'undefined' ? LiveShareUtils : null;
  const MAX_SHARE_BYTES = utils?.MAX_SHARE_BYTES || (64 * 1024);
  const HEARTBEAT_INTERVAL_MS = utils?.HEARTBEAT_INTERVAL_MS || 30000;
  const IDLE_STOP_MS = utils?.IDLE_STOP_MS || (15 * 60 * 1000);
  const IDLE_CHECK_INTERVAL_MS = utils?.IDLE_CHECK_INTERVAL_MS || 15000;
  const RECONNECT_GIVE_UP_MS = utils?.RECONNECT_GIVE_UP_MS || 60000;
  const EDITOR_WAIT_MS = utils?.EDITOR_WAIT_MS || 15000;

  // If app.js already blocked, try to recover via iframe trick (best effort)
  let safeFetch = OriginalFetch;
  let SafeWebSocket = OriginalWebSocket;
  if (!safeFetch || typeof safeFetch !== 'function') {
    try {
      const iframe = document.createElement('iframe');
      iframe.style.display = 'none';
      document.documentElement.appendChild(iframe);
      safeFetch = iframe.contentWindow.fetch.bind(iframe.contentWindow);
      SafeWebSocket = iframe.contentWindow.WebSocket;
      window.__origFetch = safeFetch;
      window.__origWebSocket = SafeWebSocket;
    } catch (e) {
      console.warn('Live share: unable to restore fetch/WebSocket');
    }
  }

  const configuredBase = window.LIVE_SHARE_BASE || document.querySelector('meta[name="live-share-base"]')?.content;
  const workerBase = (configuredBase || location.origin || '').replace(/\/?$/, '');

  async function readErrorMessage(res, fallback) {
    try {
      const data = await res.clone().json();
      if (data?.error) return String(data.error);
    } catch {}
    return fallback;
  }

  const api = {
    async start(turnstileToken) {
      const res = await safeFetch(workerBase + '/api/share/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'editor' },
        body: JSON.stringify({ turnstileToken: turnstileToken || null })
      });
      if (!res.ok) throw new Error(await readErrorMessage(res, 'Failed to start share'));
      return res.json();
    },
    async stop(key, hostToken) {
      const res = await safeFetch(workerBase + '/api/share/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'editor' },
        body: JSON.stringify({ key, hostToken })
      });
      if (!res.ok) throw new Error(await readErrorMessage(res, 'Failed to stop'));
      return res.json();
    },
    async snapshot(key) {
      const res = await safeFetch(workerBase + '/api/share/snapshot/' + encodeURIComponent(key));
      if (!res.ok) throw new Error(await readErrorMessage(res, 'Failed to fetch snapshot'));
      return res.json();
    },
    wsUrl(key, role, token) {
      const base = new URL(workerBase || location.origin);
      const proto = base.protocol === 'https:' ? 'wss:' : 'ws:';
      const host = base.host;
      const qs = new URLSearchParams({ role, ...(token ? { token } : {}) }).toString();
      return `${proto}//${host}/ws/${encodeURIComponent(key)}?${qs}`;
    }
  };

  const liveMenuBtn = document.getElementById('live-share-menu-btn');
  const liveEl = document.getElementById('live-indicator');
  const shareModal = document.getElementById('share-modal');
  const shareKeyEl = document.getElementById('share-key');
  const shareLinkEl = document.getElementById('share-link');
  const copyLinkBtn = document.getElementById('copy-link-btn');
  const closeModalBtn = document.getElementById('close-modal-btn');
  const joinModal = document.getElementById('join-modal');
  const joinKeyInput = document.getElementById('join-key-input');
  const joinConfirmBtn = document.getElementById('join-confirm-btn');
  const joinCancelBtn = document.getElementById('join-cancel-btn');
  const joinEncInput = document.getElementById('join-encryption-key-input');

  let session = emptySession();
  let version = 0;
  let appliedVersion = 0;
  let sendTimer = null;
  let liveMenuEl = null;
  let pendingState = null;
  let hostDisposables = [];
  let heartbeatTimer = null;
  let idleTimer = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let reconnectStartedAt = 0;
  let lastActivityAt = 0;
  let sendChain = Promise.resolve(false);
  let starting = false;
  let indicatorTimer = null;

  function emptySession() {
    return {
      key: null,
      hostToken: null,
      role: 'idle',
      ws: null,
      encryptionKey: null,
      intentionalClose: false,
      connection: 'idle',
      fromLink: false
    };
  }

  function normalizeKey(raw){
    const s = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (s.length >= 3) {
      const head = s.slice(0, 3).replace(/[IO]/g, '');
      const tail = s.slice(3).replace(/[^2-9]/g, '');
      const merged = (head + tail).slice(0, 6);
      if (merged.length === 6) return merged.slice(0,3) + '-' + merged.slice(3);
      if (merged.length > 3) return merged.slice(0,3) + '-' + merged.slice(3);
      return merged;
    }
    return s;
  }

  function validateKey(key){
    const formatted = normalizeKey(key);
    return /^[A-HJ-NP-Z]{3}-[2-9]{3}$/.test((formatted||'').trim());
  }

  function setLiveIndicator(text, show, tone){
    if (!liveEl) return;
    liveEl.textContent = text || '';
    liveEl.style.display = show ? 'block' : 'none';
    liveEl.dataset.tone = tone || 'live';
  }

  function flashIndicator(text, tone, ms) {
    if (indicatorTimer) clearTimeout(indicatorTimer);
    setLiveIndicator(text, true, tone || 'warn');
    indicatorTimer = setTimeout(() => {
      indicatorTimer = null;
      if (session.role === 'idle') setLiveIndicator('', false);
      else refreshRoleIndicator();
    }, ms || 2500);
  }

  function refreshRoleIndicator() {
    if (session.role === 'host') {
      const labels = {
        connecting: `Connecting host ${session.key}…`,
        live: `LIVE (Host: ${session.key})`,
        reconnecting: `Reconnecting host ${session.key}…`,
        waiting: `LIVE (Host: ${session.key})`
      };
      setLiveIndicator(labels[session.connection] || labels.live, true, session.connection === 'live' ? 'live' : 'warn');
      return;
    }
    if (session.role === 'viewer') {
      const labels = {
        connecting: `Joining ${session.key}…`,
        waiting: `Waiting for host ${session.key}…`,
        live: `LIVE (Viewing: ${session.key})`,
        reconnecting: `Reconnecting to ${session.key}…`,
        host_away: `Host disconnected, waiting…`
      };
      setLiveIndicator(labels[session.connection] || labels.live, true, session.connection === 'live' ? 'live' : 'warn');
    }
  }

  function setButtonsForRole(role){
    const hide = role === 'viewer';
    const idsToToggle = [
      'open-file-btn',
      'format-btn',
      'file-path',
      'file-input'
    ];
    idsToToggle.forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.style.display = hide ? 'none' : '';
    });

    const langSelect = document.getElementById('language-select');
    if (langSelect) {
      langSelect.style.display = '';
      langSelect.disabled = hide;
    }

    window.liveShareRole = role;
  }

  function refreshPreview(){
    const preview = (typeof PreviewSupport !== 'undefined') ? PreviewSupport.preview : null;
    if (!preview) return;
    if (typeof preview.syncLanguage === 'function') {
      preview.syncLanguage();
      return;
    }
    if (typeof preview.schedule === 'function') preview.schedule();
  }

  function setEditorLanguage(language){
    const ed = getEditor();
    const model = ed?.getModel?.();
    if (model && typeof monaco !== 'undefined' && monaco.editor?.setModelLanguage) {
      monaco.editor.setModelLanguage(model, language);
    }
    const langSelect = document.getElementById('language-select');
    if (langSelect) langSelect.value = language;
  }

  function applyEditorState(content, language){
    const ed = getEditor();
    if (!ed) {
      pendingState = { content, language };
      return false;
    }
    pendingState = null;
    if (utils?.applySharedEditorState) {
      return utils.applySharedEditorState(ed, content, language, {
        setLanguage: setEditorLanguage,
        refreshPreview
      });
    }
    if (typeof content === 'string' && ed.getValue() !== content) {
      const pos = ed.getScrollTop();
      ed.setValue(content);
      ed.setScrollTop(pos);
    }
    if (language && ed.getModel()?.getLanguageId() !== language) {
      setEditorLanguage(language);
    }
    refreshPreview();
    return true;
  }

  function bindHostEditor(ed) {
    unbindHostEditor();
    if (!ed) return;
    const markAndSend = () => {
      markActivity();
      scheduleSend();
    };
    hostDisposables = [
      ed.onDidChangeModelContent(markAndSend),
      ed.onDidChangeCursorSelection(markAndSend),
      ed.onDidChangeModelLanguage(markAndSend)
    ];
  }

  function unbindHostEditor() {
    hostDisposables.forEach((d) => {
      try { d?.dispose?.(); } catch {}
    });
    hostDisposables = [];
  }

  window.liveShareFlushPending = function(){
    if (pendingState) applyEditorState(pendingState.content, pendingState.language);
    if (session.role === 'host') {
      const ed = getEditor();
      if (ed && hostDisposables.length === 0) bindHostEditor(ed);
      if (session.connection === 'live') scheduleSend();
    }
  };

  function renderShareQr(url) {
    const host = document.getElementById('share-qr');
    if (!host) return;
    host.innerHTML = '';
    const qrFactory = typeof qrcode === 'function' ? qrcode : globalThis.qrcode;
    if (typeof qrFactory !== 'function' || !url) return;
    try {
      const qr = qrFactory(0, 'M');
      qr.addData(url);
      qr.make();
      host.innerHTML = qr.createSvgTag(4, 2);
    } catch (e) {
      console.warn('Live share QR render failed', e);
    }
  }

  function openShareModal(key, encryptionKey){
    shareKeyEl.textContent = key;
    shareLinkEl.value = utils?.buildShareLink
      ? utils.buildShareLink(location.href, key, encryptionKey)
      : `${location.origin}${location.pathname.replace(/\/[^\/]*$/, '/')}?s=${encodeURIComponent(key)}${encryptionKey ? `#k=${encodeURIComponent(encryptionKey)}` : ''}`;
    const encKeyEl = document.getElementById('share-encryption-key');
    if (encKeyEl) encKeyEl.textContent = encryptionKey || '';
    renderShareQr(shareLinkEl.value);
    shareModal.style.display = 'flex';
    document.body.style.overflow = 'hidden';
  }
  function closeShareModal(){
    shareModal.style.display = 'none';
    document.body.style.overflow = '';
    focusEditorSoon();
  }
  function openJoinModal(preset){
    joinModal.style.display = 'flex';
    document.body.style.overflow = 'hidden';
    joinKeyInput.value = preset?.key ?? '';
    const encInput = document.getElementById('join-encryption-key-input');
    if (encInput) encInput.value = preset?.encryptionKey ?? '';
    setTimeout(() => (preset?.key ? encInput : joinKeyInput)?.focus(), 0);
  }
  function closeJoinModal(){
    joinModal.style.display = 'none';
    document.body.style.overflow = '';
    focusEditorSoon();
  }

  function getEditor(){
    try { return (typeof editor !== 'undefined') ? editor : window.editor; } catch(_) { return window.editor; }
  }

  function waitForEditor(timeoutMs) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      (function tick() {
        const ed = getEditor();
        if (ed) return resolve(ed);
        if (Date.now() - started > timeoutMs) {
          reject(new Error('Editor is still loading. Try Live Share again in a moment.'));
          return;
        }
        setTimeout(tick, 50);
      })();
    });
  }

  function disableEditing(disabled){
    const ed = getEditor();
    if (!ed) return;
    ed.updateOptions({ readOnly: disabled });
  }

  function forceLayoutAndScrollTop(){
    try {
      const ed = getEditor();
      window.scrollTo(0, 1);
      setTimeout(() => window.scrollTo(0, 0), 50);
      setTimeout(() => { try { ed?.layout?.(); } catch {} }, 80);
    } catch {}
  }

  function focusEditorSoon(){
    const ed = getEditor();
    setTimeout(() => {
      try { ed?.focus?.(); } catch {}
      forceLayoutAndScrollTop();
    }, 30);
  }

  function contentTooLarge(content) {
    if (utils?.isContentTooLarge) return utils.isContentTooLarge(content, MAX_SHARE_BYTES);
    return new TextEncoder().encode(String(content ?? '')).length > MAX_SHARE_BYTES;
  }

  function socketOpen(ws) {
    if (utils?.isSocketOpen) return utils.isSocketOpen(ws);
    return Boolean(ws && ws.readyState === 1);
  }

  function markActivity() {
    lastActivityAt = Date.now();
  }

  function clearTimers() {
    if (sendTimer) { clearTimeout(sendTimer); sendTimer = null; }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (indicatorTimer) { clearTimeout(indicatorTimer); indicatorTimer = null; }
  }

  function sendJson(payload) {
    if (!socketOpen(session.ws)) return false;
    try {
      session.ws.send(JSON.stringify(payload));
      return true;
    } catch (e) {
      console.warn('Live share send failed', e);
      return false;
    }
  }

  function startHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (session.role === 'idle' || session.intentionalClose) return;
      if (session.role === 'host' && utils?.shouldStopForIdle?.(lastActivityAt, Date.now(), IDLE_STOP_MS)) return;
      sendJson({ type: 'ping' });
    }, HEARTBEAT_INTERVAL_MS);
  }

  function startIdleWatch() {
    if (idleTimer) clearInterval(idleTimer);
    idleTimer = setInterval(() => {
      if (session.role !== 'host' || session.intentionalClose) return;
      const idle = utils?.shouldStopForIdle
        ? utils.shouldStopForIdle(lastActivityAt, Date.now(), IDLE_STOP_MS)
        : (Date.now() - lastActivityAt >= IDLE_STOP_MS);
      if (!idle) return;
      stopLiveShare({ reason: 'idle' });
    }, IDLE_CHECK_INTERVAL_MS);
  }

  async function sendStatePayload(payload) {
    if (!session.encryptionKey) return false;
    if (!socketOpen(session.ws)) return false;
    try {
      const plain = JSON.stringify(payload);
      const cipher = await encrypt(plain, session.encryptionKey);
      if (!socketOpen(session.ws)) return false;
      session.ws.send(JSON.stringify({ type: 'state', content: cipher, encrypted: true, version: payload.version }));
      return true;
    } catch (e) {
      console.warn('Live share encrypt/send failed', e);
      flashIndicator('Live Share could not send the latest edits', 'error', 3500);
      return false;
    }
  }

  async function sendCurrentState() {
    const ed = getEditor();
    if (!session.ws || session.role !== 'host' || !ed) return false;
    const content = ed.getValue();
    if (contentTooLarge(content)) {
      flashIndicator('Live Share is limited to 64 KB', 'error', 4000);
      return false;
    }
    const selection = ed.getSelection();
    const language = ed.getModel().getLanguageId();
    version += 1;
    const payload = {
      type: 'state',
      content,
      selection: selection ? { start: selection.startColumn, end: selection.endColumn } : { start: 0, end: 0 },
      language,
      version
    };
    return sendStatePayload(payload);
  }

  function flushSend() {
    sendChain = sendChain.then(() => sendCurrentState(), () => sendCurrentState());
    return sendChain;
  }

  function scheduleSend(){
    if (sendTimer) return;
    sendTimer = setTimeout(() => {
      sendTimer = null;
      flushSend();
    }, 60);
  }

  window.liveShareScheduleSend = scheduleSend;

  function parseMessage(raw) {
    try {
      return JSON.parse(raw);
    } catch (e) {
      console.warn('Live share ignored a malformed message', e);
      return null;
    }
  }

  function closeSocketQuietly() {
    if (!session.ws) return;
    try { session.ws.onopen = null; session.ws.onmessage = null; session.ws.onclose = null; session.ws.onerror = null; } catch {}
    try { session.ws.close(); } catch {}
    session.ws = null;
  }

  function scheduleReconnect() {
    if (session.intentionalClose || session.role === 'idle') return;
    if (reconnectTimer) return;
    if (!reconnectStartedAt) reconnectStartedAt = Date.now();
    if (Date.now() - reconnectStartedAt > RECONNECT_GIVE_UP_MS) {
      failSession('Live Share disconnected. Start or join again.');
      return;
    }
    session.connection = 'reconnecting';
    refreshRoleIndicator();
    const delay = utils?.nextReconnectDelay
      ? utils.nextReconnectDelay(reconnectAttempt)
      : Math.min(15000, 1000 * (2 ** reconnectAttempt));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (session.intentionalClose || session.role === 'idle') return;
      if (session.role === 'host') connectHost(session.key, session.hostToken, { reconnect: true });
      else if (session.role === 'viewer') connectViewer(session.key, { reconnect: true });
    }, delay);
  }

  function onSocketOpen() {
    reconnectAttempt = 0;
    reconnectStartedAt = 0;
    startHeartbeat();
    sendJson({ type: 'ping' });
  }

  function connectHost(key, hostToken, opts){
    const reconnect = Boolean(opts?.reconnect);
    closeSocketQuietly();
    const url = api.wsUrl(key, 'host', hostToken);
    session.ws = new SafeWebSocket(url);
    session.connection = reconnect ? 'reconnecting' : 'connecting';
    refreshRoleIndicator();

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      session.ws.onopen = async () => {
        onSocketOpen();
        session.connection = 'live';
        setButtonsForRole('host');
        refreshRoleIndicator();
        const sent = await flushSend();
        if (!reconnect && !sent) {
          finish(new Error('Live Share could not publish the current editor state'));
          return;
        }
        finish();
      };
      session.ws.onmessage = (ev) => {
        const msg = parseMessage(ev.data);
        if (!msg) return;
        if (msg.type === 'pong') return;
        if (msg.type === 'error') {
          console.warn('host error', msg.reason);
          failSession(msg.reason === 'unauthorized' ? 'Live Share host authorization failed' : `Live Share error: ${msg.reason || 'unknown'}`);
        }
        if (msg.type === 'ended') {
          endSessionFromRemote(msg.reason === 'idle' ? 'Session ended' : 'Session ended');
        }
      };
      session.ws.onerror = () => {
        if (!settled && !reconnect) finish(new Error('Live Share connection failed'));
      };
      session.ws.onclose = () => {
        session.ws = null;
        if (session.intentionalClose || session.role !== 'host') return;
        if (!settled && !reconnect) {
          finish(new Error('Live Share connection closed before it became ready'));
          return;
        }
        scheduleReconnect();
      };
    });
  }

  async function applyStateMessage(msg) {
    if (!session.encryptionKey) return false;
    if (!msg?.content) {
      session.connection = session.connection === 'live' ? 'live' : 'waiting';
      refreshRoleIndicator();
      return false;
    }
    let content, language, ver;
    try {
      const decrypted = JSON.parse(await decrypt(msg.content, session.encryptionKey));
      content = decrypted.content;
      language = decrypted.language;
      ver = decrypted.version || msg.version;
    } catch (e) {
      console.warn('Decryption failed', e);
      if (session.connection !== 'live') {
        failSession('Invalid encryption key or corrupted data.');
      } else {
        flashIndicator('Could not decrypt a Live Share update', 'error', 3000);
      }
      return false;
    }
    if (utils?.shouldApplyRemoteVersion && !utils.shouldApplyRemoteVersion(appliedVersion, ver)) {
      return false;
    }
    applyEditorState(content, language);
    appliedVersion = Number(ver) || (appliedVersion + 1);
    version = appliedVersion;
    session.connection = 'live';
    refreshRoleIndicator();
    return true;
  }

  function connectViewer(key, opts){
    const reconnect = Boolean(opts?.reconnect);
    closeSocketQuietly();
    const url = api.wsUrl(key, 'viewer');
    session.ws = new SafeWebSocket(url);
    session.connection = reconnect ? 'reconnecting' : (session.connection === 'live' ? 'live' : 'connecting');
    refreshRoleIndicator();

    session.ws.onopen = () => {
      onSocketOpen();
      disableEditing(true);
      setButtonsForRole('viewer');
      if (session.connection !== 'live') {
        session.connection = 'waiting';
      }
      refreshRoleIndicator();
      forceLayoutAndScrollTop();
      focusEditorSoon();
    };
    session.ws.onmessage = async (ev) => {
      const msg = parseMessage(ev.data);
      if (!msg) return;
      if (msg.type === 'pong') return;
      if (msg.type === 'state') {
        await applyStateMessage(msg);
      }
      if (msg.type === 'host_away') {
        session.connection = 'host_away';
        refreshRoleIndicator();
      }
      if (msg.type === 'host_back') {
        session.connection = appliedVersion ? 'live' : 'waiting';
        refreshRoleIndicator();
      }
      if (msg.type === 'error') {
        failSession(msg.reason === 'room_full' ? 'This Live Share session is full' : `Live Share error: ${msg.reason || 'unknown'}`);
      }
      if (msg.type === 'ended') {
        endSessionFromRemote(msg.reason === 'expired' ? 'Session expired' : 'Session ended');
      }
    };
    session.ws.onerror = () => {
      console.warn('Live share viewer socket error');
    };
    session.ws.onclose = () => {
      session.ws = null;
      if (session.intentionalClose || session.role !== 'viewer') return;
      scheduleReconnect();
    };
  }

  function resetToIdle() {
    clearTimers();
    unbindHostEditor();
    closeSocketQuietly();
    session = emptySession();
    version = 0;
    appliedVersion = 0;
    reconnectAttempt = 0;
    reconnectStartedAt = 0;
    sendChain = Promise.resolve(false);
    setLiveIndicator('', false);
    setButtonsForRole('idle');
    disableEditing(false);
    forceLayoutAndScrollTop();
    focusEditorSoon();
  }

  function failSession(message) {
    session.intentionalClose = true;
    const key = session.key;
    const hostToken = session.hostToken;
    const role = session.role;
    const fromLink = session.fromLink;
    const encKey = session.encryptionKey;
    resetToIdle();
    if (role === 'host' && key && hostToken) {
      api.stop(key, hostToken).catch(() => {});
    }
    alert(message);
    if (fromLink && role === 'viewer') {
      openJoinModal({ key, encryptionKey: encKey });
    }
  }

  function endSessionFromRemote(label) {
    session.intentionalClose = true;
    resetToIdle();
    flashIndicator(label || 'Session ended', 'warn', 2000);
  }

  async function startLiveShare(){
    if (starting) return;
    if (session.role === 'viewer') { alert('Viewers cannot start a new live share.'); return; }
    if (session.role === 'host') { openShareModal(session.key, session.encryptionKey); return; }
    starting = true;
    setLiveIndicator('Starting Live Share…', true, 'warn');
    try {
      const ed = await waitForEditor(EDITOR_WAIT_MS);
      if (contentTooLarge(ed.getValue())) {
        throw new Error('Live Share is limited to 64 KB of editor content.');
      }
      const { key, hostToken } = await api.start();
      const encKey = generateEncryptionKey();
      session = { key, hostToken, role: 'host', ws: null, encryptionKey: encKey, intentionalClose: false, connection: 'connecting' };
      version = 0;
      appliedVersion = 0;
      markActivity();
      bindHostEditor(ed);
      setButtonsForRole('host');
      await connectHost(key, hostToken);
      startIdleWatch();
      openShareModal(key, encKey);
      forceLayoutAndScrollTop();
      focusEditorSoon();
    } catch (e) {
      const key = session.key;
      const hostToken = session.hostToken;
      session.intentionalClose = true;
      resetToIdle();
      if (key && hostToken) api.stop(key, hostToken).catch(() => {});
      alert(e.message || 'Failed to start live share');
    } finally {
      starting = false;
    }
  }

  function stopLiveShare(opts){
    if (!session.key || session.role !== 'host') return;
    const reason = opts?.reason;
    const key = session.key;
    const hostToken = session.hostToken;
    session.intentionalClose = true;
    api.stop(key, hostToken).finally(() => {
      resetToIdle();
      if (reason === 'idle') {
        flashIndicator('Live Share stopped after 15 minutes of inactivity', 'warn', 4000);
      }
    });
  }

  async function applySnapshot(snap) {
    if (!session.encryptionKey || !snap.content) return false;
    let content, language, ver;
    try {
      const decrypted = JSON.parse(await decrypt(String(snap.content), session.encryptionKey));
      content = decrypted.content;
      language = decrypted.language;
      ver = decrypted.version || snap.version;
    } catch (e) {
      const fromLink = session.fromLink;
      const key = session.key;
      const encKey = session.encryptionKey;
      session.intentionalClose = true;
      resetToIdle();
      alert('Invalid encryption key or corrupted data.');
      if (fromLink) openJoinModal({ key, encryptionKey: encKey });
      return false;
    }
    if (typeof content !== 'string') return false;
    applyEditorState(content, language);
    appliedVersion = Number(ver) || 1;
    version = appliedVersion;
    session.connection = 'live';
    return true;
  }

  function joinByKey(key, encryptionKey, opts){
    const formatted = normalizeKey(key);
    const fromLink = Boolean(opts?.fromLink);
    if (!validateKey(formatted)) { alert('Invalid key. Use format ABC234 or ABC-234'); return; }
    const encKey = normalizeEncryptionKey(encryptionKey);
    if (!validateEncryptionKey(encKey)) {
      alert('Please enter a valid encryption key in format 123-456.');
      return;
    }
    session = { key: formatted, hostToken: null, role: 'viewer', ws: null, encryptionKey: encKey, intentionalClose: false, connection: 'connecting', fromLink };
    appliedVersion = 0;
    setButtonsForRole('viewer');
    refreshRoleIndicator();
    api.snapshot(formatted).then(async (snap) => {
      const joinable = utils?.canJoinSnapshot ? utils.canJoinSnapshot(snap) : Boolean(snap?.active);
      if (!joinable) {
        session.intentionalClose = true;
        resetToIdle();
        alert('Session not active');
        if (fromLink) openJoinModal({ key: formatted, encryptionKey: encKey });
        return;
      }
      if (snap.content) {
        const ok = await applySnapshot(snap);
        if (!ok) return;
      } else {
        session.connection = 'waiting';
        refreshRoleIndicator();
      }
      connectViewer(formatted);
    }).catch((e) => {
      session.intentionalClose = true;
      resetToIdle();
      alert(e.message || 'Failed to join session');
      if (fromLink) openJoinModal({ key: formatted, encryptionKey: encKey });
    });
  }

  function openLiveMenu(){
    closeLiveMenu();
    const menu = document.createElement('div');
    menu.className = 'live-menu';
    if (session.role === 'host') {
      menu.innerHTML = `
        <button type="button" data-action="stop"><i class="fas fa-stop-circle"></i> Stop Live Share</button>
        <div class="sep"></div>
        <button type="button" data-action="show"><i class="fas fa-eye"></i> Show Live Share</button>
      `;
    } else if (session.role === 'viewer') {
      menu.innerHTML = `
        <button type="button" data-action="join"><i class="fas fa-link"></i> Join Session</button>
      `;
    } else {
      menu.innerHTML = `
        <button type="button" data-action="start"><i class="fas fa-lock"></i> Start Live Share</button>
        <button type="button" data-action="join"><i class="fas fa-link"></i> Join Session</button>
      `;
    }
    document.body.appendChild(menu);
    const rect = liveMenuBtn.getBoundingClientRect();
    menu.style.top = Math.round(rect.bottom + window.scrollY + 8) + 'px';
    menu.style.right = Math.max(8, Math.round(window.innerWidth - rect.right)) + 'px';
    liveMenuEl = menu;

    menu.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const action = btn.getAttribute('data-action');
      if (action === 'start') startLiveShare();
      if (action === 'join') openJoinModal();
      if (action === 'stop') stopLiveShare();
      if (action === 'show') { openShareModal(session.key, session.encryptionKey); }
      closeLiveMenu();
    });

    setTimeout(() => {
      function outside(e){
        if (!menu.contains(e.target) && e.target !== liveMenuBtn) {
          closeLiveMenu();
          document.removeEventListener('click', outside, true);
        }
      }
      document.addEventListener('click', outside, true);
    }, 0);
  }

  function closeLiveMenu(){
    if (liveMenuEl && liveMenuEl.parentNode) liveMenuEl.parentNode.removeChild(liveMenuEl);
    liveMenuEl = null;
  }

  function toggleLiveMenu(e){
    if (e) e.stopPropagation();
    if (liveMenuEl) closeLiveMenu(); else openLiveMenu();
  }
  if (liveMenuBtn) {
    liveMenuBtn.addEventListener('click', toggleLiveMenu);
    liveMenuBtn.addEventListener('touchend', (e) => { e.preventDefault(); toggleLiveMenu(e); }, { passive: false });
    liveMenuBtn.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') toggleLiveMenu(e); });
  }
  const legacyStartBtn = document.getElementById('start-share-btn');
  const legacyJoinBtn = document.getElementById('join-share-btn');
  const legacyStopBtn = document.getElementById('stop-share-btn');
  if (legacyStartBtn) legacyStartBtn.addEventListener('click', () => { openLiveMenu(); });
  if (legacyJoinBtn) legacyJoinBtn.addEventListener('click', () => { openLiveMenu(); });
  if (legacyStopBtn) legacyStopBtn.addEventListener('click', () => { stopLiveShare(); });
  const copyKeyBtn = document.getElementById('copy-key-btn');
  if (copyKeyBtn) copyKeyBtn.addEventListener('click', () => {
    const key = shareKeyEl.textContent;
    if (key) {
      navigator.clipboard.writeText(key).then(() => {
        copyKeyBtn.innerHTML = '<i class="fas fa-check"></i>';
        setTimeout(() => (copyKeyBtn.innerHTML = '<i class="fas fa-copy"></i>'), 1200);
      });
    }
  });

  if (copyLinkBtn) copyLinkBtn.addEventListener('click', () => {
    navigator.clipboard.writeText(shareLinkEl.value).then(() => {
      copyLinkBtn.innerHTML = '<i class="fas fa-check"></i>';
      setTimeout(() => (copyLinkBtn.innerHTML = '<i class="fas fa-copy"></i>'), 1200);
    });
  });

  const copyEncKeyBtn = document.getElementById('copy-encryption-key-btn');
  if (copyEncKeyBtn) copyEncKeyBtn.addEventListener('click', () => {
    const encKey = document.getElementById('share-encryption-key')?.textContent;
    if (encKey) {
      navigator.clipboard.writeText(encKey).then(() => {
        copyEncKeyBtn.innerHTML = '<i class="fas fa-check"></i>';
        setTimeout(() => (copyEncKeyBtn.innerHTML = '<i class="fas fa-copy"></i>'), 1200);
      });
    }
  });
  if (closeModalBtn) closeModalBtn.addEventListener('click', closeShareModal);
  if (joinCancelBtn) joinCancelBtn.addEventListener('click', closeJoinModal);
  if (joinConfirmBtn) joinConfirmBtn.addEventListener('click', () => {
    const k = joinKeyInput.value;
    const encK = joinEncInput?.value?.trim() || '';
    if (!validateEncryptionKey(encK)) {
      alert('Please enter a valid encryption key in format 123-456.');
      return;
    }
    closeJoinModal();
    joinByKey(k, encK);
  });
  const submitJoin = () => { joinConfirmBtn?.click(); };
  joinKeyInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submitJoin(); }});
  joinEncInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submitJoin(); }});
  if (joinEncInput) {
    joinEncInput.addEventListener('input', () => {
      const raw = joinEncInput.value || '';
      const digits = raw.replace(/[^0-9]/g, '').slice(0, 6);
      if (digits.length <= 3) {
        joinEncInput.value = digits;
      } else {
        joinEncInput.value = `${digits.slice(0, 3)}-${digits.slice(3)}`;
      }
    });
  }
  joinKeyInput?.addEventListener('input', () => {
    const raw = joinKeyInput.value || '';
    const up = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const head = up.slice(0,3).replace(/[IO]/g, '');
    const tail = up.slice(3,6).replace(/[^2-9]/g, '');
    const merged = (head + tail).slice(0,6);
    if (merged.length <= 3) {
      joinKeyInput.value = merged;
    } else {
      joinKeyInput.value = merged.slice(0,3) + '-' + merged.slice(3);
    }
  });

  const cleanedPath = utils?.canonicalizeShareLocation?.(location.href) || utils?.stripLegacyShareQuery?.(location.href);
  if (cleanedPath) {
    try { history.replaceState(null, '', cleanedPath); } catch {}
  }
  const parsedJoin = utils?.parseShareJoin?.(location.href) || {
    key: new URLSearchParams(location.search).get('s') || new URLSearchParams(location.search).get('share'),
    encryptionKey: ''
  };
  const normalizedInitial = normalizeKey(parsedJoin.key);
  const normalizedEnc = normalizeEncryptionKey(parsedJoin.encryptionKey);
  if (validateKey(normalizedInitial) && validateEncryptionKey(normalizedEnc)) {
    joinByKey(normalizedInitial, normalizedEnc, { fromLink: true });
  } else if (validateKey(normalizedInitial)) {
    openJoinModal({ key: normalizedInitial, encryptionKey: normalizedEnc });
  }
})();
