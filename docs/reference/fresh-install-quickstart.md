# Quick Fresh-Machine Setup: ck Fleet and SubC

> Source of record for local fleet provenance is `fleet/FLEET.md`; upstream module repositories and release contracts live at [github.com/cortexkit](https://github.com/cortexkit) and `https://cortexkit.io/releases/v1/index.json`.

## Scope

This guide covers a fresh host installation of the CortexKit fleet under the stock `ck-subc` supervisor and the `subc`-transport-enabled central `ck` CLI:

1. Official CortexKit CLI (`ck`), `ck-subc` loopback supervisor, and `ck-subc-mcp` gateway.
2. Official setup-managed modules (`claustrum`, `insula`, `aft`, `synapse`) and host plugins (`@cortexkit/aft`, `@cortexkit/magic-context`, `@cortexkit/opencode-claustrum-auth`).
3. Source-built CortexKit modules not yet in the upstream setup index (`broca`, `fusiform`, `entorhinal`, `astrocyte`).
4. UltraCreative's custom module (`ck-uc-discussions`).

All modules communicate with `ck-subc` over authenticated loopback TCP (`subc-transport`, Channel 0). The central `ck` CLI dispatches domain subcommands (`ck auth`, `ck quota`, `ck models`, `ck projects`, `ck discussions`, etc.) to `ck-<domain>` binaries on `PATH` (typically `~/.local/bin/`).

---

## 1. Install the central `ck` CLI and core supervisor

### macOS or Linux

```sh
curl -fsSL https://cortexkit.io/install | bash
ck --version
ck setup --dry-run
ck setup
```

### Windows (PowerShell)

```powershell
irm https://cortexkit.io/install/win | iex
ck --version
ck setup --dry-run
ck setup
```

What this does:

- The install script places only `ck`.
- `ck setup` downloads sha256-verified binaries from `https://cortexkit.io/releases/v1/index.json` into `~/.local/share/cortexkit/bin/` (symlinking CLI shims into `~/.local/bin/`), registers `ck-subc` with the OS service manager (`launchd`, `systemd --user`, or Task Scheduler), and starts it.
- Bare `ck setup` installs immediately without prompting; always inspect `ck setup --dry-run` first.
- Ensure `~/.local/bin` is on `PATH` (open a new shell after install on Windows).

### macOS daemon runtime directory (`XDG_RUNTIME_DIR`)

`ck setup`'s stock `~/Library/LaunchAgents/cortexkit.subc.plist` does not set `EnvironmentVariables`, which can cause `subc-connection.json` to be written under `$TMPDIR` (which macOS purges). For a durable connection file at `~/.local/share/cortexkit/run/subc-connection.json`:

1. Create `~/.local/share/cortexkit/run` (`mkdir -p ~/.local/share/cortexkit/run`).
2. Add `XDG_RUNTIME_DIR` pointing to `$HOME/.local/share/cortexkit/run` in `~/Library/LaunchAgents/cortexkit.subc.plist` and reload the agent (`launchctl bootout gui/$UID/cortexkit.subc` then `launchctl bootstrap gui/$UID ~/Library/LaunchAgents/cortexkit.subc`).
3. Remove any stale `subc-connection.json` left in `$TMPDIR` so clients auto-discover the runtime path cleanly.

> Note: `ck setup` refuses to overwrite a modified LaunchAgent plist and never stops a running daemon. If re-running `ck setup` on core later, unload the agent first with `launchctl bootout gui/$UID/cortexkit.subc`.

Verify the core before continuing:

```sh
ck --version
ck upgrade --check
ck module list
ck health
```

---

## 2. Install, bootstrap, and grant the credential vault (`claustrum`)

The credential vault (`ck-claustrum` + `ck-auth`) is required before model and quota modules can fetch credentials. Claustrum 0.3.x requires `subc-core >= 0.20.154` (`ck >= 0.20.155`); run `ck upgrade` first if your core is older.

```sh
ck setup claustrum
ck-auth --version
```

### Bootstrap the master key (offline-only)

`ck auth bootstrap` is an **offline-only** verb and exits with code `3` if `ck-claustrum` is already running and holding the single-writer lease. Stop `ck-subc` (or disable/stop `claustrum`) before bootstrapping a brand-new vault, then restart the daemon afterward.

- **Desktop with native OS key store** (macOS login Keychain, unlocked Linux Secret Service / GNOME Keyring or KWallet, or Windows Credential Manager):
  ```sh
  ck auth bootstrap --data-dir ~/.local/share/cortexkit/claustrum
  ```
  On macOS, Keychain writes require the user's GUI login session (a plain SSH or `sudo` shell fails with a Keychain write-permissions error; use `launchctl asuser` if operating remotely).
- **Headless / server Linux (no unlocked Secret Service)**: there is **no automatic fallback**. Create a `0700` parent directory outside `--data-dir` and pass `--key-path`:
  ```sh
  mkdir -p -m 700 ~/.config/cortexkit
  ck auth bootstrap --data-dir ~/.local/share/cortexkit/claustrum \
    --key-path ~/.config/cortexkit/claustrum.key
  ```
  Set `CK_MASTER_KEY_PATH` to the same path in the `claustrum` entry of `~/.config/cortexkit/subc.jsonc`. Never place the key file inside `~/.local/share/cortexkit/claustrum`.

### Sign in and store credentials

Restart `ck-subc`, then log in interactively (OAuth, device flow, and validated API keys):

```sh
ck auth login
```

For static API keys, DSNs, or session cookies not covered by `login`, use the hidden interactive prompt (never pass raw secrets as CLI flags):

```sh
ck auth put
```

### Grant module and harness access

After login, consumers cannot read credentials until granted:

```sh
# Allow ck-insula to read LLM provider credentials (add browser-session if using Cerebellum cookies)
ck auth grant --principal reserved:insula \
  --selector-kind category --selector llm-provider --operation read
```

To connect OpenCode (1 or 2) or Pi to the vault via [cortexkit/claustrum-auth](https://github.com/cortexkit/claustrum-auth), quit OpenCode/Pi and run:

```sh
npx @cortexkit/opencode-claustrum-auth setup
```

Approve the pending enrollment request in another terminal and grant `llm-provider` read access:

```sh
ck auth enroll approve --request-id <id> --name claustrum-auth-opencode
ck auth grant --principal enrolled:claustrum-auth-opencode \
  --selector-kind category --selector llm-provider --operation read
```

Verify the vault:

```sh
ck auth status
ck auth usable         # expect stranded: 0
ck auth verify-audit   # expect audit chain verified: intact
```

---

## 3. Install CortexKit modules and host plugins

### 3a. Setup-managed official modules

Install and upgrade these through `ck setup` / `ck upgrade` (never hand-place binaries):

```sh
ck setup insula
ck module status insula --json
ck quota

ck setup aft

ck setup synapse
~/.local/share/cortexkit/bin/ck-synapse --check-backend
~/.local/share/cortexkit/bin/ck-synapse-opctl models list
```

### 3b. Host plugins (OpenCode / Pi / OMP)

Host-level plugins register separately via `npx` (requires Bun >= 1.4.0 for Magic Context). Use `--harness opencode`, `--harness pi`, or `--harness omp` (or omit `--harness` for interactive detection):

```sh
npx @cortexkit/aft@latest setup --harness opencode
npx @cortexkit/aft@latest doctor

npx @cortexkit/magic-context@latest setup --harness opencode
npx @cortexkit/magic-context@latest doctor
```

Notes:

- **`ck-aft` vs. npm plugin**: `ck upgrade` updates the `ck-aft` binary but does not rewrite the `@cortexkit/aft-opencode` plugin version in `opencode.json`.
- **`ck-mc` daemon is retired in this fleet**: per `fleet/FLEET.md`, `@cortexkit/magic-context` runs in `transform_mode: "ts"` without a supervised `ck-mc` daemon. Do **not** run `ck setup mc` unless upstream publishes stable release binaries and the fleet re-enables it.

### 3c. Source-built CortexKit modules (no upstream `ck setup` release yet)

Check `ck setup --dry-run` first in case upstream has added a module to `https://cortexkit.io/releases/v1/index.json`. In the current fleet (`fleet/FLEET.md`), the following four modules are built from their git submodules under `submodules/` (requires Rust 1.96+ stable toolchain; all CortexKit crates resolve from crates.io):

| Module | Submodule | Build command | Binaries & `ck` shims | `subc.jsonc` flags | Verify |
| --- | --- | --- | --- | --- | --- |
| `broca` | `submodules/broca` | `cargo build --release --locked -p broca-module-serve` | `ck-broca` (plus `broca-session` CLI) | `reserved: true` | `ck health broca --verbose` |
| `fusiform` | `submodules/fusiform` | `cargo build --release --locked -p fusiform-module -p fusiform-cli` | `ck-fusiform` + `ck-models` (symlink `ck-models` into `~/.local/bin/`) | standard | `ck models status` |
| `entorhinal` | `submodules/entorhinal` | `cargo build --release --locked -p entorhinal-module --bin ck-entorhinal` | `ck-entorhinal` (symlink `ck-projects`, `ck-workspaces`, `ck-agents`, `ck-roles` -> `ck-entorhinal` in `~/.local/bin/`) | `reserved: true` | `ck health entorhinal` and `ck projects list` |
| `astrocyte` | `submodules/astrocyte` | `cargo build --release --locked -p astrocyte-module` | `ck-astrocyte` (plus `spend_drive` CLI helper) | standard | `ck module status astrocyte --json` |

Place built binaries outside `target/` (e.g. `~/.local/share/cortexkit/bin/` or `~/.local/bin/`), register each module in `~/.config/cortexkit/subc.jsonc`, and reload/restart with `ck module rescan`. Never copy binaries over a running executable in place on macOS (always stage and `mv` by rename to preserve code-signing inodes).

### 3d. Other upstream CortexKit modules (optional / fleet-dependent)

Additional active modules in [github.com/cortexkit](https://github.com/cortexkit) not required for the baseline quickstart:

- `cingulate` (`ck setup cingulate` — consent/approval cards; requires `subc-core >= 0.21.6`)
- `callosum` (cross-machine `subc` federation), `striatum` (model/account routing), `basal` (flow engine), `plexus` (governed connectors), `engram` (backups), `cerebellum` (browser session capture).

Do **not** install legacy `lore-*` modules (`lore-thalamus`, `lore-broca`, `lore-wake`, `lore-mcp-gateway`); Lore is fully retired.

---

## 4. Install the UltraCreative module (`ck-uc-discussions`)

`ck-uc-discussions` provides durable rooms, turns, member session bindings, incarnation fences, and Athena councils over `subc` Channel 0.

- **Source**: `modules/uc-discussions/`
- **Arcus packaging**: `packaging/arcus/uc-discussions.json`
- **Fleet provenance**: `fleet/FLEET.md` (deployed `0.2.0-alpha.1`; Arcus stable `0.1.2` seq 3; GitHub prerelease `uc-discussions-v0.2.0-alpha.1` provides `darwin-arm64` + `SHA256SUMS`)

Install from the published Arcus artifact / GitHub release, or build locally from this repository:

```sh
cargo build --release --locked
```

Then:

1. Place `ck-uc-discussions` on the internal disk (e.g. `~/.local/bin/ck-uc-discussions`) using atomic rename (`cp ... .incoming && mv -f .incoming ...`), and symlink `~/.local/bin/ck-discussions -> ~/.local/bin/ck-uc-discussions` so `ck discussions` dispatches cleanly.
2. Add a `uc-discussions` module entry in `~/.config/cortexkit/subc.jsonc` with `"reserved": true` pointing to the binary path.
3. Run `ck module rescan` (or restart `ck-subc`) and enable the UCS discussions component in `uc-studio` when appropriate.

Verify:

```sh
ck health uc-discussions
ck --json health uc-discussions
ck discussions status
```

---

## 5. End-to-end read-only verification

Run these read-only checks after installation (do **not** re-run `ck setup` during verification):

```sh
ck --version
ck upgrade --check
ck module list
ck health
ck auth status
ck auth usable
ck auth verify-audit
ck quota
ck models status
ck projects list
ck discussions status
npx @cortexkit/aft@latest doctor
npx @cortexkit/magic-context@latest doctor
~/.local/share/cortexkit/bin/ck-synapse --check-backend
```

---

## 6. Upgrading the fleet (`ck upgrade`)

Use `ck upgrade` to update `ck`, `ck-subc`, `ck-subc-mcp`, and every setup-managed module recorded in `~/.local/share/cortexkit/installer-manifest.json` (`claustrum`, `insula`, `aft`, `synapse`, and any other `ck setup`-installed components) against `https://cortexkit.io/releases/v1/index.json`.

### 6a. Check, back up, and run `ck upgrade`

```sh
# 1. Inspect available updates and preview the exact plan
ck upgrade --check
ck upgrade --dry-run

# 2. If claustrum is in the upgrade plan, snapshot the vault OUTSIDE ~/.local/share/cortexkit/
mkdir -p -m 700 ~/.local/state/claustrum-snapshots
cp -a ~/.local/share/cortexkit/claustrum \
  "$HOME/.local/state/claustrum-snapshots/claustrum-pre-upgrade-$(date +%Y%m%d-%H%M%S)"

# 3. Apply the upgrade (updates core first, replaces binaries safely, and drain-restarts modules)
ck upgrade
```

Notes on `ck upgrade`:

- **Core-first ordering**: `ck upgrade` advances `subc-core` (`ck`, `ck-subc`) before modules whose release manifests declare a minimum core version (for example, `claustrum` 0.3.x requires `subc-core >= 0.20.154`; `cingulate` requires `subc-core >= 0.21.6`).
- **macOS LaunchAgent plist**: `ck upgrade` will not overwrite a customized `~/Library/LaunchAgents/cortexkit.subc.plist` (such as one carrying `XDG_RUNTIME_DIR`). If a core upgrade requires restarting `ck-subc`, reload it explicitly (`launchctl kickstart -k gui/$UID/cortexkit.subc` or `bootout` + `bootstrap`) and confirm `~/.local/share/cortexkit/run/subc-connection.json` is active.
- **Vault rollback boundary**: A vault schema migration is one-way—do not roll `ck-claustrum` back to an older binary against a migrated `store.db` without restoring the pre-upgrade snapshot alongside it.

### 6b. Post-upgrade follow-ups (not managed by `ck upgrade`)

1. **Update npm host plugins**: `ck upgrade` updates `ck-aft` but does **not** rewrite npm plugin specs in `opencode.json` (such as `@cortexkit/aft-opencode`, `@cortexkit/opencode-magic-context`, or `@cortexkit/opencode-claustrum-auth`). Update plugins separately (`npx @cortexkit/aft@latest setup --harness opencode`, `npx @cortexkit/magic-context@latest setup --harness opencode`) and run `fleet/orw-probe.sh` to check for drift.
2. **Rebuild or pull custom / submodule modules**: `ck-broca`, `ck-fusiform` (`ck-models`), `ck-entorhinal`, `ck-astrocyte`, and `ck-uc-discussions` are outside `installer-manifest.json`. Update them via submodule/Arcus build, stage and replace by atomic rename (`mv`), and run `ck module restart <module>`.
3. **Restart long-lived `subc` consumers**: Services that hold a persistent Channel 0 route handle (such as `com.cortexkit.vault-mcp`) encounter `StaleRouteHandleError` after a module drain-restart. Restart them after `ck upgrade` completes (for example `launchctl kickstart -k gui/$UID/com.cortexkit.vault-mcp`).

### 6c. Verify after upgrade

```sh
ck --version
ck upgrade --check                  # should report everything up to date
ck health
ck module status insula --json      # confirm health.status is ok and buildCommit matches the new release
ck auth status
ck auth usable                      # expect stranded: 0
ck auth verify-audit                # expect audit chain verified: intact
```

---

## 7. Platform notes

| Area | macOS | Linux | Windows |
| --- | --- | --- | --- |
| Core installer | `curl -fsSL https://cortexkit.io/install \| bash` | same | `irm https://cortexkit.io/install/win \| iex` |
| Service manager | `launchd` (`~/Library/LaunchAgents/cortexkit.subc.plist`) | `systemd --user` | Task Scheduler (logon task) |
| Supported `ck setup` targets | `darwin-arm64` | `linux-x64`, `linux-arm64` | `windows-x64`, `windows-arm64` |
| Vault master-key store | Login Keychain (GUI session) or `--key-path` | Unlocked Secret Service (D-Bus) or `--key-path` | Credential Manager (DPAPI) or `--key-path` |
| Notes | Intel Macs unsupported by `ck setup`; set `XDG_RUNTIME_DIR` in plist | Requires reachable `systemd --user` (including WSL) | Open a new shell after install |

> For custom UltraCreative modules built across legacy/container hosts (including `darwin-x64`, `no-avx2`, and `musl` targets), see `docs/reference/multiplatform-and-linux-build-specification.md`.

---

## 8. Cautions

- **Never hand-place `ck setup`-managed binaries**; `ck setup` refuses binaries it did not install and records ownership in `~/.local/share/cortexkit/installer-manifest.json`.
- **Replace custom binaries by rename (`mv`), never `cp` in place**, to avoid macOS hardened-runtime code-signing invalidation (`SIGKILL` / exit 137).
- **Keep vault snapshots outside `~/.local/share/cortexkit/`** (for example `~/.local/state/claustrum-snapshots/`); stray `engram-catalog.json` copies inside `~/.local/share/cortexkit/` break fleet-wide backup discovery.
- **Restart long-lived `subc` consumers** (such as `com.cortexkit.vault-mcp`) after any `ck upgrade` or module drain-restart so cached route handles are re-opened.
- **Health checks alone do not prove live model execution**: verify `ck auth usable` (`stranded: 0`), active provider grants, and a real tool/model call after setup.
