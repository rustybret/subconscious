import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { redactSecrets } from "./harness-guards.js";
import { withToolTelemetry, type TelemetryEmitter } from "./telemetry.js";

export interface FleetSubcLike {
  catalogList(): Promise<unknown>;
  routeOpen(
    target: { readonly kind: "tool_provider"; readonly module_id: string },
    identity: {
      readonly harness: string;
      readonly session: string;
      readonly project_root: string;
    }
  ): Promise<unknown>;
  request(route: unknown, payload: unknown): Promise<unknown>;
}

export interface FleetBridgeHost {
  getProjectRoot(): string;
  resolveProjectRoot(projectRoot?: string): Promise<string>;
  getSubcClient(): FleetSubcLike | null;
}

export interface RegisterFleetToolsOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly telemetry?: TelemetryEmitter;
}

interface ParsedToolSummary {
  readonly name: string;
  readonly description: string;
  readonly schema?: Record<string, unknown>;
}

interface ParsedModuleSummary {
  readonly module_id: string;
  readonly roles: readonly string[];
  readonly toolCount: number;
  readonly tools: readonly ParsedToolSummary[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCatalogModules(raw: unknown, includeSchemas: boolean): readonly ParsedModuleSummary[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.modules)
      ? raw.modules
      : [];

  const parsed: ParsedModuleSummary[] = [];
  for (const entry of list) {
    if (!isRecord(entry) || typeof entry.module_id !== "string") continue;
    const rawRoles = Array.isArray(entry.roles) ? entry.roles : [];
    const roleNames: string[] = [];
    const tools: ParsedToolSummary[] = [];

    for (const role of rawRoles) {
      if (!isRecord(role) || typeof role.role !== "string") continue;
      roleNames.push(role.role);
      if (role.role === "tool_provider" && Array.isArray(role.tools)) {
        for (const tool of role.tools) {
          if (!isRecord(tool) || typeof tool.name !== "string") continue;
          const description = typeof tool.description === "string" ? tool.description : "";
          const schema = includeSchemas && isRecord(tool.schema) ? tool.schema : undefined;
          tools.push(schema ? { name: tool.name, description, schema } : { name: tool.name, description });
        }
      }
    }

    parsed.push({
      module_id: entry.module_id,
      roles: roleNames,
      toolCount: tools.length,
      tools,
    });
  }
  return parsed;
}

function formatResultText(result: unknown): string {
  if (typeof result === "string") return result;
  return JSON.stringify(result, null, 2);
}

export function registerCortexKitFleetTools(
  server: McpServer,
  host: FleetBridgeHost,
  options: RegisterFleetToolsOptions = {}
): void {
  const env = options.env ?? process.env;
  if (env.CORTEXKIT_FLEET_MCP === "0" || env.CORTEXKIT_FLEET_MCP === "false") {
    return;
  }

  const routeCache = new Map<string, unknown>();

  server.tool(
    "ck_fleet_status",
    "Inspect active CortexKit SubC fleet modules, roles, and advertised tool_provider tools (broca, entorhinal, fusiform, aft, etc.).",
    {
      module_id: z
        .string()
        .optional()
        .describe("Optional module_id filter (e.g. 'broca', 'entorhinal', 'fusiform')"),
      include_schemas: z
        .boolean()
        .optional()
        .default(false)
        .describe("Include JSON input schemas for each advertised tool (default: false)"),
    },
    async ({ module_id, include_schemas }) =>
      withToolTelemetry(options.telemetry, "ck_fleet_status", "ck-fleet", async () => {
      const subc = host.getSubcClient();
      if (!subc) {
        return {
          isError: true,
          content: [{ type: "text", text: "SubC client is not connected." }],
        };
      }
      try {
        const raw = await subc.catalogList();
        const allModules = parseCatalogModules(raw, Boolean(include_schemas));
        const modules = module_id
          ? allModules.filter((m) => m.module_id === module_id)
          : allModules.map((m) => ({
              module_id: m.module_id,
              roles: m.roles,
              toolCount: m.toolCount,
              ...(include_schemas ? { tools: m.tools } : { toolNames: m.tools.map((t) => t.name) }),
            }));

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  defaultProjectRoot: host.getProjectRoot(),
                  moduleCount: modules.length,
                  modules,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to inspect CortexKit fleet: ${String(err)}` }],
        };
      }
      })
  );

  server.tool(
    "ck_call_tool",
    "Invoke a tool on any non-AFT CortexKit SubC tool_provider module (e.g. broca, entorhinal, fusiform). For AFT tools, use the dedicated aft_* tools instead.",
    {
      module_id: z.string().describe("Target CortexKit module_id (e.g. 'broca', 'entorhinal', 'fusiform')"),
      tool_name: z.string().describe("Exact tool name from ck_fleet_status (e.g. 'catalog.status', 'llm_classify')"),
      arguments: z
        .record(z.string(), z.unknown())
        .optional()
        .default({})
        .describe("Tool arguments object matching the module tool schema"),
      projectRoot: z
        .string()
        .optional()
        .describe("Optional absolute project root for route binding"),
    },
    async ({ module_id, tool_name, arguments: toolArgs, projectRoot }) =>
      withToolTelemetry(options.telemetry, "ck_call_tool", "ck-fleet", async () => {
      const normalizedModuleId = module_id.trim().toLowerCase();
      const normalizedToolName = tool_name.trim();
      if (!normalizedModuleId || !normalizedToolName) {
        return {
          isError: true,
          content: [{ type: "text", text: "Both module_id and tool_name must be non-empty." }],
        };
      }
      if (normalizedModuleId === "aft") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Refusing to invoke module_id='aft' via ck_call_tool; use the dedicated aft_* tools so harness guards, lifecycle hooks, and Magic Context piggybacking apply.",
            },
          ],
        };
      }

      const subc = host.getSubcClient();
      if (!subc) {
        return {
          isError: true,
          content: [{ type: "text", text: "SubC client is not connected." }],
        };
      }

      let cacheKey: string | undefined;
      try {
        const root = await host.resolveProjectRoot(projectRoot);
        cacheKey = `${normalizedModuleId}::${root}`;
        let route = routeCache.get(cacheKey);
        if (!route) {
          const suffix = createHash("sha256").update(cacheKey).digest("hex").slice(0, 12);
          route = await subc.routeOpen(
            { kind: "tool_provider", module_id: normalizedModuleId },
            {
              harness: "opencode",
              session: `remote-vault-mcp-${normalizedModuleId}-${suffix}`,
              project_root: root,
            }
          );
          routeCache.set(cacheKey, route);
        }

        const response = await subc.request(route, {
          name: normalizedToolName,
          arguments: toolArgs ?? {},
        });
        return {
          content: [{ type: "text", text: redactSecrets(formatResultText(response)) }],
        };
      } catch (err) {
        if (cacheKey) routeCache.delete(cacheKey);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `CortexKit tool ${normalizedModuleId}/${normalizedToolName} failed: ${redactSecrets(String(err))}`,
            },
          ],
        };
      }
      })
  );
}
