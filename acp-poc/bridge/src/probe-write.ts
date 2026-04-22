// One-off: try to force a permission prompt by asking the agent to write a file.
// Uses the post-WS-port transport (one WebSocket, id-keyed replies).
import { WebSocket } from "ws";

const PORT = Number(process.env.PORT ?? 3001);
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const HOST_HDR = `127.0.0.1:${PORT}`;

interface RpcReply { result?: unknown; error?: { code: number; message: string } }

const ws = new WebSocket(WS_URL, {
  headers: { Host: HOST_HDR, Origin: ORIGIN },
});
await new Promise<void>((resolve, reject) => {
  ws.once("open", () => resolve());
  ws.once("error", (e) => reject(e));
});

const pending = new Map<number, (r: RpcReply) => void>();
let idc = 1000;
let permCount = 0;

function rpc(body: Record<string, unknown>): Promise<RpcReply> {
  const id = (body.id as number | undefined) ?? ++idc;
  body.id = id;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    ws.send(JSON.stringify(body));
  });
}
function notify(body: Record<string, unknown>): void {
  ws.send(JSON.stringify(body));
}

ws.on("message", async (data) => {
  const frame = JSON.parse(data.toString("utf8")) as {
    id?: number;
    method?: string;
    params?: unknown;
    result?: unknown;
    error?: { code: number; message: string };
  };
  const hasReply = frame.result !== undefined || frame.error !== undefined;
  if (frame.id !== undefined && hasReply && !frame.method) {
    const cb = pending.get(frame.id);
    if (cb) {
      pending.delete(frame.id);
      cb({ result: frame.result, error: frame.error });
    }
    return;
  }
  if (frame.method === "session/request_permission" && frame.id !== undefined) {
    permCount++;
    const permAt = Date.now();
    const title =
      (frame.params as { toolCall?: { title?: string; rawInput?: unknown } })
        ?.toolCall?.title ??
      JSON.stringify(
        (frame.params as { toolCall?: { rawInput?: unknown } })?.toolCall
          ?.rawInput,
      );
    console.log(`[permission] ${String(title).slice(0, 120)}`);
    notify({
      jsonrpc: "2.0",
      id: frame.id,
      result: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });
    console.log(`[permission replied in ${Date.now() - permAt}ms]`);
  }
});

await rpc({
  jsonrpc: "2.0",
  method: "initialize",
  params: {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
  },
});
const sess = await rpc({ jsonrpc: "2.0", method: "session/new", params: {} });
const sessionId = (sess.result as { sessionId?: string })?.sessionId;
console.log(`sessionId=${sessionId}`);

const res = await rpc({
  jsonrpc: "2.0",
  method: "session/prompt",
  params: {
    sessionId,
    prompt: [
      {
        type: "text",
        text: "Create a file named HELLO.txt in the current directory with the contents 'hello from acp poc'. Then delete it. Then run `ls -la` to confirm it's gone.",
      },
    ],
  },
});
const stopReason = (res.result as { stopReason?: string })?.stopReason;
console.log(`stopReason=${stopReason} permCount=${permCount}`);
ws.close(1000, "probe-write-done");
process.exit(0);
