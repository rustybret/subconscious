import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { AftBridge, AFT_PROJECT_ROOT_ARG } from "./aft.js";
import { createAftLifecycleFromEnv, type AftLifecycle } from "./aft-lifecycle.js";
import { registerCortexKitFleetTools } from "./ck-fleet-tools.js";
import { createHarnessGuardsFromEnv, type HarnessGuards } from "./harness-guards.js";
import {
  createMagicContextPiggybackFromEnv,
  type MagicContextPiggyback,
} from "./mc-piggyback.js";
import { MagicContextStore } from "./mc-store.js";
import { registerMagicContextTools } from "./mc-tools.js";
import {
  createTelemetryFromEnv,
  parseAftDiagnosticErrors,
  type TelemetryEmitter,
} from "./telemetry.js";

function jsonSchemaToZodShape(schema: any): Record<string, z.ZodTypeAny> {
  if (!schema || typeof schema !== "object" || !schema.properties) {
    return {};
  }
  const shape: Record<string, z.ZodTypeAny> = {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);

  for (const [key, prop] of Object.entries<any>(schema.properties)) {
    let field: z.ZodTypeAny;
    if (prop.type === "string") field = z.string();
    else if (prop.type === "number" || prop.type === "integer") field = z.number();
    else if (prop.type === "boolean") field = z.boolean();
    else if (prop.type === "array") field = z.array(z.any());
    else field = z.any();

    if (prop.description) field = field.describe(prop.description);
    if (!required.has(key)) field = field.optional();
    shape[key] = field;
  }
  return shape;
}

export interface RegisterAftToolsOptions {
  readonly guards?: HarnessGuards;
  readonly lifecycle?: AftLifecycle;
  readonly mcPiggyback?: MagicContextPiggyback;
  readonly telemetry?: TelemetryEmitter;
}

export function registerAftTools(
  server: McpServer,
  aft: AftBridge,
  options: RegisterAftToolsOptions = {}
): void {
  const guards = options.guards ?? createHarnessGuardsFromEnv();
  const lifecycle =
    options.lifecycle ??
    createAftLifecycleFromEnv((name, args, root) => aft.invokeTool(name, { ...args }, root));
  const mcPiggyback = options.mcPiggyback;
  const telemetry = options.telemetry ?? createTelemetryFromEnv();
  let currentProjectRoot = aft.getProjectRoot();
  if (typeof aft.registerCleanup === "function") {
    aft.registerCleanup(() => lifecycle.cleanup());
    aft.registerCleanup(() => telemetry.shutdown());
  }
  if (typeof aft.getSubcClient === "function") {
    registerCortexKitFleetTools(server, aft, { telemetry });
  }

  server.tool(
    "aft_set_project_root",
    "Set the project root used by subsequent AFT tool calls in this MCP session. Use an absolute path.",
    {
      projectRoot: z
        .string()
        .describe("Absolute project root path, for example /Volumes/Topper2TB/Git/uc-studio"),
    },
    async ({ projectRoot }) => {
      try {
        const resolved = await aft.resolveProjectRoot(projectRoot);
        const reply: any = await aft.invokeTool("status", {}, resolved);
        if (reply?.isError) {
          return {
            isError: true,
            content:
              reply.content || [{ type: "text", text: JSON.stringify(reply, null, 2) }],
          };
        }
        currentProjectRoot = resolved;
        return {
          content:
            reply.content || [{ type: "text", text: JSON.stringify(reply, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            { type: "text", text: `Failed to set AFT project root: ${String(err)}` },
          ],
        };
      }
    }
  );

  for (const tool of aft.getTools()) {
    const toolName = `aft_${tool.name}`;
    const shape = jsonSchemaToZodShape(tool.schema);
    server.tool(
      toolName,
      tool.description,
      shape,
      async (args: any) => {
        const startedAt = performance.now();
        try {
          const { [AFT_PROJECT_ROOT_ARG]: projectRoot, ...toolArgs } = args || {};
          const effectiveRoot =
            typeof projectRoot === "string" && projectRoot.length > 0
              ? projectRoot
              : currentProjectRoot;
          const guardDecision = guards.checkBeforeTool({
            toolName: tool.name,
            toolArgs,
            projectRoot: effectiveRoot,
          });
          if (guardDecision.kind === "deny") {
            telemetry.recordToolCall({
              tool: toolName,
              status: "denied",
              durationMs: performance.now() - startedAt,
              harness: "aft",
            });
            return {
              isError: true,
              content: [{ type: "text", text: guardDecision.reason }],
            };
          }
          const reply: any = await aft.invokeTool(tool.name, toolArgs, effectiveRoot);
          const isError = Boolean(reply.isError);
          const rawContent =
            reply.content || [{ type: "text", text: JSON.stringify(reply, null, 2) }];
          telemetry.recordToolCall({
            tool: toolName,
            status: isError ? "error" : "ok",
            durationMs: performance.now() - startedAt,
            harness: "aft",
          });
          const diagErrors = parseAftDiagnosticErrors(rawContent);
          if (diagErrors > 0) {
            telemetry.recordDiagnosticErrors({
              tool: toolName,
              harness: "aft",
              errorCount: diagErrors,
            });
          }
          const guardedContent = guards.transformAfterTool({
            toolName: tool.name,
            toolArgs,
            projectRoot: effectiveRoot,
            isError,
            content: rawContent,
          });
          const lifecycleContent = await lifecycle.afterTool({
            toolName: tool.name,
            toolArgs,
            projectRoot: effectiveRoot,
            isError,
            content: guardedContent,
          });
          const content = mcPiggyback
            ? mcPiggyback.afterTool({
                toolName: tool.name,
                projectRoot: effectiveRoot,
                isError,
                content: lifecycleContent,
              })
            : lifecycleContent;
          return {
            isError,
            content,
          };
        } catch (err) {
          telemetry.recordToolCall({
            tool: toolName,
            status: "error",
            durationMs: performance.now() - startedAt,
            harness: "aft",
          });
          return {
            isError: true,
            content: [
              { type: "text", text: `AFT tool "${tool.name}" failed: ${String(err)}` },
            ],
          };
        }
      }
    );
  }
}

export function createAftOnlyMcpServer(aft: AftBridge): McpServer {
  const server = new McpServer({
    name: "cortexkit-aft",
    version: "0.1.0",
  });
  const mcEnabled = process.env.MAGIC_CONTEXT_MCP !== "0";
  const mcStore = mcEnabled ? new MagicContextStore() : undefined;
  const mcPiggyback = mcStore ? createMagicContextPiggybackFromEnv(mcStore) : undefined;
  const telemetry = createTelemetryFromEnv();

  registerAftTools(server, aft, mcPiggyback ? { mcPiggyback, telemetry } : { telemetry });
  if (mcStore) {
    registerMagicContextTools(server, {
      store: mcStore,
      telemetry,
      getDefaultProjectRoot: () => aft.getProjectRoot(),
    });
    if (typeof aft.registerCleanup === "function") {
      aft.registerCleanup(async () => {
        mcStore.close();
      });
    }
  }
  return server;
}
