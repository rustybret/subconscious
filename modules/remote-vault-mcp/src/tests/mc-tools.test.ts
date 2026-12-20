import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import {
  computeNormalizedHash,
  resolveMagicContextDbPath,
  resolveProjectIdentity,
} from "../mc-identity.js";
import { MagicContextStore } from "../mc-store.js";
import { registerMagicContextTools } from "../mc-tools.js";

function seedMagicContextSchema(dbPath: string): void {
  const db = new Database(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_path TEXT NOT NULL,
      category TEXT NOT NULL,
      content TEXT NOT NULL,
      normalized_hash TEXT NOT NULL,
      importance INTEGER,
      scope TEXT NOT NULL DEFAULT 'project',
      shareable INTEGER NOT NULL DEFAULT 0,
      source_session_id TEXT,
      source_type TEXT DEFAULT 'historian',
      seen_count INTEGER DEFAULT 1,
      retrieval_count INTEGER DEFAULT 0,
      first_seen_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      last_retrieved_at INTEGER,
      status TEXT DEFAULT 'active',
      expires_at INTEGER,
      verification_status TEXT DEFAULT 'unverified',
      verified_at INTEGER,
      classified_at INTEGER,
      superseded_by_memory_id INTEGER,
      merged_from TEXT,
      metadata_json TEXT,
      UNIQUE(project_path, category, normalized_hash)
    );

    CREATE TABLE IF NOT EXISTS memory_mutation_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_path TEXT NOT NULL,
      mutation_type TEXT NOT NULL CHECK (mutation_type IN ('archive', 'delete', 'update', 'superseded')),
      target_memory_id INTEGER NOT NULL,
      superseded_by_id INTEGER,
      category TEXT,
      new_content TEXT,
      queued_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL DEFAULT 'session',
      status TEXT NOT NULL DEFAULT 'active',
      content TEXT NOT NULL,
      session_id TEXT,
      project_path TEXT,
      surface_condition TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_checked_at INTEGER,
      ready_at INTEGER,
      ready_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS user_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      promoted_at INTEGER NOT NULL,
      source_candidate_ids TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS primers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_path TEXT NOT NULL,
      question TEXT NOT NULL,
      answer TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      total_support INTEGER NOT NULL DEFAULT 0,
      last_observed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS message_history_fts USING fts5(
      session_id UNINDEXED,
      message_ordinal UNINDEXED,
      message_id UNINDEXED,
      role,
      content,
      tokenize='porter unicode61'
    );

    CREATE TABLE IF NOT EXISTS session_projects (
      session_id TEXT NOT NULL,
      harness TEXT NOT NULL DEFAULT 'opencode',
      project_path TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(session_id, harness)
    );

    CREATE TABLE IF NOT EXISTS dream_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_path TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER NOT NULL,
      holder_id TEXT NOT NULL,
      tasks_json TEXT NOT NULL,
      tasks_succeeded INTEGER NOT NULL DEFAULT 0,
      tasks_failed INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS git_commits (
      sha TEXT PRIMARY KEY,
      project_path TEXT NOT NULL,
      short_sha TEXT NOT NULL,
      message TEXT NOT NULL,
      author TEXT,
      committed_at INTEGER NOT NULL,
      indexed_at INTEGER NOT NULL
    );
  `);
  db.close();
}

describe("Magic Context identity & path resolution", () => {
  let tmpRoot = "";

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mc-identity-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("resolves git:<root-sha> for a git repository and dir:<12-hex> for a plain folder", () => {
    const repoDir = path.join(tmpRoot, "repo");
    const plainDir = path.join(tmpRoot, "plain");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(plainDir, { recursive: true });

    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Test\n", "utf-8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
    const rootSha = execFileSync("git", ["rev-list", "--max-parents=0", "HEAD"], {
      cwd: repoDir,
      encoding: "utf-8",
    }).trim();

    expect(resolveProjectIdentity(repoDir)).toBe(`git:${rootSha}`);
    expect(resolveProjectIdentity(plainDir)).toMatch(/^dir:[0-9a-f]{12}$/);
  });

  it("normalizes whitespace and case before hashing memory content", () => {
    const a = computeNormalizedHash("  Use   LF\nLine Endings  ");
    const b = computeNormalizedHash("use lf line endings");
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
  });

  it("honors MAGIC_CONTEXT_STORAGE_DIR over XDG_DATA_HOME", () => {
    expect(
      resolveMagicContextDbPath({
        MAGIC_CONTEXT_STORAGE_DIR: "/custom/mc-store",
        XDG_DATA_HOME: "/xdg/data",
      })
    ).toBe("/custom/mc-store/context.db");
    expect(resolveMagicContextDbPath({ XDG_DATA_HOME: "/xdg/data" })).toBe(
      "/xdg/data/cortexkit/magic-context/context.db"
    );
  });
});

describe("MagicContextStore CRUD, search, expand, and bootstrap", () => {
  let tmpRoot = "";
  let dbPath = "";
  let spillDir = "";
  let projectDir = "";
  let store: MagicContextStore;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mc-store-test-"));
    dbPath = path.join(tmpRoot, "context.db");
    spillDir = path.join(tmpRoot, "spills");
    projectDir = path.join(tmpRoot, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "ARCHITECTURE.md"), "# Architecture\nEvent-sourced core.\n", "utf-8");
    seedMagicContextSchema(dbPath);
    store = new MagicContextStore({ dbPath, spillDir });
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("supports ctx_memory write (idempotent), get, update, archive, and merge with mutation log", () => {
    const projectId = resolveProjectIdentity(projectDir);

    const first = store.memory(projectId, {
      action: "write",
      category: "PROJECT_RULES",
      content: "Always use LF line endings across repos.",
    });
    expect(first.ok).toBe(true);
    expect(first.created).toBe(true);
    const id1 = first.id ?? -1;
    expect(id1).toBeGreaterThan(0);

    const dup = store.memory(projectId, {
      action: "write",
      category: "PROJECT_RULES",
      content: "  always use lf   line endings across repos. ",
    });
    expect(dup.ok).toBe(true);
    expect(dup.created).toBe(false);
    expect(dup.id).toBe(id1);

    const updated = store.memory(projectId, {
      action: "update",
      ids: [id1],
      content: "Always enforce LF line endings across all repos.",
    });
    expect(updated.ok).toBe(true);

    const fetched = store.memory(projectId, { action: "get", ids: [id1] });
    expect(fetched.ok).toBe(true);
    expect(fetched.memories?.[0]?.content).toContain("enforce LF");

    const second = store.memory(projectId, {
      action: "write",
      category: "PROJECT_RULES",
      content: "Keep files under 250 pure LOC.",
    });
    const id2 = second.id ?? -1;

    const merged = store.memory(projectId, {
      action: "merge",
      ids: [id1, id2],
      category: "PROJECT_RULES",
      content: "Enforce LF line endings and keep files under 250 pure LOC.",
    });
    expect(merged.ok).toBe(true);
    const mergedId = merged.id ?? -1;
    expect(mergedId).toBeGreaterThan(id2);

    const archived = store.memory(projectId, { action: "archive", ids: [mergedId] });
    expect(archived.ok).toBe(true);

    const checkDb = new Database(dbPath, { readonly: true });
    const mutCount = checkDb
      .query<{ cnt: number }, []>("SELECT COUNT(*) as cnt FROM memory_mutation_log")
      .get();
    checkDb.close();
    expect(mutCount?.cnt).toBeGreaterThanOrEqual(4);
  });

  it("supports ctx_note write (session + smart), read with filter, update, and dismiss", () => {
    const projectId = resolveProjectIdentity(projectDir);

    const smart = store.note(projectId, {
      action: "write",
      content: "Check schema migration before release",
      surface_condition: "when preparing a release tag",
    });
    expect(smart.ok).toBe(true);
    expect(smart.note?.type).toBe("smart");
    expect(smart.note?.status).toBe("pending");

    const sessionNote = store.note(projectId, {
      action: "write",
      content: "Follow up on MCP tool naming",
    });
    expect(sessionNote.ok).toBe(true);
    expect(sessionNote.note?.type).toBe("session");
    expect(sessionNote.note?.status).toBe("active");

    const pendingOnly = store.note(projectId, { action: "read", filter: "pending" });
    expect(pendingOnly.notes?.length).toBe(1);
    expect(pendingOnly.notes?.[0]?.id).toBe(smart.note?.id);

    const dismissed = store.note(projectId, {
      action: "dismiss",
      note_ids: [sessionNote.note?.id ?? -1],
    });
    expect(dismissed.ok).toBe(true);
    expect(dismissed.dismissedCount).toBe(1);
  });

  it("searches across memories, notes, primers, and indexed messages via ctx_search", () => {
    const projectId = resolveProjectIdentity(projectDir);
    store.memory(projectId, {
      action: "write",
      category: "ARCHITECTURE",
      content: "WireGuard mesh connects Cloudhome workers.",
    });
    store.note(projectId, {
      action: "write",
      content: "Verify WireGuard latency on ws-gpu-01",
    });

    const db = new Database(dbPath);
    const now = Date.now();
    db.query(
      "INSERT INTO primers (project_path, question, answer, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)"
    ).run(projectId, "How does WireGuard routing work?", "Traffic flows over 10.44.0.0/24.", now, now);
    db.query(
      "INSERT INTO session_projects (session_id, harness, project_path, updated_at) VALUES (?, 'antigravity', ?, ?)"
    ).run("sess-agy-1", projectId, now);
    db.query(
      "INSERT INTO message_history_fts (session_id, message_ordinal, message_id, role, content) VALUES (?, ?, ?, ?, ?)"
    ).run("sess-agy-1", 1, "m1", "user", "Let us debug the WireGuard tunnel.");
    db.query(
      "INSERT INTO git_commits (sha, project_path, short_sha, message, author, committed_at, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(
      "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
      projectId,
      "a1b2c3d",
      "fix(mesh): tune WireGuard keepalive interval",
      "dev@example.com",
      now,
      now
    );
    db.close();

    const allHits = store.search(projectId, { query: "WireGuard", limit: 10 });
    expect(allHits.results.map((r) => r.source).sort()).toEqual([
      "git_commit",
      "memory",
      "message",
      "note",
      "primer",
    ]);
    const commitHit = allHits.results.find((r) => r.source === "git_commit");
    expect(commitHit?.id).toBe("a1b2c3d4e5f6");
    expect(commitHit?.title).toBe("a1b2c3d");
    expect(commitHit?.snippet).toBe("fix(mesh): tune WireGuard keepalive interval");

    const memoryOnly = store.search(projectId, {
      query: "WireGuard",
      sources: ["memory"],
      limit: 10,
    });
    expect(memoryOnly.results.length).toBe(1);
    expect(memoryOnly.results[0]?.source).toBe("memory");
  });

  it("expands spilled tool outputs and archived session message ranges via ctx_expand", () => {
    fs.mkdirSync(spillDir, { recursive: true });
    fs.writeFileSync(path.join(spillDir, "spill-abc123.txt"), "FULL_SPILLED_LOG_CONTENT", "utf-8");

    const spilled = store.expand({ spill_id: "spill-abc123" });
    expect(spilled.ok).toBe(true);
    expect(spilled.content).toBe("FULL_SPILLED_LOG_CONTENT");

    const traversal = store.expand({ spill_id: "../context.db" });
    expect(traversal.ok).toBe(false);

    const db = new Database(dbPath);
    db.query(
      "INSERT INTO message_history_fts (session_id, message_ordinal, message_id, role, content) VALUES (?, ?, ?, ?, ?)"
    ).run("sess-1", 1, "m1", "user", "First turn prompt");
    db.query(
      "INSERT INTO message_history_fts (session_id, message_ordinal, message_id, role, content) VALUES (?, ?, ?, ?, ?)"
    ).run("sess-1", 2, "m2", "assistant", "Second turn reply");
    db.close();

    const range = store.expand({ session_id: "sess-1", start: 1, end: 2 });
    expect(range.ok).toBe(true);
    expect(range.content).toContain("First turn prompt");
    expect(range.content).toContain("Second turn reply");
  });

  it("renders bootstrap context and accurate status metrics", () => {
    const projectId = resolveProjectIdentity(projectDir);
    store.memory(projectId, {
      action: "write",
      category: "CONSTRAINTS",
      content: "Never expose raw vault credentials.",
    });

    const db = new Database(dbPath);
    const now = Date.now();
    db.query(
      "INSERT INTO user_memories (content, status, promoted_at, created_at, updated_at) VALUES (?, 'active', ?, ?, ?)"
    ).run("Prefers concise technical summaries.", now, now, now);
    db.query(
      "INSERT INTO notes (type, status, content, project_path, surface_condition, created_at, updated_at, ready_at, ready_reason) VALUES ('smart', 'ready', ?, ?, 'when editing mcp', ?, ?, ?, 'matched')"
    ).run("Remember to test stdio transport", projectId, now, now, now);
    db.close();

    const boot = store.bootstrap(projectId, projectDir);
    expect(boot.text).toContain("<project-memory>");
    expect(boot.text).toContain("Never expose raw vault credentials.");
    expect(boot.text).toContain("<user-profile>");
    expect(boot.text).toContain("Prefers concise technical summaries.");
    expect(boot.text).toContain("<ready-smart-notes>");
    expect(boot.text).toContain("Remember to test stdio transport");
    expect(boot.text).toContain("Event-sourced core.");

    const status = store.status(projectId);
    expect(status.activeMemories).toBe(1);
    expect(status.readySmartNotes).toBe(1);
    expect(status.userProfileEntries).toBe(1);
  });
});

describe("Magic Context MCP tool registration E2E", () => {
  let tmpRoot = "";
  let dbPath = "";
  let spillDir = "";
  let projectDir = "";

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mc-mcp-e2e-"));
    dbPath = path.join(tmpRoot, "context.db");
    spillDir = path.join(tmpRoot, "spills");
    projectDir = path.join(tmpRoot, "workspace");
    fs.mkdirSync(projectDir, { recursive: true });
    seedMagicContextSchema(dbPath);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("registers all six ctx_* tools on McpServer and executes write -> search -> bootstrap over MCP", async () => {
    const server = new McpServer({ name: "test-mc", version: "0.1.0" });
    const store = new MagicContextStore({ dbPath, spillDir });
    registerMagicContextTools(server, {
      store,
      getDefaultProjectRoot: () => projectDir,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.1.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "ctx_bootstrap",
        "ctx_expand",
        "ctx_memory",
        "ctx_note",
        "ctx_search",
        "ctx_status",
      ]);

      const writeRes = await client.callTool({
        name: "ctx_memory",
        arguments: {
          projectRoot: projectDir,
          action: "write",
          category: "NAMING",
          content: "Use 2-3 word searchable names without version suffixes.",
        },
      });
      expect(writeRes.isError).not.toBe(true);

      const searchRes = await client.callTool({
        name: "ctx_search",
        arguments: {
          projectRoot: projectDir,
          query: "searchable names",
        },
      });
      const searchText = JSON.stringify(searchRes.content);
      expect(searchText).toContain("searchable names without version suffixes");

      const bootRes = await client.callTool({
        name: "ctx_bootstrap",
        arguments: { projectRoot: projectDir },
      });
      expect(JSON.stringify(bootRes.content)).toContain("<project-memory>");
    } finally {
      await client.close();
      await server.close();
      store.close();
    }
  });
});
