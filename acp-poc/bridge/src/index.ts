import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnAcp, type AcpStdio } from "./acp-stdio.ts";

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

// ----- Shared per-process single-session state -----
interface SseClient {
  write: (frame: unknown) => void;
  close: () => void;
}

interface Session {
  id: string;
  turnInFlight: boolean;
  sseClients: Set<SseClient>;
  // Cached session/new response so idempotent re-calls return identical shape.
  newResponse: unknown;
}

let activeSession: Session | null = null;
let acp: AcpStdio | null = null;

function acpEnsure(): AcpStdio {
  if (acp) return acp;
  const a = spawnAcp({ cwd: projectRoot, opencodeLogPath });
  acp = a;

  a.onNotification((method, params) => {
    // Forward all notifications to any SSE client whose sessionId matches.
    const frame = { jsonrpc: "2.0", method, params };
    if (!activeSession) return;
    // Most ACP notifications carry params.sessionId. Only forward if it
    // matches the active session (single-session PoC).
    const pSessionId =
      (params as { sessionId?: string } | undefined)?.sessionId;
    if (pSessionId && pSessionId !== activeSession.id) return;
    for (const c of activeSession.sseClients) c.write(frame);
  });

  a.onAgentRequest((id, method, params) => {
    // Forward agent-initiated RPCs to SSE clients; browser replies via POST /rpc.
    const frame = { jsonrpc: "2.0", id, method, params };
    if (!activeSession) return;
    for (const c of activeSession.sseClients) c.write(frame);
  });

  a.onDeath(() => {
    // Clear session slot so reload-after-crash is not locked out by 409.
    if (activeSession) {
      const frame = {
        jsonrpc: "2.0",
        method: "bridge/agent_died",
        params: { error: "agent_subprocess_died" },
      };
      for (const c of activeSession.sseClients) {
        c.write(frame);
        c.close();
      }
      activeSession = null;
    }
    acp = null;
  });

  return a;
}

// Eagerly spawn opencode so first POST /rpc doesn't pay the cold-start tax.
acpEnsure();

// ----- Hono app -----
const app = new Hono();

// Origin + Host middleware.
//
// Host is checked everywhere (DNS rebinding defense — exact-match allowlist).
//
// Origin rules differ by method because the browser's Fetch-spec behavior
// differs:
//   - POST /rpc: Origin is ALWAYS sent (browsers send Origin on every POST).
//     Require Origin present AND matching. Absent Origin = non-browser client
//     (curl, server-side) and is rejected to close CSRF / tool-callback vectors.
//   - GET /events (SSE) and GET /: Origin is OMITTED on same-origin GETs
//     (same-origin EventSource navigates and fetches skip Origin per spec).
//     A cross-origin attacker's request WILL carry Origin, so the right rule
//     is "if Origin is present it must match; if absent, allow" — this still
//     blocks cross-origin EventSource (Origin mismatch) without breaking the
//     legitimate same-origin case where Origin isn't sent.
app.use("*", async (c, next) => {
  const host = c.req.header("host");
  if (!host || !ALLOWED_HOST.has(host)) {
    return c.text(`forbidden host: ${host ?? "(none)"}`, 403);
  }

  const origin = c.req.header("origin");
  const method = c.req.method;

  if (method === "POST") {
    if (!origin || !ALLOWED_ORIGIN.has(origin)) {
      return c.text(`forbidden origin: ${origin ?? "(none)"}`, 403);
    }
  } else {
    // GET/HEAD/etc: allow absent Origin (same-origin), reject mismatched.
    if (origin && !ALLOWED_ORIGIN.has(origin)) {
      return c.text(`forbidden origin: ${origin}`, 403);
    }
  }
  await next();
});

app.get("/", (c) => {
  const html = readFileSync(path.resolve(webRoot, "index.html"), "utf8");
  return c.html(html);
});

// POST /rpc — two modes:
//   (1) body has `method` → forward via acp.sendRequest or sendNotification
//   (2) body has `id` + `result`/`error` → reply to agent-initiated RPC
app.post("/rpc", async (c) => {
  const a = acpEnsure();
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid json" }, 400);
  }
  if (!body || typeof body !== "object") {
    return c.json({ error: "expected JSON-RPC object" }, 400);
  }
  const frame = body as {
    method?: string;
    id?: number | string;
    params?: unknown;
    result?: unknown;
    error?: unknown;
  };

  // Agent-reply branch
  if (
    frame.id !== undefined &&
    (frame.result !== undefined || frame.error !== undefined) &&
    !frame.method
  ) {
    if (!a.hasPendingAgentRequest(frame.id)) {
      return c.json(
        { error: "unknown or already-settled agent-request id" },
        400,
      );
    }
    if (frame.error !== undefined) {
      const e = frame.error as { code?: number; message?: string };
      a.replyErrorToAgentRequest(
        frame.id,
        typeof e?.code === "number" ? e.code : -32000,
        String(e?.message ?? "client error"),
      );
    } else {
      a.replyToAgentRequest(frame.id, frame.result);
    }
    return c.body(null, 204);
  }

  // Method-forwarding branch
  if (!frame.method) {
    return c.json({ error: "missing method" }, 400);
  }

  // turnInFlight guard — one prompt per session at a time.
  if (frame.method === "session/prompt") {
    if (!activeSession) {
      return c.json({ error: "no active session" }, 400);
    }
    const params = frame.params as { sessionId?: string } | undefined;
    if (params?.sessionId && params.sessionId !== activeSession.id) {
      return c.json({ error: "sessionId does not match active session" }, 400);
    }
    if (activeSession.turnInFlight) {
      return c.json({ error: "a turn is already in flight" }, 409);
    }
    activeSession.turnInFlight = true;
    try {
      const result = await a.sendRequest(frame.method, frame.params);
      return c.json(result as object);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    } finally {
      if (activeSession) activeSession.turnInFlight = false;
    }
  }

  if (frame.method === "session/new") {
    // Idempotent: if a session already exists on this bridge, return the cached
    // session/new response. Browser reloads hit this path; re-issuing session/new
    // to opencode would create a second agent-side session the bridge then
    // couldn't route to. 409'ing instead would force a bridge restart on every
    // SSE drop — self-DoS, not security.
    if (activeSession) {
      return c.json(activeSession.newResponse as object);
    }
    let result: unknown;
    try {
      // Pass cwd if the caller didn't — opencode requires it.
      const params =
        (frame.params && typeof frame.params === "object"
          ? frame.params
          : {}) as Record<string, unknown>;
      if (!("cwd" in params)) params.cwd = projectRoot;
      if (!("mcpServers" in params)) params.mcpServers = [];
      result = await a.sendRequest("session/new", params);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    }
    const sessionId =
      (result as { sessionId?: string })?.sessionId ??
      // Defensive fallback if opencode didn't return one.
      `ses_${crypto.randomUUID()}`;
    activeSession = {
      id: sessionId,
      turnInFlight: false,
      sseClients: new Set(),
      newResponse: result,
    };
    return c.json(result as object);
  }

  // Notification case: no id → fire-and-forget.
  if (frame.id === undefined) {
    a.sendNotification(frame.method, frame.params);
    return c.body(null, 204);
  }

  // Generic passthrough request.
  try {
    const result = await a.sendRequest(frame.method, frame.params);
    return c.json(result as object);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 502);
  }
});

// GET /events?sessionId= — SSE stream for the active session.
app.get("/events", (c) => {
  const sessionId = c.req.query("sessionId");
  if (!sessionId) return c.text("sessionId required", 400);
  if (!activeSession || activeSession.id !== sessionId) {
    return c.text("sessionId does not match active session", 400);
  }

  const session = activeSession;
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const client: SseClient = {
        write: (frame) => {
          if (closed) return;
          const line = `data: ${JSON.stringify(frame)}\n\n`;
          try {
            controller.enqueue(encoder.encode(line));
          } catch {
            // stream may have been closed under us
            closed = true;
          }
        },
        close: () => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // already closed
          }
        },
      };

      session.sseClients.add(client);

      // Write an initial keepalive immediately so the browser's EventSource
      // sees bytes before its internal connect-timeout fires. Without this,
      // some browsers (and some proxies) treat a headers-only response as a
      // hung connection and trigger onerror before the first heartbeat.
      try {
        controller.enqueue(
          encoder.encode(`: connected sessionId=${session.id}\n\n`),
        );
      } catch {
        closed = true;
      }

      // SSE comment heartbeat every 3s — does not fire browser onmessage.
      // 3s is well inside every browser's idle-SSE tolerance and keeps the
      // connection visibly healthy during quiet periods (no active turn).
      const heartbeat = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`: heartbeat\n\n`));
        } catch {
          closed = true;
        }
      }, 3_000);

      // Cleanup on abort (client disconnect).
      c.req.raw.signal?.addEventListener("abort", () => {
        clearInterval(heartbeat);
        session.sseClients.delete(client);
        client.close();
      });
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    },
  });
});

serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" }, (info) => {
  process.stderr.write(
    `[bridge] listening on http://127.0.0.1:${info.port}\n`,
  );
});
