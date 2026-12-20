import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export type PreToolGuardDecision =
  | { readonly kind: "allow" }
  | { readonly kind: "deny"; readonly reason: string };

export interface HarnessGuardsConfig {
  readonly enabled: boolean;
  readonly requireReadBeforeWrite?: boolean;
  readonly maxResultChars?: number;
}

export interface PreToolCheckInput {
  readonly toolName: string;
  readonly toolArgs: Readonly<Record<string, unknown>>;
  readonly projectRoot: string;
}

export type McpContentBlock = CallToolResult["content"][number];

export interface PostToolTransformInput {
  readonly toolName: string;
  readonly toolArgs: Readonly<Record<string, unknown>>;
  readonly projectRoot: string;
  readonly isError: boolean;
  readonly content: readonly McpContentBlock[];
}

export interface HarnessGuards {
  readonly enabled: boolean;
  checkBeforeTool(input: PreToolCheckInput): PreToolGuardDecision;
  transformAfterTool(input: PostToolTransformInput): McpContentBlock[];
}

const WRITE_TOOLS = new Set(["write", "edit", "patch"]);
const BASH_FILE_READ_RE =
  /^\s*(?:cat|head|tail|nl|more|less)\s+(?!-)\S+|^\s*(?:grep|egrep|fgrep|rg)\s+[^\n|>&]+|^\s*sed\s+-n\s+/;
const DESTRUCTIVE_SHELL_PATTERNS: readonly RegExp[] = [
  /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/|~|\$HOME|\*)/,
  /\bgit\s+reset\s+--hard\b/,
  /\bgit\s+push\s+(?:--force|-f)\b/,
  /\bgit\s+clean\s+-[a-zA-Z]*f/,
];
const SLOP_COMMENT_PATTERNS: readonly RegExp[] = [
  /\/\/\s*\.\.\.\s*(?:rest of|existing|remaining)\b/i,
  /\/\*\s*\.\.\.\s*(?:rest of|existing|remaining)\b/i,
  /#\s*\.\.\.\s*(?:rest of|existing|remaining)\b/i,
  /\/\/\s*TODO:\s*implement\b/i,
];
const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/g, "Bearer [REDACTED]"],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED:sk]"],
  [/\b(?:gho|ghp|ghu|ghs)_[A-Za-z0-9]{20,}\b/g, "[REDACTED:gh]"],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[REDACTED:gapi]"],
  [/\b[0-9a-f]{64}\b/g, "[REDACTED:hex64]"],
];

export function isHarnessGuardsEnabledFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  const raw = env.AFT_HARNESS_GUARDS?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function resolveCanonicalTarget(rawPath: unknown, projectRoot: string): string | null {
  if (typeof rawPath !== "string" || rawPath.length === 0) return null;
  const expanded = rawPath.replace(/^~(?=$|\/)/, os.homedir());
  const resolved = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(projectRoot, expanded);
  try {
    return fs.realpathSync(resolved);
  } catch (err) {
    if (err instanceof Error) return resolved;
    throw err;
  }
}

export function redactSecrets(text: string): string {
  let current = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    current = current.replace(pattern, replacement);
  }
  return current;
}

function extractWrittenText(toolArgs: Readonly<Record<string, unknown>>): string {
  if (typeof toolArgs.content === "string") return toolArgs.content;
  if (typeof toolArgs.appendContent === "string") return toolArgs.appendContent;
  if (Array.isArray(toolArgs.edits)) return JSON.stringify(toolArgs.edits);
  return "";
}

export function createHarnessGuards(config: HarnessGuardsConfig): HarnessGuards {
  const readPaths = new Set<string>();
  const requireRead = config.requireReadBeforeWrite ?? true;
  const maxResultChars = config.maxResultChars ?? 32000;

  return {
    enabled: config.enabled,

    checkBeforeTool(input: PreToolCheckInput): PreToolGuardDecision {
      if (!config.enabled) return { kind: "allow" };

      if (input.toolName === "bash") {
        const command = typeof input.toolArgs.command === "string" ? input.toolArgs.command : "";
        for (const pattern of DESTRUCTIVE_SHELL_PATTERNS) {
          if (pattern.test(command)) {
            return {
              kind: "deny",
              reason: "[omo-harness] Blocked destructive shell command via aft_bash.",
            };
          }
        }
        if (!/[>|]/.test(command) && BASH_FILE_READ_RE.test(command)) {
          return {
            kind: "deny",
            reason: "[omo-harness] Use aft_read / aft_grep instead of shell cat/head/tail/grep/sed.",
          };
        }
        return { kind: "allow" };
      }

      if (WRITE_TOOLS.has(input.toolName)) {
        const target = resolveCanonicalTarget(input.toolArgs.path, input.projectRoot);
        if (!target) return { kind: "allow" };
        const normalized = target.replace(/\\/g, "/");

        if (normalized.includes("/.omo/notepads/") && input.toolName === "write") {
          return {
            kind: "deny",
            reason: "[omo-harness] .omo/notepads files are append-only; use aft_edit appendContent.",
          };
        }

        if (normalized.includes("/.omo/plans/") && normalized.endsWith(".md")) {
          if (/^\s*-\s*\[\]\s+/m.test(extractWrittenText(input.toolArgs))) {
            return {
              kind: "deny",
              reason: "[omo-harness] Invalid plan checkbox '- []'; use '- [ ]' with a space.",
            };
          }
        }

        if (requireRead && fs.existsSync(target) && !readPaths.has(target)) {
          return {
            kind: "deny",
            reason: `[omo-harness] Read existing file with aft_read before modifying: ${target}`,
          };
        }
      }

      return { kind: "allow" };
    },

    transformAfterTool(input: PostToolTransformInput): McpContentBlock[] {
      if (!config.enabled) return [...input.content];

      if (input.toolName === "read" && !input.isError) {
        const target = resolveCanonicalTarget(input.toolArgs.path, input.projectRoot);
        if (target) readPaths.add(target);
      }

      const hasSlop =
        WRITE_TOOLS.has(input.toolName) &&
        !input.isError &&
        SLOP_COMMENT_PATTERNS.some((p) => p.test(extractWrittenText(input.toolArgs)));

      return input.content.map((block, index) => {
        if (block.type !== "text" || typeof block.text !== "string") {
          return block;
        }
        let text = redactSecrets(block.text);
        if (maxResultChars > 0 && text.length > maxResultChars) {
          text =
            text.slice(0, maxResultChars) +
            `\n[omo-harness: truncated output from ${block.text.length} to ${maxResultChars} chars]`;
        }
        if (hasSlop && index === 0) {
          text = `${text}\n[omo-harness: warning — placeholder/slop comment detected in written code]`.trim();
        }
        return text === block.text ? block : { ...block, text };
      });
    },
  };
}

export function createHarnessGuardsFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env
): HarnessGuards {
  const maxCharsRaw = Number(env.OMO_HARNESS_MAX_RESULT_CHARS || 32000);
  return createHarnessGuards({
    enabled: isHarnessGuardsEnabledFromEnv(env),
    requireReadBeforeWrite: env.OMO_HARNESS_REQUIRE_READ_BEFORE_WRITE !== "0",
    maxResultChars: Number.isFinite(maxCharsRaw) && maxCharsRaw > 0 ? maxCharsRaw : 32000,
  });
}
