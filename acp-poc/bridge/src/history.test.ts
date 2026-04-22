import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionHistory } from "./history.ts";

const SID = "ses_test";

function update(
  kind: string,
  extra: Record<string, unknown> = {},
): {
  jsonrpc: "2.0";
  method: string;
  params: { sessionId: string; update: Record<string, unknown> };
} {
  return {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: SID,
      update: { sessionUpdate: kind, ...extra },
    },
  };
}

test("tool call lifecycle transitions to completed", () => {
  const h = new SessionHistory(SID);
  h.append(update("tool_call", { toolCallId: "t1", title: "Edit", status: "pending" }));
  h.append(update("tool_call_update", { toolCallId: "t1", status: "in_progress" }));
  h.append(update("tool_call_update", { toolCallId: "t1", status: "completed", rawOutput: { ok: true } }));

  const snap = h.snapshot();
  assert.equal(snap.toolCalls.length, 1);
  const tc = snap.toolCalls[0]!;
  assert.equal(tc.status, "completed");
  assert.deepEqual(tc.rawOutput, { ok: true });
});

test("two deltas with the same (implicit) part id accumulate into one string", () => {
  const h = new SessionHistory(SID);
  h.append(update("agent_message_chunk", { content: { text: "Hello " } }));
  h.append(update("agent_message_chunk", { content: { text: "world" } }));

  const snap = h.snapshot();
  assert.equal(snap.parts.length, 1);
  const part = snap.parts[0]!;
  assert.equal(part.text, "Hello world");
  assert.equal(part.kind, "agent_message");
});

test("tool_call_update for an unknown toolCallId is silently dropped", () => {
  const h = new SessionHistory(SID);
  h.append(update("tool_call_update", { toolCallId: "ghost", status: "completed" }));

  const snap = h.snapshot();
  assert.equal(snap.toolCalls.length, 0);
});

test("snapshot returns a structurally fresh object (callers can mutate)", () => {
  const h = new SessionHistory(SID);
  h.append(update("tool_call", { toolCallId: "t1", title: "a", status: "pending" }));

  const s1 = h.snapshot();
  s1.toolCalls[0]!.status = "failed"; // mutate the copy

  const s2 = h.snapshot();
  assert.equal(s2.toolCalls[0]!.status, "pending", "internal state must be untouched");
});

test("removeFromPart returns [] for a nonexistent partId without throwing", () => {
  const h = new SessionHistory(SID);
  h.append(update("agent_message_chunk", { content: { text: "x" } }));
  const removed = h.removeFromPart("does-not-exist");
  assert.deepEqual(removed, []);
});

test("tool-call failure captures first text block as error", () => {
  const h = new SessionHistory(SID);
  h.append(update("tool_call", { toolCallId: "t1", title: "Read", status: "pending" }));
  h.append(update("tool_call_update", {
    toolCallId: "t1",
    status: "failed",
    content: [{ type: "text", text: "file not found" }],
  }));
  const snap = h.snapshot();
  const tc = snap.toolCalls[0]!;
  assert.equal(tc.status, "failed");
  assert.equal(tc.error, "file not found");
});

test("plan update replaces entries", () => {
  const h = new SessionHistory(SID);
  h.append(update("plan", {
    entries: [
      { title: "a", status: "pending" },
      { title: "b", status: "in_progress" },
    ],
    title: "Refactor",
  }));
  const snap = h.snapshot();
  assert.equal(snap.plan?.title, "Refactor");
  assert.equal(snap.plan?.entries.length, 2);
  assert.equal(snap.plan?.entries[1]!.status, "in_progress");
});

test("pending permission is recorded, then cleared on reply", () => {
  const h = new SessionHistory(SID);
  h.append({
    jsonrpc: "2.0",
    id: 42,
    method: "session/request_permission",
    params: { sessionId: SID, toolCall: { title: "write foo.ts" } },
  });
  assert.equal(h.getPendingPermissions().length, 1);
  h.resolvePermission(42);
  assert.equal(h.getPendingPermissions().length, 0);
});

test("removeFromPart prunes tail: the target part and later parts + tools", () => {
  const h = new SessionHistory(SID);
  // Build: u1 → a_thought → tool t1 → a_msg
  h.append(update("user_message_chunk", { content: { text: "hi" }, partId: "u1" }));
  h.append(update("agent_thought_chunk", { content: { text: "thinking" }, partId: "at1" }));
  h.append(update("tool_call", { toolCallId: "t1", title: "Edit", status: "pending" }));
  h.append(update("tool_call_update", { toolCallId: "t1", status: "completed" }));
  h.append(update("agent_message_chunk", { content: { text: "done" }, partId: "am1" }));

  const removed = h.removeFromPart("u1");
  assert.ok(removed.includes("u1"));
  assert.ok(removed.includes("at1"));
  assert.ok(removed.includes("am1"));
  const snap = h.snapshot();
  assert.equal(snap.parts.length, 0);
  assert.equal(snap.toolCalls.length, 0);
});

test("terminal status is sticky — a late completed after failed stays failed", () => {
  const h = new SessionHistory(SID);
  h.append(update("tool_call", { toolCallId: "t1", status: "pending" }));
  h.append(update("tool_call_update", {
    toolCallId: "t1",
    status: "failed",
    content: [{ type: "text", text: "boom" }],
  }));
  h.append(update("tool_call_update", { toolCallId: "t1", status: "completed" }));
  const tc = h.snapshot().toolCalls[0]!;
  assert.equal(tc.status, "failed", "late completed must not overwrite failed");
  assert.equal(tc.error, "boom");
});

test("terminal status is sticky in the other direction — a late failed after completed stays completed", () => {
  const h = new SessionHistory(SID);
  h.append(update("tool_call", { toolCallId: "t1", status: "pending" }));
  h.append(update("tool_call_update", {
    toolCallId: "t1",
    status: "completed",
    rawOutput: { ok: true },
  }));
  h.append(update("tool_call_update", {
    toolCallId: "t1",
    status: "failed",
    content: [{ type: "text", text: "late failure" }],
  }));
  const tc = h.snapshot().toolCalls[0]!;
  assert.equal(tc.status, "completed", "late failed must not overwrite completed");
  assert.deepEqual(tc.rawOutput, { ok: true }, "payload from completed is preserved");
  assert.equal(tc.error, null, "no error string is set when starting terminal was completed");
});

test("unknown tool_call_update status is dropped — state stays where it was", () => {
  // The tool-call state machine only declares transitions for the four
  // canonical statuses. An unrecognized status (e.g. a future `cancelled`)
  // is silently ignored by the machine, so the reducer leaves `call.status`
  // at its prior value rather than letting a typo blast through.
  const h = new SessionHistory(SID);
  h.append(update("tool_call", { toolCallId: "t1", status: "pending" }));
  h.append(update("tool_call_update", { toolCallId: "t1", status: "in_progress" }));
  h.append(update("tool_call_update", {
    toolCallId: "t1",
    status: "cancelled" as unknown as "completed", // intentionally unknown
  }));
  const tc = h.snapshot().toolCalls[0]!;
  assert.equal(tc.status, "in_progress");
});

test("resetActiveParts forces a fresh part on the next delta", () => {
  const h = new SessionHistory(SID);
  h.append(update("agent_message_chunk", { content: { text: "turn 1" } }));
  h.resetActiveParts();
  h.append(update("agent_message_chunk", { content: { text: "turn 2" } }));
  const parts = h.snapshot().parts;
  assert.equal(parts.length, 2, "turn boundary must open a new part");
  assert.equal(parts[0]!.text, "turn 1");
  assert.equal(parts[1]!.text, "turn 2");
});

test("snapshot exposes insertionOrder and syntheticPartCounter for hydration", () => {
  const h = new SessionHistory(SID);
  h.append(update("user_message_chunk", { content: { text: "hi" } }));
  h.append(update("tool_call", { toolCallId: "t1", status: "pending" }));
  h.append(update("agent_message_chunk", { content: { text: "done" } }));
  const snap = h.snapshot();
  assert.equal(snap.insertionOrder.length, 3);
  assert.equal(snap.insertionOrder[0]!.kind, "part");
  assert.equal(snap.insertionOrder[1]!.kind, "tool");
  assert.equal(snap.insertionOrder[2]!.kind, "part");
  assert.ok(snap.syntheticPartCounter >= 2);
});

test("removeFromPart clears active-part tracker pointing into the removed tail", () => {
  const h = new SessionHistory(SID);
  h.append(update("agent_message_chunk", { content: { text: "one" } }));
  h.append(update("agent_message_chunk", { content: { text: " two" } })); // same synthetic part
  const firstPartId = h.snapshot().parts[0]!.id;
  h.removeFromPart(firstPartId);
  // After revert, a fresh delta must open a new part (not dereference a deleted id).
  h.append(update("agent_message_chunk", { content: { text: "after-revert" } }));
  const parts = h.snapshot().parts;
  assert.equal(parts.length, 1);
  assert.equal(parts[0]!.text, "after-revert");
});

test("integration: a seven-tool-call turn reduces to seven toolCalls", () => {
  const h = new SessionHistory(SID);
  for (let i = 1; i <= 7; i++) {
    h.append(update("tool_call", { toolCallId: `t${i}`, title: `tool-${i}`, status: "pending" }));
    h.append(update("tool_call_update", { toolCallId: `t${i}`, status: "in_progress" }));
    h.append(update("tool_call_update", { toolCallId: `t${i}`, status: "completed" }));
  }
  const snap = h.snapshot();
  assert.equal(snap.toolCalls.length, 7);
  assert.ok(snap.toolCalls.every((c) => c.status === "completed"));
});
