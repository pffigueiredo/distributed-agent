// Standalone verification: spawn opencode, call initialize + session/new,
// print the sessionId and cold-start timing. Not part of the runtime bridge.
import { spawnAcp } from "./acp-stdio.ts";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "../..");
const logPath = path.resolve(here, "../opencode-verify.log");

const acp = spawnAcp({ cwd: projectRoot, opencodeLogPath: logPath });

acp.onNotification((method, params) => {
  process.stderr.write(
    `[verify] notification ${method}: ${JSON.stringify(params).slice(0, 120)}\n`,
  );
});

try {
  const init = await acp.sendRequest<unknown>("initialize", {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
  });
  process.stderr.write(
    `[verify] initialize OK. coldStart=${acp.coldStartMs()}ms. agent=${JSON.stringify(
      (init as { agentInfo?: unknown })?.agentInfo,
    )}\n`,
  );

  const sess = await acp.sendRequest<{ sessionId?: string }>("session/new", {
    cwd: projectRoot,
    mcpServers: [],
  });
  process.stderr.write(
    `[verify] session/new OK. sessionId=${JSON.stringify(sess)}\n`,
  );
} catch (err) {
  process.stderr.write(`[verify] FAILED: ${(err as Error).message}\n`);
  acp.kill();
  process.exit(1);
}

acp.kill();
setTimeout(() => process.exit(0), 500);
