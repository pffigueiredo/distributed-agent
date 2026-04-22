// Headless probe driver: drives the bridge like the browser would,
// captures timings for the Viability Decision Sketch axes.
//
// Modes (argv[2]):
//   happy        — run one clean prompt end-to-end
//   cancel       — send a prompt, cancel mid-turn, report time to last update
//   kill         — send a prompt, kill opencode mid-turn, report time to death frame
//   adversarial  — exercise the error paths (fabricated id, concurrent prompt, duplicate session)
//   all          — happy + cancel + kill + adversarial (in that order, separate runs)
//
// After the WS port there is only one transport: the probe opens one
// WebSocket, uses an id-keyed pending-promise map to correlate replies,
// and pushes notifications onto a subscriber callback.
import { WebSocket } from "ws";

const PORT = Number(process.env.PORT ?? 3001);
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const HOST_HDR = `127.0.0.1:${PORT}`;

const PROMPT =
  "list the files in the current directory and summarize what this project looks like";

interface RpcOk<T = unknown> { kind: "ok"; value: T }
interface RpcErr { kind: "err"; code: number; message: string }
type RpcResult<T> = RpcOk<T> | RpcErr;

type NotifyHandler = (frame: Record<string, unknown>, t: number) => void | Promise<void>;

interface ProbeClient {
  rpc<T>(body: unknown): Promise<RpcResult<T>>;
  send(body: unknown): void; // notification — fire-and-forget, no id
  onNotify(handler: NotifyHandler): void;
  close(): Promise<void>;
}

// Match the browser's handshake shape (same Host + Origin headers) so the
// probe exercises the same auth path a real browser would — see
// docs/solutions/best-practices/headless-probe-vs-browser-parity-2026-04-22.md.
async function openProbeWs(): Promise<ProbeClient> {
  const ws = new WebSocket(WS_URL, {
    headers: { Host: HOST_HDR, Origin: ORIGIN },
  });
  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      ws.off("error", onErr);
      resolve();
    };
    const onErr = (err: Error) => {
      ws.off("open", onOpen);
      reject(err);
    };
    ws.once("open", onOpen);
    ws.once("error", onErr);
  });

  const pending = new Map<
    string | number,
    { resolve: (r: RpcResult<unknown>) => void }
  >();
  const notifyHandlers: NotifyHandler[] = [];
  let idCounter = 1000;

  ws.on("message", (data) => {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(data.toString("utf8"));
    } catch {
      return;
    }
    const hasMethod = typeof frame.method === "string";
    const hasId = frame.id !== undefined;
    const hasReply =
      frame.result !== undefined || frame.error !== undefined;

    if (hasId && hasReply && !hasMethod) {
      const entry = pending.get(frame.id as string | number);
      if (entry) {
        pending.delete(frame.id as string | number);
        if (frame.error) {
          const e = frame.error as { code?: number; message?: string };
          entry.resolve({
            kind: "err",
            code: typeof e?.code === "number" ? e.code : -32000,
            message: String(e?.message ?? "error"),
          });
        } else {
          entry.resolve({ kind: "ok", value: frame.result });
        }
      }
      return;
    }
    const t = Date.now();
    for (const h of notifyHandlers) void h(frame, t);
  });

  return {
    rpc<T>(body: unknown) {
      const b = body as Record<string, unknown>;
      const id = b.id ?? ++idCounter;
      b.id = id;
      return new Promise<RpcResult<T>>((resolve) => {
        pending.set(id as string | number, {
          resolve: resolve as (r: RpcResult<unknown>) => void,
        });
        ws.send(JSON.stringify(b));
      });
    },
    send(body: unknown) {
      ws.send(JSON.stringify(body));
    },
    onNotify(handler: NotifyHandler) {
      notifyHandlers.push(handler);
    },
    close() {
      return new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close(1000, "probe-done");
      });
    },
  };
}

function unwrap<T>(r: RpcResult<T>, ctx: string): T {
  if (r.kind === "ok") return r.value;
  throw new Error(`${ctx} failed: code=${r.code} ${r.message}`);
}

async function initAndNew(c: ProbeClient): Promise<string> {
  unwrap(
    await c.rpc({
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      },
    }),
    "initialize",
  );
  const sess = unwrap<{ sessionId: string }>(
    await c.rpc({
      jsonrpc: "2.0",
      method: "session/new",
      params: {},
    }),
    "session/new",
  );
  return sess.sessionId;
}

async function replyPermission(
  c: ProbeClient,
  id: number | string,
): Promise<void> {
  // Agent replies are `{id, result}` frames — no method. The bridge
  // recognizes them by shape.
  c.send({
    jsonrpc: "2.0",
    id,
    result: { outcome: { outcome: "selected", optionId: "allow_once" } },
  });
}

async function modeHappy(): Promise<void> {
  console.log("\n=== HAPPY PATH ===");
  const c = await openProbeWs();

  let lastUpdateAt = 0;
  let chunkCount = 0;
  let toolCallCount = 0;
  let permissionCount = 0;
  const permissionTimings: number[] = [];

  c.onNotify(async (frame, t) => {
    if (frame.method === "session/update") {
      lastUpdateAt = t;
      const kind = (frame.params as { update?: { sessionUpdate?: string } })
        ?.update?.sessionUpdate;
      if (kind === "agent_message_chunk") chunkCount++;
      else if (kind === "tool_call") toolCallCount++;
    } else if (
      frame.method === "session/request_permission" &&
      frame.id !== undefined
    ) {
      permissionCount++;
      const permAt = Date.now();
      await replyPermission(c, frame.id as number | string);
      permissionTimings.push(Date.now() - permAt);
    }
  });

  const sessionId = await initAndNew(c);
  console.log(`sessionId=${sessionId}`);

  const t0 = Date.now();
  const res = unwrap<{ stopReason?: string }>(
    await c.rpc({
      jsonrpc: "2.0",
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: PROMPT }] },
    }),
    "session/prompt",
  );
  const turnMs = Date.now() - t0;

  await c.close();
  console.log(
    `happy: stopReason=${res.stopReason} turnMs=${turnMs} chunks=${chunkCount} toolCalls=${toolCallCount} permissions=${permissionCount} permReplyMs=${permissionTimings.join(",")} lastUpdateAt=${lastUpdateAt}`,
  );
}

async function modeCancel(): Promise<void> {
  console.log("\n=== CANCEL PROBE ===");
  const c = await openProbeWs();

  let lastUpdateAt = 0;
  c.onNotify((frame, t) => {
    if (frame.method === "session/update") lastUpdateAt = t;
  });

  const sessionId = await initAndNew(c);

  const promptPromise = c.rpc<{ stopReason?: string }>({
    jsonrpc: "2.0",
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: PROMPT }] },
  });

  for (let i = 0; i < 50; i++) {
    if (lastUpdateAt > 0) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (lastUpdateAt === 0) {
    console.log("cancel: no updates before timeout — skipping");
    await c.close();
    return;
  }

  const cancelSentAt = Date.now();
  c.send({
    jsonrpc: "2.0",
    method: "session/cancel",
    params: { sessionId },
  });

  const final = await promptPromise;
  const lastFinalAt = Date.now();
  const cancelToPromptReturn = lastFinalAt - cancelSentAt;

  await c.close();
  const stopReason =
    final.kind === "ok"
      ? (final.value as { stopReason?: string })?.stopReason
      : `err:${final.code}`;
  console.log(
    `cancel: stopReason=${stopReason} cancelSent→promptReturned=${cancelToPromptReturn}ms cancelSent→lastUpdate=${lastUpdateAt - cancelSentAt}ms`,
  );
}

async function modeKill(): Promise<void> {
  console.log("\n=== KILL PROBE ===");
  const c = await openProbeWs();

  let deathFrameAt = 0;
  let firstUpdateAt = 0;
  c.onNotify((frame, t) => {
    if (frame.method === "bridge/agent_died") {
      if (deathFrameAt === 0) deathFrameAt = t;
    } else if (frame.method === "session/update" && firstUpdateAt === 0) {
      firstUpdateAt = t;
    }
  });

  const sessionId = await initAndNew(c);

  const promptPromise = c.rpc<{ stopReason?: string }>({
    jsonrpc: "2.0",
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: PROMPT }] },
  });

  for (let i = 0; i < 50; i++) {
    if (firstUpdateAt > 0) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (firstUpdateAt === 0) {
    console.log("kill: no updates before timeout — skipping");
    await c.close();
    return;
  }

  const { execSync } = await import("node:child_process");
  const pgrep = execSync("pgrep -f 'opencode acp'").toString().trim().split("\n");
  if (pgrep.length === 0) {
    console.log("kill: no opencode PID found");
    await c.close();
    return;
  }
  const killedAt = Date.now();
  for (const pid of pgrep) execSync(`kill -9 ${pid}`);
  console.log(`kill: sent SIGKILL to pids ${pgrep.join(",")} at ${killedAt}`);

  const final = await promptPromise;
  const finalAt = Date.now();

  if (deathFrameAt === 0) {
    for (let i = 0; i < 20; i++) {
      if (deathFrameAt > 0) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  const killToDeathFrame = deathFrameAt === 0 ? -1 : deathFrameAt - killedAt;
  const killToPromptReturn = finalAt - killedAt;
  console.log(
    `kill: killToDeathFrame=${killToDeathFrame === -1 ? "NONE (silent hang)" : killToDeathFrame + "ms"} killToPromptReturn=${killToPromptReturn}ms finalResult=${JSON.stringify(final).slice(0, 200)}`,
  );
}

async function modeAdversarial(): Promise<void> {
  console.log("\n=== ADVERSARIAL PROBE ===");
  const c = await openProbeWs();
  const sessionId = await initAndNew(c);

  // 1. Reply with a fabricated id — should error.
  const fabricated = await c.rpc({
    jsonrpc: "2.0",
    id: 99999999,
    result: { outcome: { outcome: "selected", optionId: "allow_once" } },
  });
  // Note: after the WS port there is no HTTP status for this reply. The
  // bridge returns a JSON-RPC error frame with code -32602.
  console.log(
    `adversarial.fabricated_id: ${
      fabricated.kind === "err" ? `code=${fabricated.code}` : "UNEXPECTED_OK"
    } — ${fabricated.kind === "err" ? fabricated.message : JSON.stringify(fabricated.value).slice(0, 120)}`,
  );

  // 2. Concurrent session/prompt — second should error with turn-in-flight.
  const first = c.rpc({
    jsonrpc: "2.0",
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: PROMPT }] },
  });
  await new Promise((r) => setTimeout(r, 100));
  const second = await c.rpc({
    jsonrpc: "2.0",
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: "hi" }] },
  });
  console.log(
    `adversarial.concurrent_prompt: ${
      second.kind === "err" ? `code=${second.code}` : "UNEXPECTED_OK"
    } — ${second.kind === "err" ? second.message : JSON.stringify(second.value).slice(0, 120)}`,
  );

  // 3. Second session/new — bridge's idempotency returns the cached session.
  // (That was 409 over HTTP; over WS it is a successful idempotent result
  // because handing a fresh 409 back would require a different error shape
  // and the semantic is better served by idempotency.)
  const dupSess = await c.rpc({
    jsonrpc: "2.0",
    method: "session/new",
    params: {},
  });
  console.log(
    `adversarial.second_session_new: ${
      dupSess.kind === "ok"
        ? `ok — idempotent return of same sessionId`
        : `code=${dupSess.code} ${dupSess.message}`
    }`,
  );

  // 4. Cancel the first prompt so the bridge cleans up.
  c.send({
    jsonrpc: "2.0",
    method: "session/cancel",
    params: { sessionId },
  });
  await first;
  await c.close();
}

const mode = process.argv[2] ?? "happy";
const runners: Record<string, () => Promise<void>> = {
  happy: modeHappy,
  cancel: modeCancel,
  kill: modeKill,
  adversarial: modeAdversarial,
};

const runner = runners[mode];
if (!runner) {
  console.error(`unknown mode: ${mode}. valid: ${Object.keys(runners).join(",")}`);
  process.exit(2);
}
await runner();
process.exit(0);
