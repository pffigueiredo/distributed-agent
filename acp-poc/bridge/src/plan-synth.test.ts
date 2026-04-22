import { test } from "node:test";
import assert from "node:assert/strict";
import { synthesizeFromToolUpdate } from "./plan-synth.ts";

const SID = "ses_test";

test("completed todowrite with todos[] in rawOutput produces a plan frame", () => {
  const synth = synthesizeFromToolUpdate(
    SID,
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      rawOutput: {
        todos: [
          { title: "A", status: "pending" },
          { title: "B", status: "in_progress" },
        ],
      },
    },
    { toolCallId: "t1", title: "todowrite", rawInput: null },
  );
  assert.ok(synth);
  assert.equal(synth.update.sessionUpdate, "plan");
  assert.equal(synth.update.entries.length, 2);
  assert.equal(synth.update.entries[1]!.status, "in_progress");
  assert.equal(synth.update.isStreaming, false);
});

test("malformed payload returns null", () => {
  const synth = synthesizeFromToolUpdate(
    SID,
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      rawOutput: "not an object",
    },
    { toolCallId: "t1", title: "todowrite", rawInput: null },
  );
  assert.equal(synth, null);
});

test("non-todowrite tool is never translated", () => {
  const synth = synthesizeFromToolUpdate(
    SID,
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      rawOutput: { ok: true },
    },
    { toolCallId: "t1", title: "Read", rawInput: null },
  );
  assert.equal(synth, null);
});

test("running todowrite does not synthesize — only completed does", () => {
  const synth = synthesizeFromToolUpdate(
    SID,
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "in_progress",
      rawOutput: { todos: [{ title: "A", status: "pending" }] },
    },
    { toolCallId: "t1", title: "todowrite", rawInput: null },
  );
  assert.equal(synth, null);
});

test("todos JSON in content[] text block is also accepted", () => {
  const synth = synthesizeFromToolUpdate(
    SID,
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      content: [
        {
          type: "text",
          text: JSON.stringify({
            todos: [{ title: "fix", status: "completed" }],
          }),
        },
      ],
    },
    { toolCallId: "t1", title: "todowrite", rawInput: null },
  );
  assert.ok(synth);
  assert.equal(synth.update.entries[0]!.status, "completed");
});

test("unknown status values fall back to pending", () => {
  const synth = synthesizeFromToolUpdate(
    SID,
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      rawOutput: { todos: [{ title: "A", status: "weird" }] },
    },
    { toolCallId: "t1", title: "todowrite", rawInput: null },
  );
  assert.ok(synth);
  assert.equal(synth.update.entries[0]!.status, "pending");
});

test("todo with only `name` key is accepted as the entry title", () => {
  const synth = synthesizeFromToolUpdate(
    SID,
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      rawOutput: { todos: [{ name: "ship it", status: "pending" }] },
    },
    { toolCallId: "t1", title: "todowrite", rawInput: null },
  );
  assert.ok(synth);
  assert.equal(synth.update.entries[0]!.title, "ship it");
});

test("empty or zero-entry todowrite returns null", () => {
  const synth = synthesizeFromToolUpdate(
    SID,
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      rawOutput: { todos: [] },
    },
    { toolCallId: "t1", title: "todowrite", rawInput: null },
  );
  assert.equal(synth, null);
});
