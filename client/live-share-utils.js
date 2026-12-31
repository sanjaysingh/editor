/**
 * Testable Live Share helpers: share URLs, size limits, reconnect, and applying remote editor state.
 */
(function (root) {
  const MAX_SHARE_BYTES = 64 * 1024;
  const HEARTBEAT_INTERVAL_MS = 30 * 1000;
  const IDLE_STOP_MS = 15 * 60 * 1000;
  const IDLE_CHECK_INTERVAL_MS = 15 * 1000;
  const RECONNECT_BASE_MS = 1000;
  const RECONNECT_MAX_MS = 15000;
  const RECONNECT_GIVE_UP_MS = 60 * 1000;
  const EDITOR_WAIT_MS = 15000;

  function buildShareLink(href, key, encryptionKey) {
    const currentUrl = new URL(href);
    const basePath = currentUrl.pathname.replace(/\/[^\/]*$/, '/');
    let link = `${currentUrl.origin}${basePath}?s=${encodeURIComponent(key)}`;
    if (encryptionKey) {
      link += `#k=${encodeURIComponent(encryptionKey)}`;
    }
    return link;
  }

  function parseEncryptionHash(hash) {
    const raw = String(hash || '').replace(/^#/, '');
    if (!raw) return '';
    if (raw.startsWith('k=')) {
      try {
        return decodeURIComponent(raw.slice(2));
      } catch {
        return raw.slice(2);
      }
    }
    return raw;
  }

  function parseShareJoin(href) {
    const url = new URL(href);
    const key = url.searchParams.get('s') || url.searchParams.get('share') || '';
    return {
      key,
      encryptionKey: parseEncryptionHash(url.hash)
    };
  }

  function canonicalizeShareLocation(href) {
    const url = new URL(href);
    const parsed = parseShareJoin(href);
    const hadLegacyShare = url.searchParams.has('share');
    const hadLegacyFlag = url.searchParams.has('e');
    if (!hadLegacyShare && !hadLegacyFlag) return null;
    url.searchParams.delete('e');
    url.searchParams.delete('share');
    if (parsed.key) url.searchParams.set('s', parsed.key);
    const search = url.searchParams.toString();
    return `${url.pathname}${search ? `?${search}` : ''}${url.hash}`;
  }

  function stripLegacyShareQuery(href) {
    return canonicalizeShareLocation(href);
  }

  function applySharedEditorState(ed, content, language, hooks) {
    if (!ed) return false;
    const { setLanguage, refreshPreview } = hooks || {};
    if (typeof content === 'string' && ed.getValue() !== content) {
      const pos = typeof ed.getScrollTop === 'function' ? ed.getScrollTop() : 0;
      ed.setValue(content);
      if (typeof ed.setScrollTop === 'function') ed.setScrollTop(pos);
    }
    if (language) {
      const currentLang = ed.getModel?.()?.getLanguageId?.();
      if (currentLang !== language && typeof setLanguage === 'function') {
        setLanguage(language);
      }
    }
    if (typeof refreshPreview === 'function') refreshPreview();
    return true;
  }

  function utf8ByteLength(text) {
    return new TextEncoder().encode(String(text ?? '')).length;
  }

  function isContentTooLarge(text, maxBytes = MAX_SHARE_BYTES) {
    return utf8ByteLength(text) > maxBytes;
  }

  function canJoinSnapshot(snap) {
    return Boolean(snap && snap.active);
  }

  function shouldApplyRemoteVersion(currentVersion, incomingVersion) {
    const incoming = Number(incomingVersion);
    if (!Number.isFinite(incoming) || incoming <= 0) return true;
    return incoming > Number(currentVersion || 0);
  }

  function nextReconnectDelay(attempt, random = Math.random) {
    const exp = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * (2 ** Math.max(0, attempt)));
    const jitter = Math.floor(random() * 250);
    return Math.min(RECONNECT_MAX_MS, exp + jitter);
  }

  function shouldStopForIdle(lastActivityAt, now = Date.now(), idleMs = IDLE_STOP_MS) {
    return Number(now) - Number(lastActivityAt || 0) >= idleMs;
  }

  function isSocketOpen(ws) {
    return Boolean(ws && ws.readyState === 1);
  }

  const api = {
    MAX_SHARE_BYTES,
    HEARTBEAT_INTERVAL_MS,
    IDLE_STOP_MS,
    IDLE_CHECK_INTERVAL_MS,
    RECONNECT_BASE_MS,
    RECONNECT_MAX_MS,
    RECONNECT_GIVE_UP_MS,
    EDITOR_WAIT_MS,
    buildShareLink,
    parseShareJoin,
    canonicalizeShareLocation,
    stripLegacyShareQuery,
    applySharedEditorState,
    utf8ByteLength,
    isContentTooLarge,
    canJoinSnapshot,
    shouldApplyRemoteVersion,
    nextReconnectDelay,
    shouldStopForIdle,
    isSocketOpen
  };
  root.LiveShareUtils = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
