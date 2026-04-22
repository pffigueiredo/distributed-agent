import { Hono } from "hono";
import { serve } from "@hono/node-server";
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
// "terminalX/" don't get caught accidentally. Case-insensitive in case a
// future agent uses mixed casing; leading whitespace is trimmed before test.
const REFUSED_AGENT_METHOD = /^(?:fs|terminal)\//i;

// Upper bound on request bodies for the small JSON endpoints — defensive
// against a local misbehaving client flooding memory. Real chat bodies
// land on POST /rpc which has no cap today; the cap applies only to the
// lightweight control endpoints added in this PoC.
const SMALL_BODY_BYTE_CAP = 4 * 1024;
const PART_ID_CHAR_CAP = 256;

async function readCappedJson(
  req: Request | { text(): Promise<string>; header?: (n: string) => string | undefined },
  cap: number,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  // Hono's c.req does not expose a size cap directly; read as text and cap
  // before parsing. Requests above the cap are rejected with 413.
  const text = await (req as { text(): Promise<string> }).text();
  if (text.length > cap) {
    return { ok: false, status: 413, error: "body too large" };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: "invalid json" };
  }
}

// ----- Shared per-process single-session state -----
interface SseClient {
  write: (frame: unknown) => void;
  close: () => void;
}

interface Session {
  id: string;
  turnInFlight: boolean;
  sseClients: Set<SseClient>;
  newResponse: unknown;
  history: SessionHistory;
  // Set to true when a real `sessionUpdate: "plan"` arrives from the agent
  // this turn. Suppresses bridge-side todowrite synthesis so the real frame
  // isn't clobbered by a sparser synthesized one (corr finding).
  sawRealPlanThisTurn: boolean;
}

let activeSession: Session | null = null;
let acp: AcpStdio | null = null;

function fanOut(session: Session, frame: unknown): void {
  // Record into history before fan-out so a race between append + new
  // SSE client hydration can't lose a frame.
  session.history.append(frame as Parameters<SessionHistory["append"]>[0]);
  for (const c of session.sseClients) c.write(frame);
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
      // Track real plan frames so we don't clobber them with synth.
      if (update?.sessionUpdate === "plan") {
        activeSession.sawRealPlanThisTurn = true;
      }
      // Synthesize a plan frame from a completed todowrite, unless opencode
      // already sent a real plan frame this turn.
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
        // Shouldn't happen, but don't hang the agent if it does.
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

// Host: exact-match allowlist on every request (DNS rebinding defense).
// Origin: strict on POST, lenient-on-absent for other methods so same-origin
// GET/EventSource (which omit Origin per Fetch spec) still reaches handlers.
// See docs/solutions/integration-issues/origin-header-csrf-blocks-sse-eventsource-2026-04-22.md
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
    // Clear the pending permission from history so reconnect won't replay it.
    if (activeSession) activeSession.history.resolvePermission(frame.id);
    return c.body(null, 204);
  }

  // Method-forwarding branch
  if (!frame.method) {
    return c.json({ error: "missing method" }, 400);
  }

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
    activeSession.sawRealPlanThisTurn = false;
    try {
      const result = await a.sendRequest(frame.method, frame.params);
      return c.json(result as object);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    } finally {
      if (activeSession) {
        activeSession.turnInFlight = false;
        // End-of-turn boundary: force the next message-chunk delta of any
        // kind to mint a fresh part instead of merging into the turn's
        // trailing message (corr finding: bridge-active-part-never-resets).
        activeSession.history.resetActiveParts();
      }
    }
  }

  if (frame.method === "session/new") {
    if (activeSession) {
      return c.json(activeSession.newResponse as object);
    }
    let result: unknown;
    try {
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
      `ses_${crypto.randomUUID()}`;
    activeSession = {
      id: sessionId,
      turnInFlight: false,
      sseClients: new Set(),
      newResponse: result,
      history: new SessionHistory(sessionId),
      sawRealPlanThisTurn: false,
    };
    return c.json(result as object);
  }

  if (frame.id === undefined) {
    a.sendNotification(frame.method, frame.params);
    return c.body(null, 204);
  }

  try {
    const result = await a.sendRequest(frame.method, frame.params);
    return c.json(result as object);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 502);
  }
});

// GET /sessions/:id/history — hydration snapshot. Browser calls this
// before opening SSE so the UI can render accumulated state without
// replaying every frame. See plan R10, R9, R5.
app.get("/sessions/:id/history", (c) => {
  const id = c.req.param("id");
  if (!activeSession) {
    return c.json({ error: "no active session" }, 410);
  }
  if (activeSession.id !== id) {
    return c.json({ error: "session not found" }, 404);
  }
  return c.json(activeSession.history.snapshot());
});

// POST /sessions/:id/revert — bridge-synthesized revert. Walks history
// forward from partId, emits one `x_part_removed` frame per removed part,
// and prunes history. Opencode is NOT notified; its transcript diverges.
// See plan R2 and origin-doc Row 2 for the extension rationale.
app.post("/sessions/:id/revert", async (c) => {
  const id = c.req.param("id");
  if (!activeSession) return c.json({ error: "no active session" }, 410);
  if (activeSession.id !== id) {
    return c.json({ error: "session not found" }, 404);
  }
  // Server-side guard: an in-flight turn is still writing frames into
  // history; reverting underneath it would let those frames re-populate
  // state after the client has pruned it. Browser also enforces, but a
  // probe or desynced client could bypass that.
  if (activeSession.turnInFlight) {
    return c.json({ error: "cannot revert while a turn is in flight" }, 409);
  }

  const parsed = await readCappedJson(c.req.raw, SMALL_BODY_BYTE_CAP);
  if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status as 400 | 413);
  const partId = (parsed.value as { partId?: string } | null)?.partId;
  if (typeof partId !== "string" || !partId) {
    return c.json({ error: "partId required" }, 400);
  }
  if (partId.length > PART_ID_CHAR_CAP) {
    return c.json({ error: "partId too long" }, 400);
  }

  const removed = activeSession.history.removeFromPart(partId);
  for (const rPartId of removed) {
    const frame = {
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
    for (const client of activeSession.sseClients) client.write(frame);
  }

  return c.json({ removed });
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

      try {
        controller.enqueue(
          encoder.encode(`: connected sessionId=${session.id}\n\n`),
        );
      } catch {
        closed = true;
      }

      // Re-issue outstanding permission requests to the new client, keyed by
      // their original id. The browser can reply by id via POST /rpc and the
      // agent will consume the reply as if no reconnect happened.
      for (const pr of session.history.getPendingPermissions()) {
        client.write({
          jsonrpc: "2.0",
          id: pr.id,
          method: "session/request_permission",
          params: pr.params,
        });
      }

      const heartbeat = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`: heartbeat\n\n`));
        } catch {
          closed = true;
        }
      }, 3_000);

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
