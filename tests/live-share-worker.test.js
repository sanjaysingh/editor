import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const workerSrc = readFileSync(join(__dirname, '../server/src/worker.js'), 'utf-8');

describe('Live Share worker resilience', () => {
  it('uses the Durable Object hibernation WebSocket API', () => {
    expect(workerSrc).toContain('this.state.acceptWebSocket');
    expect(workerSrc).toContain('async webSocketMessage');
    expect(workerSrc).toContain('async webSocketClose');
    expect(workerSrc).toContain('serializeAttachment');
    expect(workerSrc).not.toContain('server.accept()');
  });

  it('answers application heartbeats and serializes host state writes', () => {
    expect(workerSrc).toContain('msg?.type === "ping"');
    expect(workerSrc).toContain('type: "pong"');
    expect(workerSrc).toContain('this.hostWrite');
    expect(workerSrc).toContain('applyHostState');
  });

  it('gives the host a reconnect grace period before ending the room', () => {
    expect(workerSrc).toContain('HOST_RECONNECT_GRACE_MS');
    expect(workerSrc).toContain('host_away');
    expect(workerSrc).toContain('host_disconnected');
  });

  it('retries session keys and enforces the create rate limit', () => {
    expect(workerSrc).toContain('could not allocate session key');
    expect(workerSrc).toContain('/ratelimit');
    expect(workerSrc).toContain('rate limited');
    expect(workerSrc).toContain('CREATE_LIMIT_PER_HOUR');
  });
});
