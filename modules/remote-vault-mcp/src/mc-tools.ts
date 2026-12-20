import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { resolveProjectIdentity } from "./mc-identity.js";
import { MagicContextStore } from "./mc-store.js";
import { MEMORY_CATEGORIES, NOTE_FILTERS, SEARCH_SOURCES } from "./mc-types.js";
import { withToolTelemetry, type TelemetryEmitter } from "./telemetry.js";

export interface RegisterMcToolsOptions {
  readonly store?: MagicContextStore;
  readonly getDefaultProjectRoot?: () => string | undefined;
  readonly telemetry?: TelemetryEmitter;
}

function resolveEffectiveRoot(
  explicitRoot: string | undefined,
  getDefault: (() => string | undefined) | undefined
): string {
  const root = explicitRoot?.trim() || getDefault?.()?.trim();
  if (!root) {
    throw new Error("projectRoot is required for Magic Context project-scoped calls.");
  }
  return root;
}

function textResult(text: string, isError = false): { isError?: boolean; content: Array<{ type: "text"; text: string }> } {
  return isError ? { isError: true, content: [{ type: "text", text }] } : { content: [{ type: "text", text }] };
}

export function registerMagicContextTools(
  server: McpServer,
  options: RegisterMcToolsOptions = {}
): MagicContextStore {
  const store = options.store ?? new MagicContextStore();

  server.tool(
    "ctx_bootstrap",
    "Load active Magic Context project memories, user profile, ready smart notes, and project doc excerpts for a repository.",
    {
      projectRoot: z.string().optional().describe("Absolute project root path."),
    },
    async ({ projectRoot }) =>
      withToolTelemetry(options.telemetry, "ctx_bootstrap", "mc", async () => {
        try {
          const root = resolveEffectiveRoot(projectRoot, options.getDefaultProjectRoot);
          const identity = resolveProjectIdentity(root);
          const result = store.bootstrap(identity, root);
          return textResult(result.text);
        } catch (err) {
          if (err instanceof Error) return textResult(err.message, true);
          throw err;
        }
      })
  );

  server.tool(
    "ctx_memory",
    "Write, update, archive, merge, or get durable project-scoped Magic Context memories shared across OpenCode, Pi, Antigravity, and Gemini.",
    {
      projectRoot: z.string().optional().describe("Absolute project root path."),
      action: z.enum(["write", "update", "archive", "merge", "get"]).describe("Memory operation."),
      category: z.enum(MEMORY_CATEGORIES).optional().describe("Category for write/merge/update."),
      content: z.string().optional().describe("Memory content for write/update/merge."),
      ids: z.array(z.number().int().positive()).optional().describe("Target memory IDs for get/update/archive/merge."),
      superseded_by: z.number().int().positive().optional().describe("Replacement memory ID when archiving."),
    },
    async (args) =>
      withToolTelemetry(options.telemetry, "ctx_memory", "mc", async () => {
        try {
          const root = resolveEffectiveRoot(args.projectRoot, options.getDefaultProjectRoot);
          const identity = resolveProjectIdentity(root);
          if (args.action === "write") {
            if (!args.category || !args.content) return textResult("write requires category and content.", true);
            const res = store.memory(identity, { action: "write", category: args.category, content: args.content });
            return textResult(JSON.stringify(res, null, 2), !res.ok);
          }
          if (args.action === "update") {
            if (!args.ids?.length || !args.content) return textResult("update requires ids and content.", true);
            const res = store.memory(identity, {
              action: "update",
              ids: args.ids,
              content: args.content,
              ...(args.category ? { category: args.category } : {}),
            });
            return textResult(JSON.stringify(res, null, 2), !res.ok);
          }
          if (args.action === "archive") {
            if (!args.ids?.length) return textResult("archive requires ids.", true);
            const res = store.memory(identity, {
              action: "archive",
              ids: args.ids,
              ...(args.superseded_by ? { superseded_by: args.superseded_by } : {}),
            });
            return textResult(JSON.stringify(res, null, 2), !res.ok);
          }
          if (args.action === "merge") {
            if (!args.ids?.length || !args.category || !args.content) {
              return textResult("merge requires ids (2+), category, and content.", true);
            }
            const res = store.memory(identity, {
              action: "merge",
              ids: args.ids,
              category: args.category,
              content: args.content,
            });
            return textResult(JSON.stringify(res, null, 2), !res.ok);
          }
          if (!args.ids?.length) return textResult("get requires ids.", true);
          const res = store.memory(identity, { action: "get", ids: args.ids });
          return textResult(JSON.stringify(res, null, 2), !res.ok);
        } catch (err) {
          if (err instanceof Error) return textResult(err.message, true);
          throw err;
        }
      })
  );

  server.tool(
    "ctx_search",
    "Search across Magic Context memories, notes, primers, git commits, and archived conversation messages.",
    {
      projectRoot: z.string().optional().describe("Absolute project root path."),
      query: z.string().min(1).describe("Search query terms."),
      limit: z.number().int().positive().max(50).optional().describe("Maximum results (default 10)."),
      from: z.string().optional().describe("Earliest YYYY-MM-DD date bound."),
      to: z.string().optional().describe("Latest YYYY-MM-DD date bound."),
      sources: z.array(z.enum(SEARCH_SOURCES)).optional().describe("Restrict search to specific sources."),
    },
    async (args) =>
      withToolTelemetry(options.telemetry, "ctx_search", "mc", async () => {
        try {
          const root = resolveEffectiveRoot(args.projectRoot, options.getDefaultProjectRoot);
          const identity = resolveProjectIdentity(root);
          const res = store.search(identity, {
            query: args.query,
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
            ...(args.from !== undefined ? { from: args.from } : {}),
            ...(args.to !== undefined ? { to: args.to } : {}),
            ...(args.sources !== undefined ? { sources: args.sources } : {}),
          });
          return textResult(JSON.stringify(res, null, 2));
        } catch (err) {
          if (err instanceof Error) return textResult(err.message, true);
          throw err;
        }
      })
  );

  server.tool(
    "ctx_note",
    "Write, read, update, or dismiss Magic Context session notes and dreamer-evaluated smart notes.",
    {
      projectRoot: z.string().optional().describe("Absolute project root path."),
      action: z.enum(["write", "read", "update", "dismiss"]).describe("Note operation."),
      content: z.string().optional().describe("Note content."),
      surface_condition: z.string().optional().describe("Condition for a smart note to surface."),
      filter: z.enum(NOTE_FILTERS).optional().describe("Filter for read action."),
      limit: z.number().int().positive().max(100).optional().describe("Max notes to return."),
      offset: z.number().int().min(0).optional().describe("Pagination offset."),
      note_ids: z.array(z.number().int().positive()).optional().describe("Target note IDs for update/dismiss."),
      session_id: z.string().optional().describe("Optional session ID."),
    },
    async (args) =>
      withToolTelemetry(options.telemetry, "ctx_note", "mc", async () => {
        try {
          const root = resolveEffectiveRoot(args.projectRoot, options.getDefaultProjectRoot);
          const identity = resolveProjectIdentity(root);
          if (args.action === "write") {
            if (!args.content) return textResult("write requires content.", true);
            const res = store.note(identity, {
              action: "write",
              content: args.content,
              ...(args.surface_condition ? { surface_condition: args.surface_condition } : {}),
              ...(args.session_id ? { session_id: args.session_id } : {}),
            });
            return textResult(JSON.stringify(res, null, 2), !res.ok);
          }
          if (args.action === "read") {
            const res = store.note(identity, {
              action: "read",
              ...(args.filter ? { filter: args.filter } : {}),
              ...(args.limit !== undefined ? { limit: args.limit } : {}),
              ...(args.offset !== undefined ? { offset: args.offset } : {}),
              ...(args.session_id ? { session_id: args.session_id } : {}),
            });
            return textResult(JSON.stringify(res, null, 2), !res.ok);
          }
          if (args.action === "update") {
            if (!args.note_ids?.length) return textResult("update requires note_ids.", true);
            const res = store.note(identity, {
              action: "update",
              note_ids: args.note_ids,
              ...(args.content ? { content: args.content } : {}),
              ...(args.surface_condition ? { surface_condition: args.surface_condition } : {}),
            });
            return textResult(JSON.stringify(res, null, 2), !res.ok);
          }
          if (!args.note_ids?.length) return textResult("dismiss requires note_ids.", true);
          const res = store.note(identity, { action: "dismiss", note_ids: args.note_ids });
          return textResult(JSON.stringify(res, null, 2), !res.ok);
        } catch (err) {
          if (err instanceof Error) return textResult(err.message, true);
          throw err;
        }
      })
  );

  server.tool(
    "ctx_expand",
    "Expand a spilled tool output (by spill_id) or archived conversation messages (by session_id and message/start..end).",
    {
      spill_id: z.string().optional().describe("Spill ID emitted by PostToolUse spill reduction."),
      session_id: z.string().optional().describe("Archived session ID from ctx_search."),
      message: z.number().int().positive().optional().describe("Single message ordinal."),
      start: z.number().int().positive().optional().describe("First message ordinal."),
      end: z.number().int().positive().optional().describe("Last message ordinal (inclusive)."),
    },
    async (args) =>
      withToolTelemetry(options.telemetry, "ctx_expand", "mc", async () => {
        const res = store.expand({
          ...(args.spill_id !== undefined ? { spill_id: args.spill_id } : {}),
          ...(args.session_id !== undefined ? { session_id: args.session_id } : {}),
          ...(args.message !== undefined ? { message: args.message } : {}),
          ...(args.start !== undefined ? { start: args.start } : {}),
          ...(args.end !== undefined ? { end: args.end } : {}),
        });
        return textResult(res.ok ? (res.content ?? "") : (res.error ?? "Expand failed."), !res.ok);
      })
  );

  server.tool(
    "ctx_status",
    "Inspect Magic Context database status, memory/note/primer counts, and last Dreamer run for a project.",
    {
      projectRoot: z.string().optional().describe("Absolute project root path."),
    },
    async ({ projectRoot }) =>
      withToolTelemetry(options.telemetry, "ctx_status", "mc", async () => {
        try {
          const root = resolveEffectiveRoot(projectRoot, options.getDefaultProjectRoot);
          const identity = resolveProjectIdentity(root);
          return textResult(JSON.stringify(store.status(identity), null, 2));
        } catch (err) {
          if (err instanceof Error) return textResult(err.message, true);
          throw err;
        }
      })
  );

  return store;
}
