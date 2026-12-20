import { describe, expect, it } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerCortexKitFleetTools, type FleetBridgeHost } from "../ck-fleet-tools.js";

interface FakeToolCallRecord {
  readonly moduleId: string;
  readonly projectRoot: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

function createFakeHost(options?: {
  readonly failRequest?: boolean;
  readonly noSubc?: boolean;
}): {
  readonly host: FleetBridgeHost;
  readonly routeOpens: { moduleId: string; projectRoot: string }[];
  readonly calls: FakeToolCallRecord[];
} {
  const routeOpens: { moduleId: string; projectRoot: string }[] = [];
  const calls: FakeToolCallRecord[] = [];
  const fakeSubc = {
    async catalogList() {
      return {
        modules: [
          {
            module_id: "aft",
            roles: [
              { role: "tool_provider", tools: [{ name: "read", description: "Read file", schema: {} }] },
              { role: "management_surface" },
            ],
          },
          {
            module_id: "broca",
            roles: [
              {
                role: "tool_provider",
                tools: [
                  {
                    name: "llm_classify",
                    description: "Classify one item",
                    schema: { type: "object", properties: { item: { type: "string" } } },
                  },
                ],
              },
            ],
          },
          {
            module_id: "fusiform",
            roles: [
              {
                role: "tool_provider",
                tools: [{ name: "catalog.status", description: "Poll status", schema: { type: "object" } }],
              },
            ],
          },
        ],
      };
    },
    async routeOpen(
      target: { readonly kind: "tool_provider"; readonly module_id: string },
      identity: { readonly project_root: string }
    ) {
      routeOpens.push({ moduleId: target.module_id, projectRoot: identity.project_root });
      return { moduleId: target.module_id, projectRoot: identity.project_root };
    },
    async request(
      route: { readonly moduleId: string; readonly projectRoot: string },
      payload: { readonly name: string; readonly arguments: Record<string, unknown> }
    ) {
      if (options?.failRequest) {
        throw new Error("module request failed");
      }
      calls.push({
        moduleId: route.moduleId,
        projectRoot: route.projectRoot,
        name: payload.name,
        args: payload.arguments,
      });
      return { ok: true, module: route.moduleId, tool: payload.name };
    },
  };

  const host: FleetBridgeHost = {
    getProjectRoot: () => "/tmp/default-project",
    resolveProjectRoot: async (requested?: string) => requested ?? "/tmp/default-project",
    getSubcClient: () => (options?.noSubc ? null : fakeSubc),
  };

  return { host, routeOpens, calls };
}

type RegisteredHandler = (args: Record<string, unknown>) => Promise<{
  readonly isError?: boolean;
  readonly content: readonly { readonly type: string; readonly text?: string }[];
}>;

function getRegisteredTool(server: McpServer, name: string): RegisteredHandler | undefined {
  const internal = server as unknown as {
    _registeredTools?: Record<string, { handler: RegisteredHandler }>;
  };
  return internal._registeredTools?.[name]?.handler;
}

describe("CortexKit fleet MCP tools", () => {
  it("lists all live SubC modules and tool counts via ck_fleet_status", async () => {
    const server = new McpServer({ name: "test", version: "0.1.0" });
    const { host } = createFakeHost();
    registerCortexKitFleetTools(server, host);

    const handler = getRegisteredTool(server, "ck_fleet_status");
    expect(handler).toBeDefined();
    const res = await handler!({});
    expect(res.isError).toBeUndefined();
    const parsed = JSON.parse(res.content[0]?.text ?? "{}");
    expect(parsed.moduleCount).toBe(3);
    expect(parsed.modules.map((m: { module_id: string }) => m.module_id)).toEqual([
      "aft",
      "broca",
      "fusiform",
    ]);
  });

  it("filters by module_id and optionally includes tool schemas", async () => {
    const server = new McpServer({ name: "test", version: "0.1.0" });
    const { host } = createFakeHost();
    registerCortexKitFleetTools(server, host);

    const handler = getRegisteredTool(server, "ck_fleet_status")!;
    const res = await handler({ module_id: "broca", include_schemas: true });
    const parsed = JSON.parse(res.content[0]?.text ?? "{}");
    expect(parsed.modules.length).toBe(1);
    expect(parsed.modules[0].tools[0].name).toBe("llm_classify");
    expect(parsed.modules[0].tools[0].schema).toEqual({
      type: "object",
      properties: { item: { type: "string" } },
    });
  });

  it("invokes non-AFT tool_provider modules via ck_call_tool and caches routes per module+root", async () => {
    const server = new McpServer({ name: "test", version: "0.1.0" });
    const { host, routeOpens, calls } = createFakeHost();
    registerCortexKitFleetTools(server, host);

    const handler = getRegisteredTool(server, "ck_call_tool")!;
    const first = await handler({
      module_id: "fusiform",
      tool_name: "catalog.status",
      arguments: {},
      projectRoot: "/tmp/proj-a",
    });
    const second = await handler({
      module_id: "fusiform",
      tool_name: "catalog.status",
      arguments: {},
      projectRoot: "/tmp/proj-a",
    });

    expect(first.isError).toBeUndefined();
    expect(second.isError).toBeUndefined();
    expect(routeOpens.length).toBe(1);
    expect(calls.length).toBe(2);
    expect(JSON.parse(first.content[0]?.text ?? "{}")).toEqual({
      ok: true,
      module: "fusiform",
      tool: "catalog.status",
    });
  });

  it("rejects module_id='aft' on ck_call_tool so dedicated aft_* guards are never bypassed", async () => {
    const server = new McpServer({ name: "test", version: "0.1.0" });
    const { host, calls } = createFakeHost();
    registerCortexKitFleetTools(server, host);

    const handler = getRegisteredTool(server, "ck_call_tool")!;
    const res = await handler({ module_id: "aft", tool_name: "read", arguments: {} });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("aft_*");
    expect(calls.length).toBe(0);
  });

  it("returns isError when SubC is unavailable or the downstream module fails", async () => {
    const s1 = new McpServer({ name: "test", version: "0.1.0" });
    registerCortexKitFleetTools(s1, createFakeHost({ noSubc: true }).host);
    const noSubcRes = await getRegisteredTool(s1, "ck_fleet_status")!({});
    expect(noSubcRes.isError).toBe(true);

    const s2 = new McpServer({ name: "test", version: "0.1.0" });
    registerCortexKitFleetTools(s2, createFakeHost({ failRequest: true }).host);
    const failRes = await getRegisteredTool(s2, "ck_call_tool")!({
      module_id: "broca",
      tool_name: "llm_classify",
      arguments: {},
    });
    expect(failRes.isError).toBe(true);
    expect(failRes.content[0]?.text).toContain("module request failed");
  });

  it("normalizes module_id casing/whitespace and rejects empty module_id or tool_name", async () => {
    const server = new McpServer({ name: "test", version: "0.1.0" });
    const { host, routeOpens, calls } = createFakeHost();
    registerCortexKitFleetTools(server, host);

    const handler = getRegisteredTool(server, "ck_call_tool")!;
    const emptyMod = await handler({ module_id: "   ", tool_name: "catalog.status", arguments: {} });
    expect(emptyMod.isError).toBe(true);
    const emptyTool = await handler({ module_id: "fusiform", tool_name: "  ", arguments: {} });
    expect(emptyTool.isError).toBe(true);

    const first = await handler({
      module_id: "  Fusiform  ",
      tool_name: "  catalog.status ",
      arguments: {},
      projectRoot: "/tmp/proj-norm",
    });
    const second = await handler({
      module_id: "fusiform",
      tool_name: "catalog.status",
      arguments: {},
      projectRoot: "/tmp/proj-norm",
    });

    expect(first.isError).toBeUndefined();
    expect(second.isError).toBeUndefined();
    expect(routeOpens.length).toBe(1);
    expect(routeOpens[0]?.moduleId).toBe("fusiform");
    expect(calls[0]?.name).toBe("catalog.status");
  });

  it("evicts cached route when a downstream request fails so the next call reconnects", async () => {
    const routeOpens: string[] = [];
    let attempt = 0;
    const host: FleetBridgeHost = {
      getProjectRoot: () => "/tmp/default-project",
      resolveProjectRoot: async (requested?: string) => requested ?? "/tmp/default-project",
      getSubcClient: () => ({
        async catalogList() {
          return { modules: [] };
        },
        async routeOpen(target) {
          routeOpens.push(target.module_id);
          return { attempt: routeOpens.length };
        },
        async request() {
          attempt += 1;
          if (attempt === 1) throw new Error("route closed");
          return { ok: true, attempt };
        },
      }),
    };

    const server = new McpServer({ name: "test", version: "0.1.0" });
    registerCortexKitFleetTools(server, host);
    const handler = getRegisteredTool(server, "ck_call_tool")!;

    const failed = await handler({ module_id: "broca", tool_name: "llm_classify", arguments: {} });
    expect(failed.isError).toBe(true);
    const recovered = await handler({ module_id: "broca", tool_name: "llm_classify", arguments: {} });
    expect(recovered.isError).toBeUndefined();
    expect(routeOpens.length).toBe(2);
  });

  it("redacts accidental secrets in ck_call_tool output", async () => {
    const host: FleetBridgeHost = {
      getProjectRoot: () => "/tmp/default-project",
      resolveProjectRoot: async (requested?: string) => requested ?? "/tmp/default-project",
      getSubcClient: () => ({
        async catalogList() {
          return { modules: [] };
        },
        async routeOpen() {
          return {};
        },
        async request() {
          return {
            note: "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456",
            key: "sk-1234567890abcdefghijklmnop",
          };
        },
      }),
    };

    const server = new McpServer({ name: "test", version: "0.1.0" });
    registerCortexKitFleetTools(server, host);
    const handler = getRegisteredTool(server, "ck_call_tool")!;
    const res = await handler({ module_id: "broca", tool_name: "llm_complete", arguments: {} });
    const text = res.content[0]?.text ?? "";
    expect(text).toContain("Bearer [REDACTED]");
    expect(text).toContain("[REDACTED:sk]");
    expect(text).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
  });

  it("skips registration when CORTEXKIT_FLEET_MCP=0", () => {
    const server = new McpServer({ name: "test", version: "0.1.0" });
    const { host } = createFakeHost();
    registerCortexKitFleetTools(server, host, { env: { CORTEXKIT_FLEET_MCP: "0" } });
    expect(getRegisteredTool(server, "ck_fleet_status")).toBeUndefined();
    expect(getRegisteredTool(server, "ck_call_tool")).toBeUndefined();
  });
});
