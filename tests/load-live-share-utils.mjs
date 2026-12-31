const utilsPath = new URL('../client/live-share-utils.js', import.meta.url).pathname;
await import(utilsPath);

export const {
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
} = globalThis.LiveShareUtils;
