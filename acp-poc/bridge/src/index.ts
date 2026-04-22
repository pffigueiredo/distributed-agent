import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { WebSocketServer, WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnAcp, type AcpStdio } from "./acp-stdio.ts";
import { SessionHistory, type ToolCall } from "./history.ts";
import { synthesizeFromToolUpdate } from "./plan-synth.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "../..");
const webRoot = path.resolve(projectRoot, "web");
const opencodeLogPath = path.resolve(projectRoot, "opencode.log");

const PORT = Number(process.env.PORT ?? 3001);
const ALLOWED_ORIGIN = new Set([
  `http://localhost:${PORT}`,
  `http://127.0.0.1:${PORT}`,
]);
const ALLOWED_HOST = new Set([
  `localhost:${PORT}`,
  `127.0.0.1:${PORT}`,
]);

// Methods the agent may not invoke — the PoC advertises fs:false/terminal:false
// on initialize (see web/index.html). Match on prefix + slash so "fsck/" and
// "terminalX/" don't get caught accidentally.
const REFUSED_AGENT_METHOD = /^(?:fs|terminal)\//i;

// Upper bound on partId length for bridge/revert — defensive against a
// misbehaving client sending a megabyte-long id.
const PART_ID_CHAR_CAP = 256;

// JSON-RPC error codes used for bridge-internal failures. Pick from the
// server-error band (-32000 to -32099). -32602 is "invalid params" from the
// JSON-RPC 2.0 spec.
const ERR_INVALID_PARAMS = -32602;
const ERR_SERVER = -32000;
const ERR_NO_SESSION = -32010;
const ERR_TURN_IN_FLIGHT = -32011;

// ----- Shared per-process single-session state -----
interface Session {
  id: string;
  turnInFlight: boolean;
  wsClients: Set<WebSocket>;
  newResponse: unknown;
  history: SessionHistory;
  // Set to true when a real `sessionUpdate: "plan"` arrives from the agent
  // this turn. Suppresses bridge-side todowrite synthesis so the real frame
  // isn't clobbered by a sparser synthesized one.
  sawRealPlanThisTurn: boolean;
}

let activeSession: Session | null = null;
let acp: AcpStdio | null = null;

// In-flight session/new guard. Without this, two WS clients that call
// session/new concurrently both see `activeSession === null` at the entry
// check, both dispatch to opencode, and opencode allocates two sessions —
// only the last one wins in `activeSession` and the first caller's reply
// carries a stale sessionId. Stashing the in-flight Promise here lets
// concurrent callers await the same result and end up attached to the
// same session. Cleared (set back to null) in both the success and
// failure paths so a later session/new (after agent death or teardown)
// isn't blocked forever.
let sessionNewInFlight: Promise<unknown> | null = null;

function fanOut(session: Session, frame: unknown): void {
  // Record into history before fan-out so a race between append + new
  // WS client hydration can't lose a frame.
  session.history.append(frame as Parameters<SessionHistory["append"]>[0]);
  const line = JSON.stringify(frame);
  for (const ws of session.wsClients) {
    if (ws.readyState === ws.OPEN) ws.send(line);
  }
}

function acpEnsure(): AcpStdio {
  if (acp) return acp;
  const a = spawnAcp({ cwd: projectRoot, opencodeLogPath });
  acp = a;

  a.onNotification((method, params) => {
    const frame = { jsonrpc: "2.0", method, params };
    if (!activeSession) return;
    const pSessionId =
      (params as { sessionId?: string } | undefined)?.sessionId;
    if (pSessionId && pSessionId !== activeSession.id) return;

    fanOut(activeSession, frame);

    if (method === "session/update") {
      const update = (params as { update?: Record<string, unknown> } | undefined)
        ?.update;
      if (update?.sessionUpdate === "plan") {
        activeSession.sawRealPlanThisTurn = true;
      }
      if (
        update?.sessionUpdate === "tool_call_update" &&
        !activeSession.sawRealPlanThisTurn
      ) {
        const toolCallId = update.toolCallId as string | undefined;
        const snap = activeSession.history.snapshot();
        const tc = toolCallId
          ? snap.toolCalls.find((c: ToolCall) => c.toolCallId === toolCallId)
          : undefined;
        const synth = synthesizeFromToolUpdate(
          activeSession.id,
          update as unknown as Parameters<typeof synthesizeFromToolUpdate>[1],
          tc
            ? {
                toolCallId: tc.toolCallId,
                title: tc.title,
                rawInput: tc.rawInput,
              }
            : null,
        );
        if (synth) {
          const planFrame = {
            jsonrpc: "2.0",
            method: "session/update",
            params: synth,
          };
          fanOut(activeSession, planFrame);
        }
      }
    }
  });

  a.onAgentRequest((id, method, params) => {
    // Refuse unadvertised surfaces at the bridge: fs/* and terminal/* never
    // reach the browser. Reply immediately with JSON-RPC -32601.
    if (REFUSED_AGENT_METHOD.test((method ?? "").trim())) {
      process.stderr.write(
        `[bridge] refusing unadvertised agent method: ${method}\n`,
      );
      const replied = a.replyErrorToAgentRequest(
        id,
        -32601,
        "method not advertised by client",
      );
      if (!replied) {
        process.stderr.write(
          `[bridge] refuse-reply failed for id=${String(id)} method=${method}\n`,
        );
      }
      return;
    }

    const frame = { jsonrpc: "2.0", id, method, params };
    if (!activeSession) return;
    fanOut(activeSession, frame);
  });

  a.onDeath(() => {
    if (activeSession) {
      const frame = {
        jsonrpc: "2.0",
        method: "bridge/agent_died",
        params: { error: "agent_subprocess_died" },
      };
      const line = JSON.stringify(frame);
      for (const ws of activeSession.wsClients) {
        if (ws.readyState === ws.OPEN) {
          ws.send(line);
          // Close code 1001 = going away. Browser's onclose handler uses
          // this code to distinguish agent-death ("show banner, do not
          // retry") from abnormal drops ("attempt one reconnect").
          ws.close(1001, "agent_subprocess_died");
        }
      }
      activeSession = null;
    }
    acp = null;
  });

  return a;
}

// Eagerly spawn opencode so first WS message doesn't pay the cold-start tax.
acpEnsure();

// ----- Hono app (HTTP side — only the static page load and a helpful 410) -----
const app = new Hono();

// Host + Origin policy after the WS port:
//   Host must always match (DNS-rebinding defense).
//   Origin, when present, must match. It may be absent only for `GET /`
//   (the same-origin page load per the Fetch spec). Every other path
//   requires an explicit matching Origin.
//
// This collapses plan 001's POST-strict/GET-lenient-on-absent split, which
// existed solely to accommodate EventSource's Origin-less same-origin GET.
// The WS handshake (see server.on("upgrade") below) is always an HTTP GET
// that browsers send with Origin, so the EventSource carve-out is gone.
app.use("*", async (c, next) => {
  const host = c.req.header("host");
  if (!host || !ALLOWED_HOST.has(host)) {
    return c.text(`forbidden host: ${host ?? "(none)"}`, 403);
  }
  const origin = c.req.header("origin");
  if (origin && !ALLOWED_ORIGIN.has(origin)) {
    return c.text(`forbidden origin: ${origin}`, 403);
  }
  const pathname = new URL(c.req.url).pathname;
  if (pathname !== "/" && !origin) {
    return c.text("origin header required", 403);
  }
  await next();
});

app.get("/", (c) => {
  const html = readFileSync(path.resolve(webRoot, "index.html"), "utf8");
  return c.html(html);
});

// POST /rpc used to be the browser→bridge JSON-RPC surface. After the WS
// port it is retired. A 410 Gone with a specific body is more useful than
// a silent 404 if something desynchronizes (old probe, stale tab).
app.post("/rpc", (c) =>
  c.text("POST /rpc is retired; use WebSocket /ws", 410),
);

// ----- HTTP server + WebSocket upgrade -----
const server = serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" }, (info) => {
  process.stderr.write(
    `[bridge] listening on http://127.0.0.1:${info.port}\n`,
  );
});

const wss = new WebSocketServer({ noServer: true });

// Upgrade gate — same Host/Origin rules as the HTTP middleware, enforced on
// the raw upgrade request before `ws.handleUpgrade` completes. A rejection
// writes the HTTP response and destroys the socket (the canonical pattern
// from the `ws` library docs).
server.on("upgrade", (req: IncomingMessage, socket, head) => {
  const url = req.url ?? "";
  if (url !== "/ws") {
    socket.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const host = req.headers.host;
  if (!host || !ALLOWED_HOST.has(host)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const origin = req.headers.origin;
  if (!origin || !ALLOWED_ORIGIN.has(origin)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req);
  });
});

// Heartbeat: standard `ws` isAlive pattern. Each connection starts alive;
// pong frames from the peer reset the flag. The shared interval below
// pings every client and terminates any that missed the previous pong.
// Localhost PoC doesn't need this, but any proxy on the path would drop
// idle WS connections (nginx default 60s). Cheap insurance.
const WS_PING_INTERVAL_MS = 20_000;
const wsIsAlive = new WeakMap<WebSocket, boolean>();

const pingInterval = setInterval(() => {
  for (const session of activeSession ? [activeSession] : []) {
    for (const ws of session.wsClients) {
      const alive = wsIsAlive.get(ws) !== false;
      if (!alive) {
        // Peer missed the prior pong window. Terminate so the browser's
        // onclose handler fires and its reconnect path re-establishes.
        ws.terminate();
        continue;
      }
      wsIsAlive.set(ws, false);
      ws.ping();
    }
  }
}, WS_PING_INTERVAL_MS);
// Allow Node to exit if this is the only pending work (tests, CI).
pingInterval.unref?.();

wss.on("connection", (ws: WebSocket) => {
  wsIsAlive.set(ws, true);
  ws.on("pong", () => {
    wsIsAlive.set(ws, true);
  });

  // If a session already exists (e.g. second tab attached, or this is a
  // reconnect), attach immediately. Otherwise the `session/new` handler
  // below will populate wsClients.
  if (activeSession) {
    activeSession.wsClients.add(ws);
    // Re-issue outstanding permission requests to the new client, keyed by
    // their original id. The browser replies by id and the agent consumes
    // it as if no reconnect happened. Literal move of the code that used
    // to live in the SSE stream's `start` closure.
    for (const pr of activeSession.history.getPendingPermissions()) {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: pr.id,
          method: "session/request_permission",
          params: pr.params,
        }),
      );
    }
  }

  ws.on("message", (data) => {
    // ws emits Buffer for text frames by default; normalize to string.
    const text = typeof data === "string" ? data : data.toString("utf8");
    handleWsMessage(ws, text).catch((err) => {
      process.stderr.write(`[bridge] ws handler error: ${(err as Error).message}\n`);
    });
  });

  ws.on("close", () => {
    wsIsAlive.delete(ws);
    if (activeSession) activeSession.wsClients.delete(ws);
  });
});

function wsResult(ws: WebSocket, id: unknown, result: unknown): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }
}

function wsError(ws: WebSocket, id: unknown, code: number, message: string): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
  }
}

async function handleWsMessage(ws: WebSocket, text: string): Promise<void> {
  let frame: unknown;
  try {
    frame = JSON.parse(text);
  } catch {
    process.stderr.write(`[bridge] malformed ws message: ${text.slice(0, 200)}\n`);
    return;
  }
  if (!frame || typeof frame !== "object") return;

  const f = frame as {
    jsonrpc?: string;
    method?: string;
    id?: number | string;
    params?: unknown;
    result?: unknown;
    error?: unknown;
  };

  const a = acpEnsure();

  // Agent-reply branch: { id, result | error, no method }
  if (
    f.id !== undefined &&
    (f.result !== undefined || f.error !== undefined) &&
    !f.method
  ) {
    if (!a.hasPendingAgentRequest(f.id)) {
      wsError(ws, f.id, ERR_INVALID_PARAMS, "unknown or already-settled agent-request id");
      return;
    }
    if (f.error !== undefined) {
      const e = f.error as { code?: number; message?: string };
      a.replyErrorToAgentRequest(
        f.id,
        typeof e?.code === "number" ? e.code : ERR_SERVER,
        String(e?.message ?? "client error"),
      );
    } else {
      a.replyToAgentRequest(f.id, f.result);
    }
    if (activeSession) activeSession.history.resolvePermission(f.id);
    return;
  }

  // Method-bearing frames.
  if (!f.method) {
    if (f.id !== undefined) wsError(ws, f.id, ERR_INVALID_PARAMS, "missing method");
    return;
  }

  // Notification (method, no id) — forward to agent, no reply.
  if (f.id === undefined) {
    a.sendNotification(f.method, f.params);
    return;
  }

  // Bridge-proprietary methods.
  if (f.method === "bridge/get_history") {
    if (!activeSession) {
      wsError(ws, f.id, ERR_NO_SESSION, "no active session");
      return;
    }
    const p = f.params as { sessionId?: string } | undefined;
    if (p?.sessionId && p.sessionId !== activeSession.id) {
      wsError(ws, f.id, ERR_INVALID_PARAMS, "sessionId does not match active session");
      return;
    }
    wsResult(ws, f.id, activeSession.history.snapshot());
    return;
  }

  if (f.method === "bridge/revert") {
    if (!activeSession) {
      wsError(ws, f.id, ERR_NO_SESSION, "no active session");
      return;
    }
    if (activeSession.turnInFlight) {
      wsError(ws, f.id, ERR_TURN_IN_FLIGHT, "cannot revert while a turn is in flight");
      return;
    }
    const p = f.params as { sessionId?: string; partId?: string } | undefined;
    if (p?.sessionId && p.sessionId !== activeSession.id) {
      wsError(ws, f.id, ERR_INVALID_PARAMS, "sessionId does not match active session");
      return;
    }
    const partId = p?.partId;
    if (typeof partId !== "string" || !partId) {
      wsError(ws, f.id, ERR_INVALID_PARAMS, "partId required");
      return;
    }
    if (partId.length > PART_ID_CHAR_CAP) {
      wsError(ws, f.id, ERR_INVALID_PARAMS, "partId too long");
      return;
    }
    const removed = activeSession.history.removeFromPart(partId);
    for (const rPartId of removed) {
      const removedFrame = {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSession.id,
          update: {
            sessionUpdate: "x_part_removed",
            partId: rPartId,
          },
        },
      };
      // Broadcast to every attached client (not just the caller) — revert
      // affects shared session state.
      const line = JSON.stringify(removedFrame);
      for (const c of activeSession.wsClients) {
        if (c.readyState === c.OPEN) c.send(line);
      }
    }
    wsResult(ws, f.id, { removed });
    return;
  }

  // session/prompt — turn-in-flight-guarded request.
  if (f.method === "session/prompt") {
    if (!activeSession) {
      wsError(ws, f.id, ERR_NO_SESSION, "no active session");
      return;
    }
    const params = f.params as { sessionId?: string } | undefined;
    if (params?.sessionId && params.sessionId !== activeSession.id) {
      wsError(ws, f.id, ERR_INVALID_PARAMS, "sessionId does not match active session");
      return;
    }
    if (activeSession.turnInFlight) {
      wsError(ws, f.id, ERR_TURN_IN_FLIGHT, "a turn is already in flight");
      return;
    }
    activeSession.turnInFlight = true;
    activeSession.sawRealPlanThisTurn = false;
    try {
      const result = await a.sendRequest(f.method, f.params);
      wsResult(ws, f.id, result);
    } catch (err) {
      wsError(ws, f.id, ERR_SERVER, (err as Error).message);
    } finally {
      if (activeSession) {
        activeSession.turnInFlight = false;
        // End-of-turn boundary: force the next message-chunk delta to mint
        // a fresh part instead of merging into the turn's trailing message.
        activeSession.history.resetActiveParts();
      }
    }
    return;
  }

  // session/new — idempotent; attaches this WS to the session so it
  // receives fan-out frames for the rest of the session. Concurrent
  // callers share the same in-flight sendRequest via `sessionNewInFlight`.
  if (f.method === "session/new") {
    if (activeSession) {
      activeSession.wsClients.add(ws);
      wsResult(ws, f.id, activeSession.newResponse);
      return;
    }
    // If a session/new is already in flight from another caller, await it
    // and then fall through to the idempotent return. The first caller's
    // success path will have populated `activeSession` by the time this
    // Promise resolves; if it failed, we dispatch our own attempt.
    if (sessionNewInFlight) {
      try {
        await sessionNewInFlight;
      } catch {
        // First caller's attempt failed — fall through and try again ourselves.
      }
      if (activeSession) {
        (activeSession as Session).wsClients.add(ws);
        wsResult(ws, f.id, (activeSession as Session).newResponse);
        return;
      }
    }
    const params =
      (f.params && typeof f.params === "object"
        ? f.params
        : {}) as Record<string, unknown>;
    if (!("cwd" in params)) params.cwd = projectRoot;
    if (!("mcpServers" in params)) params.mcpServers = [];
    const pending = a.sendRequest("session/new", params);
    sessionNewInFlight = pending;
    let result: unknown;
    try {
      result = await pending;
    } catch (err) {
      if (sessionNewInFlight === pending) sessionNewInFlight = null;
      wsError(ws, f.id, ERR_SERVER, (err as Error).message);
      return;
    }
    if (sessionNewInFlight === pending) sessionNewInFlight = null;
    // Another concurrent caller may have won the race while we awaited.
    // If they did, prefer their session and return idempotently.
    if (activeSession) {
      (activeSession as Session).wsClients.add(ws);
      wsResult(ws, f.id, (activeSession as Session).newResponse);
      return;
    }
    const sessionId =
      (result as { sessionId?: string })?.sessionId ??
      `ses_${crypto.randomUUID()}`;
    activeSession = {
      id: sessionId,
      turnInFlight: false,
      wsClients: new Set([ws]),
      newResponse: result,
      history: new SessionHistory(sessionId),
      sawRealPlanThisTurn: false,
    };
    wsResult(ws, f.id, result);
    return;
  }

  // Everything else: forward as a request to the agent.
  try {
    const result = await a.sendRequest(f.method, f.params);
    wsResult(ws, f.id, result);
  } catch (err) {
    wsError(ws, f.id, ERR_SERVER, (err as Error).message);
  }
}
