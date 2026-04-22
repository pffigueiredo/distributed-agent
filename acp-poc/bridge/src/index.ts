import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { WebSocketServer, WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createActor } from "xstate";
import { spawnAcp, type AcpStdio } from "./acp-stdio.ts";
import { type ToolCall } from "./history.ts";
import { synthesizeFromToolUpdate } from "./plan-synth.ts";
import { sessionMachine } from "./machines/session-machine.ts";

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
//
// Session lifecycle, turn-in-flight guard, plan-synth gating, and the
// in-flight `session/new` concurrency interlock all live in the session
// machine. See acp-poc/bridge/src/machines/session-machine.ts.
const sessionActor = createActor(sessionMachine).start();
let acp: AcpStdio | null = null;

// Helpers that read the current machine snapshot. The actor API is
// reactive — we subscribe for state-transition events where we need them,
// and use these reads for one-shot guards in request handlers.
function isActive(): boolean {
  return sessionActor.getSnapshot().matches("active");
}

function fanOut(frame: unknown): void {
  const snap = sessionActor.getSnapshot();
  if (!snap.matches("active") || !snap.context.history) return;
  // Record into history before fan-out so a race between append + new
  // WS client hydration can't lose a frame.
  snap.context.history.append(
    frame as Parameters<NonNullable<typeof snap.context.history>["append"]>[0],
  );
  const line = JSON.stringify(frame);
  for (const ws of snap.context.wsClients) {
    if (ws.readyState === ws.OPEN) ws.send(line);
  }
}

// Wait until the machine transitions into a state the predicate accepts
// (or we've already arrived). Used by concurrent `session/new` callers
// that missed the initial `SESSION_NEW_REQUESTED` and need to piggyback
// on the first caller's eventual `SESSION_NEW_SETTLED` / `SESSION_NEW_FAILED`.
function waitForSessionState(
  predicate: (snap: ReturnType<typeof sessionActor.getSnapshot>) => boolean,
): Promise<ReturnType<typeof sessionActor.getSnapshot>> {
  return new Promise((resolve) => {
    const snap = sessionActor.getSnapshot();
    if (predicate(snap)) {
      resolve(snap);
      return;
    }
    const sub = sessionActor.subscribe((next) => {
      if (predicate(next)) {
        sub.unsubscribe();
        resolve(next);
      }
    });
  });
}

function acpEnsure(): AcpStdio {
  if (acp) return acp;
  const a = spawnAcp({ cwd: projectRoot, opencodeLogPath });
  acp = a;

  a.onNotification((method, params) => {
    const snap = sessionActor.getSnapshot();
    if (!snap.matches("active") || !snap.context.history) return;
    const pSessionId =
      (params as { sessionId?: string } | undefined)?.sessionId;
    if (pSessionId && pSessionId !== snap.context.sessionId) return;

    const frame = { jsonrpc: "2.0", method, params };
    fanOut(frame);

    if (method === "session/update") {
      const update = (params as { update?: Record<string, unknown> } | undefined)
        ?.update;
      if (update?.sessionUpdate === "plan") {
        // Flip planSynthFSM → realPlanSeen so the branch below drops any
        // subsequent synthesis this turn. Gated on `turnFSM.inFlight` so a
        // late plan frame arriving after `PROMPT_SETTLED` doesn't latch
        // `realPlanSeen` into the next turn and wrongly suppress synthesis.
        if (
          sessionActor
            .getSnapshot()
            .matches({ active: { turnFSM: "inFlight" } })
        ) {
          sessionActor.send({ type: "REAL_PLAN_FRAME" });
        }
      }
      const planSeen = sessionActor
        .getSnapshot()
        .matches({ active: { planSynthFSM: "realPlanSeen" } });
      if (update?.sessionUpdate === "tool_call_update" && !planSeen) {
        const toolCallId = update.toolCallId as string | undefined;
        const historySnap = snap.context.history.snapshot();
        const tc = toolCallId
          ? historySnap.toolCalls.find(
              (c: ToolCall) => c.toolCallId === toolCallId,
            )
          : undefined;
        const synth = synthesizeFromToolUpdate(
          snap.context.sessionId!,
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
          fanOut(planFrame);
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

    if (!isActive()) return;
    const frame = { jsonrpc: "2.0", id, method, params };
    fanOut(frame);
  });

  a.onDeath(() => {
    const snap = sessionActor.getSnapshot();
    if (snap.matches("active")) {
      const frame = {
        jsonrpc: "2.0",
        method: "bridge/agent_died",
        params: { error: "agent_subprocess_died" },
      };
      const line = JSON.stringify(frame);
      for (const ws of snap.context.wsClients) {
        if (ws.readyState === ws.OPEN) {
          ws.send(line);
          // Close code 1001 = going away. Browser's onclose handler uses
          // this code to distinguish agent-death ("show banner, do not
          // retry") from abnormal drops ("attempt one reconnect").
          ws.close(1001, "agent_subprocess_died");
        }
      }
      sessionActor.send({ type: "AGENT_DIED" });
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
  const snap = sessionActor.getSnapshot();
  if (!snap.matches("active")) return;
  for (const ws of snap.context.wsClients) {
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
}, WS_PING_INTERVAL_MS);
// Allow Node to exit if this is the only pending work (tests, CI).
pingInterval.unref?.();

wss.on("connection", (ws: WebSocket) => {
  wsIsAlive.set(ws, true);
  ws.on("pong", () => {
    wsIsAlive.set(ws, true);
  });

  // Attach this socket to the session machine. The machine keeps a set of
  // WS clients in its context, which `fanOut` iterates. Works in any state
  // (a client may open before session/new returns); fan-out is gated on
  // `matches("active")` separately.
  sessionActor.send({ type: "WS_CLIENT_ATTACHED", ws });

  // Re-issue outstanding permission requests to the new client, keyed by
  // their original id. The browser replies by id and the agent consumes
  // it as if no reconnect happened.
  const snap = sessionActor.getSnapshot();
  if (snap.matches("active") && snap.context.history) {
    for (const pr of snap.context.history.getPendingPermissions()) {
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
    sessionActor.send({ type: "WS_CLIENT_DETACHED", ws });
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
    const replySnap = sessionActor.getSnapshot();
    if (replySnap.matches("active") && replySnap.context.history) {
      replySnap.context.history.resolvePermission(f.id);
    }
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
    const snap = sessionActor.getSnapshot();
    if (!snap.matches("active") || !snap.context.history) {
      wsError(ws, f.id, ERR_NO_SESSION, "no active session");
      return;
    }
    const p = f.params as { sessionId?: string } | undefined;
    if (p?.sessionId && p.sessionId !== snap.context.sessionId) {
      wsError(ws, f.id, ERR_INVALID_PARAMS, "sessionId does not match active session");
      return;
    }
    // `turnInFlight` is sourced from the session machine (not SessionHistory,
    // which is pure reducer state) so a browser reconnecting mid-turn can
    // reconstruct Send/Cancel enablement and its own turn machine state.
    wsResult(ws, f.id, {
      ...snap.context.history.snapshot(),
      turnInFlight: snap.matches({ active: { turnFSM: "inFlight" } }),
    });
    return;
  }

  if (f.method === "bridge/revert") {
    const snap = sessionActor.getSnapshot();
    if (!snap.matches("active") || !snap.context.history) {
      wsError(ws, f.id, ERR_NO_SESSION, "no active session");
      return;
    }
    if (snap.matches({ active: { turnFSM: "inFlight" } })) {
      wsError(ws, f.id, ERR_TURN_IN_FLIGHT, "cannot revert while a turn is in flight");
      return;
    }
    const p = f.params as { sessionId?: string; partId?: string } | undefined;
    if (p?.sessionId && p.sessionId !== snap.context.sessionId) {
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
    const removed = snap.context.history.removeFromPart(partId);
    for (const rPartId of removed) {
      const removedFrame = {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: snap.context.sessionId,
          update: {
            sessionUpdate: "x_part_removed",
            partId: rPartId,
          },
        },
      };
      // Broadcast to every attached client (not just the caller) — revert
      // affects shared session state.
      const line = JSON.stringify(removedFrame);
      for (const c of snap.context.wsClients) {
        if (c.readyState === c.OPEN) c.send(line);
      }
    }
    wsResult(ws, f.id, { removed });
    return;
  }

  // session/prompt — turn-in-flight-guarded request. The machine's
  // `turnFSM` enforces mutual exclusion; we gate both on matches() and
  // inside the finally block so a failure still releases the turn.
  if (f.method === "session/prompt") {
    const preSnap = sessionActor.getSnapshot();
    if (!preSnap.matches("active")) {
      wsError(ws, f.id, ERR_NO_SESSION, "no active session");
      return;
    }
    const params = f.params as { sessionId?: string } | undefined;
    if (params?.sessionId && params.sessionId !== preSnap.context.sessionId) {
      wsError(ws, f.id, ERR_INVALID_PARAMS, "sessionId does not match active session");
      return;
    }
    if (preSnap.matches({ active: { turnFSM: "inFlight" } })) {
      wsError(ws, f.id, ERR_TURN_IN_FLIGHT, "a turn is already in flight");
      return;
    }
    sessionActor.send({ type: "PROMPT_STARTED" });
    try {
      const result = await a.sendRequest(f.method, f.params);
      wsResult(ws, f.id, result);
    } catch (err) {
      wsError(ws, f.id, ERR_SERVER, (err as Error).message);
    } finally {
      // The machine resets `planSynthFSM` to `awaitingSignal` on this
      // event, so the next turn starts fresh. If AGENT_DIED raced ahead,
      // the send is a no-op (noSession has no PROMPT_SETTLED handler).
      sessionActor.send({ type: "PROMPT_SETTLED" });
      const postSnap = sessionActor.getSnapshot();
      if (postSnap.matches("active") && postSnap.context.history) {
        // End-of-turn boundary: force the next message-chunk delta to mint
        // a fresh part instead of merging into the turn's trailing message.
        postSnap.context.history.resetActiveParts();
        // Broadcast turn settlement so every attached browser can drop its
        // turnActor back to idle. The `session/prompt` reply above only
        // goes to the initiating WS; a browser that reconnected mid-turn
        // would otherwise have no way to learn the turn is done.
        fanOut({
          jsonrpc: "2.0",
          method: "bridge/turn_settled",
          params: { sessionId: postSnap.context.sessionId },
        });
      }
    }
    return;
  }

  // session/new — idempotent; attaches this WS to the session so it
  // receives fan-out frames for the rest of the session. Concurrent
  // callers all observe the same sessionActor state transitions.
  if (f.method === "session/new") {
    await ensureSessionNew(ws, f.id, a, f.params);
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

// Idempotent `session/new` handler. Replaces the old
// `sessionNewInFlight: Promise | null` guard: concurrent callers subscribe
// to the session machine's transition out of `creatingSession` instead.
//
// Concurrency model. Two callers B and C can both be waiting on
// `waitForSessionState` when caller A fails. Both wake up with the same
// `noSession` snapshot in a single microtask flush. Without re-reading
// the machine between them, both would fall through to dispatch, and
// although the machine dedupes the second `SESSION_NEW_REQUESTED` event,
// both callers still run `a.sendRequest("session/new", ...)` against the
// agent — producing two sessions, one orphaned. The loop below re-reads
// the snapshot on every iteration so the second caller sees the first
// caller's `creatingSession` transition and waits instead of dispatching.
async function ensureSessionNew(
  ws: WebSocket,
  id: number | string,
  a: AcpStdio,
  rawParams: unknown,
): Promise<void> {
  // Poll + wait loop. Terminates when we either observe `active` (reply
  // from cached newResponse) or observe `noSession` and win the race to
  // dispatch.
  while (true) {
    const snap = sessionActor.getSnapshot();
    if (snap.matches("active")) {
      wsResult(ws, id, snap.context.newResponse);
      return;
    }
    if (snap.matches("creatingSession")) {
      // Another caller is mid-dispatch. Wait for resolution, then loop.
      await waitForSessionState((s) => !s.matches("creatingSession"));
      continue;
    }
    // `noSession` — this caller dispatches. Break out and proceed.
    break;
  }

  // Dispatch.
  const params =
    (rawParams && typeof rawParams === "object" ? rawParams : {}) as Record<
      string,
      unknown
    >;
  if (!("cwd" in params)) params.cwd = projectRoot;
  if (!("mcpServers" in params)) params.mcpServers = [];

  sessionActor.send({ type: "SESSION_NEW_REQUESTED" });
  let result: unknown;
  try {
    result = await a.sendRequest("session/new", params);
  } catch (err) {
    sessionActor.send({
      type: "SESSION_NEW_FAILED",
      error: (err as Error).message,
    });
    wsError(ws, id, ERR_SERVER, (err as Error).message);
    return;
  }

  // Defensive recheck: if another caller raced us into `active` between
  // the `await` starting and here, respect the winner's newResponse. In
  // practice the stdio layer serializes `session/new`, so this is only a
  // safety net mirroring the pre-refactor `activeSession`-re-check.
  const post = sessionActor.getSnapshot();
  if (post.matches("active")) {
    wsResult(ws, id, post.context.newResponse);
    return;
  }

  const sessionId =
    (result as { sessionId?: string })?.sessionId ??
    `ses_${crypto.randomUUID()}`;
  sessionActor.send({
    type: "SESSION_NEW_SETTLED",
    sessionId,
    newResponse: result,
  });
  wsResult(ws, id, result);
}
