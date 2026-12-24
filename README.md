# subconscious

Fleet orchestrator and custom module repository for UltraCreative's CortexKit (`ck` / `ck-subc`) setup. Everything here runs under the **stock, published `ck-subc` daemon**—nothing here builds `ck`, `ck-subc`, or `subc-*` crates (those come from `curl -fsSL https://cortexkit.io/install | bash` and crates.io). Clone with `--recurse-submodules` (or run `git submodule update --init --recursive`) to pull upstream `cortexkit/*` module submodules (`broca`, `fusiform`, `entorhinal`, `astrocyte`, `claustrum`, `insula`) for building unpublished modules from source.

Upstream is [cortexkit/subconscious](https://github.com/cortexkit/subconscious). Former daemon patches were retired in favor of configuration (`docs/reference/fleet-custom-vs-published-matrix.md`).

## Quickstart & Onboarding

- **New workstation (Antigravity + Gemini Desktop + CortexKit)**: [`docs/reference/antigravity-gemini-onboarding-guide.md`](docs/reference/antigravity-gemini-onboarding-guide.md)
- **Full `ck` fleet & module reference**: [`docs/reference/fresh-install-quickstart.md`](docs/reference/fresh-install-quickstart.md)
- **Remote Vault / stdio MCP connector**: [`docs/reference/remote-vault-mcp.md`](docs/reference/remote-vault-mcp.md)

## Layout

| Path | What it is |
| --- | --- |
| `modules/remote-vault-mcp/` | Bun/TypeScript MCP server (Streamable HTTP over WireGuard + compiled stdio binary `cortexkit-stdio-internal`) bridging AFT (`aft_*`), Magic Context (`ctx_*`), Claustrum Vault (`list_providers`, `call_api`, `get_provider_token`), and the SubC fleet router (`ck_fleet_status`, `ck_call_tool`). |
| `modules/uc-discussions/` | `ck-uc-discussions`: durable rooms, turns, session bindings, incarnation fences, and council rosters over `subc` channel 0. |
| `packaging/arcus/` | Arcus package descriptors and `bootstrap.sh` for the publisher toolchain. |
| `packaging/scripts/` | Pack, publish, sign, and validate scripts for our modules. |
| `fleet/` | `FLEET.md` provenance table, `orw-probe.sh` drift check, `isolated-daemon.sh` sandbox runner, and `watch-room.sh`. |
| `docs/` | Onboarding guides, architecture references, plans, and the `uc-discussions` runbook. |

## Build and test

```sh
# Rust module (ck-uc-discussions)
cargo test --locked
cargo build --release --locked

# MCP connector (remote-vault-mcp -> cortexkit-stdio-internal)
cd modules/remote-vault-mcp
bun install && bun test src/tests
bun build --compile src/stdio.ts --outfile ~/.local/bin/cortexkit-stdio-internal.new
mv -f ~/.local/bin/cortexkit-stdio-internal.new ~/.local/bin/cortexkit-stdio-internal

# Fleet probe tests
python3 fleet/tests/test_orw_probe.py
```

If `~/.cargo/config.toml` sets an `sccache` `rustc-wrapper` and builds hang, override it with `cargo --config 'build.rustc-wrapper=""' ...`.

## Packaging

```sh
sh packaging/arcus/bootstrap.sh   # once: installs/links the Arcus publisher toolchain
bun run pack:arcus                # dist/<sequence>/<package>/<version>/
```

See [`docs/reference/arcus-packaging-and-publishing.md`](docs/reference/arcus-packaging-and-publishing.md) for sequence rules and release tagging.

## Identity and history

Magic Context identifies this repo by its root commit (`18e126e4...`). Renaming the repo or moving the checkout is safe; rewriting history or re-creating the repo will orphan stored memories and rules.
