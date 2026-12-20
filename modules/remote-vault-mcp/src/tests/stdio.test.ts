import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const moduleRoot = path.resolve(import.meta.dir, "../..");
const connectionFile =
  process.env.SUBC_CONNECTION_FILE ||
  path.join(os.homedir(), ".local/share/cortexkit/run/subc-connection.json");

function inheritedEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined
    )
  );
}

function stdioTransport(
  extraEnv: Record<string, string>,
  extraArgs: string[] = []
): StdioClientTransport {
  return new StdioClientTransport({
    command: process.execPath,
    args: ["run", "src/stdio.ts", ...extraArgs],
    cwd: moduleRoot,
    env: {
      ...inheritedEnv(),
      SUBC_CONNECTION_FILE: connectionFile,
      ...extraEnv,
    },
    stderr: "pipe",
  });
}

function collectStderr(transport: StdioClientTransport): () => string {
  const chunks: Buffer[] = [];
  transport.stderr?.on("data", (chunk: Buffer | string) => {
    chunks.push(Buffer.from(chunk));
  });
  return () => Buffer.concat(chunks).toString("utf-8");
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: () => string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message())), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function nextJsonLine(
  lines: AsyncIterator<string>,
  id: number,
  seen: any[],
  stderr: () => string,
  timeoutMs = 15000
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const result = await withTimeout(
      lines.next(),
      remaining,
      () => `timed out waiting for response ${id}; stderr=${stderr()}`
    );
    if (result.done) {
      throw new Error(`stdout ended before response ${id}; stderr=${stderr()}`);
    }
    const line = String(result.value).trim();
    if (!line) continue;
    const parsed = JSON.parse(line);
    seen.push(parsed);
    if (parsed.id === id) return parsed;
  }
  throw new Error(`timed out waiting for response ${id}; stderr=${stderr()}`);
}

describe("Remote Vault MCP stdio transport", () => {
  it("serves vault and AFT tools over stdio", async () => {
    const transport = stdioTransport({ AFT_PROJECT_ROOT: moduleRoot });
    const readStderr = collectStderr(transport);
    const client = new Client({ name: "stdio-test", version: "1.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const names = new Set(tools.map((tool) => tool.name));
      expect(names.has("list_providers")).toBe(true);
      expect(names.has("get_provider_token")).toBe(true);
      expect(names.has("call_api")).toBe(true);
      expect(names.has("aft_set_project_root")).toBe(true);
      expect(names.has("aft_read")).toBe(true);
    } catch (err) {
      const stderr = readStderr();
      throw new Error(`${String(err)}${stderr ? `\n--- server stderr ---\n${stderr}` : ""}`);
    } finally {
      await client.close();
    }
  }, 60000);

  it("serves vault tools only when the AFT project root is unreadable", async () => {
    const transport = stdioTransport({
      AFT_PROJECT_ROOT: "/nonexistent/remote-vault-mcp-root",
    });
    const readStderr = collectStderr(transport);
    const client = new Client({ name: "stdio-test-no-aft", version: "1.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const names = new Set(tools.map((tool) => tool.name));
      expect(names.has("list_providers")).toBe(true);
      expect(names.has("get_provider_token")).toBe(true);
      expect(names.has("call_api")).toBe(true);
      expect(names.has("aft_set_project_root")).toBe(false);
      expect(names.has("aft_read")).toBe(false);
      expect(readStderr()).toContain("AFT bridge initialization skipped");
    } catch (err) {
      const stderr = readStderr();
      throw new Error(`${String(err)}${stderr ? `\n--- server stderr ---\n${stderr}` : ""}`);
    } finally {
      await client.close();
    }
  }, 60000);

  it("serves only AFT tools in --aft-only mode", async () => {
    const transport = stdioTransport({ AFT_PROJECT_ROOT: moduleRoot }, ["--aft-only"]);
    const readStderr = collectStderr(transport);
    const client = new Client({ name: "stdio-test-aft-only", version: "1.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const names = new Set(tools.map((tool) => tool.name));
      expect(names.has("aft_set_project_root")).toBe(true);
      expect(names.has("aft_read")).toBe(true);
      expect(names.has("list_providers")).toBe(false);
      expect(names.has("get_provider_token")).toBe(false);
      expect(names.has("call_api")).toBe(false);
    } catch (err) {
      const stderr = readStderr();
      throw new Error(`${String(err)}${stderr ? `\n--- server stderr ---\n${stderr}` : ""}`);
    } finally {
      await client.close();
    }
  }, 60000);

  it("serves AFT tools over the local unix socket", async () => {
    const transport = stdioTransport(
      { AFT_PROJECT_ROOT: moduleRoot, SUBC_TRANSPORT: "local" },
      ["--aft-only"]
    );
    const readStderr = collectStderr(transport);
    const client = new Client({ name: "stdio-test-local-socket", version: "1.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const names = new Set(tools.map((tool) => tool.name));
      expect(names.has("aft_read")).toBe(true);
      expect(names.has("aft_set_project_root")).toBe(true);
    } catch (err) {
      const stderr = readStderr();
      throw new Error(`${String(err)}${stderr ? `\n--- server stderr ---\n${stderr}` : ""}`);
    } finally {
      await client.close();
    }
  }, 60000);

  it("exits cleanly on stdin EOF without a signal and keeps stdout JSON-RPC only", async () => {
    const child = spawn(process.execPath, ["run", "src/stdio.ts"], {
      cwd: moduleRoot,
      env: {
        ...inheritedEnv(),
        SUBC_CONNECTION_FILE: connectionFile,
        AFT_PROJECT_ROOT: moduleRoot,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
        child.once("error", reject);
      }
    );

    const rl = readline.createInterface({ input: child.stdout });
    const parsedLines: any[] = [];
    const pending = new Map<
      number,
      {
        resolve: (message: any) => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >();
    let pumpError: Error | undefined;
    const assertJsonRpcMessage = (message: any): void => {
      expect(message.jsonrpc).toBe("2.0");
      const isNotification = typeof message.method === "string" && message.id === undefined;
      const isRequest = typeof message.method === "string" && message.id !== undefined;
      const isResponse =
        message.id !== undefined && (message.result !== undefined || message.error !== undefined);
      if (!isNotification && !isRequest && !isResponse) {
        throw new Error(`not a JSON-RPC message: ${JSON.stringify(message)}`);
      }
    };

    const pump = (async () => {
      try {
        for await (const line of rl) {
          if (line.length === 0) {
            throw new Error("empty stdout line");
          }
          const parsed = JSON.parse(line);
          assertJsonRpcMessage(parsed);
          parsedLines.push(parsed);
          const waiter = parsed.id === undefined ? undefined : pending.get(parsed.id);
          if (waiter) {
            pending.delete(parsed.id);
            clearTimeout(waiter.timer);
            waiter.resolve(parsed);
          }
        }
      } catch (err) {
        pumpError = err instanceof Error ? err : new Error(String(err));
        for (const waiter of pending.values()) {
          clearTimeout(waiter.timer);
          waiter.reject(pumpError);
        }
        pending.clear();
      }
    })();

    let stdinEnded = false;
    let prematureExit = false;
    void exitPromise
      .then(() => {
        if (!stdinEnded) prematureExit = true;
        for (const [id, waiter] of pending) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error(`server exited before response ${id}; stderr=${stderr}`));
        }
        pending.clear();
      })
      .catch(() => {});

    const send = (message: any) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const waitForResponse = (id: number, timeoutMs = 15000): Promise<any> => {
      const existing = parsedLines.find((message) => message.id === id);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timed out waiting for response ${id}; stderr=${stderr}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
      });
    };

    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    try {
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "eof-test", version: "1.0.0" },
        },
      });
      const init = await waitForResponse(1);
      expect(init.result.serverInfo.name).toBe("cortexkit-vault");

      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const list = await waitForResponse(2);
      const names = new Set(list.result.tools.map((tool: any) => tool.name));
      expect(names.has("list_providers")).toBe(true);
      expect(names.has("aft_set_project_root")).toBe(true);

      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_providers", arguments: {} },
      });
      const call = await waitForResponse(3);
      expect(call.result.isError).not.toBe(true);
      const inventory = JSON.parse(call.result.content?.[0]?.text ?? "null");
      expect(Array.isArray(inventory)).toBe(true);
      expect(inventory.length).toBeGreaterThan(0);
      for (const provider of inventory) {
        expect(typeof provider.id).toBe("string");
        expect(typeof provider.state).toBe("string");
      }

      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();

      stdinEnded = true;
      child.stdin.end();
      exit = await withTimeout(
        exitPromise,
        15000,
        () => `server did not exit after stdin EOF; stderr=${stderr}`
      );

      expect(prematureExit).toBe(false);
      expect(exit.signal).toBeNull();
      expect(exit.code).toBe(0);
      await withTimeout(pump, 5000, () => "stdout did not close after server exit");
      if (pumpError) throw pumpError;
      expect(stderr).toContain("stdio server ready");
      for (const message of parsedLines) {
        assertJsonRpcMessage(message);
      }
    } finally {
      if (!exit) {
        child.kill("SIGKILL");
        try {
          await withTimeout(
            exitPromise.catch(() => {}),
            5000,
            () => "server did not exit after SIGKILL"
          );
        } catch {
          // Best-effort teardown; preserve the primary test failure.
        }
      }
      rl.close();
      child.stdout.destroy();
      child.stdin.destroy();
    }
  }, 60000);
});
