---
title: Headless probe drivers must match browser request semantics
date: 2026-04-22
category: best-practices
module: acp-poc/bridge
problem_type: best_practice
component: testing_framework
severity: medium
applies_when:
  - "A server has a real-browser client AND a headless test driver hitting the same routes"
  - "Probes are built on Node fetch, curl, axios, or similar where header defaults do not mirror browsers"
  - "Routes are gated by header-based middleware (CORS, Origin/CSRF, User-Agent checks)"
  - "Before shipping any change that touches request-gating middleware"
tags:
  - testing
  - sse
  - eventsource
  - probe-harness
  - fetch-spec
  - origin-header
  - browser-parity
related_components:
  - tooling
---

# Headless probe drivers must match browser request semantics

## Context

In this project's ACP bridge PoC, the `probe.ts` headless driver and a real browser hit the same `/events` SSE endpoint on the same bridge — but the probe passed while the browser failed with `[SSE disconnected]`. The divergence was a bug in the CSRF middleware (see the [origin-header-csrf-blocks-sse-eventsource](../integration-issues/origin-header-csrf-blocks-sse-eventsource-2026-04-22.md) learning), but the *reason the probe didn't catch it* is the subject of this doc: the probe's `fetch()` call sent an explicit `Origin: http://127.0.0.1:3001` header on every request, mimicking a cross-origin browser GET. A real browser performing the equivalent same-origin GET via `EventSource` omits `Origin` per the [Fetch spec](https://fetch.spec.whatwg.org/#http-origin-header).

The practical impact: every bug caused by the difference between "headers the probe sends" and "headers the browser sends" is invisible to the test suite. The harness is generating false confidence on routes it does appear to exercise. A security-middleware bug that breaks SSE in production slipped through because the probe said "200 OK" for requests the browser couldn't make.

## Guidance

A headless probe that tests endpoints also reachable by a browser must either (a) replicate the browser's header semantics exactly for each request type, or (b) be run **in addition to** a real-browser check for at least the happy path.

Concretely, before shipping any probe driver that claims parity with a browser client:

1. **Audit what the browser sends on each route.** Open the browser's DevTools Network panel on the actual client page, inspect the request headers for each endpoint (the exact same URL the probe hits), and list what's present vs absent. Key headers where browsers diverge from raw `fetch`/curl:

   | Header | Same-origin GET (browser) | Same-origin POST (browser) | Cross-origin (any) | Raw `fetch()` in Node |
   |---|---|---|---|---|
   | `Origin` | absent | present | present | absent (unless set) |
   | `Referer` | present (the page URL) | present | present | absent |
   | `Sec-Fetch-*` | present (CORS mode, dest, etc.) | present | present | absent |
   | `Accept` | `text/event-stream` for EventSource | `*/*` for fetch() | varies | `*/*` default |
   | `User-Agent` | real UA | real UA | real UA | Node/undici UA |
   | `Cookie` | present if scoped | present if scoped | same-site rules | never (unless set) |

2. **Write the probe to match the target case, not the most-convenient-default case.** If a probe is testing "same-origin EventSource on /events" → omit `Origin`, set `Accept: text/event-stream`. If it's testing "same-origin POST on /rpc" → set `Origin: <allowed>`, `Content-Type: application/json`. If it's testing a cross-origin attacker → set `Origin: http://evil.example`. Don't let Node's defaults be the arbiter.

3. **Add at least one real-browser E2E check.** Playwright, Puppeteer, or a simple curl script that deliberately mimics browser behavior (e.g. `curl` with `-H 'Sec-Fetch-Site: same-origin'` and no `Origin` for same-origin GET). Run it in CI or as a pre-release gate. This catches the class of bugs where the probe's header shape accidentally diverges.

4. **Annotate the probe with the request shape it's testing.** A comment above each probe function naming the browser scenario it simulates is maintenance insurance — future changes to the probe will know what invariant to preserve:

   ```ts
   // Simulates: browser EventSource on /events (same-origin GET).
   // Per Fetch spec: no Origin header, Accept: text/event-stream.
   async function probeSse(sessionId: string) { ... }
   ```

## Why This Matters

The cost of this kind of divergence is asymmetric. When the probe *over*-includes a header the browser omits, the server may accept the request for the wrong reason (e.g. the probe looks like a legitimate cross-origin call, not a same-origin browser). The server-side handler then runs code paths the browser would never reach, which means:

- **Header-gated bugs are invisible.** Origin/CSRF middleware, CORS preflight logic, `Sec-Fetch-*` checks, User-Agent gates — none of these surface in probe output when the probe sends a different header set than the browser.
- **False confidence compounds.** A green probe suite combined with "let's not bother manually testing the browser" is how production learns about the bug.
- **The divergence is almost always silent.** There's no "wrong-header" log line; the server just serves a different response path. You find out via a user screenshot, not a test failure.

The headless-vs-browser asymmetry is not a Node problem or a curl problem — it's a **spec-compliance surface** every test harness has to think about. Treat probe drivers like unit tests in a language with a VM: the thing running your code is not the thing running the production code, and any behavior you rely on must be mirrored deliberately.

## When to Apply

- Any project where headless tests and a real browser client talk to the same endpoints.
- Any change to middleware that reads request headers (`Origin`, `Referer`, `User-Agent`, `Accept`, `Authorization`, `Sec-Fetch-*`, `Cookie`).
- Any bridge / proxy / API gateway you're building that serves both browsers and non-browser callers.
- Any time a probe suite reports green while a manual browser check surfaces an error — the first thing to check is whether the probe's headers match the browser's for the failing route.

## Examples

### Before (the bug that shipped)

```ts
// probe.ts — current form
async function rpc<T>(body: unknown): Promise<RpcResult<T>> {
  const res = await fetch(`${BASE}/rpc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: ORIGIN,       // ← correct for POST
      Host: HOST_HDR,
    },
    body: JSON.stringify(body),
  });
  // ...
}

async function openEvents(sessionId: string, onFrame: (...) => void, abort: AbortController) {
  const res = await fetch(
    `${BASE}/events?sessionId=${encodeURIComponent(sessionId)}`,
    {
      headers: { Origin: ORIGIN, Host: HOST_HDR },  // ← wrong: real EventSource omits Origin
      signal: abort.signal,
    },
  );
  // ...
}
```

Both request types share the same header set. The probe passes. The browser's real EventSource (same-origin GET, no `Origin` header) gets 403 from a middleware the probe's GET traversed cleanly.

### After (probe with browser-accurate semantics)

```ts
// Simulates: browser fetch() on /rpc (same-origin POST).
// Per Fetch spec: Origin header present; Content-Type set for JSON bodies.
async function probeRpc<T>(body: unknown): Promise<RpcResult<T>> {
  const res = await fetch(`${BASE}/rpc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: ORIGIN,
      Host: HOST_HDR,
    },
    body: JSON.stringify(body),
  });
  // ...
}

// Simulates: browser EventSource on /events (same-origin GET).
// Per Fetch spec: NO Origin header; Accept: text/event-stream.
async function probeSse(sessionId: string, onFrame: (...) => void, abort: AbortController) {
  const res = await fetch(
    `${BASE}/events?sessionId=${encodeURIComponent(sessionId)}`,
    {
      headers: {
        Host: HOST_HDR,
        Accept: "text/event-stream",
        // No Origin — same-origin GET per Fetch spec.
      },
      signal: abort.signal,
    },
  );
  // ...
}

// Additionally: one cross-origin-attacker probe asserts the 403 path.
async function probeSseCrossOrigin(sessionId: string): Promise<number> {
  const res = await fetch(`${BASE}/events?sessionId=${sessionId}`, {
    headers: {
      Host: HOST_HDR,
      Accept: "text/event-stream",
      Origin: "http://evil.example",  // ← simulates the attacker browser would actually send this
    },
  });
  return res.status; // expect 403
}
```

### Diagnosis heuristic (copy this into the README of any project with a probe + browser)

> When a probe suite passes but the browser shows a transport error (SSE disconnect, CORS error, 403 that never logs server-side), the first 30-second check is: `curl` the failing route once with the probe's exact headers, then again with only what a real browser would send. If the responses differ, the probe and the browser are talking to different code paths in the server, and the probe has been lying to you about the route's health.

## Related

- [Origin-header CSRF blocks SSE EventSource](../integration-issues/origin-header-csrf-blocks-sse-eventsource-2026-04-22.md) — the specific bug this practice would have caught
- Fetch spec, [§ HTTP Origin header](https://fetch.spec.whatwg.org/#http-origin-header)
- MDN, [EventSource same-origin behavior](https://developer.mozilla.org/en-US/docs/Web/API/EventSource)
