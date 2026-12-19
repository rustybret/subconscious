import type { Database } from "bun:sqlite";

import { tableExists } from "./mc-store-search.js";
import {
  assertNever,
  type NoteActionInput,
  type NoteActionResult,
  type NoteRecord,
} from "./mc-types.js";

export function executeNoteAction(
  db: Database | null,
  dbPath: string,
  projectIdentity: string,
  input: NoteActionInput
): NoteActionResult {
  if (!db || !tableExists(db, "notes")) {
    return { ok: false, error: `Magic Context notes table unavailable at ${dbPath}` };
  }
  const now = Date.now();

  switch (input.action) {
    case "write": {
      const isSmart = Boolean(input.surface_condition?.trim());
      const type = isSmart ? "smart" : "session";
      const status = isSmart ? "pending" : "active";
      const condition = input.surface_condition?.trim() ?? null;
      const res = db
        .query(
          "INSERT INTO notes (type, status, content, session_id, project_path, surface_condition, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .run(type, status, input.content.trim(), input.session_id ?? null, projectIdentity, condition, now, now);
      const note: NoteRecord = {
        id: Number(res.lastInsertRowid),
        type,
        status,
        content: input.content.trim(),
        surfaceCondition: condition,
        readyReason: null,
        updatedAt: now,
      };
      return { ok: true, note };
    }

    case "read": {
      const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 25)));
      const offset = Math.max(0, Math.floor(input.offset ?? 0));
      const filter = input.filter ?? "all";
      const sql =
        filter === "all"
          ? "SELECT id, type, status, content, surface_condition, ready_reason, updated_at FROM notes WHERE project_path = ? ORDER BY updated_at DESC LIMIT ? OFFSET ?"
          : "SELECT id, type, status, content, surface_condition, ready_reason, updated_at FROM notes WHERE project_path = ? AND status = ? ORDER BY updated_at DESC LIMIT ? OFFSET ?";
      const params: (string | number)[] =
        filter === "all" ? [projectIdentity, limit, offset] : [projectIdentity, filter, limit, offset];
      const rows = db
        .query<
          {
            id: number;
            type: string;
            status: string;
            content: string;
            surface_condition: string | null;
            ready_reason: string | null;
            updated_at: number;
          },
          (string | number)[]
        >(sql)
        .all(...params);
      return {
        ok: true,
        notes: rows.map((r) => ({
          id: r.id,
          type: r.type,
          status: r.status,
          content: r.content,
          surfaceCondition: r.surface_condition,
          readyReason: r.ready_reason,
          updatedAt: r.updated_at,
        })),
      };
    }

    case "update": {
      const id = input.note_ids[0];
      if (id === undefined) return { ok: false, error: "update requires one note id." };
      const existing = db
        .query<
          { content: string; surface_condition: string | null; type: string; status: string; ready_reason: string | null },
          [number, string]
        >("SELECT content, surface_condition, type, status, ready_reason FROM notes WHERE id = ? AND project_path = ?")
        .get(id, projectIdentity);
      if (!existing) return { ok: false, error: `Note #${id} not found.` };
      const content = input.content?.trim() ?? existing.content;
      const condition = input.surface_condition?.trim() ?? existing.surface_condition;
      db.query("UPDATE notes SET content = ?, surface_condition = ?, updated_at = ? WHERE id = ? AND project_path = ?").run(
        content,
        condition,
        now,
        id,
        projectIdentity
      );
      return {
        ok: true,
        note: {
          id,
          type: existing.type,
          status: existing.status,
          content,
          surfaceCondition: condition,
          readyReason: existing.ready_reason,
          updatedAt: now,
        },
      };
    }

    case "dismiss": {
      let count = 0;
      for (const id of input.note_ids) {
        const res = db
          .query("UPDATE notes SET status = 'dismissed', updated_at = ? WHERE id = ? AND project_path = ? AND status != 'dismissed'")
          .run(now, id, projectIdentity);
        if (res.changes > 0) count += 1;
      }
      return { ok: true, dismissedCount: count };
    }

    default:
      return assertNever(input);
  }
}
