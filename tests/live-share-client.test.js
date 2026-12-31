import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import {
  MAX_SHARE_BYTES,
  HEARTBEAT_INTERVAL_MS,
  IDLE_STOP_MS,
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
} from './load-live-share-utils.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const liveShareSrc = readFileSync(join(__dirname, '../client/live-share.js'), 'utf-8');

function mockEditor({ value = '', language = 'plaintext' } = {}) {
  let current = value;
  let lang = language;
  let scroll = 0;
  return {
    getValue: () => current,
    setValue: (next) => { current = next; },
    getScrollTop: () => scroll,
    setScrollTop: (pos) => { scroll = pos; },
    getModel: () => ({ getLanguageId: () => lang }),
    _setLanguage(next) { lang = next; }
  };
}

describe('buildShareLink', () => {
  it('builds a short join URL with s and the encryption key in the hash', () => {
    expect(buildShareLink('https://editor.sanjaysingh.net/', 'ABC-234', '123-456'))
      .toBe('https://editor.sanjaysingh.net/?s=ABC-234#k=123-456');
    expect(buildShareLink('https://example.test/app/index.html', 'XYZ-789', '000-111'))
      .toBe('https://example.test/app/?s=XYZ-789#k=000-111');
    expect(buildShareLink('http://localhost:8080/index.html?foo=1', 'ABC-234'))
      .toBe('http://localhost:8080/?s=ABC-234');
  });

  it('does not put the encryption key in the query string', () => {
    const link = buildShareLink('https://editor.sanjaysingh.net/', 'ABC-234', '123-456');
    expect(link).toContain('?s=ABC-234');
    expect(link).toContain('#k=123-456');
    expect(link).not.toContain('share=');
    expect(link).not.toMatch(/[?&]k=/);
    expect(link).not.toContain('e=1');
  });
});

describe('parseShareJoin', () => {
  it('reads the short s parameter and hash encryption key', () => {
    expect(parseShareJoin('https://editor.sanjaysingh.net/?s=ABC-234#k=123-456'))
      .toEqual({ key: 'ABC-234', encryptionKey: '123-456' });
  });

  it('still accepts legacy share links', () => {
    expect(parseShareJoin('https://editor.sanjaysingh.net/?share=ABC-234'))
      .toEqual({ key: 'ABC-234', encryptionKey: '' });
  });
});

describe('canonicalizeShareLocation', () => {
  it('rewrites legacy share and e params to s and keeps the hash', () => {
    expect(canonicalizeShareLocation('https://editor.sanjaysingh.net/?share=ABC-234&e=1#k=123-456'))
      .toBe('/?s=ABC-234#k=123-456');
  });

  it('returns null when the location is already canonical', () => {
    expect(canonicalizeShareLocation('https://editor.sanjaysingh.net/?s=ABC-234#k=123-456')).toBeNull();
  });
});

describe('stripLegacyShareQuery', () => {
  it('removes e=1 and rewrites the share key to s', () => {
    expect(stripLegacyShareQuery('https://editor.sanjaysingh.net/?share=ABC-234&e=1'))
      .toBe('/?s=ABC-234');
  });

  it('returns null when there is no legacy share or e param', () => {
    expect(stripLegacyShareQuery('https://editor.sanjaysingh.net/?s=ABC-234')).toBeNull();
  });
});

describe('applySharedEditorState', () => {
  it('applies content, language, and refreshes preview', () => {
    const ed = mockEditor();
    const setLanguage = vi.fn((language) => ed._setLanguage(language));
    const refreshPreview = vi.fn();

    const ok = applySharedEditorState(ed, '# Hello', 'markdown', { setLanguage, refreshPreview });

    expect(ok).toBe(true);
    expect(ed.getValue()).toBe('# Hello');
    expect(ed.getModel().getLanguageId()).toBe('markdown');
    expect(setLanguage).toHaveBeenCalledWith('markdown');
    expect(refreshPreview).toHaveBeenCalledTimes(1);
  });

  it('refreshes preview even when only language changes', () => {
    const ed = mockEditor({ value: '<h1>Hi</h1>', language: 'plaintext' });
    const setLanguage = vi.fn((language) => ed._setLanguage(language));
    const refreshPreview = vi.fn();

    applySharedEditorState(ed, '<h1>Hi</h1>', 'html', { setLanguage, refreshPreview });

    expect(ed.getValue()).toBe('<h1>Hi</h1>');
    expect(setLanguage).toHaveBeenCalledWith('html');
    expect(refreshPreview).toHaveBeenCalledTimes(1);
  });

  it('skips language hook when already matching but still refreshes preview', () => {
    const ed = mockEditor({ value: '# Hi', language: 'markdown' });
    const setLanguage = vi.fn();
    const refreshPreview = vi.fn();

    applySharedEditorState(ed, '# Hello', 'markdown', { setLanguage, refreshPreview });

    expect(ed.getValue()).toBe('# Hello');
    expect(setLanguage).not.toHaveBeenCalled();
    expect(refreshPreview).toHaveBeenCalledTimes(1);
  });

  it('returns false when the editor is missing', () => {
    const refreshPreview = vi.fn();
    expect(applySharedEditorState(null, '# Hi', 'markdown', { refreshPreview })).toBe(false);
    expect(refreshPreview).not.toHaveBeenCalled();
  });
});

describe('live-share.js integration', () => {
  it('uses LiveShareUtils for share links and no longer hardcodes e=1', () => {
    expect(liveShareSrc).toContain('typeof LiveShareUtils');
    expect(liveShareSrc).toContain('buildShareLink');
    expect(liveShareSrc).not.toMatch(/&e=1/);
  });

  it('auto-joins when the link includes both keys and renders a QR code', () => {
    expect(liveShareSrc).toContain('parseShareJoin');
    expect(liveShareSrc).toContain('fromLink: true');
    expect(liveShareSrc).toContain('renderShareQr');
    expect(liveShareSrc).toContain('qrFactory(0, \'M\')');
  });

  it('applies shared state through LiveShareUtils and refreshes preview', () => {
    expect(liveShareSrc).toContain('applySharedEditorState');
    expect(liveShareSrc).toContain('PreviewSupport.preview');
    expect(liveShareSrc).toContain('refreshPreview');
  });

  it('joins active sessions even when the snapshot has no content yet', () => {
    expect(liveShareSrc).toContain('canJoinSnapshot');
    expect(liveShareSrc).toContain('connectViewer(formatted)');
    expect(liveShareSrc).not.toMatch(/if \(ok\) connectViewer/);
  });

  it('reconnects, heartbeats, and stops after long idle', () => {
    expect(liveShareSrc).toContain('scheduleReconnect');
    expect(liveShareSrc).toContain("type: 'ping'");
    expect(liveShareSrc).toContain('startIdleWatch');
    expect(liveShareSrc).toContain('15 minutes of inactivity');
    expect(liveShareSrc).toContain('waitForEditor');
    expect(liveShareSrc).toContain('64 KB');
  });
});

describe('Live Share resilience helpers', () => {
  it('caps shared content at 64 KB', () => {
    expect(MAX_SHARE_BYTES).toBe(64 * 1024);
    expect(isContentTooLarge('x'.repeat(64 * 1024))).toBe(false);
    expect(isContentTooLarge('x'.repeat(64 * 1024 + 1))).toBe(true);
    expect(utf8ByteLength('é')).toBe(2);
  });

  it('allows joining an active room before the first payload arrives', () => {
    expect(canJoinSnapshot({ active: true, content: '' })).toBe(true);
    expect(canJoinSnapshot({ active: false, content: 'abc' })).toBe(false);
  });

  it('drops stale remote versions and keeps newer ones', () => {
    expect(shouldApplyRemoteVersion(3, 4)).toBe(true);
    expect(shouldApplyRemoteVersion(3, 3)).toBe(false);
    expect(shouldApplyRemoteVersion(3, 2)).toBe(false);
    expect(shouldApplyRemoteVersion(0, 1)).toBe(true);
  });

  it('uses a modest heartbeat and a 15 minute idle stop', () => {
    expect(HEARTBEAT_INTERVAL_MS).toBe(30000);
    expect(IDLE_STOP_MS).toBe(15 * 60 * 1000);
    expect(shouldStopForIdle(0, IDLE_STOP_MS)).toBe(true);
    expect(shouldStopForIdle(1000, 1000 + IDLE_STOP_MS - 1)).toBe(false);
  });

  it('backs off reconnect attempts with a cap', () => {
    expect(nextReconnectDelay(0, () => 0)).toBe(1000);
    expect(nextReconnectDelay(10, () => 0)).toBe(15000);
  });

  it('treats only OPEN sockets as sendable', () => {
    expect(isSocketOpen({ readyState: 1 })).toBe(true);
    expect(isSocketOpen({ readyState: 0 })).toBe(false);
    expect(isSocketOpen(null)).toBe(false);
  });
});
