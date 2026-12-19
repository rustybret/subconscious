import { Database } from "bun:sqlite";
import * as fs from "node:fs";

import {
  computeNormalizedHash,
  resolveMagicContextDbPath,
  resolveMagicContextSpillDir,
} from "./mc-identity.js";
import { executeNoteAction } from "./mc-store-notes.js";
import { bootstrapMagicContext, getMagicContextStatus } from "./mc-store-read.js";
import { expandMagicContext, searchMagicContext, tableExists } from "./mc-store-search.js";
import {
  assertNever,
  type BootstrapResult,
  type ExpandInput,
  type ExpandResult,
  type MemoryActionInput,
  type MemoryActionResult,
  type MemoryRecord,
  type NoteActionInput,
  type NoteActionResult,
  type SearchInput,
  type SearchResult,
  type StatusResult,
} from "./mc-types.js";

export interface MagicContextStoreOptions {
  readonly dbPath?: string;
  readonly spillDir?: string;
}

export class MagicContextStore {
  readonly dbPath: string;
  readonly spillDir: string;
  private db: Database | null = null;

  constructor(options: MagicContextStoreOptions = {}) {
    this.dbPath = options.dbPath ?? resolveMagicContextDbPath();
    this.spillDir = options.spillDir ?? resolveMagicContextSpillDir();
  }

  private openIfExists(): Database | null {
    if (this.db) return this.db;
    if (!fs.existsSync(this.dbPath)) return null;
    const db = new Database(this.dbPath);
    db.run("PRAGMA busy_timeout = 3000;");
    db.run("PRAGMA foreign_keys = ON;");
    this.db = db;
    return db;
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  private logMemoryMutation(
    db: Database,
    entry: {
      readonly projectPath: string;
      readonly mutationType: "archive" | "update" | "superseded";
      readonly targetId: number;
      readonly supersededById: number | null;
      readonly category: string | null;
      readonly newContent: string | null;
      readonly now: number;
    }
  ): void {
    if (!tableExists(db, "memory_mutation_log")) return;
    db.query(
      "INSERT INTO memory_mutation_log (project_path, mutation_type, target_memory_id, superseded_by_id, category, new_content, queued_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(
      entry.projectPath,
      entry.mutationType,
      entry.targetId,
      entry.supersededById,
      entry.category,
      entry.newContent,
      entry.now
    );
  }

  memory(projectIdentity: string, input: MemoryActionInput): MemoryActionResult {
    const db = this.openIfExists();
    if (!db || !tableExists(db, "memories")) {
      return { ok: false, error: `Magic Context database unavailable at ${this.dbPath}` };
    }
    const now = Date.now();

    switch (input.action) {
      case "write": {
        const content = input.content.trim();
        const hash = computeNormalizedHash(content);
        const existing = db
          .query<{ id: number }, [string, string, string]>(
            "SELECT id FROM memories WHERE project_path = ? AND category = ? AND normalized_hash = ?"
          )
          .get(projectIdentity, input.category, hash);
        if (existing) {
          db.query("UPDATE memories SET seen_count = COALESCE(seen_count, 1) + 1, last_seen_at = ?, updated_at = ?, status = 'active' WHERE id = ?").run(now, now, existing.id);
          return { ok: true, id: existing.id, created: false };
        }
        const inserted = db
          .query(
            "INSERT INTO memories (project_path, category, content, normalized_hash, source_type, first_seen_at, created_at, updated_at, last_seen_at, status) VALUES (?, ?, ?, ?, 'agent', ?, ?, ?, ?, 'active')"
          )
          .run(projectIdentity, input.category, content, hash, now, now, now, now);
        return { ok: true, id: Number(inserted.lastInsertRowid), created: true };
      }

      case "get": {
        const ids = input.ids.slice(0, 20);
        if (ids.length === 0) return { ok: true, memories: [] };
        const placeholders = ids.map(() => "?").join(", ");
        const rows = db
          .query<{ id: number; category: string; content: string; status: string; updated_at: number }, (string | number)[]>(
            `SELECT id, category, content, status, updated_at FROM memories WHERE project_path = ? AND id IN (${placeholders})`
          )
          .all(projectIdentity, ...ids);
        const memories: MemoryRecord[] = rows.map((r) => ({
          id: r.id,
          category: r.category,
          content: r.content,
          status: r.status,
          updatedAt: r.updated_at,
        }));
        return { ok: true, memories };
      }

      case "update": {
        const targetId = input.ids[0];
        if (targetId === undefined) return { ok: false, error: "update requires one target id." };
        const content = input.content.trim();
        const hash = computeNormalizedHash(content);
        const existing = db
          .query<{ category: string }, [number, string]>("SELECT category FROM memories WHERE id = ? AND project_path = ?")
          .get(targetId, projectIdentity);
        if (!existing) return { ok: false, error: `Memory #${targetId} not found.` };
        const nextCategory = input.category ?? existing.category;
        db.query("UPDATE memories SET content = ?, category = ?, normalized_hash = ?, updated_at = ? WHERE id = ? AND project_path = ?").run(
          content,
          nextCategory,
          hash,
          now,
          targetId,
          projectIdentity
        );
        this.logMemoryMutation(db, {
          projectPath: projectIdentity,
          mutationType: "update",
          targetId,
          supersededById: null,
          category: nextCategory,
          newContent: content,
          now,
        });
        return { ok: true, id: targetId, affectedCount: 1 };
      }

      case "archive": {
        let count = 0;
        for (const id of input.ids) {
          const res = db
            .query("UPDATE memories SET status = 'archived', superseded_by_memory_id = ?, updated_at = ? WHERE id = ? AND project_path = ? AND status != 'archived'")
            .run(input.superseded_by ?? null, now, id, projectIdentity);
          if (res.changes > 0) {
            count += 1;
            this.logMemoryMutation(db, {
              projectPath: projectIdentity,
              mutationType: input.superseded_by ? "superseded" : "archive",
              targetId: id,
              supersededById: input.superseded_by ?? null,
              category: null,
              newContent: null,
              now,
            });
          }
        }
        return { ok: true, affectedCount: count };
      }

      case "merge": {
        if (input.ids.length < 2) return { ok: false, error: "merge requires at least two ids." };
        const written = this.memory(projectIdentity, {
          action: "write",
          category: input.category,
          content: input.content,
        });
        if (!written.ok || written.id === undefined) return written;
        this.memory(projectIdentity, {
          action: "archive",
          ids: input.ids,
          superseded_by: written.id,
        });
        return { ok: true, id: written.id, affectedCount: input.ids.length };
      }

      default:
        return assertNever(input);
    }
  }

  note(projectIdentity: string, input: NoteActionInput): NoteActionResult {
    return executeNoteAction(this.openIfExists(), this.dbPath, projectIdentity, input);
  }

  search(projectIdentity: string, input: SearchInput): SearchResult {
    const db = this.openIfExists();
    if (!db) return { results: [] };
    return searchMagicContext(db, projectIdentity, input);
  }

  expand(input: ExpandInput): ExpandResult {
    return expandMagicContext(this.openIfExists(), this.spillDir, input);
  }

  bootstrap(projectIdentity: string, projectRoot: string): BootstrapResult {
    return bootstrapMagicContext(this.openIfExists(), projectIdentity, projectRoot);
  }

  status(projectIdentity: string): StatusResult {
    return getMagicContextStatus(this.openIfExists(), this.dbPath, projectIdentity);
  }
}
