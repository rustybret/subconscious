import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const GIT_TIMEOUT_MS = 5_000;
const HEX_SHA_RE = /^[0-9a-f]{7,64}$/;

export function normalizeMemoryContent(content: string): string {
  return content.toLowerCase().replace(/\s+/g, " ").trim();
}

export function computeNormalizedHash(content: string): string {
  return createHash("md5").update(normalizeMemoryContent(content), "utf8").digest("hex");
}

function canonicalizeDirectory(directory: string): string {
  const expanded = directory.replace(/^~(?=$|\/)/, os.homedir());
  const resolved = path.resolve(expanded);
  try {
    return fs.realpathSync(resolved);
  } catch (err) {
    if (err instanceof Error) {
      return resolved;
    }
    throw err;
  }
}

function computeDirectoryFallback(directory: string): string {
  const canonical = canonicalizeDirectory(directory);
  const hash = createHash("md5").update(canonical, "utf8").digest("hex").slice(0, 12);
  return `dir:${hash}`;
}

export function resolveProjectIdentity(directory: string): string {
  const canonical = canonicalizeDirectory(directory);
  try {
    const output = execFileSync("git", ["rev-list", "--max-parents=0", "HEAD"], {
      cwd: canonical,
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C", LANG: "C" },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    });
    const rootCommit = output
      .split("\n")
      .map((line) => line.trim().slice(0, 64))
      .filter((line) => HEX_SHA_RE.test(line))
      .sort()[0];
    if (rootCommit) {
      return `git:${rootCommit}`;
    }
    return computeDirectoryFallback(canonical);
  } catch (err) {
    if (err instanceof Error) {
      return computeDirectoryFallback(canonical);
    }
    throw err;
  }
}

export function resolveMagicContextStorageDir(
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  const explicit = env.MAGIC_CONTEXT_STORAGE_DIR?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg) {
    return path.join(path.resolve(xdg), "cortexkit", "magic-context");
  }
  return path.join(os.homedir(), ".local", "share", "cortexkit", "magic-context");
}

export function resolveMagicContextDbPath(
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  return path.join(resolveMagicContextStorageDir(env), "context.db");
}

export function resolveMagicContextSpillDir(
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  return path.join(resolveMagicContextStorageDir(env), "spills");
}
