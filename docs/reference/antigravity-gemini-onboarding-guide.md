# Antigravity + Gemini Desktop + CortexKit Onboarding Guide

This guide walks through setting up a new workstation to match our **CortexKit (`ck` / `subc`) + Claustrum Vault + AFT + Magic Context + Antigravity + Gemini Desktop App** stack. It extends [`fresh-install-quickstart.md`](fresh-install-quickstart.md) with the compiled SubC connector (`cortexkit-stdio-internal`), `antigravity-config`, `antigravity-sync`, `skill-loom`, and Gemini Desktop App configuration.

## 0. Prerequisites & Private Repositories

### Required Software

- **OS**: macOS Apple Silicon (`darwin-arm64`) is the primary tested setup for Gemini Desktop App + Antigravity. Linux (`linux-x64`/`linux-arm64`) and Windows (`windows-x64`/`windows-arm64`) are supported for `ck` / `subc` / Antigravity CLI (note: Intel Macs are not supported by `ck setup`).
- **[Bun](https://bun.sh/)** (`>= 1.4.2`): required to build `cortexkit-stdio-internal`, `skill-loom`, and run Magic Context / validation scripts.
- **Git**, **Antigravity CLI (`agy`)**, and **Gemini Desktop App** (macOS).

### Clone the Repositories

After accepting the GitHub collaborator invitations, clone the repositories into a local workspace directory (for example, `~/Git`):

```sh
mkdir -p ~/Git
git clone --recurse-submodules https://github.com/rustybret/subconscious.git ~/Git/subconscious
git clone https://github.com/rustybret/antigravity-config.git ~/Git/antigravity-config
git clone https://github.com/rustybret/antigravity-sync.git ~/Git/antigravity-sync
git clone https://github.com/rustybret/gemini-toolkit.git ~/Git/gemini-toolkit
git clone https://github.com/rustybret/skill-loom.git ~/Git/skill-loom
```

> **How `subconscious` works**: `subconscious` is the orchestrator/overseer repo for our CortexKit fleet (just like `antigravity-config` is for Antigravity). You do **not** build `ck` or `ck-subc` from it—those come from CortexKit's official installer. Cloning with `--recurse-submodules` (or running `git submodule update --init --recursive` afterward) pulls the upstream `cortexkit/*` module submodules (`broca`, `fusiform`, `entorhinal`, `astrocyte`, `claustrum`, `insula`) so you can build any unpublished modules from source alongside our own `remote-vault-mcp` and `uc-discussions` modules.
>
> **Note on `antigravity-config`**: `rustybret/antigravity-config` is a live personal configuration repo containing machine-specific paths (`/Users/brethoffman`, `/Volumes/Topper2TB/Git`) and personal settings. Treat it as a reference template to copy or fork into your own private profile—do not link it unmodified or push personal changes back to it.

---

## 1. Install CortexKit Core (`ck` CLI & `ck-subc` Supervisor)

### macOS or Linux

```sh
curl -fsSL https://cortexkit.io/install | bash
ck --version
```

### Windows (PowerShell)

```powershell
irm https://cortexkit.io/install/win | iex
ck --version
```

Make sure `~/.local/bin` is on your `PATH` (open a new shell after install on Windows).

### Plan and Run `ck setup`

Bare `ck setup` installs core **plus every available upstream component**. For a controlled workstation install, inspect the plan first and select components explicitly with `--with` and `--first-computer` (or `--add-computer` when joining an existing multi-computer setup):

```sh
# Preview the complete installation plan without modifying anything
ck setup --dry-run

# Install core + selected official modules on a first workstation
ck setup --with claustrum,aft,insula,synapse --first-computer

# Or install individual components later (dependencies are pulled automatically)
ck setup claustrum
ck setup aft
```

- **Migrating an existing standalone `aft` or `mc` install**: run `ck setup --convert` to preview, then `ck setup --convert --confirm` to apply.
- **Non-interactive / custom key path**: pass `--yes` (`-y`) to skip prompts, or `--key-path <file>` when bootstrapping Claustrum with a key file on headless Linux.

### macOS Note: Keep the Stock LaunchAgent Plist

Leave `~/Library/LaunchAgents/cortexkit.subc.plist` unmodified so `ck setup` and `ck upgrade` can manage it cleanly:

- Current `ck` (`0.24.99+`) and `ck-subc` auto-discover the active daemon connection file without needing manual `XDG_RUNTIME_DIR` edits to the plist.
- **Do not** add `XDG_RUNTIME_DIR` to the plist or manually create a stale `~/.local/share/cortexkit/run/subc-connection.json`—editing the plist causes `ck setup` to treat it as user-edited.

Verify the core supervisor:

```sh
ck --version
ck module list
ck health
```

---

## 2. Set Up the Claustrum Credential Vault (`ck-claustrum`)

Claustrum (`ck-claustrum` + `ck-auth`) holds OAuth sessions and API keys locally so MCP connectors can execute zero-leak authenticated calls without exposing raw refresh tokens. Claustrum 0.3.x+ requires `subc-core >= 0.20.154` (`ck >= 0.20.155`); run `ck upgrade` first if your core is older.

```sh
ck setup claustrum
ck-auth --version
```

### Bootstrap the Master Key (Offline-Only)

`ck auth bootstrap` exits with code `3` if `ck-claustrum` is running and holding the single-writer lease. Stop `ck-subc` first, bootstrap, then restart:

```sh
# macOS: stop ck-subc
launchctl bootout "gui/$(id -u)/cortexkit.subc"

# Bootstrap using native OS key store (macOS Login Keychain / Linux Secret Service / Windows Credential Manager)
ck auth bootstrap --data-dir ~/.local/share/cortexkit/claustrum

# macOS: restart ck-subc
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/cortexkit.subc
```

*(On headless Linux without an unlocked Secret Service, create `mkdir -p -m 700 ~/.config/cortexkit`, pass `--key-path ~/.config/cortexkit/claustrum.key`, and set `CK_MASTER_KEY_PATH` in the `claustrum` entry of `~/.config/cortexkit/subc.jsonc`. Never place the key file inside `~/.local/share/cortexkit/claustrum`.)*

### Sign In & Store Credentials

```sh
# Interactive OAuth / device-flow / validated API key login
ck auth login

# Static API keys, DSNs, or session cookies (hidden prompt — never pass raw secrets as CLI flags)
ck auth put
```

### Enroll the SubC MCP Connector Principal

To allow the SubC connector (`cortexkit-stdio-internal`) to use Vault tools (`list_providers`, `call_api`, `get_provider_token`), enroll a dedicated consumer principal (e.g., `enrolled:remote-vault-mcp`) and grant `read` and `list` only on the provider categories you want exposed (such as `llm-provider`, `web-search`, `anthropic-native`, `openai-native`, `google-native`):

```sh
# Example grants (adjust principal name & categories to match your enrollment)
ck auth grant --principal enrolled:remote-vault-mcp \
  --selector-kind category --selector llm-provider --operation read
ck auth grant --principal enrolled:remote-vault-mcp \
  --selector-kind category --selector llm-provider --operation list
```

Save the resulting 64-hex-character enrollment token to `~/.config/cortexkit/remote-vault-mcp-enrollment.json` with mode `0600`:

```sh
mkdir -p ~/.config/cortexkit
cat <<'EOF' > ~/.config/cortexkit/remote-vault-mcp-enrollment.json
{
  "token": "<64-hex-character-enrollment-token>"
}
EOF
chmod 600 ~/.config/cortexkit/remote-vault-mcp-enrollment.json
```

Verify the vault:

```sh
ck auth status
ck auth usable         # expect stranded: 0
ck auth verify-audit   # expect audit chain verified: intact
```

---

## 3. Configure CortexKit Modules & Host Plugins (`aft`, Magic Context, OpenCode)

### AFT (`ck-aft`)

If not already installed via `--with`, install the setup-managed AFT module:

```sh
ck setup aft
ck module status aft --json
```

Server-side AFT behavior is configured in `~/.config/cortexkit/aft.jsonc`.

### Magic Context (`mc`)

> **Important**: Do **not** run `ck setup mc`. The supervised `ck-mc` daemon is retired in this fleet.

Magic Context runs in TypeScript mode (`transform_mode: "ts"`) against a shared SQLite database at `~/.local/share/cortexkit/magic-context/context.db`, pooling project memories, notes, primers, and transcript search across OpenCode, Pi, Antigravity, and Gemini:

- **In Gemini Desktop App**: Built directly into `cortexkit-stdio-internal` (`ctx_bootstrap`, `ctx_search`, `ctx_memory`, `ctx_note`, `ctx_expand`, `ctx_status`), with automatic `aft_*` piggybacking enabled by default (`MAGIC_CONTEXT_AFT_INJECT=1`).
- **In Antigravity**: Provided by the native `config/plugins/magic-context/` plugin from `antigravity-config`.

### Host Plugins for OpenCode (1 or 2), Pi, and OMP

`ck setup` and `ck upgrade` manage the Rust daemon binaries (`ck-aft`, `ck-claustrum`, etc.)—they do **not** install or update the npm host plugins in `opencode.json` or `tui.json`. Configure each plugin separately (quit OpenCode/Pi first; requires Bun `>= 1.4.0`):

```sh
# 1. Claustrum vault auth plugin (OpenCode 1/2 or Pi)
npx @cortexkit/opencode-claustrum-auth setup
# In another terminal, approve the pending enrollment and grant llm-provider read:
ck auth enroll approve --request-id <id> --name claustrum-auth-opencode
ck auth grant --principal enrolled:claustrum-auth-opencode \
  --selector-kind category --selector llm-provider --operation read

# 2. AFT host plugin (use --harness opencode, --harness pi, or --harness omp)
npx @cortexkit/aft@latest setup --harness opencode
npx @cortexkit/aft@latest doctor

# 3. Magic Context host plugin (runs in transform_mode: "ts", no ck-mc daemon)
npx @cortexkit/magic-context@latest setup --harness opencode
npx @cortexkit/magic-context@latest doctor
```

> **Note**: When `ck upgrade` updates `ck-aft`, it does **not** rewrite `@cortexkit/aft-opencode` version pins in `opencode.json` or `tui.json`. Re-run the `npx ... setup` commands (or bump the pins) after upgrades and run `fleet/orw-probe.sh` to check for drift.

### Optional Official & Source-Built Modules

```sh
# Quota tracking (grant insula llm-provider read access first)
ck setup insula
ck auth grant --principal reserved:insula \
  --selector-kind category --selector llm-provider --operation read
ck quota

# Local LLM routing backend
ck setup synapse
```

For unpublished modules built from `subconscious/submodules/` (`broca`, `fusiform`, `entorhinal`, `astrocyte`) and UltraCreative's `ck-uc-discussions`, see [`fresh-install-quickstart.md`](fresh-install-quickstart.md).

---

## 4. Build the SubC Connector (`cortexkit-stdio-internal`)

Instead of using the stock `ck-subc-mcp` shim—which omits the `preset` field required by AFT 0.64+ on scoped SubC routes and fails inside Gemini.app's sandbox—we compile `subconscious/modules/remote-vault-mcp/src/stdio.ts` into a standalone binary on the internal disk.

This single stdio server exposes **32 tools** over local Unix-socket SubC (`SUBC_TRANSPORT=local`):
- **23 AFT tools** (`aft_read`, `aft_write`, `aft_edit`, `aft_search`, `aft_grep`, `aft_glob`, `aft_outline`, `aft_zoom`, `aft_callgraph`, `aft_inspect`, `aft_bash`, `aft_conflicts`, etc. + `aft_set_project_root`) with automatic `preset: "head"` injection.
- **6 Magic Context tools** (`ctx_bootstrap`, `ctx_search`, `ctx_memory`, `ctx_note`, `ctx_expand`, `ctx_status`) + automatic bootstrap/smart-note/spill piggybacking on `aft_*` calls.
- **3 Claustrum Vault tools** (`list_providers`, `call_api`, `get_provider_token`), omitted if launched with `--aft-only`.
- **Fleet router & lifecycle features**: `ck_fleet_status`, `ck_call_tool`, optional OMO harness guards (`AFT_HARNESS_GUARDS=1`), reactive `aft_inspect` (`AFT_AUTO_INSPECT=errors|always`), background bash draining (`AFT_BG_DRAIN=1`), and clean shutdown cleanup (`AFT_SHUTDOWN_KILL_BG=1`).

### Compile & Install to `~/.local/bin/cortexkit-stdio-internal`

```sh
cd ~/Git/subconscious/modules/remote-vault-mcp
bun install
mkdir -p ~/.local/bin
bun build --compile src/stdio.ts --outfile ~/.local/bin/cortexkit-stdio-internal.new
mv -f ~/.local/bin/cortexkit-stdio-internal.new ~/.local/bin/cortexkit-stdio-internal
```

> **macOS Cautions**:
> 1. Always install the compiled binary on the **internal disk** (`~/.local/bin/`), not an external volume, to avoid macOS Seatbelt execution denials in Gemini.app.
> 2. When rebuilding later, always stage to `.new` and replace with atomic `mv -f` (never `cp` over an existing binary in place) so macOS hardened-runtime code-signing inodes are not invalidated (`SIGKILL` / exit 137).

### Optional Launcher Wrapper & Environment Variables

`cortexkit-stdio-internal` auto-discovers the active SubC connection file and defaults to `SUBC_TRANSPORT=local` with zero env vars. If you want to customize defaults (for example, restrict allowed project roots or run `--aft-only` without Claustrum), wrap it in `~/.local/bin/cortexkit-stdio` (`chmod +x`):

```sh
#!/bin/sh
export SUBC_TRANSPORT="local"
export AFT_PROJECT_ROOT="${AFT_PROJECT_ROOT:-$HOME/Git}"
export AFT_ALLOWED_ROOTS="${AFT_ALLOWED_ROOTS:-$HOME/Git}"
# Optional: enable OMO harness guards and automatic post-edit diagnostics
# export AFT_HARNESS_GUARDS=1
# export AFT_AUTO_INSPECT=errors
exec "$HOME/.local/bin/cortexkit-stdio-internal" "$@"
```

| Variable | Purpose |
| --- | --- |
| `SUBC_CONNECTION_FILE` | Optional override for the SubC connection JSON path (leave unset on stock macOS to auto-discover). |
| `SUBC_TRANSPORT` | `local` forces Unix domain socket (`subc.sock`, recommended for sandboxed hosts); `tcp` forces TCP. |
| `AFT_PROJECT_ROOT` | Fallback workspace root when no per-call `projectRoot` is supplied. |
| `AFT_ALLOWED_ROOTS` | Comma-separated absolute directory prefixes; roots outside these are rejected. |
| `VAULT_ENROLLMENT_TOKEN_FILE` | Override Claustrum enrollment JSON path (default: `~/.config/cortexkit/remote-vault-mcp-enrollment.json`). |
| `AFT_HARNESS_GUARDS` | Set to `1` to enforce read-before-write, shell safety guards, secret redaction, and slop warnings. |
| `AFT_AUTO_INSPECT` | `off` \| `errors` \| `always` (defaults to `errors` when `AFT_HARNESS_GUARDS=1`). |
| `MAGIC_CONTEXT_MCP` | `1` (default) exposes `ctx_*` tools; set `0` to disable. |

---

## 5. Configure Antigravity (`antigravity-config` & `antigravity-sync`)

Antigravity reads three paths under `~/.gemini/`:
- `~/.gemini/config` → global `config.json`, `mcp_config.json`, `hooks.json`, `plugins/`, `skills/`, `rules/`
- `~/.gemini/antigravity-cli/settings.json` → `agy` CLI preferences
- `~/.gemini/skills` → shared skills directory (`config/skills`)

### Recommended Setup: Your Own Profile + `antigravity-sync`

1. **Create your own rendered config tree** outside `~/.gemini` (e.g., `~/antigravity-profile/`) by copying the portable pieces from `~/Git/antigravity-config`:
   - `config/hooks.json` and `config/hooks/agy-guard.sh` (update any hardcoded paths or loopback port checks)
   - `config/plugins/omo-harness/` (fail-closed `PreToolUse` guards, `PostToolUse` redaction/truncation, `AGENTS.md` / `.omo/boulder.json` injection)
   - `config/plugins/magic-context/` (native Magic Context lifecycle plugin)
   - `config/skills/` and `config/rules/` (keep only the skills/rules you want)
   - `cli/settings.json` (replace `trustedWorkspaces` paths with your own directories)
2. **Create `config/mcp_config.json`** (keep this file **out of Git** and `chmod 600` if it contains any bearer tokens):
   ```json
   {
     "mcpServers": {
       "cortexkit": {
         "command": "/Users/<your-username>/.local/bin/cortexkit-stdio-internal"
       }
     }
   }
   ```
   *(If you do not want Vault tools in Antigravity, add `"args": ["--aft-only"]`. Do **not** register both `cortexkit` and `cortexkit-aft` or stock `ck-subc-mcp` simultaneously, or `aft_*` tool schemas will collide.)*
3. **Link cleanly with `antigravity-sync`**:
   Quit Antigravity / `agy` first, then check and link:
   ```sh
   bash ~/Git/antigravity-sync/sync.sh status "$HOME/antigravity-profile"
   bash ~/Git/antigravity-sync/sync.sh link "$HOME/antigravity-profile"
   ```
   `antigravity-sync` verifies all three destinations before creating missing symlinks and refuses conflicts or overlapping roots without clobbering existing files. You can also test it safely in a disposable home first with `bash ~/Git/antigravity-sync/test.sh` (or `pwsh -NoProfile -File ~/Git/antigravity-sync/test-windows.ps1` on Windows).

### Alternative Setup: Own Fork of `antigravity-config`

If you fork `antigravity-config` into your own private repo and replace all `/Users/brethoffman` and `/Volumes/Topper2TB/Git` paths:
- Run `./install.sh` (backs up existing `~/.gemini` targets to `~/.gemini/backups/` and links `config`, `cli/settings.json`, `skills`, `~/.local/bin/ucagy`, and `~/.local/bin/cortexkit-stdio`).
- Use `./sync.sh status` for daily health checks, `./sync.sh adopt` if an editor's atomic write replaces a symlink with a regular file, `./sync.sh pull` to sync across machines, and `./sync.sh push "<msg>"` to commit and push.

### Optional: Build `skill-loom` for Skill Bundles

If you want to compile, validate, or convert multi-harness skill bundles (`SKILL.md` for Antigravity, Gemini Desktop, OpenCode, and Claude Code):

```sh
cd ~/Git/skill-loom
bun install
bun run build
./dist/cli.js --help
```

---

## 6. Configure Gemini Desktop App (macOS)

### 6a. Add the Custom `@aft` Connector

Open Gemini Desktop App → **Settings → Connectors / Custom Connectors** and add one entry:

| Field | Value |
| --- | --- |
| **Name** | `aft` (invoked in chat as `@aft`) |
| **Description** | `Use for project file search, reading, editing, code analysis, builds, tests, terminal work, and authorized provider API requests through CortexKit.` |
| **Command** | `/Users/<your-username>/.local/bin/cortexkit-stdio-internal` *(expand `~` yourself; no arguments)* |
| **Full File Access** | **On** *(required so Gemini.app's macOS Seatbelt sandbox can read your project directories, the SubC connection file/socket, and `~/.config/cortexkit/remote-vault-mcp-enrollment.json`)* |

> **Important Gemini.app Gotchas**:
> - **Start a fresh chat session** after adding or updating a custom connector—changes do not hot-bind into open conversations.
> - Changing a connector on macOS requires **deleting and re-adding** the entry.
> - Do not paste credentials into the command field or edit the app's internal database.

### 6b. Import the Project Routing Skill

Import `~/Git/antigravity-config/gemini-app/skills/aft-project-routing/SKILL.md` into Gemini Desktop App's Skills manager. This teaches Gemini to:
- Automatically route local repository reads, searches, edits, builds, git, LSP diagnostics, Vault calls, and Magic Context through `@aft`.
- Always pass an explicit absolute `projectRoot` on every `aft_*` and `ctx_*` call (and never pass `projectRoot` to `list_providers`, `call_api`, or `get_provider_token`).
- Verify `pwd && git rev-parse --show-toplevel` via `aft_bash` before mutating files.
- Run `aft_inspect` checkpoints after edits and leverage automatic Magic Context bootstrap/smart-note/spill piggybacking.

---

## 7. End-to-End Verification

### Terminal Checks

```sh
# 1. CortexKit core & vault
ck --version
ck health
ck auth status
ck auth usable         # expect stranded: 0
ck auth verify-audit   # expect audit chain verified: intact

# 2. Antigravity links & MCP registration
bash ~/Git/antigravity-sync/sync.sh status "$HOME/antigravity-profile"
agy mcp list

# 3. Optional: if using an antigravity-config fork, run the setup validator
cd ~/Git/antigravity-config
bun run scripts/validate-setup.ts --skip-e2e
```

### Gemini Desktop App Read-Only Smoke Test

Open a **fresh chat**, select `@aft`, and name an approved absolute repository path (for example, `/Users/<your-username>/Git/subconscious`):

1. **Vault check** *(combined mode only)*: Ask Gemini to call `list_providers` and report only the provider count (never use `get_provider_token` as a smoke test).
2. **Root verification**: Ask Gemini to run `aft_bash` with `pwd && git rev-parse --show-toplevel` and your explicit `projectRoot`; confirm both lines match your checkout.
3. **AFT read/glob check**: Ask Gemini to run `aft_glob` for `docs/reference/*.md` and read the first heading of this guide.
4. **Magic Context check**: Ask Gemini to call `ctx_status` with your explicit `projectRoot` and confirm `dbPath` points to `~/.local/share/cortexkit/magic-context/context.db`.

---

## 8. Upgrading & Troubleshooting

### Upgrading CortexKit (`ck upgrade`)

```sh
ck upgrade --check
ck upgrade --dry-run

# Always snapshot Claustrum OUTSIDE ~/.local/share/cortexkit/ before upgrading claustrum
mkdir -p -m 700 ~/.local/state/claustrum-snapshots
cp -a ~/.local/share/cortexkit/claustrum \
  "$HOME/.local/state/claustrum-snapshots/claustrum-pre-upgrade-$(date +%Y%m%d-%H%M%S)"

ck upgrade
```

After any `ck upgrade` or `ck-subc` restart, **restart Gemini Desktop App** (and any long-lived MCP host) so `cortexkit-stdio-internal` opens fresh SubC route handles instead of hitting `StaleRouteHandleError`. Also update OpenCode/Pi npm host plugins (`npx @cortexkit/aft@latest setup`, `npx @cortexkit/magic-context@latest setup`) separately since `ck upgrade` only upgrades daemon binaries.

### Common Issues

| Symptom | Cause & Fix |
| --- | --- |
| `StaleRouteHandleError` after `ck upgrade` | Cached SubC route handle expired after a module drain-restart. Restart Gemini.app / Antigravity to respawn the connector. |
| `AFT bridge initialization skipped` on stderr | `ck-subc` isn't running, the SubC connection file is missing, or `AFT_PROJECT_ROOT` is unreadable. Verify `ck health` and check there is no stale `~/.local/share/cortexkit/run/subc-connection.json`. |
| Connector exits immediately in Gemini.app (`SIGKILL` / exit 137) | Binary was copied in place instead of atomically renamed (`mv -f`), or placed on an external volume. Rebuild into `~/.local/bin/cortexkit-stdio-internal.new` and `mv -f`. |
| `ck auth bootstrap` exits with code `3` | `ck-claustrum` is running and holds the single-writer lease. Stop `ck-subc`, bootstrap, then restart `ck-subc`. |
| Failed to read Claustrum enrollment token | Verify `~/.config/cortexkit/remote-vault-mcp-enrollment.json` exists (`chmod 600`) with a 64-hex `"token"`, or launch with `--aft-only`. |
| Connection refused / sandbox network error | Ensure `SUBC_TRANSPORT=local` (default in `cortexkit-stdio-internal`) so it uses `subc.sock` instead of TCP. |
