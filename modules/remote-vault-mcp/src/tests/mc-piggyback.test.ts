import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { AftBridge } from "../aft.js";
import { registerAftTools } from "../aft-tools.js";
import { resolveProjectIdentity } from "../mc-identity.js";
import {
  createMagicContextPiggyback,
  createMagicContextPiggybackFromEnv,
} from "../mc-piggyback.js";
import { MagicContextStore } from "../mc-store.js";
import { registerMagicContextTools } from "../mc-tools.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFixtureStore(): { readonly dbPath: string; readonly spillDir: string; readonly store: MagicContextStore } {
  const storageDir = makeTempDir("mc-piggyback-");
  const dbPath = path.join(storageDir, "context.db");
  const spillDir = path.join(storageDir, "spills");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_path TEXT NOT NULL,
      category TEXT NOT NULL,
      content TEXT NOT NULL,
      normalized_hash TEXT NOT NULL,
      source_type TEXT DEFAULT 'agent',
      first_seen_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      seen_count INTEGER DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active',
      superseded_by_memory_id INTEGER
    );
    CREATE TABLE user_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      promoted_at INTEGER NOT NULL
    );
    CREATE TABLE notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_path TEXT NOT NULL,
      session_id TEXT,
      type TEXT NOT NULL,
      content TEXT NOT NULL,
      surface_condition TEXT,
      ready_reason TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      ready_at INTEGER
    );
    CREATE TABLE memory_mutation_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_path TEXT NOT NULL,
      mutation_type TEXT NOT NULL,
      target_memory_id INTEGER NOT NULL,
      superseded_by_id INTEGER,
      category TEXT,
      new_content TEXT,
      queued_at INTEGER NOT NULL
    );
  `);
  db.close();
  return {
    dbPath,
    spillDir,
    store: new MagicContextStore({ dbPath, spillDir }),
  };
}

function insertReadySmartNote(dbPath: string, projectIdentity: string, content: string, reason: string): number {
  const db = new Database(dbPath);
  const now = Date.now();
  const res = db
    .query(
      "INSERT INTO notes (project_path, type, content, surface_condition, ready_reason, status, created_at, updated_at, ready_at) VALUES (?, 'smart', ?, 'when touching repo', ?, 'ready', ?, ?, ?)"
    )
    .run(projectIdentity, content, reason, now, now, now);
  db.close();
  return Number(res.lastInsertRowid);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Magic Context AFT piggyback middleware", () => {
  it("injects project bootstrap once on first aft tool touch and bootstraps a second project independently", () => {
    const { store } = createFixtureStore();
    const repoA = makeTempDir("repo-a-");
    const repoB = makeTempDir("repo-b-");
    const idA = resolveProjectIdentity(repoA);
    const idB = resolveProjectIdentity(repoB);

    store.memory(idA, { action: "write", category: "PROJECT_RULES", content: "Repo A requires LF endings." });
    store.memory(idB, { action: "write", category: "CONSTRAINTS", content: "Repo B uses port 9000." });

    const piggyback = createMagicContextPiggyback({
      enabled: true,
      bootstrapOnFirstTouch: true,
      drainReadyNotes: true,
      spillThresholdChars: 24_000,
      spillPreviewChars: 2_400,
      store,
    });

    const firstA = piggyback.afterTool({
      toolName: "read",
      projectRoot: repoA,
      isError: false,
      content: [{ type: "text", text: "file contents A" }],
    });
    const firstTextA = firstA[0]?.type === "text" ? firstA[0].text : "";
    expect(firstTextA).toContain("file contents A");
    expect(firstTextA).toContain("<magic-context-bootstrap");
    expect(firstTextA).toContain("Repo A requires LF endings.");

    const secondA = piggyback.afterTool({
      toolName: "read",
      projectRoot: repoA,
      isError: false,
      content: [{ type: "text", text: "second read A" }],
    });
    const secondTextA = secondA[0]?.type === "text" ? secondA[0].text : "";
    expect(secondTextA).toBe("second read A");

    const firstB = piggyback.afterTool({
      toolName: "glob",
      projectRoot: repoB,
      isError: false,
      content: [{ type: "text", text: "README.md" }],
    });
    const firstTextB = firstB[0]?.type === "text" ? firstB[0].text : "";
    expect(firstTextB).toContain("Repo B uses port 9000.");

    store.close();
  });

  it("drains newly ready smart notes mid-session once without duplicating bootstrap notes", () => {
    const { dbPath, store } = createFixtureStore();
    const repo = makeTempDir("repo-notes-");
    const identity = resolveProjectIdentity(repo);

    insertReadySmartNote(dbPath, identity, "Initial ready reminder", "matched at start");

    const piggyback = createMagicContextPiggyback({
      enabled: true,
      bootstrapOnFirstTouch: true,
      drainReadyNotes: true,
      spillThresholdChars: 24_000,
      spillPreviewChars: 2_400,
      store,
    });

    const first = piggyback.afterTool({
      toolName: "read",
      projectRoot: repo,
      isError: false,
      content: [{ type: "text", text: "ok1" }],
    });
    const firstText = first[0]?.type === "text" ? first[0].text : "";
    expect(firstText).toContain("Initial ready reminder");

    const second = piggyback.afterTool({
      toolName: "read",
      projectRoot: repo,
      isError: false,
      content: [{ type: "text", text: "ok2" }],
    });
    expect(second[0]?.type === "text" ? second[0].text : "").toBe("ok2");

    insertReadySmartNote(dbPath, identity, "Mid-session alert from Dreamer", "build failed");

    const third = piggyback.afterTool({
      toolName: "bash",
      projectRoot: repo,
      isError: false,
      content: [{ type: "text", text: "ok3" }],
    });
    const thirdText = third[0]?.type === "text" ? third[0].text : "";
    expect(thirdText).toContain("<magic-context-smart-notes");
    expect(thirdText).toContain("Mid-session alert from Dreamer");

    const fourth = piggyback.afterTool({
      toolName: "bash",
      projectRoot: repo,
      isError: false,
      content: [{ type: "text", text: "ok4" }],
    });
    expect(fourth[0]?.type === "text" ? fourth[0].text : "").toBe("ok4");

    store.close();
  });

  it("spills oversized aft tool output to spillDir and round-trips via ctx_expand", () => {
    const { store } = createFixtureStore();
    const repo = makeTempDir("repo-spill-");
    const huge = "LINE_DATA_".repeat(500);

    const piggyback = createMagicContextPiggyback({
      enabled: true,
      bootstrapOnFirstTouch: false,
      drainReadyNotes: false,
      spillThresholdChars: 500,
      spillPreviewChars: 120,
      store,
    });

    const result = piggyback.afterTool({
      toolName: "bash",
      projectRoot: repo,
      isError: false,
      content: [{ type: "text", text: huge }],
    });
    const text = result[0]?.type === "text" ? result[0].text : "";
    expect(text.length).toBeLessThan(huge.length);
    const match = /spill_id:\s*"([a-zA-Z0-9._-]+)"/.exec(text);
    expect(match?.[1]).toBeTruthy();

    const expanded = store.expand({ spill_id: match?.[1] ?? "" });
    expect(expanded.ok).toBe(true);
    expect(expanded.content).toBe(huge);

    store.close();
  });

  it("disables all piggybacking when MAGIC_CONTEXT_AFT_INJECT=0", () => {
    const { store } = createFixtureStore();
    const repo = makeTempDir("repo-off-");
    store.memory(resolveProjectIdentity(repo), {
      action: "write",
      category: "PROJECT_RULES",
      content: "Should not appear when disabled.",
    });

    const piggyback = createMagicContextPiggybackFromEnv(store, {
      MAGIC_CONTEXT_AFT_INJECT: "0",
    });

    const out = piggyback.afterTool({
      toolName: "read",
      projectRoot: repo,
      isError: false,
      content: [{ type: "text", text: "plain" }],
    });
    expect(out[0]?.type === "text" ? out[0].text : "").toBe("plain");
    store.close();
  });

  it("wires piggybacking end-to-end through registerAftTools and ctx_expand over MCP", async () => {
    const { store } = createFixtureStore();
    const repo = makeTempDir("repo-e2e-");
    store.memory(resolveProjectIdentity(repo), {
      action: "write",
      category: "ARCHITECTURE",
      content: "E2E piggybacked rule.",
    });

    const bigPayload = "OUTPUT_CHUNK_".repeat(120);
    let callCount = 0;
    const fakeAft = {
      getProjectRoot: () => repo,
      getTools: () => [
        {
          name: "read",
          description: "Read file",
          schema: {
            type: "object",
            properties: {
              path: { type: "string" },
              projectRoot: { type: "string" },
            },
          },
        },
      ],
      resolveProjectRoot: async (p?: string) => p ?? repo,
      invokeTool: async () => {
        callCount += 1;
        return {
          isError: false,
          content: [{ type: "text", text: callCount === 1 ? "small" : bigPayload }],
        };
      },
      registerCleanup: () => {},
    } as unknown as AftBridge;

    const server = new McpServer({ name: "test-piggyback", version: "0.1.0" });
    const piggyback = createMagicContextPiggyback({
      enabled: true,
      bootstrapOnFirstTouch: true,
      drainReadyNotes: true,
      spillThresholdChars: 400,
      spillPreviewChars: 100,
      store,
    });
    registerAftTools(server, fakeAft, { mcPiggyback: piggyback });
    registerMagicContextTools(server, { store, getDefaultProjectRoot: () => repo });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "piggyback-e2e", version: "0.1.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const first = await client.callTool({
        name: "aft_read",
        arguments: { path: "README.md", projectRoot: repo },
      });
      const firstText = (first.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      expect(firstText).toContain("small");
      expect(firstText).toContain("E2E piggybacked rule.");

      const second = await client.callTool({
        name: "aft_read",
        arguments: { path: "BIG.log", projectRoot: repo },
      });
      const secondText = (second.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      const spillMatch = /spill_id:\s*"([a-zA-Z0-9._-]+)"/.exec(secondText);
      expect(spillMatch?.[1]).toBeTruthy();

      const expanded = await client.callTool({
        name: "ctx_expand",
        arguments: { spill_id: spillMatch?.[1] ?? "" },
      });
      const expandedText = (expanded.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      expect(expandedText).toBe(bigPayload);
    } finally {
      await client.close();
      await server.close();
      store.close();
    }
  });
});
