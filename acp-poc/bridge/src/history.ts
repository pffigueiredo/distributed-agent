// Per-session history for the ACP PoC bridge.
//
// Reducer-backed, append-only in intent: every SSE frame the bridge fans out
// to clients is first recorded here so that (a) a new SSE client can hydrate
// from `snapshot()` instead of missing everything emitted before connect,
// (b) pending permission requests can be re-emitted on reconnect keyed by id,
// and (c) revert can synthesize `x_part_removed` frames from the recorded
// history without needing to re-derive state from the wire.
//
// A near-mirror reducer runs in acp-poc/web/index.html (applyFrame / apply*).
// The duplication is deliberate — no-bundler constraint forbids sharing — but
// if you add a new `sessionUpdate` kind here, update the browser too.
//
// Tool-call status transitions (pending/in_progress/completed/failed, with
// terminals sticky) are delegated to the XState machine in
// ./machines/tool-call-machine.ts. See `reduceToolCallUpdate` below.
//
// Plan row coverage: R5 (pending-permission replay), R9 (upsert-by-id),
// R10 (hydration snapshot). Feeds R2 (revert) via removeFromPart().

import { transition, initialTransition } from "xstate";
import {
  toolCallMachine,
  isTerminalStatus,
  type ToolCallStatus,
} from "./machines/tool-call-machine.ts";

export type PartKind = "agent_message" | "agent_thought" | "user_message";

export interface Part {
  id: string;
  kind: PartKind;
  text: string;
}

export type ToolStatus = ToolCallStatus;

export interface ToolCall {
  toolCallId: string;
  title: string | null;
  status: ToolStatus;
  rawInput: unknown;
  rawOutput: unknown;
  content: unknown[];
  error: string | null;
}

export interface PlanEntry {
  title: string;
  status: "pending" | "in_progress" | "completed" | "failed";
  error?: string | null;
}

export interface Plan {
  title: string | null;
  entries: PlanEntry[];
  isStreaming: boolean;
}

export interface PermissionRequest {
  id: string | number;
  params: unknown;
}

export type InsertionEntry = { kind: "part" | "tool"; id: string };

export interface HistorySnapshot {
  sessionId: string;
  parts: Part[];
  toolCalls: ToolCall[];
  plan: Plan | null;
  pendingPermissions: PermissionRequest[];
  // Interleaved insertion order lets the browser reconstruct the render
  // sequence across a reload that straddles a mid-turn boundary.
  insertionOrder: InsertionEntry[];
  // Highest synthetic-part counter the bridge has minted. The browser reads
  // this on hydrate and advances its own counter past it to avoid minting
  // colliding ids post-reload.
  syntheticPartCounter: number;
}

interface Frame {
  jsonrpc?: string;
  method?: string;
  id?: string | number;
  params?: unknown;
}

// Precomputed XState state objects for every reachable toolCallMachine
// status. Built once at module load via the pure `transition()` /
// `initialTransition()` helpers (no running actors, no fabricated
// PersistedSnapshot internals). `advanceToolCallStatus` indexes into this
// table to get a proper state for `current` and then calls `transition()`
// once more with the next event.
const [INITIAL_TOOL_STATE] = initialTransition(toolCallMachine);
const TOOL_STATES: Record<ToolCallStatus, typeof INITIAL_TOOL_STATE> = {
  pending: INITIAL_TOOL_STATE,
  in_progress: transition(toolCallMachine, INITIAL_TOOL_STATE, {
    type: "in_progress",
  })[0],
  completed: transition(toolCallMachine, INITIAL_TOOL_STATE, {
    type: "completed",
  })[0],
  failed: transition(toolCallMachine, INITIAL_TOOL_STATE, {
    type: "failed",
  })[0],
};

// Advance a tool-call status through the XState tool-call machine via its
// pure `transition()` helper. The machine's `type: "final"` terminal
// states enforce the "terminals are sticky" rule — a late `completed`
// after a `failed` stays at `failed`, and vice versa.
function advanceToolCallStatus(
  current: ToolCallStatus,
  next: ToolCallStatus,
): ToolCallStatus {
  const [resolved] = transition(toolCallMachine, TOOL_STATES[current], {
    type: next,
  });
  return resolved.value as ToolCallStatus;
}

// Each session gets its own SessionHistory. Counters and active-part
// tracking live per-instance; no cross-session leakage is possible.
export class SessionHistory {
  readonly sessionId: string;
  private parts = new Map<string, Part>();
  private toolCalls = new Map<string, ToolCall>();
  private plan: Plan | null = null;
  private pendingPermissions = new Map<string | number, PermissionRequest>();
  private insertionOrder: InsertionEntry[] = [];
  // Per-kind: the part id that new deltas of this kind should accumulate into.
  // Reset between turns via resetActiveParts() so turn N+1 opens a new part.
  private streamingPartIdByKind = new Map<PartKind, string | null>();
  private syntheticPartCounter = 0;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  // Record an outbound-to-SSE frame into history. Called before fan-out.
  append(frame: Frame): void {
    // Agent-initiated request for a permission: stash by id.
    if (
      frame.id !== undefined &&
      frame.method === "session/request_permission"
    ) {
      this.pendingPermissions.set(frame.id, {
        id: frame.id,
        params: frame.params,
      });
      return;
    }

    // session/update notification: switch on update.sessionUpdate.
    if (frame.method === "session/update") {
      const params = frame.params as
        | { sessionId?: string; update?: Record<string, unknown> }
        | undefined;
      const update = params?.update;
      if (!update) return;
      this.reduceUpdate(update);
      return;
    }
  }

  // Mark that a permission reply has been delivered to the agent. Called
  // when the browser POSTs its reply; removes from pendingPermissions so
  // a later reconnect does not re-prompt.
  resolvePermission(id: string | number): void {
    this.pendingPermissions.delete(id);
  }

  // Clear the in-flight streaming-part tracking. Called at turn end so a
  // subsequent `agent_message_chunk` without a partId mints a fresh part
  // instead of merging into the previous turn's last message.
  resetActiveParts(): void {
    this.streamingPartIdByKind.clear();
  }

  // Walk insertion order forward from the target part id. Remove that part
  // and every entry (part or tool) inserted after it. Returns the list of
  // removed part ids; tool-call ids removed in the tail are implicit and
  // looked up by the browser via the x_part_removed emission loop.
  removeFromPart(partId: string): string[] {
    const idx = this.insertionOrder.findIndex(
      (entry) => entry.kind === "part" && entry.id === partId,
    );
    if (idx === -1) return [];

    const removedParts: string[] = [];
    for (let i = idx; i < this.insertionOrder.length; i++) {
      const entry = this.insertionOrder[i];
      if (!entry) continue;
      if (entry.kind === "part") removedParts.push(entry.id);
    }

    // Drop the insertion-order tail in one slice. Reverting at a part means
    // "everything after this — messages, thoughts, tool pills — goes away."
    const droppedTail = this.insertionOrder.slice(idx);
    this.insertionOrder = this.insertionOrder.slice(0, idx);

    for (const entry of droppedTail) {
      if (entry.kind === "part") this.parts.delete(entry.id);
      else this.toolCalls.delete(entry.id);
    }

    // Clear any active-part tracker that pointed into the removed tail so
    // the next delta of that kind doesn't try to append to a deleted id.
    for (const [kind, id] of this.streamingPartIdByKind) {
      if (id && !this.parts.has(id)) {
        this.streamingPartIdByKind.set(kind, null);
      }
    }

    // Plan reconciliation across revert is out of scope for R2 — origin-doc
    // Row 2 scopes revert to parts. Leave this.plan alone.

    return removedParts;
  }

  snapshot(): HistorySnapshot {
    // Deep-clone everything: the snapshot is serialized to JSON for hydration
    // and is also inspected by synth helpers that may mutate their input.
    // Callers must never see live internal references.
    return structuredClone({
      sessionId: this.sessionId,
      parts: Array.from(this.parts.values()),
      toolCalls: Array.from(this.toolCalls.values()),
      plan: this.plan,
      pendingPermissions: Array.from(this.pendingPermissions.values()),
      insertionOrder: this.insertionOrder,
      syntheticPartCounter: this.syntheticPartCounter,
    });
  }

  getPendingPermissions(): PermissionRequest[] {
    return Array.from(this.pendingPermissions.values());
  }

  // --- private reducers ---

  private reduceUpdate(update: Record<string, unknown>): void {
    const kind = update.sessionUpdate as string;

    if (
      kind === "agent_message_chunk" ||
      kind === "agent_thought_chunk" ||
      kind === "user_message_chunk"
    ) {
      this.reduceMessageChunk(kind, update);
      return;
    }
    if (kind === "tool_call") {
      this.reduceToolCall(update);
      return;
    }
    if (kind === "tool_call_update") {
      this.reduceToolCallUpdate(update);
      return;
    }
    if (kind === "plan") {
      this.reducePlan(update);
      return;
    }
    // Other kinds (usage_update, available_commands_update) don't affect
    // the UI-visible state model — skip recording.
  }

  private reduceMessageChunk(
    kind: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk",
    update: Record<string, unknown>,
  ): void {
    const partKind: PartKind =
      kind === "agent_message_chunk"
        ? "agent_message"
        : kind === "agent_thought_chunk"
          ? "agent_thought"
          : "user_message";

    // Prefer a server-emitted part id if one is present; otherwise stream
    // deltas into the currently-active part for this kind.
    const content = (update.content as { text?: string } | undefined) ?? {};
    const text = typeof content.text === "string" ? content.text : "";
    const emittedId =
      (update.partId as string | undefined) ??
      (update.id as string | undefined);

    let partId = emittedId ?? this.streamingPartIdByKind.get(partKind) ?? null;

    if (!partId) {
      this.syntheticPartCounter += 1;
      partId = `syn_${partKind}_${this.syntheticPartCounter}`;
      this.streamingPartIdByKind.set(partKind, partId);
    }

    let part = this.parts.get(partId);
    if (!part) {
      part = { id: partId, kind: partKind, text: "" };
      this.parts.set(partId, part);
      this.insertionOrder.push({ kind: "part", id: partId });
    }
    part.text += text;
    this.streamingPartIdByKind.set(partKind, partId);
  }

  private reduceToolCall(update: Record<string, unknown>): void {
    const toolCallId = update.toolCallId as string | undefined;
    if (!toolCallId) return;

    // A new tool call ends the current thought run: from the next thought
    // delta onward, a fresh part will be minted.
    this.streamingPartIdByKind.set("agent_thought", null);

    const call: ToolCall = {
      toolCallId,
      title: (update.title as string | undefined) ?? null,
      status: (update.status as ToolStatus | undefined) ?? "pending",
      rawInput: update.rawInput ?? null,
      rawOutput: null,
      content: Array.isArray(update.content) ? update.content : [],
      error: null,
    };
    this.toolCalls.set(toolCallId, call);
    this.insertionOrder.push({ kind: "tool", id: toolCallId });
  }

  private reduceToolCallUpdate(update: Record<string, unknown>): void {
    const toolCallId = update.toolCallId as string | undefined;
    if (!toolCallId) return;
    const call = this.toolCalls.get(toolCallId);
    if (!call) return;

    // Terminal states are sticky: a late "completed" must not overwrite an
    // earlier "failed", and vice versa. Origin-doc Row 4: "terminal means
    // terminal." Enforcement moved to the tool-call state machine
    // (./machines/tool-call-machine.ts): its `completed` and `failed` states
    // are declared `type: "final"`, so XState drops further transitions.
    const alreadyTerminal = isTerminalStatus(call.status);
    const nextStatus = update.status as ToolStatus | undefined;

    if (nextStatus) {
      call.status = advanceToolCallStatus(call.status, nextStatus);
    }

    // Payload fields follow the same "non-terminal only" rule. The machine
    // governs the status transition; the payload belongs to the tool call,
    // not to the machine.
    if ("rawOutput" in update && !alreadyTerminal) {
      call.rawOutput = update.rawOutput;
    }
    if (Array.isArray(update.content) && !alreadyTerminal) {
      // Replace, don't append: tool-call content reflects the call's
      // current output snapshot, not a delta.
      call.content = update.content;
    }
    if (nextStatus === "failed" && !alreadyTerminal) {
      // Capture an error message if the agent provided one in content.
      const firstText = Array.isArray(update.content)
        ? (update.content as Array<{ type?: string; text?: string }>)
            .find((c) => c?.type === "text" && typeof c.text === "string")?.text
        : undefined;
      call.error = firstText ?? "(tool call failed)";
    }
  }

  private reducePlan(update: Record<string, unknown>): void {
    const entriesRaw = update.entries;
    if (!Array.isArray(entriesRaw)) return;
    const entries: PlanEntry[] = entriesRaw
      .filter((e): e is Record<string, unknown> => !!e && typeof e === "object")
      .map((e) => ({
        title: String(e.title ?? e.content ?? e.name ?? "(untitled)"),
        status:
          (e.status as PlanEntry["status"] | undefined) ?? "pending",
        error: typeof e.error === "string" ? e.error : null,
      }));
    const title =
      typeof update.title === "string" ? update.title : this.plan?.title ?? null;
    const isStreaming =
      typeof update.isStreaming === "boolean"
        ? update.isStreaming
        : false;
    this.plan = { title, entries, isStreaming };
  }
}
