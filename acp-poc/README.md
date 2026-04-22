# ACP Bridge PoC — Viability Verdict

## Verdict: **Yes, with caveats.**

Stdio-mode ACP is **viable on every probed dimension** of the Viability Decision Sketch, with two caveats worth tracking as pre-production TODOs. The rubric is a necessary, not sufficient, condition — see "What this PoC could not tell you" below.

## Viability Decision Sketch — scored

| Axis | Green / Yellow / Red | Observed | Score |
|---|---|---|---|
| Cold start latency (spawn → first `initialize`, median of 5) | < 1s / 1–3s / > 3s | **1075ms** (runs: 1134, 1075, 1077, 1043, 1022 ms; σ≈40ms) | 🟡 yellow |
| Agent crash detection latency (subprocess `kill -9` → browser sees error) | < 1s / 1–5s / > 5s-or-silent | **24ms** (SIGKILL → `bridge/agent_died` SSE frame + 502 on in-flight prompt) | 🟢 green |
| Cancellation latency (`session/cancel` → last `session/update` frame) | < 500ms / 500ms–2s / > 2s-or-ignored | **126ms** cancel→prompt-return. **Caveat:** `stopReason=end_turn`, not `cancelled` — opencode treated the early cancel as a clean end; semantics need a second probe with cancel issued mid-stream (after `agent_message_chunk` rather than after `user_message_chunk` echo) | 🟡 yellow |
| Debuggability (stranger-test — could someone without PoC context localize a bug from logs?) | yes / partially / no | Direction-prefixed `→ agent` / `← agent` frames + exit-code log + diagnostic `bridge/agent_died` frame give a linear reproducible trace. A stranger can follow `initialize → session/new → session/prompt → session/update*` without prior context. Failure modes observed (kill -9, concurrent prompt, fabricated id) surfaced as structured `{error: "…"}` bodies, not silent hangs | 🟢 green |
| id-correlation robustness (replay, duplicate, fabricated) | correct+documented / correct-undocumented / incorrect | Fabricated-id agent reply → **400** (`"unknown or already-settled agent-request id"`). Concurrent `session/prompt` → **409** (`"a turn is already in flight"`). Second `session/new` → **409** (single-session enforcement). All three paths covered by `turnInFlight` + pending-id Set + active-session guard | 🟢 green |

**Verdict rule:** 2 yellow, 3 green, 0 red → **yes, viable on the probed dimensions, with caveats on cold start and cancellation semantics.**

## What this PoC could not tell you

The verdict above is bounded. These axes are explicitly **unprobed**; a production commit to stdio mode must separately evaluate them:

- **Process supervision under a fleet** — this PoC runs one bridge and one opencode subprocess. Production spawn-per-session or pooled-subprocess models have their own failure surface (zombie reaping, PID exhaustion, orphaned process cleanup on bridge crash) that a single-session local PoC cannot exercise.
- **Log aggregation across many subprocesses** — stderr routing to `opencode.log` works for one. At N subprocesses writing to N files (or a shared stream) the aggregation model becomes a real piece of architecture, not a one-line pipe.
- **Resource accounting and limits** — no per-subprocess memory/CPU caps, no tracking of which session consumed what. A misbehaving agent turn can starve its peers on the same bridge.
- **Multi-tenant isolation** — one bridge runs one agent which runs arbitrary tool code. Sandboxing between sessions on the same bridge is out of scope of ACP itself.
- **Backpressure and buffer deadlocks** — the PoC streamed 60+ frames without issue in a ~45s turn. A stdout→bridge→SSE pipeline under sustained high-rate streaming, or a stdin write when opencode isn't draining, was not exercised. stdout buffer deadlock under heavy load is the classic stdio-mode tail-risk and was not tested.
- **Signal propagation** — `kill -9` on opencode was clean; `SIGTERM` handling, process-group leadership, and graceful-shutdown semantics on bridge crash are untested.
- **Permission-prompt UX** — **stock opencode `build` mode auto-allowed all 7 tool calls in the happy-path turn**; acceptance criterion #4 ("at least one `session/request_permission` prompt") was not satisfied without config changes. The bridge's id-correlation + reply-routing path was exercised via the adversarial probe (fabricated id) rather than a real permission request. Before shipping, either configure opencode to require permission on write/bash tools, or document that the bridge's permission plumbing is provisional until a real permission flow is observed end-to-end.

## Deployment-model assumption

The cold-start and crash-detection thresholds above are calibrated for **one opencode subprocess spawned at session-start and held for the session's lifetime**. A spawn-per-request or warmed-pool deployment should rescore cold-start against that model: 1075ms is yellow for interactive-first spawn-per-request and green for a pool that hides it behind a warm-up.

## What this feeds into

The verdict is an **input** to the 005-vs-006 architectural decision, not a resolution:
- **Yes** (this verdict) → proceed with 005 as specified; convert the two yellow axes into pre-production TODOs (below).
- **No** → commit to 006 (in-process).
- **Yes with caveats** (where we are) → proceed with 005 and track these:

### Pre-production TODOs surfaced by the probes

1. **Cold-start reduction.** 1075ms median is a real UX cost for spawn-per-session. Either (a) switch to a warmed-pool deployment, or (b) find opencode startup flags / prewarm tricks, or (c) accept the 1s+ gate before every new session.
2. **Cancellation semantics.** Re-run the cancel probe later in the turn (after `agent_message_chunk` has started) to confirm `stopReason` actually distinguishes user-cancel from end-turn. The ACP spec has a `cancelled` stopReason; this PoC never observed it because the cancel raced ahead of generation.
3. **Usage-token redaction false positive.** The pattern-based credential redaction (`/token|key|secret|credential|password|auth|bearer/i`) correctly redacts `authMethods` but also redacts `totalTokens`, `inputTokens`, `outputTokens`, `cachedReadTokens`, `cachedWriteTokens` in the `session/prompt` response's `usage` object. These are counters, not credentials. Fix: either exclude `*Tokens` counters explicitly, or move to an allowlist on the initialize response rather than a denylist on all frames.
4. **Permission-prompt coverage.** Confirm the bridge's permission-reply plumbing against a real `session/request_permission` before shipping. A config change (`opencode.json` with `permission: ask` for write/bash, or a non-`build` mode) should trigger one.
5. **Port binding.** The plan specified :3000; this run used :3001 because Cursor was on :3000 locally. Make the port configurable via `PORT` env (already implemented) and document the expectation.

## Appendix — ACP-literacy notes

**1. Message shapes.** `initialize` is synchronous — the bridge sends one JSON-RPC request, opencode sends one response. `session/new` is also synchronous and returns an authoritative `sessionId` along with a large `configOptions` object enumerating available models and modes. `session/prompt` is the only long-running request — it streams `session/update` notifications throughout the turn and returns its JSON-RPC response with `stopReason` only when the turn completes.

Observed `session/update` variants in a single 47s turn: `user_message_chunk` (server echo of the prompt), `agent_thought_chunk` (×23, internal reasoning), `agent_message_chunk` (×11, user-visible streaming), `tool_call` (×7, pending-state announcement), `tool_call_update` (×18, status transitions), `usage_update` (×1, token counts), `available_commands_update` (×1, slash commands the agent offers). The `update.sessionUpdate` tag is what you switch on.

**2. Tool-call lifecycle.** `tool_call` (status: `pending`) → one or more `tool_call_update` (status: `in_progress`) → final `tool_call_update` (status: `completed`). Each carries a `toolCallId` stable across the transitions, which is how the UI updates the same pill in place.

**3. nd-JSON framing.** Across ~60 stdio frames in the observed turns, opencode never split a JSON-RPC envelope across lines. Line-buffered reading (split on `\n`, parse each line) held without any splice-across-boundary edge cases. The `setEncoding('utf8')` + string buffer approach proved sufficient; no partial UTF-8 or multi-byte issues surfaced.

**Protocol details worth remembering:**
- `session/new` requires a `cwd` parameter. The bridge auto-fills this from its own `--cwd` if the client omits it.
- Agent-initiated RPCs arrive as frames with **both** `method` and `id` at the top level, distinct from `session/update` notifications that have only `method`. The web client and probe driver both switch on this shape.
- The `initialize` response includes an `authMethods` field containing auth *method descriptors* (e.g., `{ id: "opencode-login", name: "Login with opencode" }`), not credential values. It's redacted anyway in this PoC as a structural safeguard, but in this version of opencode the actual API key never appears on the stdio wire — it's read from `~/.local/share/opencode/auth.json` by the subprocess.
- SSE comment heartbeats (`: heartbeat\n\n`) do not fire `EventSource.onmessage`, so no client-side filtering is needed. This is the right default.

## UI requirements verdict (follow-up to `acp-poc/docs/ui-requirements.md`)

The 13-row coverage table in `docs/ui-requirements.md` posed the question: *can a real chat UI be built over ACP v1 + the narrow extensions OpenCode already ships?* The research said yes. The implementation landed by `docs/plans/2026-04-22-001-feat-acp-ui-requirements-plan.md` answers it with running code. Disposition per row:

| # | Requirement | Disposition | Notes |
|---|---|---|---|
| 1 | Agent exited banner | bridge-synthesized | `bridge/agent_died` SSE frame drives a sticky banner in the UI. Out-of-band vs. ACP, matches origin-doc Row 1's "Our take". |
| 2 | Message edit / revert / truncate | bridge-synthesized | `POST /sessions/:id/revert` → `sessionUpdate: "x_part_removed"` frames. Opencode's transcript diverges; UI is explicit about it. |
| 3 | Diff rendering | pure-ACP + UI work | Nested in `tool_call_update.content[]` per origin-doc Row 3. UI colorizes `+`/`-`/`@@` lines. |
| 4 | Tool-call `failed` state | extension (OpenCode-aligned) | `status: "failed"` on `tool_call_update`. Non-spec but matches OpenCode's wire. |
| 5 | Pending permission after reconnect | pure-ACP (bridge replay) | Bridge persists pending `session/request_permission` in-memory by `id`; re-emits on new SSE connect. |
| 6 | Thinking vs acting | pure-ACP (client-derived) | UI derives from stream presence + live tool-call state. No new wire fields. |
| 7 | Plan with title/streaming/error | extension + bridge synthesis | Bridge maps `todowrite` tool output → `sessionUpdate: "plan"` with extension fields. UI renders dedicated panel. |
| 8 | Streaming deltas: append vs replace | pure-ACP | Pure-delta model; UI accumulates text into the active part id. |
| 9 | Part IDs for reconnect upsert | pure-ACP + UI work | State keyed on server-emitted `partId` / `toolCallId`; synthetic ids where absent. |
| 10 | Session hydration on reconnect | extension (REST) | `GET /sessions/:id/history` returns the accumulated snapshot. Bridge holds the truth. |
| 11 | Cancel running turn | pure-ACP | `session/cancel`; unchanged from v0. |
| 12 | Long turns / HTTP timeout | deferred | Ship blocking `session/prompt` for v1. `session/prompt_async` is a future extension. |
| 13 | `fs/*` / `terminal/*` dead-letter | pure-ACP | Client advertises `fs: false, terminal: false`; bridge additionally refuses any inbound with JSON-RPC `-32601`. |

**What this proves.** Of 13 rows: 6 are pure-ACP, 4 are extensions OpenCode already ships (or directly analogous), 3 are bridge-synthesized for the PoC. The narrow extension surface matches origin-doc §"What this tells us" bullet 2: *the extensions we need are the same extensions OpenCode already ships.*

**Pre-production TODOs surfaced by implementation:**

- *Revert divergence is visible but not corrected.* Editing a message reverts the UI's view of the transcript; opencode's transcript does not reset. Future ACP or an opencode fork is required to fix this at the protocol level.
- *In-memory history does not survive bridge restart.* Browser reload after bridge restart triggers a new `session/new` and the history endpoint returns 410; the UI resets. Acceptable for PoC; persistence is a separate plan.
- *Synthetic part ids are monotonic per-connection.* If opencode emits frames without `partId` and two separate UI clients attach to the same session, their synthetic ids could collide on hydration. Not an issue for single-client PoC; flag for any multi-client future.

**Test coverage.** `acp-poc/bridge/src/history.test.ts` (10 cases) exercises the reducer for tool-call lifecycle, delta accumulation, failure capture, plan replacement, pending permission lifecycle, and revert tail pruning. `acp-poc/bridge/src/plan-synth.test.ts` (7 cases) covers the `todowrite` → `plan` synthesis for happy path, malformed payloads, non-todowrite tools, running-state rejection, content[]-embedded JSON, unknown statuses, and empty todos. Run with `node --import tsx --test src/history.test.ts src/plan-synth.test.ts` from `acp-poc/bridge/`.

## Transport follow-up — WebSocket port (2026-04-22)

After this plan completed, the bridge was ported from HTTP POST `/rpc` + SSE `/events` + two side-channel HTTP endpoints to a single **WebSocket on `/ws`** (plan `docs/plans/2026-04-22-002-refactor-websocket-transport-plan.md`). All thirteen UI requirements remain satisfied with the same dispositions in the table above — the port is a transport-equivalence refactor, not a feature change. The full comparison of HTTP+SSE vs WebSockets (incrementally captured during implementation) lives in [`docs/solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md`](../docs/solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md). Highlights:

- **Simpler CSRF invariant.** The POST-strict / GET-lenient Origin split documented in the companion learning was collapsed to one uniform policy — WebSocket handshakes always carry `Origin`, removing the asymmetry EventSource introduced.
- **Richer close-code semantics.** Agent death (WS close `1001`) is now distinguishable from clean shutdown (`1000`) and abnormal drops — the browser's reconnect/banner decision reads directly from the close frame.
- **New operational cost.** The browser now reimplements what `EventSource` auto-reconnect provided: retry, backoff, and post-reconnect hydration. For this PoC it is a one-shot retry plus a pre-hydration frame buffer (to prevent live notifications from racing the snapshot reply on a mid-turn reconnect).
- **Net code delta.** Bridge shrank (~35 lines), browser grew (~50 lines), but the growth is protocol-visible logic rather than transport boilerplate.

Run the post-port bridge with `npm run dev` in `acp-poc/bridge/` as before; the port is otherwise transparent to a user.

**Not exercised by automated tests.** The HTML's state reducer is inspected by manual browser use; no Playwright harness is set up in this PoC. A future production implementation should stand up a browser-driven E2E check (the `docs/solutions/best-practices/headless-probe-vs-browser-parity-2026-04-22.md` learning applies).

### Local dev setup — optional Stately skill

State-machine work on this PoC (plan `docs/plans/2026-04-22-003-refactor-xstate-state-machines-plan.md` and later) benefits from the [statelyai/skills](https://github.com/statelyai/skills) Claude skill pack. Install once per machine:

```sh
npx -y skills add statelyai/skills -y -g
```

This writes to `~/.agents/skills/` and symlinks into `~/.claude/skills/` — no repo files are touched. The `xstate-v5` skill provides curated v5 design and review guidance; the `readme` skill is unrelated. Not required to run the PoC; required only if you want the skill available during design/review tasks.

## State-machine follow-up — XState v5 port (2026-04-22)

After the WS port, the bridge's ad-hoc state flags (`activeSession`, `sessionNewInFlight`, `session.turnInFlight`, `session.sawRealPlanThisTurn`) and the browser's (`hydrationComplete`, `reconnectAttempted`, `state.agentExited`, `state.turnInFlight`, `state.streamingThoughtActive`) were refactored onto [XState v5](https://stately.ai/docs/xstate) state machines (plan `docs/plans/2026-04-22-003-refactor-xstate-state-machines-plan.md`). Wire-shape and the thirteen UI requirements are unchanged; the refactor is purely structural.

The bridge owns one `sessionActor` (`acp-poc/bridge/src/machines/session-machine.ts`) whose hierarchy models `noSession → creatingSession → active` with parallel `turnFSM` + `planSynthFSM` children; tool-call status advancement goes through a pure-transition `toolCallMachine` (`acp-poc/bridge/src/machines/tool-call-machine.ts`). The browser has one `connectionActor` (connecting → hydrating → ready → reconnectWaiting → exited), one `turnActor`, and a mirrored `toolCallMachine` inline in `acp-poc/web/index.html`. Eleven new bridge tests (`src/machines/session-machine.test.ts`) pin down every declared transition without spinning up WS or stdio.

The tradeoffs — what collapsed, what cost a line, what couldn't be shared due to the no-bundler constraint — are captured in [`docs/solutions/best-practices/xstate-v5-for-acp-poc-2026-04-22.md`](../docs/solutions/best-practices/xstate-v5-for-acp-poc-2026-04-22.md).

---

*Artifact disposition: this codebase is tagged conceptually as `v0-stdio-viability` and is not meant to iterate into production. The README above is the deliverable. If the 005 decision commits and someone productionizes, start from the architecture and the TODO list — don't extend this bridge.*
