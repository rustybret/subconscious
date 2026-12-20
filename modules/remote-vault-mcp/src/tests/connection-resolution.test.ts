import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { AftBridge } from "../aft.js";
import { VaultService } from "../claustrum.js";

function withEnv<T>(overrides: Readonly<Record<string, string | undefined>>, fn: () => T): T {
  const prev = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    prev.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of prev) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

describe("SubC connection file discovery without SUBC_CONNECTION_FILE", () => {
  it("discovers ~/.local/share/cortexkit/run/subc-connection.json for VaultService and AftBridge", () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "rvmcp-home-"));
    const runDir = path.join(tempHome, ".local", "share", "cortexkit", "run");
    const expected = path.join(runDir, "subc-connection.json");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(expected, "{}");

    try {
      withEnv(
        {
          HOME: tempHome,
          SUBC_CONNECTION_FILE: undefined,
          CLAUSTRUM_SUBC_CONNECTION: undefined,
          XDG_RUNTIME_DIR: undefined,
        },
        () => {
          const vault = new VaultService();
          const aft = new AftBridge();
          expect(vault["connectionFile"]).toBe(expected);
          expect(aft["connectionFile"]).toBe(expected);
        }
      );
    } finally {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  });
});
