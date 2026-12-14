# Fleet module sources

What runs under the local `ck-subc`, where each binary comes from, and who builds it. Update this
file in the same commit that changes a module's source. Verified 2026-12-14 (`ck module list`, `ck catalog`,
`ck health`, `ck upgrade --check`).

## Setup-managed (CortexKit official releases)

Installed and upgraded by `ck setup <component>` / `ck upgrade` from the signed index
`https://cortexkit.io/releases/v1/index.json`; recorded in `~/.local/share/cortexkit/installer-manifest.json`.
Never hand-place these: `ck setup` refuses binaries it did not install.

| Module | Version | Notes |
| --- | --- | --- |
| `ck-subc`, `ck`, `ck-subc-mcp` | 0.24.99 (`subc-core-v0.24.99`; daemon 0.58.3; `ck-subc-mcp` reports 0.2.33) | Upgraded 2026-12-10 from 0.21.3 after bootstrapping `ck` 0.24.99. `ck upgrade --check` now lists `ck-claustrum`/`ck-auth` 0.5.0, which require core 0.24.123 and cannot install on 0.24.99. |
| `ck-claustrum`, `ck-auth` | 0.4.0 (`e93b487`) | Upgraded 2026-12-10 by `ck upgrade` from 0.3.0; key path unchanged (`~/.config/cortexkit/claustrum.key`). 0.5.0 is refused until CortexKit 0.24.123 is released. |
| `ck-insula` | 0.7.0 | Upgraded by `ck upgrade` from 0.5.3. Reads logins from the vault: grants `reserved:insula` read on categories `llm-provider` and `browser-session`. |
| `ck-aft` | 0.73.3; plugin `@cortexkit/aft-opencode@0.73.3` | Upgraded by `ck upgrade` from 0.68.1; `ck upgrade` does not rewrite the npm plugin spec. Plugin pins updated manually in `opencode.json` and `tui.json`. |
| `ck-synapse` (+ `opctl`, workers) | 0.1.0-alpha.2 | Reinstalled from the release 2026-11-12 (the previous binaries were not the release bytes). |

## Built by us (no upstream release)

| Module | Version | Source |
| --- | --- | --- |
| `ck-broca`, `broca-session` | 0.4.238 (`4c75058`) | `submodules/broca` (crash-durable LLM runner). Rebuilt and deployed 2026-12-14; requires_core 0.24.99; requires Rust 1.96+ (`rustc 1.100.1`). Added 2026-12-05 (`reserved: true`; grants `reserved:broca` `read` + `list` on `llm-provider`). |
| `ck-entorhinal` | 0.1.141 (`bd46eb5`) | `submodules/entorhinal`, unmodified upstream. Rebuilt and deployed 2026-12-14 (`ck-projects`, `ck-workspaces`, `ck-agents`, `ck-roles` shims in `~/.local/bin/`). |
| `ck-fusiform`, `ck-models` | 0.1.0 (`0f7c210`, schema `0.102.0`) | `submodules/fusiform` (`ck models` CLI), built at `fusiform-protocol-v0.102.0`. Rebuilt and deployed 2026-12-14. |
| `ck-astrocyte` (+ `spend_drive`) | 0.1.0 (`078d505`) | `submodules/astrocyte` (AI usage and spend ledger). Rebuilt and deployed 2026-12-14; requires_core 0.24.99. The claude-code producer quarantined 523 conflicting deliveries; health recovered after the drain. |
| `ck-uc-discussions` | source and deployed 0.2.0-alpha.1 (Arcus-published 0.1.2, pkg `uc-discussions` seq 3) | `modules/uc-discussions/`, deployed at `~/.local/bin/ck-uc-discussions` (sha256 `b2fd43db...`) since 2026-11-22. S1 adds the author-membership check and `discussions.capabilities`; built locally from `c5a329d8` and not yet re-packaged for Arcus. Also attached (darwin-arm64 binary + `SHA256SUMS`, same sha256) to GitHub prerelease `uc-discussions-v0.2.0-alpha.1` on 2026-12-01 for uc-studio, which cannot pull via Arcus. |

## Retired

- `ck-mc` (magic-context Rust daemon): retired 2026-11-12 (operator decision) until upstream publishes real release
  binaries. The plugin runs `transform_mode: "ts"` because rust mode crashed and restarted; in ts mode nothing
  opened a route to the module (zero `route.open` to `magic-context` 2026-11-05..12). Entry removed from `subc.jsonc`;
  0.49.52 binary and config copy in `~/.local/state/ck-mc-retired-20261111-214614/`. `orw-probe.sh` reports
  `ck-mc: SKIPPED`. To return: rebuild from the upstream tag or install a published release, restore the entry.
- `lore-thalamus`: retired 2026-11-12 (operator-approved); removed from `subc.jsonc`, binary archived in
  `~/.local/state/setup-migration-20261111-203127/archive/`. That completes Lore's removal from the fleet.
- `lore-broca`, `lore-wake`, `lore-mcp-gateway`: retired 2026-10-17; archived in `~/.local/state/lore-retired-20261017-073526/`.

## Daemon configuration

Since 2026-12-10: the 2026-11-27 `XDG_RUNTIME_DIR` edit was removed from
`~/Library/LaunchAgents/cortexkit.subc.plist`; daemon 0.58.3 publishes
`~/.local/share/cortexkit/run/subc-connection.json` (mode 0600) in its run directory without it.
`ck` 0.24.99 discovers that file with `XDG_RUNTIME_DIR` unset. `~/.zshrc` still exports
`XDG_RUNTIME_DIR` and the two connection variables; the shell export is no longer needed and does not
affect the launchd daemon. Modules with `reserved: true` in `subc.jsonc`: broca, claustrum,
entorhinal, nats-hub, nats-server, ckbus, subc-mcp, uc-discussions. No module overrides
`route_bind_relay_timeout_ms`.
