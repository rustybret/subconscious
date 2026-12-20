import type { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  SEARCH_SOURCES,
  type ExpandInput,
  type ExpandResult,
  type SearchHit,
  type SearchInput,
  type SearchResult,
  type SearchSource,
} from "./mc-types.js";

const SAFE_SPILL_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

export function tableExists(db: Database, tableName: string): boolean {
  const row = db
    .query<{ name: string }, [string]>(
      "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?"
    )
    .get(tableName);
  return row !== null;
}

function parseDateBound(raw: string | undefined, endOfDay: boolean): number | null {
  if (!raw) return null;
  const suffix = endOfDay ? "T23:59:59.999Z" : "T00:00:00.000Z";
  const parsed = Date.parse(raw.includes("T") ? raw : `${raw}${suffix}`);
  return Number.isFinite(parsed) ? parsed : null;
}

function withinDateBounds(ts: number | null, fromMs: number | null, toMs: number | null): boolean {
  if (fromMs === null && toMs === null) return true;
  if (ts === null) return false;
  if (fromMs !== null && ts < fromMs) return false;
  if (toMs !== null && ts > toMs) return false;
  return true;
}

export function searchMagicContext(
  db: Database,
  projectIdentity: string,
  input: SearchInput
): SearchResult {
  const query = input.query.trim();
  if (!query) return { results: [] };

  const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 10)));
  const sources: readonly SearchSource[] =
    input.sources && input.sources.length > 0 ? input.sources : SEARCH_SOURCES;
  const likePattern = `%${query}%`;
  const fromMs = parseDateBound(input.from, false);
  const toMs = parseDateBound(input.to, true);
  const hits: SearchHit[] = [];

  if (sources.includes("memory") && tableExists(db, "memories")) {
    const rows = db
      .query<{ id: number; category: string; content: string; updated_at: number }, [string, string, number]>(
        "SELECT id, category, content, updated_at FROM memories WHERE project_path = ? AND status = 'active' AND content LIKE ? ORDER BY updated_at DESC LIMIT ?"
      )
      .all(projectIdentity, likePattern, limit);
    for (const r of rows) {
      if (withinDateBounds(r.updated_at, fromMs, toMs)) {
        hits.push({ source: "memory", id: String(r.id), title: r.category, snippet: r.content, timestampMs: r.updated_at });
      }
    }
  }

  if (sources.includes("note") && tableExists(db, "notes")) {
    const rows = db
      .query<{ id: number; type: string; status: string; content: string; updated_at: number }, [string, string, number]>(
        "SELECT id, type, status, content, updated_at FROM notes WHERE project_path = ? AND status != 'dismissed' AND content LIKE ? ORDER BY updated_at DESC LIMIT ?"
      )
      .all(projectIdentity, likePattern, limit);
    for (const r of rows) {
      if (withinDateBounds(r.updated_at, fromMs, toMs)) {
        hits.push({ source: "note", id: String(r.id), title: `${r.type}:${r.status}`, snippet: r.content, timestampMs: r.updated_at });
      }
    }
  }

  if (sources.includes("primer") && tableExists(db, "primers")) {
    const rows = db
      .query<{ id: number; question: string; answer: string; updated_at: number }, [string, string, string, number]>(
        "SELECT id, question, answer, updated_at FROM primers WHERE project_path = ? AND status = 'active' AND (question LIKE ? OR answer LIKE ?) ORDER BY updated_at DESC LIMIT ?"
      )
      .all(projectIdentity, likePattern, likePattern, limit);
    for (const r of rows) {
      if (withinDateBounds(r.updated_at, fromMs, toMs)) {
        hits.push({ source: "primer", id: String(r.id), title: r.question, snippet: r.answer || r.question, timestampMs: r.updated_at });
      }
    }
  }

  if (sources.includes("git_commit") && tableExists(db, "git_commits")) {
    const rows = db
      .query<
        { readonly sha: string; readonly short_sha: string; readonly message: string; readonly committed_at: number | null },
        [string, string, number]
      >(
        "SELECT sha, short_sha, message, committed_at FROM git_commits WHERE project_path = ? AND message LIKE ? ORDER BY committed_at DESC LIMIT ?"
      )
      .all(projectIdentity, likePattern, limit);
    for (const r of rows) {
      if (withinDateBounds(r.committed_at, fromMs, toMs)) {
        hits.push({
          source: "git_commit",
          id: r.sha.slice(0, 12),
          title: r.short_sha || r.sha.slice(0, 8),
          snippet: r.message,
          timestampMs: r.committed_at,
        });
      }
    }
  }

  if (sources.includes("message") && tableExists(db, "message_history_fts")) {
    const hasSp = tableExists(db, "session_projects");
    const rows = hasSp
      ? db
          .query<{ session_id: string; message_ordinal: number; role: string; content: string }, [string, string, number]>(
            "SELECT m.session_id, m.message_ordinal, m.role, m.content FROM message_history_fts m JOIN session_projects sp ON sp.session_id = m.session_id WHERE sp.project_path = ? AND m.content LIKE ? LIMIT ?"
          )
          .all(projectIdentity, likePattern, limit)
      : db
          .query<{ session_id: string; message_ordinal: number; role: string; content: string }, [string, number]>(
            "SELECT session_id, message_ordinal, role, content FROM message_history_fts WHERE content LIKE ? LIMIT ?"
          )
          .all(likePattern, limit);
    for (const r of rows) {
      hits.push({
        source: "message",
        id: `${r.session_id}#${r.message_ordinal}`,
        title: `${r.role} (${r.session_id}#${r.message_ordinal})`,
        snippet: r.content,
        timestampMs: null,
      });
    }
  }

  return { results: hits.slice(0, limit) };
}

export function expandMagicContext(
  db: Database | null,
  spillDir: string,
  input: ExpandInput
): ExpandResult {
  if (input.spill_id !== undefined) {
    if (!SAFE_SPILL_ID_RE.test(input.spill_id)) {
      return { ok: false, error: "Invalid spill_id format." };
    }
    const target = path.join(spillDir, `${input.spill_id}.txt`);
    if (!fs.existsSync(target)) {
      return { ok: false, error: `Spill not found: ${input.spill_id}` };
    }
    return { ok: true, content: fs.readFileSync(target, "utf-8") };
  }

  if (!db || !tableExists(db, "message_history_fts")) {
    return { ok: false, error: "Message archive is unavailable in context.db." };
  }
  if (!input.session_id) {
    return { ok: false, error: "Provide spill_id or session_id with message/start..end." };
  }

  const start = input.message ?? input.start;
  const end = input.message ?? input.end ?? start;
  if (start === undefined || end === undefined) {
    return { ok: false, error: "Provide message or start/end ordinals." };
  }

  const rows = db
    .query<{ message_ordinal: number; role: string; content: string }, [string, number, number]>(
      "SELECT message_ordinal, role, content FROM message_history_fts WHERE session_id = ? AND CAST(message_ordinal AS INTEGER) BETWEEN ? AND ? ORDER BY CAST(message_ordinal AS INTEGER) ASC"
    )
    .all(input.session_id, start, end);
  if (rows.length === 0) {
    return { ok: false, error: `No archived messages found for ${input.session_id} [${start}..${end}].` };
  }
  return { ok: true, content: rows.map((r) => `[#${r.message_ordinal}] ${r.role}: ${r.content}`).join("\n") };
}
