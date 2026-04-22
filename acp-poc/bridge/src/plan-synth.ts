// Synthesize `sessionUpdate: "plan"` frames from opencode's `todowrite` tool
// output. Origin-doc Row 7 (b): first-class plan emission with extension
// fields (title, isStreaming, per-step error). Third-party ACP clients
// tolerate unknown fields per ACP v1's forward-compat rule.
//
// Pure function for easy testing. Returns null on malformed input so the
// bridge can fail soft — no plan frame emitted, no crash.

import type { PlanEntry } from "./history.ts";

interface ToolCallUpdateFrame {
  sessionUpdate: string;
  toolCallId?: string;
  status?: string;
  rawOutput?: unknown;
  content?: unknown;
  title?: string;
}

interface ToolCallContext {
  toolCallId: string;
  title: string | null;
  rawInput: unknown;
}

export interface PlanFrameParams {
  sessionId: string;
  update: {
    sessionUpdate: "plan";
    title: string;
    entries: PlanEntry[];
    isStreaming: boolean;
  };
}

// Returns a session/update notification params object suitable for
// fanning out on SSE, or null if the update is not a completed todowrite.
export function synthesizeFromToolUpdate(
  sessionId: string,
  update: ToolCallUpdateFrame,
  context: ToolCallContext | null,
): PlanFrameParams | null {
  if (update.sessionUpdate !== "tool_call_update") return null;
  if (update.status !== "completed") return null;

  // Opencode's `todowrite` identifies itself either by tool name in the
  // surrounding tool_call frame or by the presence of a `todos` array in
  // rawOutput. We accept either signal.
  const toolName = inferToolName(context, update);
  const rawOutput = update.rawOutput;
  const todosFromOutput = pickTodos(rawOutput);

  if (toolName !== "todowrite" && !todosFromOutput) return null;

  const todos = todosFromOutput ?? pickTodosFromContent(update.content);
  if (!todos) return null;

  const entries = parseEntries(todos);
  if (entries.length === 0) return null;

  const title =
    pickTitle(rawOutput) ??
    context?.title ??
    (toolName === "todowrite" ? "Plan" : "Plan");

  return {
    sessionId,
    update: {
      sessionUpdate: "plan",
      title,
      entries,
      isStreaming: false,
    },
  };
}

function inferToolName(
  context: ToolCallContext | null,
  update: ToolCallUpdateFrame,
): string | null {
  if (context?.title) {
    const t = context.title.toLowerCase();
    if (t.includes("todowrite") || t === "todo write" || t === "todo_write") {
      return "todowrite";
    }
  }
  const rawInput = context?.rawInput as
    | { tool?: string; name?: string }
    | null
    | undefined;
  if (rawInput?.tool === "todowrite" || rawInput?.name === "todowrite") {
    return "todowrite";
  }
  if (typeof update.title === "string" && update.title.toLowerCase().includes("todowrite")) {
    return "todowrite";
  }
  return null;
}

function pickTodos(rawOutput: unknown): unknown[] | null {
  if (!rawOutput || typeof rawOutput !== "object") return null;
  const out = rawOutput as Record<string, unknown>;
  if (Array.isArray(out.todos)) return out.todos;
  if (Array.isArray(out.entries)) return out.entries;
  if (Array.isArray(out.items)) return out.items;
  return null;
}

function pickTodosFromContent(content: unknown): unknown[] | null {
  if (!Array.isArray(content)) return null;
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const c = item as { type?: string; text?: string };
    if (c.type !== "text" || typeof c.text !== "string") continue;
    try {
      const parsed = JSON.parse(c.text);
      const todos = pickTodos(parsed);
      if (todos) return todos;
    } catch {
      // text block wasn't JSON — try the next.
    }
  }
  return null;
}

function pickTitle(rawOutput: unknown): string | null {
  if (!rawOutput || typeof rawOutput !== "object") return null;
  const out = rawOutput as Record<string, unknown>;
  if (typeof out.title === "string") return out.title;
  if (typeof out.summary === "string") return out.summary;
  if (typeof out.rationale === "string") return out.rationale;
  return null;
}

function parseEntries(todos: unknown[]): PlanEntry[] {
  const entries: PlanEntry[] = [];
  for (const todo of todos) {
    if (!todo || typeof todo !== "object") continue;
    const t = todo as Record<string, unknown>;
    const title = String(
      t.title ?? t.content ?? t.text ?? t.description ?? t.name ?? "",
    ).trim();
    if (!title) continue;
    const rawStatus = String(t.status ?? "pending").toLowerCase();
    const status: PlanEntry["status"] =
      rawStatus === "completed" || rawStatus === "done"
        ? "completed"
        : rawStatus === "in_progress" || rawStatus === "in-progress" || rawStatus === "active"
          ? "in_progress"
          : rawStatus === "failed" || rawStatus === "error"
            ? "failed"
            : "pending";
    entries.push({
      title,
      status,
      error: typeof t.error === "string" ? t.error : null,
    });
  }
  return entries;
}
