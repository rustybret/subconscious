# Remote Vault MCP over WireGuard: Operator Runbook

Status: **Implemented, deployed, and live-verified.**

This service exposes CortexKit's credential vault (`ck-claustrum`), Agent File Tools (`ck-aft`), and Magic Context (`ctx_*`) over private WireGuard mesh networks to in-cluster machines (e.g. `altos-worker-01`, `altos-worker-02`, cloud pods) and local agent CLIs/apps (`agy`, Gemini.app). It solves cross-machine credential access without raw OAuth refresh token copying, bridges all 22 published AFT tools with automatic `preset: "head"` injection over SubC (plus `aft_set_project_root`), and exposes the 6 Magic Context memory/note/search/bootstrap tools backed by the shared SQLite store.

---

## 1. Architectural Summary

- **Primary Node Custody**: The primary host (`10.44.0.10` / Mac Nimbus) is the **sole custody home** and refresher for all OAuth accounts (Anthropic, OpenAI, Google).
- **Transport**: MCP Streamable HTTP (`POST /mcp`) with backwards-compatible SSE fallback (`GET /sse`), strictly bound to the WireGuard interface IP `10.44.0.10:8765`. Wildcard binds (`0.0.0.0`) are refused at startup.
- **Authentication**: High-entropy 256-bit bearer secret (`Authorization: Bearer <token>`). Unauthenticated or malformed requests receive `401 Unauthorized`.
- **WireGuard Encryption**: Layer-3 kernel encryption over `10.44.0.0/24` ensures zero plaintext exposure on local or remote networks.

```
┌────────────────────────────────────────────────────────┐
│  Primary Node (10.44.0.10)                             │
│                                                        │
│  ck-claustrum (sole custody home & OAuth refresher)    │
│         │ SubC channel 0 (local IPC)                   │
│         ▼                                              │
│  com.cortexkit.vault-mcp (PID 58452, port 8765)        │
└───────────────────────┬────────────────────────────────┘
                        │ WireGuard (10.44.0.0/24)
                        │ HTTP JSON-RPC + Bearer Auth
        ┌───────────────┴───────────────┐
        ▼                               ▼
┌────────────────────────────┐   ┌────────────────────────────┐
│ Cluster Worker 1           │   │ Cluster Worker 2           │
│ agy (.agents/mcp_config)   │   │ OpenCode (opencode.json)   │
└────────────────────────────┘   └────────────────────────────┘
```

---

## 2. Tool Surface

The combined server exposes **32 tools** across three suites (29 in `--aft-only` mode, which omits Suite A; 26 when `MAGIC_CONTEXT_MCP=0`, which omits Suite C):

### Suite A: Vault & Credential Tools (3)
| Tool | Signature | Purpose |
| :--- | :--- | :--- |
| **`list_providers`** | `list_providers()` | Non-secret inventory of active providers (`anthropic`, `openai`, `deepseek`, etc.). |
| **`get_provider_token`** | `get_provider_token(provider, minTtlSeconds?)` | **Direct Token Dispenser**: Returns short-lived access token and remaining lifetime in seconds. |
| **`call_api`** | `call_api(provider, endpoint, method, payload?, headers?)` | **Zero-Leak Proxy**: Executes authenticated request directly from the primary node. Client never sees the token. |

### Suite B: AFT File Tools & Terminal Suite (22 AFT Tools + Root Selector)
All AFT tools are discovered dynamically from the running `ck-aft` module and exposed as `aft_*` (`aft_read`, `aft_write`, `aft_edit`, `aft_glob`, `aft_grep`, `aft_search`, `aft_outline`, `aft_zoom`, `aft_inspect`, `aft_bash`, `aft_patch`, etc.), plus the bridge tool `aft_set_project_root`.
On invocation, the server routes calls over a cached SubC Channel 0 route for the selected project root, with `preset: "head"` automatically injected to satisfy AFT 0.64+ invariants without forking AFT.

Optional AFT harness guards and lifecycle hooks (configured via environment):
- `AFT_HARNESS_GUARDS=1`: Enables read-before-write enforcement, blocks shell file-reading/destructive git commands in `aft_bash`, guards `.omo/notepads` and `.omo/plans` formatting, redacts secrets, truncates oversized output, and flags slop comments.
- `AFT_AUTO_INSPECT` (`off` | `errors` | `always`; defaults to `errors` when `AFT_HARNESS_GUARDS=1`): Automatically appends scoped `aft_inspect` diagnostics after mutating edits.
- `AFT_BG_DRAIN` (default `1`): Drains completed background `aft_bash` task notices onto subsequent `aft_*` responses.
- `AFT_SHUTDOWN_KILL_BG` (default `1`): Terminates tracked background `aft_bash` tasks during clean shutdown.

### Suite C: Magic Context Tools (6)
Enabled by default in both combined and `--aft-only` modes (set `MAGIC_CONTEXT_MCP=0` to disable). Backed by the shared SQLite store at `~/.local/share/cortexkit/magic-context/context.db` (override with `MAGIC_CONTEXT_STORAGE_DIR` or `XDG_DATA_HOME`), keyed per repository by `git:<root-commit-sha>` (or `dir:<12-hex>` for non-git directories):

| Tool | Purpose |
| :--- | :--- |
| **`ctx_bootstrap`** | Loads active `<project-memory>`, `<user-profile>`, `<ready-smart-notes>`, and `<project-docs>` for a project. |
| **`ctx_memory`** | `write` (idempotent by normalized hash), `get`, `update`, `archive`, and `merge` durable project memories (`PROJECT_RULES`, `ARCHITECTURE`, `CONSTRAINTS`, `CONFIG_VALUES`, `NAMING`) with mutation logging. |
| **`ctx_search`** | Searches across `memory`, `note`, `primer`, `git_commit` (`git_commits.message`), and `message` (`message_history_fts`), with optional `sources`, `limit` (1–50), and `from`/`to` (`YYYY-MM-DD`) date bounds. |
| **`ctx_note`** | `write` (session or dreamer-evaluated smart notes with `surface_condition`), `read` (`all`/`active`/`pending`/`ready`/`dismissed` with pagination), `update`, and `dismiss`. |
| **`ctx_expand`** | Expands a spilled tool output by `spill_id` (path-traversal guarded) or archived conversation messages by `session_id` + `message` or `start..end` ordinals. |
| **`ctx_status`** | Reports resolved `projectIdentity`, `dbPath`, `dbExists`, active/pending/ready counts, indexed messages, and `lastDreamFinishedAt`. |

#### Choosing the AFT project root

The AFT bridge starts with a default root from `AFT_PROJECT_ROOT` or `/Volumes/Topper2TB/Git/subconscious`.
To work in another project, use one of these:

1. **Per MCP session**: call `aft_set_project_root` once with an absolute path, then use `aft_read`,
   `aft_inspect`, `aft_search`, `aft_callgraph`, `aft_edit`, etc. with project-relative paths.
2. **Per call**: pass the optional `projectRoot` argument on any `aft_*` tool.
3. **Service default**: set `AFT_PROJECT_ROOT` in the service environment before restarting.

Pointing the root at the target project avoids AFT's outside-access gate for paths under that root. If
`AFT_ALLOWED_ROOTS` is set (comma-separated absolute paths), requested roots must fall inside one of those
directories. The bridge caches one SubC route per distinct root.

```json
{"name":"aft_set_project_root","arguments":{"projectRoot":"/Volumes/Topper2TB/Git/uc-studio"}}
```

After that, `aft_read` with `{"path":"README.md","limit":5}` reads
`/Volumes/Topper2TB/Git/uc-studio/README.md`.

---

## 3. Worker Configuration

### For `agy` (Antigravity / Gemini CLI)
On any in-cluster worker machine, add to `~/.gemini/config/mcp_config.json` or workspace `.agents/mcp_config.json`:

```json
{
  "mcpServers": {
    "vault": {
      "type": "http",
      "url": "http://10.44.0.10:8765/mcp",
      "headers": {
        "Authorization": "Bearer <VAULT_MCP_BEARER_TOKEN>"
      }
    }
  }
}
```

Or configure via CLI:
```bash
agy mcp add --header "Authorization: Bearer <VAULT_MCP_BEARER_TOKEN>" --type http vault http://10.44.0.10:8765/mcp
```

### For OpenCode
In worker `~/.config/opencode/opencode.json`:
```json
{
  "mcp": {
    "vault": {
      "type": "remote",
      "url": "http://10.44.0.10:8765/mcp",
      "headers": {
        "Authorization": "Bearer <VAULT_MCP_BEARER_TOKEN>"
      }
    }
  }
}
```

### For Gemini.app on the primary Mac (loopback forwarder)
Gemini.app reads `~/.gemini/config/mcp_config.json` (the same file `agy` uses) and skips any HTTP entry whose
URL is not loopback (`McpServerRegistry: Skipping mcp_config.json entry with invalid HTTP URL`). The service
listens on the WireGuard address, so a launchd agent, `com.cortexkit.vault-mcp-loopback`, relays raw bytes from
`127.0.0.1:18765` to `10.44.0.10:8765`. It does no TLS, header rewriting or token handling: the caller still
sends its own `Authorization` header and the service still enforces it.

```json
{ "mcpServers": { "vault": { "serverUrl": "http://127.0.0.1:18765/mcp",
                              "headers": { "Authorization": "Bearer <VAULT_MCP_BEARER_TOKEN>" } } } }
```

- Source: `modules/remote-vault-mcp/loopback/` (`loopback-forward.py`, `com.cortexkit.vault-mcp-loopback.plist`).
  The running copy is `~/.local/share/cortexkit/bin/vault-mcp-loopback-forward.py` (internal disk, so boot does
  not depend on Topper2TB being mounted); the plist is in `~/Library/LaunchAgents/`. Log:
  `~/.local/share/cortexkit/run/logs/vault-mcp-loopback.log`.
- Rotating the token means updating this file's `Authorization` header too. It holds a credential, so keep it
  mode 600. A stale header was found on 2026-12-03 (two rotations behind), which returns 401.
- On loopback-capable hosts, do not also keep the stdio `aft` shim entry for AFT: `ck-subc-mcp` sends no
  preset, so its calls fail, and in Gemini.app it exits during the handshake inside the app's sandbox. The
  `vault` entry already serves `aft_*`.

### Compiled stdio binary (`cortexkit-stdio-internal`)

For Gemini.app and other macOS hosts that restrict execution of shell wrappers on external volumes, compile `src/stdio.ts` into a self-contained arm64 binary on the internal disk:

```bash
cd /Volumes/Topper2TB/Git/subconscious/modules/remote-vault-mcp
bun build --compile src/stdio.ts --outfile ~/.local/bin/cortexkit-stdio-internal.new
mv -f ~/.local/bin/cortexkit-stdio-internal.new ~/.local/bin/cortexkit-stdio-internal
```

Expected runtime behavior of `cortexkit-stdio-internal` (with no arguments):
- **Transport**: Defaults to `SUBC_TRANSPORT=local` (Unix domain socket via `~/.local/share/cortexkit/run/subc-connection.json`); set `SUBC_TRANSPORT=tcp` to force TCP.
- **Tool surface**: Exposes all 32 tools (3 Vault + 23 AFT + 6 Magic Context) over JSON-RPC stdio; diagnostic logs go strictly to `stderr`.
- **Degraded startup**: If `AFT_PROJECT_ROOT` is unreadable, logs `AFT bridge initialization skipped` on `stderr` and serves Vault + Magic Context tools (unless `--aft-only` is passed, which fails fast).
- **Shutdown**: Exits cleanly on `stdin` EOF, `SIGINT` (130), or `SIGTERM` (143), closing the MCP server, Vault service, Magic Context SQLite handle, and AFT bridge (killing tracked background bash tasks if `AFT_SHUTDOWN_KILL_BG=1`).

### For stdio-only MCP hosts (vault stdio entrypoint)

Use this for a host that can only spawn local stdio MCP servers, for example Gemini.app if its HTTP
connectors run in Google's cloud and cannot reach this machine's loopback service. `src/stdio.ts` serves
the same vault and AFT tools over stdio without HTTP or the bearer token. The stdio handshake and tool
discovery are verified over the MCP SDK on this host; launching this entry inside Gemini.app is not yet
verified.

```json
{
  "mcpServers": {
    "vault-stdio": {
      "command": "/Users/brethoffman/.bun/bin/bun",
      "args": [
        "run",
        "/Volumes/Topper2TB/Git/subconscious/modules/remote-vault-mcp/src/stdio.ts"
      ],
      "env": {
        "SUBC_CONNECTION_FILE": "/Users/brethoffman/.local/share/cortexkit/run/subc-connection.json",
        "AFT_PROJECT_ROOT": "/Volumes/Topper2TB/Git/subconscious"
      }
    }
  }
}
```

- Run it on a host with access to Claustrum and the SubC daemon (the primary Mac in this setup). It uses the
  same enrollment token file and SubC connection as the HTTP service, but no `VAULT_MCP_BEARER_TOKEN`.
- The enrollment token file defaults to `~/.config/cortexkit/remote-vault-mcp-enrollment.json`. Set
  `VAULT_ENROLLMENT_TOKEN_FILE` in the server environment for a non-default install.
- Local spawning is not a data boundary. The host can read whatever vault scopes this enrollment has,
  including raw provider tokens through `get_provider_token`. Run it only on a trusted host; prefer
  `call_api` when the host does not need the credential itself.
- `vault` and `vault-stdio` are alternative mounts of the same tool surface. Mount one per host unless the
  host's routing skill selects the mounted entry. Both entries were independently verified to serve
  `list_providers`; the routing-skill selection is owned by antigravity-config (message 38b9e016) and
  remains pending.
- `AFT_PROJECT_ROOT` sets the initial AFT root. The agent can still change it per session with
  `aft_set_project_root`, or per call with `projectRoot`. A `--project-root <path>` argument also works:
  `bun run src/stdio.ts --project-root /Volumes/Topper2TB/Git/uc-studio`.
- If the host can run only one local MCP server, use `vault-stdio` instead of the `aft` shim: it exposes the
  vault provider tools plus the canonical `aft_*` surface. Keep `aft` only for `broca_*` / `entorhinal_*`
  when those providers are enabled.
- Restart the host after editing its MCP config. Verify by calling `list_providers` and `aft_set_project_root`; for AFT, call `aft_set_project_root` and then `aft_read` on a known file.
- Failure path: a wrong `SUBC_CONNECTION_FILE` or missing enrollment token exits nonzero with a message on
  stderr. An unreadable `AFT_PROJECT_ROOT` logs `AFT bridge initialization skipped` on stderr and serves
  vault tools only; fix the root and restart. Protocol traffic stays on stdout.

### AFT-only mode (no vault access)

If the host sandbox denies the vault enrollment file, or the connector only needs code tools, add
`--aft-only` to the stdio command. The server then does not construct or initialize `VaultService`, so it
never reads the enrollment token or Claustrum state; it exposes only the AFT tools plus
`aft_set_project_root`.

```json
{
  "mcpServers": {
    "cortexkit-aft": {
      "command": "/Users/brethoffman/.local/bin/cortexkit-stdio",
      "args": ["--aft-only"],
      "env": {
        "SUBC_CONNECTION_FILE": "/Users/brethoffman/.local/share/cortexkit/run/subc-connection.json",
        "SUBC_TRANSPORT": "local",
        "AFT_PROJECT_ROOT": "/Volumes/Topper2TB/Git/subconscious"
      }
    }
  }
}
```

- It still needs read access to the SubC connection file, the local SubC route, and the selected project
  root. It needs no network access and no provider credentials.
- Keep the app's per-connector full-file-access toggle off unless the sandbox cannot reach the project
  root or the SubC connection file. Do not grant it for vault credentials in this mode.
- `--aft-only` is mutually exclusive with vault tools: `list_providers`, `get_provider_token`, and
  `call_api` are not registered. Use a separate, vault-enabled connector if those are required.
- Under a file-only sandbox, set `SUBC_TRANSPORT=local`. subc-client then uses the daemon's Unix socket
  (`~/.local/share/cortexkit/run/subc.sock`, named by `local_endpoint` in the connection file) instead of
  the TCP endpoint (8757 in the Gemini sandbox log). Local mode never falls back to TCP. The socket and
  connection file live in the same run directory, so file access to that directory is enough.

---

## 4. Primary Node Configuration & Management

- **Environment File**: `~/.config/cortexkit/vault-mcp.env` (file mode `0600`):
  ```bash
  VAULT_MCP_BIND_HOST=10.44.0.10
  VAULT_MCP_BIND_PORT=8765
  VAULT_MCP_BEARER_TOKEN=<64-hex-bearer-token>
  VAULT_ENROLLMENT_TOKEN_FILE=/Users/brethoffman/.config/cortexkit/remote-vault-mcp-enrollment.json
  SUBC_CONNECTION_FILE=/Users/brethoffman/.local/share/cortexkit/run/subc-connection.json
  ```
- **LaunchAgent Plist**: `~/Library/LaunchAgents/com.cortexkit.vault-mcp.plist`
- **Logs**:
  - `tail -f ~/.local/state/vault-mcp.log`
  - `tail -f ~/.local/state/vault-mcp.err`
- **Service Control**:
  ```bash
  # Restart service
  launchctl kickstart -k gui/501/com.cortexkit.vault-mcp
  
  # Status
  launchctl list | grep vault-mcp
  ```

**Restart after any supervised module upgrade.** The AFT bridge opens and caches one SubC route per project
root (starting with the default root). When a module such as `aft` is drain-restarted by `ck upgrade`, those
handles go stale and tool calls fail with `StaleRouteHandleError: route handle (1, 1) is not live on the
current connection`. Restart this service after the module upgrade completes so it re-opens routes against
the current connection. The same applies to any daemon restart. A quick check is a `tools/call` of
`aft_set_project_root`: it must report the running AFT version rather than a stale-handle error.

---

## 5. Claustrum Permissions & Enrollment

The server runs under its own enrolled consumer principal `enrolled:remote-vault-mcp` with scoped category grants:
- `llm-provider`: `read`, `list` (reaches 14 credentials)
- `web-search`: `read`, `list` (reaches 5 credentials)
- `anthropic-native`: `read`, `list` (reaches `oauth:anthropic`)
- `openai-native`: `read`, `list` (reaches `chatgpt:openai`, `chatgpt:openai:bret-personal`)
- `google-native`: `read`, `list` (reaches `oauth:google`, `oauth:google:bantam`)

Token material is minted locally by Claustrum and never exposes raw refresh tokens or master keys.
