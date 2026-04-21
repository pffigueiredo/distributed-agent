// One-off: try to force a permission prompt by asking the agent to write a file.
export {};
const PORT = Number(process.env.PORT ?? 3001);
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const HOST_HDR = `127.0.0.1:${PORT}`;

async function rpc(body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${BASE}/rpc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: ORIGIN,
      Host: HOST_HDR,
    },
    body: JSON.stringify(body),
  });
  if (res.status === 204) return { status: 204, json: null };
  return { status: res.status, json: await res.json().catch(() => null) };
}

async function openEvents(sessionId: string, onFrame: (f: any) => void, abort: AbortController) {
  const res = await fetch(`${BASE}/events?sessionId=${encodeURIComponent(sessionId)}`, {
    headers: { Origin: ORIGIN, Host: HOST_HDR },
    signal: abort.signal,
  });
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
          const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) continue;
            if (!line.startsWith("data: ")) continue;
            try { onFrame(JSON.parse(line.slice(6))); } catch {}
          }
        }
      }
    } catch {}
  })();
}

await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } } });
const sess = await rpc({ jsonrpc: "2.0", id: 2, method: "session/new", params: {} });
const sessionId = sess.json.sessionId;
console.log(`sessionId=${sessionId}`);

let permCount = 0;
const abort = new AbortController();
openEvents(sessionId, async (frame: any) => {
  if (frame.method === "session/request_permission" && frame.id !== undefined) {
    permCount++;
    const permAt = Date.now();
    console.log(`[permission] ${JSON.stringify(frame.params?.toolCall?.title || frame.params?.toolCall?.rawInput).slice(0, 120)}`);
    await rpc({ jsonrpc: "2.0", id: frame.id, result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
    console.log(`[permission replied in ${Date.now() - permAt}ms]`);
  }
}, abort);

const res = await rpc({
  jsonrpc: "2.0", id: Date.now(), method: "session/prompt",
  params: { sessionId, prompt: [{ type: "text", text: "Create a file named HELLO.txt in the current directory with the contents 'hello from acp poc'. Then delete it. Then run `ls -la` to confirm it's gone." }] },
});
console.log(`stopReason=${res.json?.stopReason} permCount=${permCount}`);
abort.abort();
process.exit(0);
