const HOST_RECONNECT_GRACE_MS = 20 * 1000;
const MAX_STATE_CHARS = 128 * 1024;

export class RoomDurableObject {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.room = {
      content: "",
      version: 0,
      hostToken: null,
      hostConnected: false,
      active: false,
      createdByIp: null,
      expiresAt: 0
    };
    this.hostGraceUntil = 0;
    this.hostWrite = Promise.resolve();
    this.state.blockConcurrencyWhile(async () => {
      const stored = await this.state.storage.get("room");
      if (stored) {
        this.room = stored;
      }
      this.hostGraceUntil = Number(await this.state.storage.get("hostGraceUntil") || 0);
    });
  }

  socketsByRole(role) {
    return this.state.getWebSockets(role);
  }

  hostSocket() {
    return this.socketsByRole("host")[0] || null;
  }

  viewerSockets() {
    return this.socketsByRole("viewer");
  }

  async persistRoom() {
    await this.state.storage.put("room", this.room);
  }

  async persistGrace() {
    await this.state.storage.put("hostGraceUntil", this.hostGraceUntil);
  }

  nextAlarmTime() {
    const times = [];
    if (this.room.active && this.room.expiresAt) times.push(this.room.expiresAt);
    if (this.room.active && this.hostGraceUntil) times.push(this.hostGraceUntil);
    if (!times.length) return 0;
    return Math.min(...times);
  }

  async armAlarm() {
    const when = this.nextAlarmTime();
    if (when) await this.state.storage.setAlarm(when);
  }

  broadcast(payload, role) {
    const message = typeof payload === "string" ? payload : JSON.stringify(payload);
    const sockets = role ? this.socketsByRole(role) : this.state.getWebSockets();
    for (const ws of sockets) {
      try { ws.send(message); } catch {}
    }
  }

  async endRoom(reason) {
    this.room.active = false;
    this.room.hostConnected = false;
    this.room.expiresAt = Date.now();
    this.hostGraceUntil = 0;
    await this.persistRoom();
    await this.persistGrace();
    const ended = JSON.stringify({ type: "ended", reason: reason || "ended" });
    for (const ws of this.state.getWebSockets()) {
      try { ws.send(ended); } catch {}
      try { ws.close(1000, reason || "ended"); } catch {}
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const method = request.method;

    if (url.pathname.endsWith("/init") && method === "POST") {
      return this.handleInit(request);
    }
    if (url.pathname.endsWith("/snapshot")) {
      return this.handleSnapshot(request);
    }
    if (url.pathname.endsWith("/stop") && method === "POST") {
      return this.handleStop(request);
    }
    if (url.pathname.endsWith("/ratelimit") && method === "POST") {
      return this.handleRateLimit(request);
    }
    if (url.pathname.endsWith("/ws")) {
      return this.handleWebSocket(request);
    }

    return new Response("Not found", { status: 404 });
  }

  async handleRateLimit(request) {
    const { limit } = await safeJson(request);
    const max = Number(limit || 20);
    const current = Number(await this.state.storage.get("createCount") || 0);
    if (current >= max) {
      return json({ ok: false, error: "rate limited" }, 429);
    }
    await this.state.storage.put("createCount", current + 1);
    return json({ ok: true, count: current + 1 });
  }

  async handleInit(request) {
    const { key, hostToken, ip } = await safeJson(request);
    if (!validateKeyFormat(key) || !hostToken) {
      return json({ error: "bad init" }, 400, corsHeaders(this.env, request));
    }
    if (this.room.active) {
      return json({ error: "already active" }, 409, corsHeaders(this.env, request));
    }
    const ttl = Number(this.env.ROOM_TTL_SECONDS || 3600);
    this.room = {
      content: "",
      version: 0,
      hostToken,
      hostConnected: false,
      active: true,
      createdByIp: ip || null,
      expiresAt: Date.now() + ttl * 1000
    };
    this.hostGraceUntil = 0;
    await this.persistRoom();
    await this.persistGrace();
    await this.armAlarm();
    return json({ ok: true }, 200, corsHeaders(this.env, request));
  }

  async handleSnapshot(request) {
    const body = {
      active: this.room.active,
      content: this.room.content,
      version: this.room.version,
      hostConnected: Boolean(this.hostSocket())
    };
    return json(body, 200, corsHeaders(this.env, request));
  }

  async handleStop(request) {
    const { hostToken } = await safeJson(request);
    if (!hostToken || hostToken !== this.room.hostToken) {
      return json({ error: "unauthorized" }, 401, corsHeaders(this.env, request));
    }
    await this.endRoom("stopped");
    return json({ ok: true }, 200, corsHeaders(this.env, request));
  }

  async handleWebSocket(request) {
    const url = new URL(request.url);
    const role = url.searchParams.get("role");
    const token = url.searchParams.get("token");

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }

    const origin = request.headers.get("Origin") || request.headers.get("Sec-WebSocket-Origin");
    if (!isAllowedOrigin(this.env, origin)) {
      return new Response("forbidden origin", { status: 403 });
    }

    const [client, server] = Object.values(new WebSocketPair());

    if (role === "host") {
      if (!token || token !== this.room.hostToken) {
        this.state.acceptWebSocket(server);
        server.serializeAttachment({ role: "rejected" });
        server.send(JSON.stringify({ type: "error", reason: "unauthorized" }));
        server.close(1008, "unauthorized");
        return new Response(null, { status: 101, webSocket: client });
      }
      if (!this.room.active) {
        this.state.acceptWebSocket(server);
        server.serializeAttachment({ role: "rejected" });
        server.send(JSON.stringify({ type: "error", reason: "inactive" }));
        server.close(1008, "inactive");
        return new Response(null, { status: 101, webSocket: client });
      }
      const previous = this.hostSocket();
      if (previous) {
        try { previous.close(1000, "replaced"); } catch {}
      }
      this.state.acceptWebSocket(server, ["host"]);
      server.serializeAttachment({ role: "host" });
      this.room.hostConnected = true;
      this.hostGraceUntil = 0;
      await this.persistRoom();
      await this.persistGrace();
      await this.armAlarm();
      this.broadcast({ type: "host_back" }, "viewer");
      return new Response(null, { status: 101, webSocket: client });
    }

    if (!this.room.active) {
      this.state.acceptWebSocket(server);
      server.serializeAttachment({ role: "rejected" });
      server.send(JSON.stringify({ type: "ended", reason: "inactive" }));
      server.close(1000, "inactive");
      return new Response(null, { status: 101, webSocket: client });
    }

    const maxViewers = Number(this.env.MAX_VIEWERS || 50);
    if (this.viewerSockets().length >= maxViewers) {
      this.state.acceptWebSocket(server);
      server.serializeAttachment({ role: "rejected" });
      server.send(JSON.stringify({ type: "error", reason: "room_full" }));
      server.close(1008, "room full");
      return new Response(null, { status: 101, webSocket: client });
    }

    this.state.acceptWebSocket(server, ["viewer"]);
    server.serializeAttachment({ role: "viewer" });
    try {
      server.send(JSON.stringify({
        type: "state",
        content: this.room.content,
        encrypted: true,
        version: this.room.version
      }));
      if (!this.hostSocket()) {
        server.send(JSON.stringify({ type: "host_away" }));
      }
    } catch {}

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    let msg;
    try {
      msg = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
    } catch {
      return;
    }

    if (msg?.type === "ping") {
      try { ws.send(JSON.stringify({ type: "pong" })); } catch {}
      return;
    }

    const attachment = ws.deserializeAttachment() || {};
    if (attachment.role !== "host") return;
    if (msg.type !== "state" || !msg.encrypted) return;
    if (!this.room.active) return;

    const content = String(msg.content ?? "");
    if (!content || content.length > MAX_STATE_CHARS) return;

    this.hostWrite = this.hostWrite.then(() => this.applyHostState(content)).catch(() => {});
    await this.hostWrite;
  }

  async applyHostState(content) {
    if (!this.room.active) return;
    this.room.content = content;
    this.room.version = (this.room.version || 0) + 1;
    const outbound = JSON.stringify({
      type: "state",
      content: this.room.content,
      encrypted: true,
      version: this.room.version
    });
    this.broadcast(outbound, "viewer");
    await this.persistRoom();
  }

  async webSocketClose(ws, code, reason, wasClean) {
    const attachment = ws.deserializeAttachment() || {};
    if (attachment.role === "host") {
      const current = this.hostSocket();
      if (current && current !== ws) {
        this.replyClose(ws, code, reason, wasClean);
        return;
      }
      this.room.hostConnected = false;
      if (this.room.active) {
        this.hostGraceUntil = Date.now() + HOST_RECONNECT_GRACE_MS;
        await this.persistRoom();
        await this.persistGrace();
        await this.armAlarm();
        this.broadcast({ type: "host_away" }, "viewer");
      } else {
        await this.persistRoom();
      }
    }
    this.replyClose(ws, code, reason, wasClean);
  }

  async webSocketError(ws) {
    try { ws.close(1011, "error"); } catch {}
  }

  replyClose(ws, code, reason, wasClean) {
    if (wasClean) return;
    try {
      if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
        ws.close(code, reason);
      } else {
        ws.close();
      }
    } catch {}
  }

  async alarm() {
    const now = Date.now();
    if (this.room.active && this.hostGraceUntil && now >= this.hostGraceUntil && !this.hostSocket()) {
      await this.endRoom("host_disconnected");
      return;
    }
    if (this.room.active && now >= (this.room.expiresAt || 0)) {
      await this.endRoom("expired");
      return;
    }
    if (this.room.active) {
      await this.armAlarm();
    }
  }
}

function corsHeaders(env, request) {
  const origin = request.headers.get("Origin");
  const headers = {
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,X-Requested-With,CF-Access-Jwt-Assertion",
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = isAllowedOrigin(env, origin) ? origin : "null";
  } else {
    headers["Access-Control-Allow-Origin"] = "*";
  }
  return headers;
}

function isAllowedOrigin(env, origin) {
  if (!origin) return false;
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  if (allowed.length === 0) return true;
  return allowed.includes(origin);
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
}

async function safeJson(request) {
  try { return await request.json(); } catch { return {}; }
}

function validateKeyFormat(key) {
  return /^[A-HJ-NP-Z]{3}-[2-9]{3}$/.test(key);
}

function generateReadableKey() {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const digits = "23456789";
  const pick = (chars, n) => {
    const bytes = new Uint8Array(n);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => chars[b % chars.length]).join("");
  };
  return `${pick(letters, 3)}-${pick(digits, 3)}`;
}

function generateHostToken() {
  const array = new Uint8Array(32);
  crypto.getRandomValues(array);
  return btoa(String.fromCharCode(...array)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env, request) });
    }

    const origin = request.headers.get("Origin");
    if (origin && !isAllowedOrigin(env, origin)) {
      return new Response("forbidden origin", { status: 403 });
    }

    if (url.pathname === "/api/share/start" && request.method === "POST") {
      return createSession(request, env, ctx);
    }
    if (url.pathname === "/api/share/stop" && request.method === "POST") {
      return stopSession(request, env, ctx);
    }
    if (url.pathname.startsWith("/api/share/snapshot/")) {
      const key = url.pathname.split("/").pop();
      if (!validateKeyFormat(key)) return json({ error: "invalid key" }, 400, corsHeaders(env, request));
      const id = env.ROOMS.idFromName(key);
      const stub = env.ROOMS.get(id);
      return stub.fetch(new Request(new URL(`/snapshot`, request.url), { headers: request.headers }));
    }
    if (url.pathname.startsWith("/ws/")) {
      const key = url.pathname.split("/")[2];
      if (!validateKeyFormat(key)) return new Response("invalid key", { status: 400 });
      const id = env.ROOMS.idFromName(key);
      const stub = env.ROOMS.get(id);
      const wsUrl = new URL(`/ws${url.search}`, request.url);
      return stub.fetch(new Request(wsUrl, request));
    }

    return new Response("Not found", { status: 404 });
  }
};

async function createSession(request, env, ctx) {
  if (request.headers.get("content-type")?.includes("application/json") !== true) {
    return json({ error: "invalid content-type" }, 415, corsHeaders(env, request));
  }
  if (request.headers.get("X-Requested-With") !== "editor") {
    return json({ error: "forbidden" }, 403, corsHeaders(env, request));
  }

  const secret = env.TURNSTILE_SECRET_KEY || "";
  if (secret) {
    const { turnstileToken } = await safeJson(request);
    if (!turnstileToken) return json({ error: "turnstile required" }, 400, corsHeaders(env, request));
    const form = new FormData();
    form.append("secret", secret);
    form.append("response", turnstileToken);
    const tsRes = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const tsJson = await tsRes.json().catch(() => ({}));
    if (!tsJson.success) {
      return json({ error: "turnstile failed" }, 403, corsHeaders(env, request));
    }
  }

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const hour = new Date().toISOString().slice(0, 13);
  const limit = Number(env.CREATE_LIMIT_PER_HOUR || 20);
  const limitId = env.ROOMS.idFromName(`ratelimit:${ip}:${hour}`);
  const limitStub = env.ROOMS.get(limitId);
  const limitRes = await limitStub.fetch(new Request(new URL("/ratelimit", request.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ limit })
  }));
  if (limitRes.status === 429) {
    return json({ error: "rate limited" }, 429, corsHeaders(env, request));
  }

  const hostToken = generateHostToken();
  for (let attempt = 0; attempt < 5; attempt++) {
    const key = generateReadableKey();
    const id = env.ROOMS.idFromName(key);
    const stub = env.ROOMS.get(id);
    const initReq = new Request(new URL("/init", request.url), {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify({ key, hostToken, ip })
    });
    const initRes = await stub.fetch(initReq);
    if (initRes.status === 409) continue;
    if (!initRes.ok) {
      return json({ error: "failed to init" }, 500, corsHeaders(env, request));
    }
    const reqOrigin = request.headers.get("Origin") || new URL(request.url).origin;
    const viewerUrl = `${reqOrigin}/?share=${key}`;
    const ttlSeconds = Number(env.ROOM_TTL_SECONDS || 3600);
    return json({ key, hostToken, viewerUrl, ttlSeconds }, 200, corsHeaders(env, request));
  }

  return json({ error: "could not allocate session key" }, 503, corsHeaders(env, request));
}

async function stopSession(request, env, ctx) {
  const { key, hostToken } = await safeJson(request);
  if (!validateKeyFormat(key)) return json({ error: "invalid key" }, 400, corsHeaders(env, request));
  const id = env.ROOMS.idFromName(key);
  const stub = env.ROOMS.get(id);
  return stub.fetch(new Request(new URL("/stop", request.url), { method: "POST", headers: request.headers, body: JSON.stringify({ hostToken }) }));
}
