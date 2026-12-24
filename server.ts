const PORT = Number(Bun.env.PORT || 3000);
const DERIV_URL = "wss://api.derivws.com/trading/v1/options/ws/public";
const ALLOWED_ORIGIN = "https://dean-felix.github.io";

type RelayData = {
  upstream: WebSocket | null;
  upstreamTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  heartbeat: ReturnType<typeof setInterval> | null;
  pending: string[];
  subscriptions: string[];
  subscriptionIds: Record<string, string>;
  reconnectAttempt: number;
  messagesIn: number;
  messagesOut: number;
};

function parseRequest(raw: string): any | null {
  try { return JSON.parse(raw); } catch { return null; }
}

function subscriptionKey(request: any): string | null {
  if (!request || typeof request !== "object") return null;
  if (request.ticks) return "ticks:" + String(request.ticks);
  if (request.ticks_history) {
    return "history:" + String(request.ticks_history) + ":" + String(request.style || "ticks") + ":" + String(request.granularity || "");
  }
  if (request.active_symbols) return "active_symbols:" + String(request.active_symbols);
  return null;
}

function removeStored(client: import("bun").ServerWebSocket<RelayData>, key: string) {
  client.data.subscriptions = client.data.subscriptions.filter(raw => subscriptionKey(parseRequest(raw)) !== key);
  for (const [id, storedKey] of Object.entries(client.data.subscriptionIds)) {
    if (storedKey === key) delete client.data.subscriptionIds[id];
  }
}

function applyControlRequest(client: import("bun").ServerWebSocket<RelayData>, request: any) {
  if (request?.forget_all != null) {
    const kind = String(request.forget_all);
    if (kind === "ticks") {
      for (const raw of [...client.data.subscriptions]) {
        const saved = parseRequest(raw);
        if (saved?.ticks || (saved?.ticks_history && saved.style !== "candles")) {
          const key = subscriptionKey(saved);
          if (key) removeStored(client, key);
        }
      }
    } else if (kind === "candles") {
      for (const raw of [...client.data.subscriptions]) {
        const saved = parseRequest(raw);
        if (saved?.ticks_history && saved.style === "candles") {
          const key = subscriptionKey(saved);
          if (key) removeStored(client, key);
        }
      }
    } else {
      client.data.subscriptions = [];
      client.data.subscriptionIds = {};
    }
  } else if (request?.forget != null) {
    const key = client.data.subscriptionIds[String(request.forget)];
    if (key) removeStored(client, key);
    delete client.data.subscriptionIds[String(request.forget)];
  }
}

function rememberSubscription(client: import("bun").ServerWebSocket<RelayData>, raw: string, request: any) {
  const persistent = request?.active_symbols || request?.subscribe === 1;
  if (!persistent) return false;
  const key = subscriptionKey(request);
  if (!key) return false;
  removeStored(client, key);
  client.data.subscriptions.push(raw);
  if (client.data.subscriptions.length > 20) client.data.subscriptions.shift();
  return true;
}

function attachUpstream(client: import("bun").ServerWebSocket<RelayData>) {
  if (client.readyState !== WebSocket.OPEN) return;
  let upstream: WebSocket;
  try {
    upstream = new WebSocket(DERIV_URL);
  } catch (error) {
    console.error("Could not create Deriv upstream socket:", String(error));
    scheduleReconnect(client);
    return;
  }
  client.data.upstream = upstream;
  console.log("Deriv upstream connecting.");
  client.data.upstreamTimer = setTimeout(() => {
    if (upstream.readyState !== WebSocket.OPEN) {
      console.error("Deriv upstream handshake timed out; readyState=" + upstream.readyState);
      try { upstream.close(); } catch {}
    }
  }, 15000);

  upstream.addEventListener("open", () => {
    if (client.data.upstreamTimer) clearTimeout(client.data.upstreamTimer);
    client.data.upstreamTimer = null;
    client.data.reconnectAttempt = 0;
    console.log("Deriv upstream connected; replaying " + client.data.pending.length + " queued requests and " + client.data.subscriptions.length + " active subscriptions.");
    for (const payload of client.data.pending.splice(0)) {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(payload);
    }
    for (const payload of client.data.subscriptions) {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(payload);
    }
    if (client.data.heartbeat) clearInterval(client.data.heartbeat);
    client.data.heartbeat = setInterval(() => {
      if (client.readyState !== WebSocket.OPEN) return;
      if (upstream.readyState === WebSocket.OPEN) {
        try { upstream.send(JSON.stringify({ ping: 1 })); }
        catch (error) { console.error("Deriv heartbeat send failed:", String(error)); }
      } else {
        scheduleReconnect(client);
      }
    }, 25000);
  });

  upstream.addEventListener("message", event => {
    if (client.readyState !== WebSocket.OPEN) return;
    client.data.messagesOut++;
    let summary = "";
    try {
      const raw = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
      const payload = JSON.parse(raw);
      const subscriptionId = payload.subscription?.id;
      const key = subscriptionKey(payload.echo_req);
      if (subscriptionId != null && key) client.data.subscriptionIds[String(subscriptionId)] = key;
      const apiError = payload.error || (Array.isArray(payload.errors) ? payload.errors[0] : null);
      summary = apiError
        ? " error=" + String(apiError.code || "") + ": " + String(apiError.message || "")
        : " msg_type=" + String(payload.msg_type || "unknown");
      if (client.data.messagesOut <= 12 || apiError) {
        console.log("Deriv upstream response #" + client.data.messagesOut + summary);
      }
    } catch {}
    if (client.data.messagesOut <= 3 || client.data.messagesOut % 100 === 0) {
      console.log("Deriv data forwarded; total=" + client.data.messagesOut + summary);
    }
    try { client.send(event.data); }
    catch (error) { console.error("Browser feed forwarding failed:", String(error)); }
  });

  upstream.addEventListener("close", event => {
    console.error("Deriv upstream closed; code=" + event.code + "; reason=" + (event.reason || "(empty)") + "; clean=" + event.wasClean);
    if (client.data.upstreamTimer) clearTimeout(client.data.upstreamTimer);
    client.data.upstreamTimer = null;
    if (client.data.heartbeat) clearInterval(client.data.heartbeat);
    client.data.heartbeat = null;
    client.data.subscriptionIds = {};
    if (client.data.upstream === upstream) client.data.upstream = null;
    scheduleReconnect(client);
  });

  upstream.addEventListener("error", event => {
    console.error("Deriv upstream socket error:", event);
    if (client.data.upstreamTimer) clearTimeout(client.data.upstreamTimer);
    client.data.upstreamTimer = null;
    try { upstream.close(); } catch {}
  });
}

function scheduleReconnect(client: import("bun").ServerWebSocket<RelayData>) {
  if (client.readyState !== WebSocket.OPEN || client.data.reconnectTimer) return;
  const delay = Math.min(30000, 1000 * Math.pow(2, Math.min(client.data.reconnectAttempt++, 5))) + Math.floor(Math.random() * 500);
  console.log("Scheduling Deriv upstream reconnect in " + delay + "ms.");
  client.data.reconnectTimer = setTimeout(() => {
    client.data.reconnectTimer = null;
    if (client.readyState === WebSocket.OPEN) attachUpstream(client);
  }, delay);
}

Bun.serve<RelayData>({
  hostname: "0.0.0.0",
  port: PORT,
  websocket: {
    open(client) {
      client.data.upstream = null;
      client.data.upstreamTimer = null;
      client.data.reconnectTimer = null;
      client.data.heartbeat = null;
      client.data.pending = [];
      client.data.subscriptions = [];
      client.data.subscriptionIds = {};
      client.data.reconnectAttempt = 0;
      client.data.messagesIn = 0;
      client.data.messagesOut = 0;
      console.log("Browser market client connected.");
      attachUpstream(client);
    },
    message(client, message) {
      const raw = typeof message === "string" ? message : new TextDecoder().decode(message as ArrayBuffer);
      client.data.messagesIn++;
      if (client.data.messagesIn <= 8 || client.data.messagesIn % 50 === 0) {
        console.log("Browser request received; count=" + client.data.messagesIn + "; payload=" + raw.slice(0, 240));
      }
      const request = parseRequest(raw);
      applyControlRequest(client, request);
      const persistent = rememberSubscription(client, raw, request);
      const upstream = client.data.upstream;
      if (upstream?.readyState === WebSocket.OPEN) {
        try { upstream.send(raw); }
        catch (error) { console.error("Deriv request forwarding failed:", String(error)); scheduleReconnect(client); }
      } else {
        if (!persistent && client.data.pending.length < 50) client.data.pending.push(raw);
        else if (!persistent) console.warn("Deriv relay queue full; dropping one queued request.");
        scheduleReconnect(client);
      }
    },
    close(client, code, reason) {
      console.log("Browser market client closed; code=" + code + "; reason=" + (reason || "(empty)") + "; requests=" + client.data.messagesIn + "; responses=" + client.data.messagesOut);
      if (client.data.upstreamTimer) clearTimeout(client.data.upstreamTimer);
      if (client.data.reconnectTimer) clearTimeout(client.data.reconnectTimer);
      if (client.data.heartbeat) clearInterval(client.data.heartbeat);
      const upstream = client.data.upstream;
      if (upstream && upstream.readyState < WebSocket.CLOSING) upstream.close();
      client.data.pending.length = 0;
      client.data.subscriptions.length = 0;
      client.data.subscriptionIds = {};
    }
  },
  fetch(request, server) {
    const url = new URL(request.url);
    const origin = request.headers.get("origin");
    if (origin && origin !== ALLOWED_ORIGIN) return new Response("Origin not allowed", { status: 403 });
    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "deriv-market-relay", upstream: DERIV_URL, websocket: true, reconnect: true, heartbeatSeconds: 25 }, {
        headers: { "cache-control": "no-store", "access-control-allow-origin": ALLOWED_ORIGIN }
      });
    }
    if (url.pathname === "/market" && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (server.upgrade(request, { data: { upstream: null, upstreamTimer: null, reconnectTimer: null, heartbeat: null, pending: [], subscriptions: [], subscriptionIds: {}, reconnectAttempt: 0, messagesIn: 0, messagesOut: 0 } })) return undefined;
      return new Response("WebSocket upgrade failed", { status: 400 });
    }
    return new Response("Not found", { status: 404 });
  }
});

console.log("Deriv market relay listening on 0.0.0.0:" + PORT);