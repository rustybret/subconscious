# Remote Vault MCP over WireGuard: Operator Runbook

Status: **Implemented, deployed, and live-verified.**

This service exposes CortexKit's credential vault (`ck-claustrum`) and Agent File Tools (`ck-aft`) over private WireGuard mesh networks to in-cluster machines (e.g. `altos-worker-01`, `altos-worker-02`, cloud pods) and local agent CLIs (`agy`). It solves cross-machine credential access without raw OAuth refresh token copying, completely preventing token-reuse collisions, while simultaneously bridging all 24 published AFT tools with automatic `preset: "head"` injection over SubC, plus `aft_set_project_root` for selecting another repository.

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

The server exposes 28 tools across two suites:

### Suite A: Vault & Credential Tools
| Tool | Signature | Purpose |
| :--- | :--- | :--- |
| **`list_providers`** | `list_providers()` | Non-secret inventory of active providers (`anthropic`, `openai`, `deepseek`, etc.). |
| **`get_provider_token`** | `get_provider_token(provider, minTtlSeconds?)` | **Direct Token Dispenser**: Returns short-lived access token and remaining lifetime in seconds. |
| **`call_api`** | `call_api(provider, endpoint, method, payload?, headers?)` | **Zero-Leak Proxy**: Executes authenticated request directly from the primary node. Client never sees the token. |

### Suite B: AFT File Tools & Terminal Suite (24 AFT Tools + Root Selector)
All AFT tools are discovered dynamically from the running `ck-aft` module and exposed as `aft_*` (`aft_read`, `aft_write`, `aft_edit`, `aft_glob`, `aft_grep`, `aft_search`, `aft_outline`, `aft_zoom`, `aft_inspect`, `aft_bash`, `aft_status`, etc.), plus the bridge tool `aft_set_project_root`.
On invocation, the server routes calls over a cached SubC Channel 0 route for the selected project root, with `preset: "head"` automatically injected to satisfy AFT 0.64+ invariants without forking AFT.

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
- Do not also keep the stdio `aft` shim entry for AFT: `ck-subc-mcp` sends no preset, so its calls fail, and in
  Gemini.app it exits during the handshake inside the app's sandbox. The `vault` entry already serves `aft_*`.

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
`aft_status`: it must report the running AFT version rather than a stale-handle error.

---

## 5. Claustrum Permissions & Enrollment

The server runs under its own enrolled consumer principal `enrolled:remote-vault-mcp` with scoped category grants:
- `llm-provider`: `read`, `list` (reaches 14 credentials)
- `web-search`: `read`, `list` (reaches 5 credentials)
- `anthropic-native`: `read`, `list` (reaches `oauth:anthropic`)
- `openai-native`: `read`, `list` (reaches `chatgpt:openai`, `chatgpt:openai:bret-personal`)
- `google-native`: `read`, `list` (reaches `oauth:google`, `oauth:google:bantam`)

Token material is minted locally by Claustrum and never exposes raw refresh tokens or master keys.
