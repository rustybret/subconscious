import * as os from "node:os";
import * as path from "node:path";
import * as fsSync from "node:fs";
import { createHash } from "node:crypto";
import { SubcClient, type RouteHandle } from "@cortexkit/subc-client";
import { resolveClaustrumConnectionPath } from "@cortexkit/claustrum-client";

export interface AftToolDefinition {
  name: string;
  description: string;
  schema: Record<string, unknown>;
}

export interface AftBridgeConfig {
  connectionFile?: string;
  projectRoot?: string;
  allowedRoots?: string[];
  transport?: "tcp" | "local";
}

export const AFT_PROJECT_ROOT_ARG = "projectRoot";
const DEFAULT_PROJECT_ROOT = "/Volumes/Topper2TB/Git/subconscious";

export class AftBridge {
  private subc: SubcClient | null = null;
  private routes = new Map<string, RouteHandle>();
  private connectionFile: string;
  private projectRoot: string;
  private transport?: "tcp" | "local";
  private allowedRoots: string[];
  private tools: AftToolDefinition[] = [];
  private cleanupHooks: Array<() => Promise<void>> = [];

  constructor(config: AftBridgeConfig = {}) {
    const configConnection = path.join(os.homedir(), ".config/cortexkit/subc.connection.json");
    const canonicalConnection = resolveClaustrumConnectionPath();

    this.connectionFile =
      config.connectionFile ||
      process.env.SUBC_CONNECTION_FILE ||
      (fsSync.existsSync(canonicalConnection)
        ? canonicalConnection
        : fsSync.existsSync(configConnection)
          ? configConnection
          : canonicalConnection);

    this.projectRoot =
      config.projectRoot || process.env.AFT_PROJECT_ROOT || DEFAULT_PROJECT_ROOT;
    this.transport =
      config.transport ||
      (process.env.SUBC_TRANSPORT === "local"
        ? "local"
        : process.env.SUBC_TRANSPORT === "tcp"
          ? "tcp"
          : undefined);

    const configuredAllowedRoots =
      config.allowedRoots ||
      (process.env.AFT_ALLOWED_ROOTS
        ? process.env.AFT_ALLOWED_ROOTS.split(",").map((entry) => entry.trim()).filter(Boolean)
        : []);

    this.allowedRoots = configuredAllowedRoots.map((root) => {
      try {
        return fsSync.realpathSync(path.resolve(root));
      } catch {
        return path.resolve(root);
      }
    });
  }

  public async init(): Promise<void> {
    this.subc = await SubcClient.connect({
      connectionFile: this.connectionFile,
      transport: this.transport,
    });

    // Discover tools from catalog.
    const catalog = await this.subc.catalogList();
    const modules: any[] = (catalog as any).modules || catalog;
    const aftModule = modules.find((m: any) => m.module_id === "aft");
    const toolProviderRole = aftModule?.roles?.find((r: any) => r.role === "tool_provider");

    if (toolProviderRole && Array.isArray(toolProviderRole.tools)) {
      this.tools = toolProviderRole.tools.map((t: any) => {
        const schema =
          t.schema && typeof t.schema === "object"
            ? t.schema
            : { type: "object", properties: {} };
        const properties: Record<string, any> = {
          ...(schema.properties && typeof schema.properties === "object"
            ? schema.properties
            : {}),
        };

        if (!properties[AFT_PROJECT_ROOT_ARG]) {
          properties[AFT_PROJECT_ROOT_ARG] = {
            type: "string",
            description:
              "Optional absolute project root for this call. Defaults to the MCP session root set by aft_set_project_root.",
          };
        }

        return {
          name: t.name,
          description: t.description || `AFT tool: ${t.name}`,
          schema: {
            ...schema,
            properties,
          },
        };
      });
    }

    const defaultRoot = await this.resolveProjectRoot();
    this.projectRoot = defaultRoot;
    await this.routeFor(defaultRoot);
  }

  public getTools(): AftToolDefinition[] {
    return this.tools;
  }

  public getProjectRoot(): string {
    return this.projectRoot;
  }

  public getSubcClient(): SubcClient | null {
    return this.subc;
  }

  public async resolveProjectRoot(projectRoot?: string): Promise<string> {
    const requested = projectRoot || this.projectRoot;
    const expanded = requested.replace(/^~(?=$|\/)/, os.homedir());

    let resolved: string;
    try {
      resolved = fsSync.realpathSync(path.resolve(expanded));
    } catch (err) {
      throw new Error(`Project root "${requested}" is not accessible: ${String(err)}`);
    }

    let stat: fsSync.Stats;
    try {
      stat = fsSync.statSync(resolved);
    } catch (err) {
      throw new Error(`Project root "${resolved}" is not accessible: ${String(err)}`);
    }

    if (!stat.isDirectory()) {
      throw new Error(`Project root "${resolved}" is not a directory`);
    }

    if (this.allowedRoots.length > 0) {
      const allowed = this.allowedRoots.some(
        (root) => resolved === root || resolved.startsWith(root + path.sep)
      );
      if (!allowed) {
        throw new Error(
          `Project root "${resolved}" is outside AFT_ALLOWED_ROOTS (${this.allowedRoots.join(", ")})`
        );
      }
    }

    return resolved;
  }

  public async invokeTool(
    name: string,
    args: Record<string, unknown>,
    projectRoot?: string
  ): Promise<any> {
    if (!this.subc) {
      throw new Error("AftBridge not initialized");
    }

    const root = await this.resolveProjectRoot(projectRoot);
    const route = await this.routeFor(root);

    const payload = {
      name,
      arguments: args,
      preset: "head", // Injects required catalog preset to satisfy AFT 0.64+ invariants
    };

    return await this.subc.request(route, payload);
  }

  public registerCleanup(hook: () => Promise<void>): void {
    this.cleanupHooks.push(hook);
  }

  public async close(): Promise<void> {
    const hooks = this.cleanupHooks.splice(0, this.cleanupHooks.length);
    for (const hook of hooks) {
      try {
        await hook();
      } catch (err) {
        if (!(err instanceof Error)) throw err;
      }
    }
    if (this.subc) {
      this.subc.close();
      this.subc = null;
      this.routes.clear();
    }
  }

  private async routeFor(projectRoot: string): Promise<RouteHandle> {
    if (!this.subc) {
      throw new Error("AftBridge not initialized");
    }

    const existing = this.routes.get(projectRoot);
    if (existing) return existing;

    const sessionSuffix = createHash("sha256")
      .update(projectRoot)
      .digest("hex")
      .slice(0, 12);

    const identity = {
      harness: "opencode",
      session: `remote-vault-mcp-aft-${sessionSuffix}`,
      project_root: projectRoot,
    };

    const target = {
      kind: "tool_provider" as const,
      module_id: "aft",
    };

    const route = await this.subc.routeOpen(target, identity);
    this.routes.set(projectRoot, route);
    return route;
  }
}
