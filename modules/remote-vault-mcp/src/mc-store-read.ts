import type { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";

import { tableExists } from "./mc-store-search.js";
import type { BootstrapResult, StatusResult } from "./mc-types.js";

const MAX_DOC_EXCERPT_CHARS = 1_500;

function readOptionalDocExcerpt(projectRoot: string, fileName: string): string | null {
  const fullPath = path.join(projectRoot, fileName);
  if (!fs.existsSync(fullPath)) return null;
  const raw = fs.readFileSync(fullPath, "utf-8").trim();
  if (!raw) return null;
  return raw.length > MAX_DOC_EXCERPT_CHARS ? `${raw.slice(0, MAX_DOC_EXCERPT_CHARS)}\n...(truncated)` : raw;
}

export function bootstrapMagicContext(
  db: Database | null,
  projectIdentity: string,
  projectRoot: string
): BootstrapResult {
  const sections: string[] = [];
  let memoryCount = 0;
  let readyNoteCount = 0;
  let userProfileCount = 0;

  if (db && tableExists(db, "memories")) {
    const memories = db
      .query<{ id: number; category: string; content: string }, [string]>(
        "SELECT id, category, content FROM memories WHERE project_path = ? AND status = 'active' ORDER BY category ASC, id ASC"
      )
      .all(projectIdentity);
    memoryCount = memories.length;
    if (memories.length > 0) {
      const lines = memories.map((m) => `- [#${m.id} ${m.category}] ${m.content}`);
      sections.push(`<project-memory>\n${lines.join("\n")}\n</project-memory>`);
    }
  }

  if (db && tableExists(db, "user_memories")) {
    const profile = db
      .query<{ id: number; content: string }, []>(
        "SELECT id, content FROM user_memories WHERE status = 'active' ORDER BY promoted_at ASC, id ASC"
      )
      .all();
    userProfileCount = profile.length;
    if (profile.length > 0) {
      const lines = profile.map((p) => `- ${p.content}`);
      sections.push(`<user-profile>\n${lines.join("\n")}\n</user-profile>`);
    }
  }

  if (db && tableExists(db, "notes")) {
    const readyNotes = db
      .query<{ id: number; content: string; ready_reason: string | null }, [string]>(
        "SELECT id, content, ready_reason FROM notes WHERE project_path = ? AND type = 'smart' AND status = 'ready' ORDER BY ready_at DESC, id DESC"
      )
      .all(projectIdentity);
    readyNoteCount = readyNotes.length;
    if (readyNotes.length > 0) {
      const lines = readyNotes.map((n) => `- [note #${n.id}] ${n.content}${n.ready_reason ? ` (${n.ready_reason})` : ""}`);
      sections.push(`<ready-smart-notes>\n${lines.join("\n")}\n</ready-smart-notes>`);
    }
  }

  const docParts: string[] = [];
  for (const name of ["ARCHITECTURE.md", "STRUCTURE.md"]) {
    const excerpt = readOptionalDocExcerpt(projectRoot, name);
    if (excerpt) docParts.push(`## ${name}\n${excerpt}`);
  }
  if (docParts.length > 0) {
    sections.push(`<project-docs>\n${docParts.join("\n\n")}\n</project-docs>`);
  }

  return {
    projectIdentity,
    text: sections.length > 0 ? sections.join("\n\n") : "No Magic Context entries found for this project.",
    memoryCount,
    readyNoteCount,
    userProfileCount,
  };
}

export function getMagicContextStatus(
  db: Database | null,
  dbPath: string,
  projectIdentity: string
): StatusResult {
  const countWhere = (table: string, sql: string, params: readonly (string | number)[]): number => {
    if (!db || !tableExists(db, table)) return 0;
    const row = db.query<{ cnt: number }, (string | number)[]>(sql).get(...params);
    return row?.cnt ?? 0;
  };

  let lastDreamFinishedAt: number | null = null;
  if (db && tableExists(db, "dream_runs")) {
    const row = db
      .query<{ finished_at: number }, [string]>(
        "SELECT finished_at FROM dream_runs WHERE project_path = ? ORDER BY finished_at DESC LIMIT 1"
      )
      .get(projectIdentity);
    lastDreamFinishedAt = row?.finished_at ?? null;
  }

  return {
    projectIdentity,
    dbPath,
    dbExists: fs.existsSync(dbPath),
    activeMemories: countWhere("memories", "SELECT COUNT(*) as cnt FROM memories WHERE project_path = ? AND status = 'active'", [projectIdentity]),
    pendingSmartNotes: countWhere("notes", "SELECT COUNT(*) as cnt FROM notes WHERE project_path = ? AND type = 'smart' AND status = 'pending'", [projectIdentity]),
    readySmartNotes: countWhere("notes", "SELECT COUNT(*) as cnt FROM notes WHERE project_path = ? AND type = 'smart' AND status = 'ready'", [projectIdentity]),
    activeSessionNotes: countWhere("notes", "SELECT COUNT(*) as cnt FROM notes WHERE project_path = ? AND type = 'session' AND status = 'active'", [projectIdentity]),
    activePrimers: countWhere("primers", "SELECT COUNT(*) as cnt FROM primers WHERE project_path = ? AND status = 'active'", [projectIdentity]),
    userProfileEntries: countWhere("user_memories", "SELECT COUNT(*) as cnt FROM user_memories WHERE status = 'active'", []),
    indexedMessages:
      db && tableExists(db, "message_history_fts") && tableExists(db, "session_projects")
        ? countWhere(
            "message_history_fts",
            "SELECT COUNT(*) as cnt FROM message_history_fts m JOIN session_projects sp ON sp.session_id = m.session_id WHERE sp.project_path = ?",
            [projectIdentity]
          )
        : 0,
    lastDreamFinishedAt,
  };
}
