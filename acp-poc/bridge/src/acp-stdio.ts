import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createWriteStream } from "node:fs";

type JsonRpcId = number | string;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

type JsonRpcFrame = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export interface AcpStdio {
  sendRequest<T = unknown>(method: string, params?: unknown): Promise<T>;
  sendNotification(method: string, params?: unknown): void;
  onNotification(cb: (method: string, params: unknown) => void): void;
  onAgentRequest(
    cb: (id: JsonRpcId, method: string, params: unknown) => void,
  ): void;
  replyToAgentRequest(id: JsonRpcId, result: unknown): boolean;
  replyErrorToAgentRequest(
    id: JsonRpcId,
    code: number,
    message: string,
  ): boolean;
  hasPendingAgentRequest(id: JsonRpcId): boolean;
  onDeath(cb: (reason: string) => void): void;
  coldStartMs: () => number | null;
  kill(signal?: NodeJS.Signals): void;
}

const SECRET_KEY_PATTERN =
  /token|key|secret|credential|password|auth|bearer/i;

function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // Numeric values are counters/metrics, never credentials. Skip redaction
      // so usage counters (`*Tokens`) aren't false-positived by the pattern.
      if (SECRET_KEY_PATTERN.test(k) && typeof v !== "number") {
        out[k] = "[redacted]";
      } else {
        out[k] = redactSecrets(v);
      }
    }
    return out;
  }
  return value;
}

function logFrame(dir: "→ agent" | "← agent", frame: unknown): void {
  // Log to stderr with direction prefix; secrets redacted in-place.
  const safe = redactSecrets(frame);
  process.stderr.write(`${dir} ${JSON.stringify(safe)}\n`);
}

export interface SpawnOpts {
  cwd?: string;
  opencodeLogPath: string;
}

export function spawnAcp(opts: SpawnOpts): AcpStdio {
  const bin = process.env.OPENCODE_BIN ?? "opencode";
  const cwd =
    opts.cwd ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
  };

  const spawnedAt = Date.now();
  let firstInitializeAt: number | null = null;

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(bin, ["acp", "--cwd", cwd], { env });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new Error(
        `spawn failed: '${bin}' not found on PATH. If you installed opencode under nvm/volta/asdf, the shim directory may not be inherited; set OPENCODE_BIN=$(which opencode) and retry.`,
      );
    }
    throw err;
  }

  // Pipe child stderr to log file; keep bridge stderr readable.
  const logStream = createWriteStream(opts.opencodeLogPath, { mode: 0o600 });
  child.stderr.pipe(logStream);

  type Pending = {
    resolve: (value: unknown) => void;
    reject: (err: Error) => void;
  };
  const pendingOutbound = new Map<JsonRpcId, Pending>();
  const pendingAgentRequests = new Set<JsonRpcId>();
  let nextId = 1;

  let notificationCb: ((m: string, p: unknown) => void) | null = null;
  let agentRequestCb:
    | ((id: JsonRpcId, m: string, p: unknown) => void)
    | null = null;
  let deathCb: ((reason: string) => void) | null = null;
  let dead = false;

  function die(reason: string): void {
    if (dead) return;
    dead = true;
    const err = new Error(`subprocess died: ${reason}`);
    for (const { reject } of pendingOutbound.values()) reject(err);
    pendingOutbound.clear();
    pendingAgentRequests.clear();
    deathCb?.(reason);
  }

  function write(frame: JsonRpcFrame): void {
    if (dead) return;
    logFrame("→ agent", frame);
    const line = JSON.stringify(frame) + "\n";
    try {
      child.stdin.write(line);
    } catch {
      die("stdin write failed");
    }
  }

  // Line-buffered nd-JSON reader on stdout.
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newlineIdx: number;
    while ((newlineIdx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (!line) continue;
      let frame: JsonRpcFrame;
      try {
        frame = JSON.parse(line) as JsonRpcFrame;
      } catch {
        process.stderr.write(`← agent [unparseable] ${line}\n`);
        continue;
      }
      logFrame("← agent", frame);
      handleInbound(frame);
    }
  });

  function handleInbound(frame: JsonRpcFrame): void {
    // Response to outbound request
    if ("id" in frame && (("result" in frame) || ("error" in frame))) {
      const resp = frame as JsonRpcResponse;
      const p = pendingOutbound.get(resp.id);
      if (!p) return; // unknown id; drop
      pendingOutbound.delete(resp.id);
      if (resp.error) {
        p.reject(
          new Error(
            `agent error ${resp.error.code}: ${resp.error.message}`,
          ),
        );
      } else {
        if (firstInitializeAt === null) firstInitializeAt = Date.now();
        p.resolve(resp.result);
      }
      return;
    }
    // Agent-initiated request (method + id)
    if ("id" in frame && "method" in frame) {
      const req = frame as JsonRpcRequest;
      pendingAgentRequests.add(req.id);
      agentRequestCb?.(req.id, req.method, req.params);
      return;
    }
    // Notification (method, no id)
    if ("method" in frame && !("id" in frame)) {
      const notif = frame as JsonRpcNotification;
      notificationCb?.(notif.method, notif.params);
      return;
    }
  }

  // Multi-signal death detection.
  child.on("exit", (code, signal) => {
    process.stderr.write(
      `[bridge] opencode exited code=${code ?? "null"} signal=${signal ?? "null"}\n`,
    );
    die(`exit code=${code} signal=${signal}`);
  });
  child.stdout.on("end", () => die("stdout ended"));
  child.stdout.on("close", () => die("stdout closed"));
  child.stdin.on("error", () => die("stdin error (EPIPE)"));

  return {
    sendRequest<T = unknown>(method: string, params?: unknown): Promise<T> {
      if (dead) return Promise.reject(new Error("subprocess is dead"));
      const id = nextId++;
      const promise = new Promise<T>((resolve, reject) => {
        pendingOutbound.set(id, {
          resolve: (v) => resolve(v as T),
          reject,
        });
      });
      write({ jsonrpc: "2.0", id, method, params });
      return promise;
    },
    sendNotification(method: string, params?: unknown): void {
      write({ jsonrpc: "2.0", method, params });
    },
    onNotification(cb) {
      notificationCb = cb;
    },
    onAgentRequest(cb) {
      agentRequestCb = cb;
    },
    replyToAgentRequest(id, result) {
      if (!pendingAgentRequests.has(id)) return false;
      pendingAgentRequests.delete(id);
      write({ jsonrpc: "2.0", id, result });
      return true;
    },
    replyErrorToAgentRequest(id, code, message) {
      if (!pendingAgentRequests.has(id)) return false;
      pendingAgentRequests.delete(id);
      write({ jsonrpc: "2.0", id, error: { code, message } });
      return true;
    },
    hasPendingAgentRequest(id) {
      return pendingAgentRequests.has(id);
    },
    onDeath(cb) {
      deathCb = cb;
    },
    coldStartMs() {
      return firstInitializeAt === null
        ? null
        : firstInitializeAt - spawnedAt;
    },
    kill(signal = "SIGTERM") {
      try {
        child.kill(signal);
      } catch {
        // ignore
      }
    },
  };
}
