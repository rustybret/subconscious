import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { resolveProjectIdentity } from "./mc-identity.js";
import type { MagicContextStore } from "./mc-store.js";

export type PiggybackContentBlock = CallToolResult["content"][number];

export interface MagicContextPiggybackConfig {
  readonly enabled: boolean;
  readonly bootstrapOnFirstTouch: boolean;
  readonly drainReadyNotes: boolean;
  readonly spillThresholdChars: number;
  readonly spillPreviewChars: number;
  readonly store: MagicContextStore;
}

export interface AfterAftToolPiggybackInput {
  readonly toolName: string;
  readonly projectRoot: string;
  readonly isError: boolean;
  readonly content: readonly PiggybackContentBlock[];
}

export interface MagicContextPiggyback {
  readonly enabled: boolean;
  afterTool(input: AfterAftToolPiggybackInput): PiggybackContentBlock[];
}

const DEFAULT_SPILL_THRESHOLD_CHARS = 24_000;
const DEFAULT_SPILL_PREVIEW_CHARS = 2_400;

function parseBoolEnv(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value.trim() === "") return defaultValue;
  const normalized = value.trim().toLowerCase();
  return normalized !== "0" && normalized !== "false";
}

function parseIntEnv(value: string | undefined, defaultValue: number): number {
  if (value === undefined || value.trim() === "") return defaultValue;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : defaultValue;
}

function appendTextBlock(
  blocks: readonly PiggybackContentBlock[],
  suffix: string
): PiggybackContentBlock[] {
  if (!suffix) return [...blocks];
  const copy = [...blocks];
  const lastIndex = copy.length - 1;
  const last = lastIndex >= 0 ? copy[lastIndex] : undefined;
  if (last && last.type === "text" && typeof last.text === "string") {
    copy[lastIndex] = { ...last, text: `${last.text}\n\n${suffix}`.trim() };
    return copy;
  }
  copy.push({ type: "text", text: suffix });
  return copy;
}

function spillOversizedBlocks(
  blocks: readonly PiggybackContentBlock[],
  store: MagicContextStore,
  thresholdChars: number,
  previewChars: number
): PiggybackContentBlock[] {
  if (thresholdChars <= 0) return [...blocks];
  const textBlocks = blocks.filter(
    (b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string"
  );
  const fullText = textBlocks.map((b) => b.text).join("\n");
  if (fullText.length <= thresholdChars) return [...blocks];

  fs.mkdirSync(store.spillDir, { recursive: true });
  const spillId = `spill_${Date.now()}_${randomBytes(4).toString("hex")}`;
  const spillPath = path.join(store.spillDir, `${spillId}.txt`);
  fs.writeFileSync(spillPath, fullText, "utf-8");

  const previewLen = Math.min(previewChars, thresholdChars);
  const preview = fullText.slice(0, previewLen);
  const pointer =
    `${preview}\n\n` +
    `[magic-context: spilled ${fullText.length} chars to ${spillId} — call ctx_expand({ spill_id: "${spillId}" }) to read the full output]`;

  const nonTextBlocks = blocks.filter((b) => b.type !== "text");
  return [{ type: "text", text: pointer }, ...nonTextBlocks];
}

export function createMagicContextPiggyback(
  config: MagicContextPiggybackConfig
): MagicContextPiggyback {
  const bootstrappedIdentities = new Set<string>();
  const surfacedNoteIds = new Set<number>();

  function collectReadySmartNotes(identity: string): readonly {
    readonly id: number;
    readonly content: string;
    readonly readyReason: string | null;
  }[] {
    const res = config.store.note(identity, { action: "read", filter: "ready", limit: 20 });
    if (!res.ok || !res.notes) return [];
    return res.notes
      .filter((n) => n.type === "smart" && !surfacedNoteIds.has(n.id))
      .map((n) => ({ id: n.id, content: n.content, readyReason: n.readyReason }));
  }

  return {
    enabled: config.enabled,

    afterTool(input: AfterAftToolPiggybackInput): PiggybackContentBlock[] {
      if (!config.enabled) return [...input.content];

      let blocks = [...input.content];
      try {
        blocks = spillOversizedBlocks(
          blocks,
          config.store,
          config.spillThresholdChars,
          config.spillPreviewChars
        );

        const identity = resolveProjectIdentity(input.projectRoot);
        if (config.bootstrapOnFirstTouch && !bootstrappedIdentities.has(identity)) {
          bootstrappedIdentities.add(identity);
          const readyBefore = collectReadySmartNotes(identity);
          for (const note of readyBefore) {
            surfacedNoteIds.add(note.id);
          }
          const boot = config.store.bootstrap(identity, input.projectRoot);
          const hasUsefulContent =
            boot.memoryCount > 0 ||
            boot.readyNoteCount > 0 ||
            boot.userProfileCount > 0 ||
            boot.text.includes("<project-docs>");
          if (hasUsefulContent) {
            blocks = appendTextBlock(
              blocks,
              `<magic-context-bootstrap project="${identity}">\n${boot.text}\n</magic-context-bootstrap>`
            );
          }
          return blocks;
        }

        if (config.drainReadyNotes) {
          const freshReady = collectReadySmartNotes(identity);
          if (freshReady.length > 0) {
            for (const note of freshReady) {
              surfacedNoteIds.add(note.id);
            }
            const lines = freshReady.map(
              (n) => `- [note #${n.id}] ${n.content}${n.readyReason ? ` (${n.readyReason})` : ""}`
            );
            blocks = appendTextBlock(
              blocks,
              `<magic-context-smart-notes project="${identity}">\n${lines.join("\n")}\n</magic-context-smart-notes>`
            );
          }
        }
      } catch (err) {
        if (err instanceof Error) return blocks;
        throw err;
      }

      return blocks;
    },
  };
}

export function createMagicContextPiggybackFromEnv(
  store: MagicContextStore,
  env: Readonly<Record<string, string | undefined>> = process.env
): MagicContextPiggyback {
  const mcpEnabled = parseBoolEnv(env.MAGIC_CONTEXT_MCP, true);
  const injectEnabled = parseBoolEnv(env.MAGIC_CONTEXT_AFT_INJECT, true);
  return createMagicContextPiggyback({
    enabled: mcpEnabled && injectEnabled,
    bootstrapOnFirstTouch: parseBoolEnv(env.MAGIC_CONTEXT_AFT_BOOTSTRAP, true),
    drainReadyNotes: parseBoolEnv(env.MAGIC_CONTEXT_AFT_DRAIN_NOTES, true),
    spillThresholdChars: parseIntEnv(
      env.MAGIC_CONTEXT_SPILL_THRESHOLD_CHARS,
      DEFAULT_SPILL_THRESHOLD_CHARS
    ),
    spillPreviewChars: parseIntEnv(
      env.MAGIC_CONTEXT_SPILL_PREVIEW_CHARS,
      DEFAULT_SPILL_PREVIEW_CHARS
    ),
    store,
  });
}
