import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createHarnessGuards,
  isHarnessGuardsEnabledFromEnv,
  type McpContentBlock,
} from "../harness-guards.js";

function firstText(blocks: readonly McpContentBlock[]): string {
  const first = blocks[0];
  return first?.type === "text" ? first.text : "";
}

let tmpDir = "";

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aft-harness-guards-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("AFT MCP harness guards", () => {
  it("parses AFT_HARNESS_GUARDS opt-in flag strictly", () => {
    expect(isHarnessGuardsEnabledFromEnv({})).toBe(false);
    expect(isHarnessGuardsEnabledFromEnv({ AFT_HARNESS_GUARDS: "0" })).toBe(false);
    expect(isHarnessGuardsEnabledFromEnv({ AFT_HARNESS_GUARDS: "1" })).toBe(true);
    expect(isHarnessGuardsEnabledFromEnv({ AFT_HARNESS_GUARDS: "true" })).toBe(true);
  });

  it("blocks shell file-reading commands and destructive git commands on bash", () => {
    const guards = createHarnessGuards({ enabled: true });

    const catDecision = guards.checkBeforeTool({
      toolName: "bash",
      toolArgs: { command: "cat README.md" },
      projectRoot: tmpDir,
    });
    expect(catDecision.kind).toBe("deny");

    const resetDecision = guards.checkBeforeTool({
      toolName: "bash",
      toolArgs: { command: "git reset --hard HEAD~1" },
      projectRoot: tmpDir,
    });
    expect(resetDecision.kind).toBe("deny");

    const testDecision = guards.checkBeforeTool({
      toolName: "bash",
      toolArgs: { command: "bun test" },
      projectRoot: tmpDir,
    });
    expect(testDecision.kind).toBe("allow");
  });

  it("enforces read-before-write on existing files and allows after read", () => {
    const guards = createHarnessGuards({ enabled: true });
    const filePath = path.join(tmpDir, "index.ts");
    fs.writeFileSync(filePath, "export const a = 1;\n", "utf-8");

    const blocked = guards.checkBeforeTool({
      toolName: "edit",
      toolArgs: { path: "index.ts", edits: [{ oldString: "1", newString: "2" }] },
      projectRoot: tmpDir,
    });
    expect(blocked.kind).toBe("deny");

    guards.transformAfterTool({
      toolName: "read",
      toolArgs: { path: "index.ts" },
      projectRoot: tmpDir,
      isError: false,
      content: [{ type: "text", text: "1: export const a = 1;" }],
    });

    const allowed = guards.checkBeforeTool({
      toolName: "edit",
      toolArgs: { path: "index.ts", edits: [{ oldString: "1", newString: "2" }] },
      projectRoot: tmpDir,
    });
    expect(allowed.kind).toBe("allow");
  });

  it("blocks .omo/notepads overwrite and malformed .omo/plans checkboxes", () => {
    const guards = createHarnessGuards({ enabled: true, requireReadBeforeWrite: false });

    const notepadDecision = guards.checkBeforeTool({
      toolName: "write",
      toolArgs: { path: ".omo/notepads/log.md", content: "overwrite" },
      projectRoot: tmpDir,
    });
    expect(notepadDecision.kind).toBe("deny");

    const planDecision = guards.checkBeforeTool({
      toolName: "write",
      toolArgs: { path: ".omo/plans/work.md", content: "- [] invalid checkbox\n" },
      projectRoot: tmpDir,
    });
    expect(planDecision.kind).toBe("deny");
  });

  it("redacts secrets, truncates oversized output, and flags slop comments", () => {
    const guards = createHarnessGuards({ enabled: true, maxResultChars: 80 });

    const redacted = guards.transformAfterTool({
      toolName: "bash",
      toolArgs: { command: "env" },
      projectRoot: tmpDir,
      isError: false,
      content: [{ type: "text", text: "Header: Bearer abcdefghijklmnopqrstuvwxyz123456" }],
    });
    expect(firstText(redacted)).toContain("Bearer [REDACTED]");

    const truncated = guards.transformAfterTool({
      toolName: "bash",
      toolArgs: { command: "seq 1 200" },
      projectRoot: tmpDir,
      isError: false,
      content: [{ type: "text", text: "x".repeat(200) }],
    });
    expect(firstText(truncated)).toContain("truncated output");

    const slop = guards.transformAfterTool({
      toolName: "write",
      toolArgs: { path: "app.ts", content: "// ... existing code\n" },
      projectRoot: tmpDir,
      isError: false,
      content: [{ type: "text", text: "Created app.ts" }],
    });
    expect(firstText(slop)).toContain("placeholder/slop comment detected");
  });
});
