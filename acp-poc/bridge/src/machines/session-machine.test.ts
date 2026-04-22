// Pure unit tests for the bridge session lifecycle machine.
//
// These tests drive the machine via `createActor(...).start()` and send
// synthetic events — no stdio, no WS, no timers. The goal is to pin down the
// transition table so a future contributor catches a regression at test time
// rather than by a missed `if (!alreadyTerminal)` in review.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createActor } from "xstate";
import { sessionMachine } from "./session-machine.ts";

function start() {
  return createActor(sessionMachine).start();
}

test("initial state is noSession with empty context", () => {
  const a = start();
  const s = a.getSnapshot();
  assert.equal(s.value, "noSession");
  assert.equal(s.context.sessionId, null);
  assert.equal(s.context.newResponse, null);
  assert.equal(s.context.history, null);
  assert.equal(s.context.wsClients.size, 0);
});

test("SESSION_NEW_REQUESTED moves noSession → creatingSession", () => {
  const a = start();
  a.send({ type: "SESSION_NEW_REQUESTED" });
  assert.equal(a.getSnapshot().value, "creatingSession");
});

test("SESSION_NEW_SETTLED from creatingSession → active with context populated", () => {
  const a = start();
  a.send({ type: "SESSION_NEW_REQUESTED" });
  a.send({
    type: "SESSION_NEW_SETTLED",
    sessionId: "ses_abc",
    newResponse: { sessionId: "ses_abc", hello: "world" },
  });
  const s = a.getSnapshot();
  assert.ok(s.matches("active"));
  assert.equal(s.context.sessionId, "ses_abc");
  assert.deepEqual(s.context.newResponse, {
    sessionId: "ses_abc",
    hello: "world",
  });
  assert.ok(s.context.history, "history instance should be minted");
  assert.equal(s.context.history!.sessionId, "ses_abc");
});

test("SESSION_NEW_FAILED from creatingSession → noSession with context unchanged", () => {
  const a = start();
  a.send({ type: "SESSION_NEW_REQUESTED" });
  a.send({ type: "SESSION_NEW_FAILED", error: "boom" });
  const s = a.getSnapshot();
  assert.equal(s.value, "noSession");
  assert.equal(s.context.sessionId, null);
  assert.equal(s.context.history, null);
});

test("active entry puts both parallel children in their initial states", () => {
  const a = start();
  a.send({ type: "SESSION_NEW_REQUESTED" });
  a.send({
    type: "SESSION_NEW_SETTLED",
    sessionId: "ses_x",
    newResponse: {},
  });
  const s = a.getSnapshot();
  assert.ok(s.matches({ active: { turnFSM: "idle" } }));
  assert.ok(s.matches({ active: { planSynthFSM: "awaitingSignal" } }));
});

test("PROMPT_STARTED → PROMPT_SETTLED cycles turnFSM through inFlight and back", () => {
  const a = start();
  a.send({ type: "SESSION_NEW_REQUESTED" });
  a.send({
    type: "SESSION_NEW_SETTLED",
    sessionId: "ses_x",
    newResponse: {},
  });
  a.send({ type: "PROMPT_STARTED" });
  assert.ok(a.getSnapshot().matches({ active: { turnFSM: "inFlight" } }));
  a.send({ type: "PROMPT_SETTLED" });
  assert.ok(a.getSnapshot().matches({ active: { turnFSM: "idle" } }));
});

test("REAL_PLAN_FRAME flips planSynthFSM to realPlanSeen; PROMPT_SETTLED resets", () => {
  const a = start();
  a.send({ type: "SESSION_NEW_REQUESTED" });
  a.send({
    type: "SESSION_NEW_SETTLED",
    sessionId: "ses_x",
    newResponse: {},
  });
  a.send({ type: "PROMPT_STARTED" });
  a.send({ type: "REAL_PLAN_FRAME" });
  assert.ok(
    a.getSnapshot().matches({ active: { planSynthFSM: "realPlanSeen" } }),
  );
  a.send({ type: "PROMPT_SETTLED" });
  assert.ok(
    a.getSnapshot().matches({ active: { planSynthFSM: "awaitingSignal" } }),
  );
});

test("planSynthFSM resets correctly across two full turns (turn 2 can latch independently)", () => {
  // Regression guard for the cross-turn latch bug: a REAL_PLAN_FRAME in
  // turn 1 must not persist into turn 2. Turn 2 should start in
  // awaitingSignal and be free to flip to realPlanSeen again.
  const a = start();
  a.send({ type: "SESSION_NEW_REQUESTED" });
  a.send({
    type: "SESSION_NEW_SETTLED",
    sessionId: "ses_x",
    newResponse: {},
  });

  // Turn 1
  a.send({ type: "PROMPT_STARTED" });
  a.send({ type: "REAL_PLAN_FRAME" });
  assert.ok(
    a.getSnapshot().matches({ active: { planSynthFSM: "realPlanSeen" } }),
  );
  a.send({ type: "PROMPT_SETTLED" });

  // Turn 2 must begin in awaitingSignal
  a.send({ type: "PROMPT_STARTED" });
  assert.ok(
    a.getSnapshot().matches({ active: { planSynthFSM: "awaitingSignal" } }),
  );
  // And can independently flip to realPlanSeen
  a.send({ type: "REAL_PLAN_FRAME" });
  assert.ok(
    a.getSnapshot().matches({ active: { planSynthFSM: "realPlanSeen" } }),
  );
});

test("AGENT_DIED from active → noSession and clears all session context", () => {
  const a = start();
  a.send({ type: "SESSION_NEW_REQUESTED" });
  a.send({
    type: "SESSION_NEW_SETTLED",
    sessionId: "ses_x",
    newResponse: { sessionId: "ses_x" },
  });
  a.send({ type: "PROMPT_STARTED" }); // mid-turn death must also clean up
  a.send({ type: "AGENT_DIED" });
  const s = a.getSnapshot();
  assert.equal(s.value, "noSession");
  assert.equal(s.context.sessionId, null);
  assert.equal(s.context.newResponse, null);
  assert.equal(s.context.history, null);
  assert.equal(s.context.wsClients.size, 0);
});

test("WS_CLIENT_ATTACHED and WS_CLIENT_DETACHED update wsClients in every state", () => {
  const a = start();
  // Fake WS handles (we only need Set.add/delete semantics to work).
  const ws1 = { readyState: 1 } as unknown as WebSocket;
  const ws2 = { readyState: 1 } as unknown as WebSocket;

  // noSession — a client that opens before session/new can still attach.
  a.send({ type: "WS_CLIENT_ATTACHED", ws: ws1 });
  assert.equal(a.getSnapshot().context.wsClients.size, 1);

  // Bring the session up; client stays attached.
  a.send({ type: "SESSION_NEW_REQUESTED" });
  a.send({
    type: "SESSION_NEW_SETTLED",
    sessionId: "ses_x",
    newResponse: {},
  });
  assert.equal(a.getSnapshot().context.wsClients.size, 1);

  // Second client in active state.
  a.send({ type: "WS_CLIENT_ATTACHED", ws: ws2 });
  assert.equal(a.getSnapshot().context.wsClients.size, 2);

  // Detach one; the other remains.
  a.send({ type: "WS_CLIENT_DETACHED", ws: ws1 });
  assert.equal(a.getSnapshot().context.wsClients.size, 1);
  assert.ok(a.getSnapshot().context.wsClients.has(ws2));

  // Agent death clears the set (browsers observe close via their own event
  // loop; the machine no longer tracks them).
  a.send({ type: "AGENT_DIED" });
  assert.equal(a.getSnapshot().context.wsClients.size, 0);
});

test("double SESSION_NEW_REQUESTED is a no-op (machine stays in creatingSession)", () => {
  // This is the replacement for the old `sessionNewInFlight` Promise guard:
  // a second concurrent caller's event arrives while we're still in
  // `creatingSession`. The transition is not declared, so XState drops it
  // silently — the state stays put and the second caller simply subscribes
  // to the eventual transition out of creatingSession (handled in index.ts).
  const a = start();
  a.send({ type: "SESSION_NEW_REQUESTED" });
  a.send({ type: "SESSION_NEW_REQUESTED" });
  assert.equal(a.getSnapshot().value, "creatingSession");
});

test("events invalid in the current state are ignored (e.g. REAL_PLAN_FRAME in noSession)", () => {
  const a = start();
  const before = a.getSnapshot().value;
  a.send({ type: "REAL_PLAN_FRAME" });
  a.send({ type: "PROMPT_STARTED" });
  a.send({ type: "PROMPT_SETTLED" });
  assert.equal(a.getSnapshot().value, before);
});

// `ws` type import guard — only used at compile time. Kept here to match the
// production module's imports.
type WebSocket = import("ws").WebSocket;
