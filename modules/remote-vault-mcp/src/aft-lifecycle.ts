import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { isHarnessGuardsEnabledFromEnv } from "./harness-guards.js";

export type AutoInspectMode = "off" | "errors" | "always";
export type LifecycleContentBlock = CallToolResult["content"][number];

export interface AftInvokeResult {
  readonly isError?: boolean;
  readonly content?: readonly LifecycleContentBlock[];
}

export type AftToolInvoker = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  projectRoot: string
) => Promise<AftInvokeResult>;

export interface AftLifecycleConfig {
  readonly autoInspect: AutoInspectMode;
  readonly bgDrain: boolean;
  readonly conflictsHint: boolean;
  readonly shutdownKillBg: boolean;
  readonly invoke: AftToolInvoker;
}

export interface AfterToolLifecycleInput {
  readonly toolName: string;
  readonly toolArgs: Readonly<Record<string, unknown>>;
  readonly projectRoot: string;
  readonly isError: boolean;
  readonly content: readonly LifecycleContentBlock[];
}

export interface AftLifecycle {
  readonly autoInspect: AutoInspectMode;
  afterTool(input: AfterToolLifecycleInput): Promise<LifecycleContentBlock[]>;
  cleanup(): Promise<void>;
}

const MUTATING_TOOLS = new Set(["edit", "write", "patch", "ast_replace", "move"]);
const STATUS_BAR_RE = /\[AFT\s+E(\d+|\?)\s+W(\d+|\?)/;
const MERGE_CONFLICT_RE =
  /CONFLICT\s*\([^)]+\):|Automatic merge failed; fix conflicts|Unmerged paths:|<<<<<<<\s/;
const TASK_ID_RE =
  /\[task\s+([a-zA-Z0-9_-]+)\]|"task_id"\s*:\s*"([^"]+)"|\btaskId\s*[:=]\s*([a-zA-Z0-9_-]+)/;
const TERMINAL_STATUS_RE =
  /\b(?:status\s*[:=]\s*(?:completed|exited|failed|killed|timed_out)|exit[_ ]code\s*[:=]\s*-?\d+)\b/i;

function assertNever(value: never): never {
  throw new Error(`Unexpected autoInspect mode: ${String(value)}`);
}

function parseBoolEnv(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value.trim() === "") return defaultValue;
  const normalized = value.trim().toLowerCase();
  return normalized !== "0" && normalized !== "false";
}

export function parseAutoInspectMode(
  env: Readonly<Record<string, string | undefined>> = process.env
): AutoInspectMode {
  const raw = env.AFT_AUTO_INSPECT?.trim().toLowerCase();
  if (raw === "off" || raw === "errors" || raw === "always") return raw;
  return isHarnessGuardsEnabledFromEnv(env) ? "errors" : "off";
}

function extractText(blocks: readonly LifecycleContentBlock[]): string {
  return blocks
    .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function appendTextBlock(
  blocks: readonly LifecycleContentBlock[],
  suffix: string
): LifecycleContentBlock[] {
  if (!suffix) return [...blocks];
  const copy = [...blocks];
  const lastIndex = copy.length - 1;
  const last = lastIndex >= 0 ? copy[lastIndex] : undefined;
  if (last && last.type === "text" && typeof last.text === "string") {
    copy[lastIndex] = { ...last, text: `${last.text}\n${suffix}`.trim() };
    return copy;
  }
  copy.push({ type: "text", text: suffix });
  return copy;
}

function extractEditedPath(toolArgs: Readonly<Record<string, unknown>>): string | null {
  for (const key of ["path", "destination", "file_path"] as const) {
    const candidate = toolArgs[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
  }
  return null;
}

function parseStatusErrors(text: string): number {
  const match = STATUS_BAR_RE.exec(text);
  if (!match || !match[1] || match[1] === "?") return 0;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function extractTaskId(text: string): string | null {
  const match = TASK_ID_RE.exec(text);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? null;
}

function shouldRunAutoInspect(mode: AutoInspectMode, responseText: string): boolean {
  switch (mode) {
    case "off":
      return false;
    case "always":
      return true;
    case "errors":
      return parseStatusErrors(responseText) > 0;
    default:
      return assertNever(mode);
  }
}

export function createAftLifecycle(config: AftLifecycleConfig): AftLifecycle {
  const activeBgTasks = new Map<string, string>();

  async function maybeAutoInspect(
    input: AfterToolLifecycleInput,
    combinedText: string
  ): Promise<string> {
    if (input.isError || !MUTATING_TOOLS.has(input.toolName)) return "";
    if (!shouldRunAutoInspect(config.autoInspect, combinedText)) return "";
    const editedPath = extractEditedPath(input.toolArgs);
    if (!editedPath) return "";
    try {
      const reply = await config.invoke(
        "inspect",
        { scope: [editedPath], sections: ["diagnostics"] },
        input.projectRoot
      );
      const summary = reply.content ? extractText(reply.content).trim() : "";
      if (!summary) return "";
      const clipped = summary.length > 4000 ? `${summary.slice(0, 4000)}\n[truncated]` : summary;
      return `[aft:auto-inspect] (${editedPath})\n${clipped}`;
    } catch (err) {
      if (err instanceof Error) return "";
      throw err;
    }
  }

  function updateTrackedBgTasks(input: AfterToolLifecycleInput, combinedText: string): string | null {
    if (input.toolName === "bash" && !input.isError) {
      const isBg = input.toolArgs.background === true || /\bpromoted to background\b/i.test(combinedText);
      const taskId = extractTaskId(combinedText);
      if (isBg && taskId) {
        activeBgTasks.set(taskId, input.projectRoot);
        return taskId;
      }
      return null;
    }
    if (input.toolName === "bash_kill" || input.toolName === "bash_status") {
      const argTaskId = typeof input.toolArgs.taskId === "string" ? input.toolArgs.taskId : null;
      if (argTaskId && (input.toolName === "bash_kill" || TERMINAL_STATUS_RE.test(combinedText))) {
        activeBgTasks.delete(argTaskId);
      }
    }
    return null;
  }

  async function drainCompletedBgTasks(
    input: AfterToolLifecycleInput,
    justSpawnedTaskId: string | null
  ): Promise<string> {
    if (!config.bgDrain || activeBgTasks.size === 0) return "";
    if (input.toolName === "bash_status" || input.toolName === "bash_kill") return "";
    const notices: string[] = [];
    for (const [taskId, taskRoot] of [...activeBgTasks.entries()]) {
      if (taskId === justSpawnedTaskId) continue;
      try {
        const reply = await config.invoke("bash_status", { taskId }, taskRoot);
        const text = reply.content ? extractText(reply.content).trim() : "";
        if (text && TERMINAL_STATUS_RE.test(text)) {
          activeBgTasks.delete(taskId);
          const preview = text.length > 1200 ? `${text.slice(0, 1200)}\n[truncated]` : text;
          notices.push(`[background task ${taskId} finished]\n${preview}`);
        }
      } catch (err) {
        if (err instanceof Error) continue;
        throw err;
      }
    }
    if (notices.length === 0) return "";
    return `<system-reminder>\n${notices.join("\n\n")}\n</system-reminder>`;
  }

  return {
    autoInspect: config.autoInspect,

    async afterTool(input: AfterToolLifecycleInput): Promise<LifecycleContentBlock[]> {
      let blocks = [...input.content];
      const baseText = extractText(blocks);

      if (config.conflictsHint && input.toolName === "bash" && MERGE_CONFLICT_RE.test(baseText)) {
        blocks = appendTextBlock(
          blocks,
          "[aft] Merge conflicts detected — use aft_conflicts to inspect all conflict regions in one call."
        );
      }

      const inspectBanner = await maybeAutoInspect(input, baseText);
      if (inspectBanner) blocks = appendTextBlock(blocks, inspectBanner);

      const justSpawnedTaskId = updateTrackedBgTasks(input, baseText);
      const bgBanner = await drainCompletedBgTasks(input, justSpawnedTaskId);
      if (bgBanner) blocks = appendTextBlock(blocks, bgBanner);

      return blocks;
    },

    async cleanup(): Promise<void> {
      if (!config.shutdownKillBg || activeBgTasks.size === 0) return;
      const pending = [...activeBgTasks.entries()];
      activeBgTasks.clear();
      for (const [taskId, taskRoot] of pending) {
        try {
          await config.invoke("bash_kill", { taskId }, taskRoot);
        } catch (err) {
          if (err instanceof Error) continue;
          throw err;
        }
      }
    },
  };
}

export function createAftLifecycleFromEnv(
  invoke: AftToolInvoker,
  env: Readonly<Record<string, string | undefined>> = process.env
): AftLifecycle {
  return createAftLifecycle({
    autoInspect: parseAutoInspectMode(env),
    bgDrain: parseBoolEnv(env.AFT_BG_DRAIN, true),
    conflictsHint: parseBoolEnv(env.AFT_CONFLICTS_HINT, true),
    shutdownKillBg: parseBoolEnv(env.AFT_SHUTDOWN_KILL_BG, true),
    invoke,
  });
}
