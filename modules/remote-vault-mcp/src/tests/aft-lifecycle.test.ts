import { describe, expect, it } from "bun:test";
import {
  createAftLifecycle,
  createAftLifecycleFromEnv,
  parseAutoInspectMode,
  type AftToolInvoker,
  type LifecycleContentBlock,
} from "../aft-lifecycle.js";

function joinedText(blocks: readonly LifecycleContentBlock[]): string {
  return blocks
    .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

interface RecordedCall {
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly projectRoot: string;
}

function createFakeInvoker(
  handler: (call: RecordedCall) => { isError?: boolean; content: LifecycleContentBlock[] }
): { readonly calls: RecordedCall[]; readonly invoke: AftToolInvoker } {
  const calls: RecordedCall[] = [];
  const invoke: AftToolInvoker = async (name, args, projectRoot) => {
    const call: RecordedCall = { name, args, projectRoot };
    calls.push(call);
    return handler(call);
  };
  return { calls, invoke };
}

describe("AFT MCP lifecycle hooks", () => {
  it("parses AFT_AUTO_INSPECT and defaults to errors when harness guards are enabled", () => {
    expect(parseAutoInspectMode({})).toBe("off");
    expect(parseAutoInspectMode({ AFT_HARNESS_GUARDS: "1" })).toBe("errors");
    expect(parseAutoInspectMode({ AFT_HARNESS_GUARDS: "1", AFT_AUTO_INSPECT: "off" })).toBe("off");
    expect(parseAutoInspectMode({ AFT_AUTO_INSPECT: "always" })).toBe("always");
    expect(parseAutoInspectMode({ AFT_AUTO_INSPECT: "errors" })).toBe("errors");
  });

  it("appends aft_conflicts hint on git merge conflict bash output only", async () => {
    const fake = createFakeInvoker(() => ({ content: [] }));
    const lifecycle = createAftLifecycle({
      autoInspect: "off",
      bgDrain: false,
      conflictsHint: true,
      shutdownKillBg: false,
      invoke: fake.invoke,
    });

    const conflicted = await lifecycle.afterTool({
      toolName: "bash",
      toolArgs: { command: "git merge main" },
      projectRoot: "/repo",
      isError: true,
      content: [{ type: "text", text: "CONFLICT (content): Merge conflict in src/app.ts\nAutomatic merge failed" }],
    });
    expect(joinedText(conflicted)).toContain("aft_conflicts");

    const clean = await lifecycle.afterTool({
      toolName: "bash",
      toolArgs: { command: "git status" },
      projectRoot: "/repo",
      isError: false,
      content: [{ type: "text", text: "nothing to commit, working tree clean" }],
    });
    expect(joinedText(clean)).not.toContain("aft_conflicts");
  });

  it("triggers scoped aft_inspect in errors mode only when status bar reports E > 0", async () => {
    const fake = createFakeInvoker(() => ({
      content: [{ type: "text", text: "FRESH\nsrc/app.ts:12: error TS2322: Type 'string' is not assignable to type 'number'." }],
    }));
    const lifecycle = createAftLifecycle({
      autoInspect: "errors",
      bgDrain: false,
      conflictsHint: false,
      shutdownKillBg: false,
      invoke: fake.invoke,
    });

    const cleanEdit = await lifecycle.afterTool({
      toolName: "edit",
      toolArgs: { path: "src/app.ts" },
      projectRoot: "/repo",
      isError: false,
      content: [{ type: "text", text: "Edited src/app.ts\n[AFT E0 W1 | T0]" }],
    });
    expect(fake.calls.length).toBe(0);
    expect(joinedText(cleanEdit)).not.toContain("[aft:auto-inspect]");

    const brokenEdit = await lifecycle.afterTool({
      toolName: "edit",
      toolArgs: { path: "src/app.ts" },
      projectRoot: "/repo",
      isError: false,
      content: [{ type: "text", text: "Edited src/app.ts\n[AFT E2 W0 | T0]" }],
    });
    expect(fake.calls.length).toBe(1);
    expect(fake.calls[0]).toEqual({
      name: "inspect",
      args: { scope: ["src/app.ts"], sections: ["diagnostics"] },
      projectRoot: "/repo",
    });
    expect(joinedText(brokenEdit)).toContain("[aft:auto-inspect]");
    expect(joinedText(brokenEdit)).toContain("TS2322");
  });

  it("triggers scoped aft_inspect unconditionally in always mode", async () => {
    const fake = createFakeInvoker(() => ({
      content: [{ type: "text", text: "FRESH (0 errors, 0 warnings)" }],
    }));
    const lifecycle = createAftLifecycle({
      autoInspect: "always",
      bgDrain: false,
      conflictsHint: false,
      shutdownKillBg: false,
      invoke: fake.invoke,
    });

    const result = await lifecycle.afterTool({
      toolName: "write",
      toolArgs: { path: "src/new.ts" },
      projectRoot: "/repo",
      isError: false,
      content: [{ type: "text", text: "Created src/new.ts\n[AFT E0 W0 | T0]" }],
    });
    expect(fake.calls.length).toBe(1);
    expect(joinedText(result)).toContain("[aft:auto-inspect]");
  });

  it("drains completed background bash tasks onto the next tool result once", async () => {
    let statusCalls = 0;
    const fake = createFakeInvoker((call) => {
      if (call.name === "bash_status") {
        statusCalls += 1;
        return {
          content: [{ type: "text", text: "status: completed (exit_code: 0)\nAll 12 tests passed" }],
        };
      }
      return { content: [] };
    });
    const lifecycle = createAftLifecycle({
      autoInspect: "off",
      bgDrain: true,
      conflictsHint: false,
      shutdownKillBg: true,
      invoke: fake.invoke,
    });

    await lifecycle.afterTool({
      toolName: "bash",
      toolArgs: { command: "bun test", background: true },
      projectRoot: "/repo",
      isError: false,
      content: [{ type: "text", text: "Started background task [task bash-abc12345]" }],
    });

    const nextResult = await lifecycle.afterTool({
      toolName: "read",
      toolArgs: { path: "src/app.ts" },
      projectRoot: "/repo",
      isError: false,
      content: [{ type: "text", text: "1: export const x = 1;" }],
    });
    expect(statusCalls).toBe(1);
    expect(joinedText(nextResult)).toContain("bash-abc12345");
    expect(joinedText(nextResult)).toContain("All 12 tests passed");

    const thirdResult = await lifecycle.afterTool({
      toolName: "read",
      toolArgs: { path: "src/app.ts" },
      projectRoot: "/repo",
      isError: false,
      content: [{ type: "text", text: "1: export const x = 1;" }],
    });
    expect(statusCalls).toBe(1);
    expect(joinedText(thirdResult)).not.toContain("bash-abc12345");
  });

  it("kills still-running tracked background bash tasks on shutdown cleanup", async () => {
    const fake = createFakeInvoker(() => ({
      content: [{ type: "text", text: "killed" }],
    }));
    const lifecycle = createAftLifecycleFromEnv(fake.invoke, {
      AFT_BG_DRAIN: "1",
      AFT_SHUTDOWN_KILL_BG: "1",
    });

    await lifecycle.afterTool({
      toolName: "bash",
      toolArgs: { command: "sleep 60", background: true },
      projectRoot: "/repo",
      isError: false,
      content: [{ type: "text", text: "Started [task bash-live9999]" }],
    });

    await lifecycle.cleanup();
    expect(fake.calls).toEqual([
      { name: "bash_kill", args: { taskId: "bash-live9999" }, projectRoot: "/repo" },
    ]);
  });
});
