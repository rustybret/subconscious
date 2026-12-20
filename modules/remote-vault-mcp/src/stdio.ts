import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { VaultService } from "./claustrum.js";
import { AftBridge } from "./aft.js";
import { createAftOnlyMcpServer } from "./aft-tools.js";
import { createVaultMcpServer } from "./server.js";

export interface StdioServerOptions {
  projectRoot?: string;
  enableAft?: boolean;
  aftOnly?: boolean;
}

export interface StdioServerHandle {
  server: ReturnType<typeof createVaultMcpServer>;
  transport: StdioServerTransport;
  vault?: VaultService;
  aft?: AftBridge;
  shutdown: () => Promise<void>;
}

export function parseProjectRoot(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--project-root") {
      return argv[i + 1];
    }
    if (arg.startsWith("--project-root=")) {
      return arg.slice("--project-root=".length);
    }
  }
  return undefined;
}

export async function runStdioServer(
  options: StdioServerOptions = {}
): Promise<StdioServerHandle> {
  const defaultTransport: "tcp" | "local" =
    process.env.SUBC_TRANSPORT === "tcp" ? "tcp" : "local";

  let vault: VaultService | undefined;
  if (!options.aftOnly) {
    vault = new VaultService({ transport: defaultTransport });
    await vault.init();
  }

  let aft: AftBridge | undefined;
  if (options.enableAft !== false) {
    let bridge: AftBridge | undefined;
    try {
      bridge = new AftBridge({
        projectRoot: options.projectRoot,
        transport: defaultTransport,
      });
      await bridge.init();
      aft = bridge;
    } catch (err) {
      console.error(`AFT bridge initialization skipped: ${String(err)}`);
      if (bridge) {
        try {
          await bridge.close();
        } catch (closeErr) {
          console.error(`AFT bridge cleanup failed: ${String(closeErr)}`);
        }
      }
      if (options.aftOnly) {
        throw new Error(`AFT-only mode requires the AFT bridge: ${String(err)}`);
      }
    }
  }

  let server;
  if (options.aftOnly) {
    if (!aft) throw new Error("AFT-only mode requires the AFT bridge");
    server = createAftOnlyMcpServer(aft);
  } else {
    if (!vault) throw new Error("Vault initialization did not produce a service");
    server = createVaultMcpServer(vault, aft);
  }
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const onStdinEnd = () => {
    void shutdown();
  };

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;

    process.stdin.off("end", onStdinEnd);
    process.stdin.off("close", onStdinEnd);
    server.server.onclose = undefined;

    try {
      await server.close();
    } catch {
      // The transport may already be closed.
    }
    if (vault) {
      try {
        await vault.close();
      } catch {
        // Best-effort cleanup.
      }
    }
    if (aft) {
      const bridge = aft;
      aft = undefined;
      try {
        await bridge.close();
      } catch (err) {
        console.error(`AFT bridge cleanup failed: ${String(err)}`);
      }
    }

    if (!process.stdin.destroyed) {
      process.stdin.destroy();
    }
  };

  // The SDK owns transport.onclose; stdin EOF does not fire it, so track EOF here.
  process.stdin.once("end", onStdinEnd);
  process.stdin.once("close", onStdinEnd);
  server.server.onclose = () => {
    void shutdown();
  };

  try {
    await server.connect(transport);
  } catch (err) {
    await shutdown();
    throw err;
  }

  console.error(
    `Remote Vault MCP stdio server ready${aft ? ` at ${aft.getProjectRoot()}` : ""}.`
  );

  return { server, transport, vault, aft, shutdown };
}

if (import.meta.main) {
  runStdioServer({
    projectRoot: parseProjectRoot(process.argv.slice(2)),
    aftOnly: process.argv.includes("--aft-only"),
  })
    .then((handle) => {
      const stop = (code: number) => {
        if (process.exitCode === undefined) process.exitCode = code;
        void handle.shutdown();
      };
      process.once("SIGINT", () => stop(130));
      process.once("SIGTERM", () => stop(143));
    })
    .catch((err) => {
      console.error(`Fatal stdio startup failure: ${String(err)}`);
      process.exitCode = 1;
    });
}
