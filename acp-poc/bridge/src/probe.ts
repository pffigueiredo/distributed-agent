// Headless probe driver: drives the bridge like the browser would,
// captures timings for the Viability Decision Sketch axes.
//
// Modes (argv[2]):
//   happy        — run one clean prompt end-to-end
//   cancel       — send a prompt, cancel mid-turn, report time to last update
//   kill         — send a prompt, kill opencode mid-turn, report time to death frame
//   adversarial  — exercise 400/409 paths
//   all          — happy + cancel + kill + adversarial (in that order, separate runs)
export {};

const PORT = Number(process.env.PORT ?? 3001);
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const HOST_HDR = `127.0.0.1:${PORT}`;

const PROMPT =
  "list the files in the current directory and summarize what this project looks like";

interface RpcOk<T = unknown> { kind: "ok"; value: T }
interface RpcErr { kind: "err"; status: number; body: unknown }
type RpcResult<T> = RpcOk<T> | RpcErr;

async function rpc<T>(body: unknown): Promise<RpcResult<T>> {
  const res = await fetch(`${BASE}/rpc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: ORIGIN,
      Host: HOST_HDR,
    },
    body: JSON.stringify(body),
  });
  if (res.status === 204) return { kind: "ok", value: null as T };
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) return { kind: "err", status: res.status, body: json };
  return { kind: "ok", value: json as T };
}

function unwrap<T>(r: RpcResult<T>, ctx: string): T {
  if (r.kind === "ok") return r.value;
  throw new Error(
    `${ctx} failed: HTTP ${r.status} ${JSON.stringify(r.body)}`,
  );
}

async function openEvents(
  sessionId: string,
  onFrame: (f: unknown, t: number) => void,
  abort: AbortController,
): Promise<() => void> {
  const res = await fetch(
    `${BASE}/events?sessionId=${encodeURIComponent(sessionId)}`,
    {
      headers: { Origin: ORIGIN, Host: HOST_HDR },
      signal: abort.signal,
    },
  );
  if (!res.ok) throw new Error(`SSE open failed: HTTP ${res.status}`);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) continue; // SSE comment
            if (!line.startsWith("data: ")) continue;
            try {
              onFrame(JSON.parse(line.slice(6)), Date.now());
            } catch {
              /* ignore malformed */
            }
          }
        }
      }
    } catch {
      // aborted or connection closed
    }
  })();
  return () => abort.abort();
}

async function initAndNew(): Promise<string> {
  unwrap(
    await rpc({
      jsonrpc: "2.0",
      id: 1,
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
    await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: {},
    }),
    "session/new",
  );
  return sess.sessionId;
}

async function replyPermission(id: number | string): Promise<void> {
  await rpc({
    jsonrpc: "2.0",
    id,
    result: { outcome: { outcome: "selected", optionId: "allow_once" } },
  });
}

async function modeHappy(): Promise<void> {
  console.log("\n=== HAPPY PATH ===");
  const sessionId = await initAndNew();
  console.log(`sessionId=${sessionId}`);

  let lastUpdateAt = 0;
  let chunkCount = 0;
  let toolCallCount = 0;
  let permissionCount = 0;
  let permissionTimings: number[] = [];
  const abort = new AbortController();

  await openEvents(sessionId, async (frame: any, t: number) => {
    if (frame.method === "session/update") {
      lastUpdateAt = t;
      const kind = frame.params?.update?.sessionUpdate;
      if (kind === "agent_message_chunk") chunkCount++;
      else if (kind === "tool_call") toolCallCount++;
    } else if (
      frame.method === "session/request_permission" &&
      frame.id !== undefined
    ) {
      permissionCount++;
      const permAt = Date.now();
      await replyPermission(frame.id);
      permissionTimings.push(Date.now() - permAt);
    }
  }, abort);

  const t0 = Date.now();
  const res = unwrap<{ stopReason?: string }>(
    await rpc({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: PROMPT }] },
    }),
    "session/prompt",
  );
  const turnMs = Date.now() - t0;

  abort.abort();
  console.log(
    `happy: stopReason=${res.stopReason} turnMs=${turnMs} chunks=${chunkCount} toolCalls=${toolCallCount} permissions=${permissionCount} permReplyMs=${permissionTimings.join(",")}`,
  );
}

async function modeCancel(): Promise<void> {
  console.log("\n=== CANCEL PROBE ===");
  const sessionId = await initAndNew();

  let lastUpdateAt = 0;
  let cancelSentAt = 0;
  const abort = new AbortController();
  await openEvents(sessionId, (frame: any, t: number) => {
    if (frame.method === "session/update") lastUpdateAt = t;
  }, abort);

  const promptPromise = rpc<{ stopReason?: string }>({
    jsonrpc: "2.0",
    id: Date.now(),
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: PROMPT }] },
  });

  // Wait until we see at least one session/update, then cancel.
  for (let i = 0; i < 50; i++) {
    if (lastUpdateAt > 0) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (lastUpdateAt === 0) {
    console.log("cancel: no updates before timeout — skipping");
    abort.abort();
    return;
  }

  cancelSentAt = Date.now();
  await rpc({
    jsonrpc: "2.0",
    method: "session/cancel",
    params: { sessionId },
  });

  const final = await promptPromise;
  const lastFinalAt = Date.now();
  const cancelToLastUpdate = lastFinalAt - cancelSentAt;

  abort.abort();
  const stopReason =
    final.kind === "ok" ? final.value?.stopReason : `err:${final.status}`;
  console.log(
    `cancel: stopReason=${stopReason} cancelSent→promptReturned=${cancelToLastUpdate}ms cancelSent→lastUpdate=${
      lastUpdateAt - cancelSentAt
    }ms`,
  );
}

async function modeKill(): Promise<void> {
  console.log("\n=== KILL PROBE ===");
  const sessionId = await initAndNew();

  let killedAt = 0;
  let deathFrameAt = 0;
  let firstUpdateAt = 0;
  const abort = new AbortController();
  await openEvents(sessionId, (frame: any, t: number) => {
    if (frame.method === "bridge/agent_died") {
      if (deathFrameAt === 0) deathFrameAt = t;
    } else if (frame.method === "session/update" && firstUpdateAt === 0) {
      firstUpdateAt = t;
    }
  }, abort);

  const promptPromise = rpc<{ stopReason?: string }>({
    jsonrpc: "2.0",
    id: Date.now(),
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: PROMPT }] },
  });

  // Wait until at least one update arrives (so we're mid-turn) then kill opencode.
  for (let i = 0; i < 50; i++) {
    if (firstUpdateAt > 0) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (firstUpdateAt === 0) {
    console.log("kill: no updates before timeout — skipping");
    abort.abort();
    return;
  }

  // Find and kill the opencode subprocess.
  const { execSync } = await import("node:child_process");
  const pgrep = execSync("pgrep -f 'opencode acp'").toString().trim().split("\n");
  if (pgrep.length === 0) {
    console.log("kill: no opencode PID found");
    abort.abort();
    return;
  }
  killedAt = Date.now();
  for (const pid of pgrep) execSync(`kill -9 ${pid}`);
  console.log(`kill: sent SIGKILL to pids ${pgrep.join(",")} at ${killedAt}`);

  const final = await promptPromise;
  const finalAt = Date.now();

  // Give the death frame a short window to arrive if it hasn't yet.
  if (deathFrameAt === 0) {
    for (let i = 0; i < 20; i++) {
      if (deathFrameAt > 0) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  abort.abort();

  const killToDeathFrame = deathFrameAt === 0 ? -1 : deathFrameAt - killedAt;
  const killToPromptReturn = finalAt - killedAt;
  console.log(
    `kill: killToDeathFrame=${killToDeathFrame === -1 ? "NONE (silent hang)" : killToDeathFrame + "ms"} killToPromptReturn=${killToPromptReturn}ms finalResult=${JSON.stringify(final).slice(0, 200)}`,
  );
}

async function modeAdversarial(): Promise<void> {
  console.log("\n=== ADVERSARIAL PROBE ===");
  const sessionId = await initAndNew();

  // 1. Reply with a fabricated id — should 400.
  const fabricated = await rpc({
    jsonrpc: "2.0",
    id: 99999999,
    result: { outcome: { outcome: "selected", optionId: "allow_once" } },
  });
  console.log(
    `adversarial.fabricated_id: ${
      fabricated.kind === "err" ? fabricated.status : "UNEXPECTED_200"
    } — ${JSON.stringify((fabricated as any).body ?? (fabricated as any).value).slice(0, 120)}`,
  );

  // 2. Concurrent session/prompt — second should 409.
  const first = rpc({
    jsonrpc: "2.0",
    id: Date.now(),
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: PROMPT }] },
  });
  // Small delay to let the first actually start.
  await new Promise((r) => setTimeout(r, 100));
  const second = await rpc({
    jsonrpc: "2.0",
    id: Date.now() + 1,
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: "hi" }] },
  });
  console.log(
    `adversarial.concurrent_prompt: ${
      second.kind === "err" ? second.status : "UNEXPECTED_200"
    } — ${JSON.stringify((second as any).body ?? (second as any).value).slice(0, 120)}`,
  );

  // 3. Second session/new — should 409.
  const dupSess = await rpc({
    jsonrpc: "2.0",
    id: 77,
    method: "session/new",
    params: {},
  });
  console.log(
    `adversarial.second_session_new: ${
      dupSess.kind === "err" ? dupSess.status : "UNEXPECTED_200"
    } — ${JSON.stringify((dupSess as any).body ?? (dupSess as any).value).slice(0, 120)}`,
  );

  // 4. Cancel the first prompt so the bridge cleans up.
  await rpc({
    jsonrpc: "2.0",
    method: "session/cancel",
    params: { sessionId },
  });
  await first;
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
