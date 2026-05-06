# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

**Midnight TX DSL** — a standalone DSL for orchestrating Midnight blockchain transaction scenarios, interpreted by a TypeScript interpreter with a REPL. Primary use case: on-chain testing of Compact smart contracts. Secondary: testnet load testing (batch transaction submission).

The reference implementation for Midnight SDK usage patterns is at `~/arc-mn-tui` (cloned from `https://github.com/input-output-hk/arc-mn-tui`). Unless instructed otherwise, use the dependency versions pinned in that repo's `package.json`.

## Environment

Running inside a Podman container. Temporary files, cloned repos, etc. can be placed in `~`. The dev shell uses Nix flakes with Node.js 24.

**`/usr/bin/env` is absent** in this Nix container and `/usr` is read-only — npm `.bin/` wrapper scripts fail with "bad interpreter". Workarounds:
- Install: `npm install --ignore-scripts` (native packages ship prebuilt binaries that work fine)
- Run tools via `node node_modules/<pkg>/bin/<tool>` rather than npm scripts that invoke `.bin/` wrappers

Common commands:
```bash
npm install --ignore-scripts
node node_modules/typescript/bin/tsc --noEmit          # typecheck
node node_modules/tsx/dist/cli.mjs src/index.ts <scenario.yaml>  # run a scenario
```

The Nix shell hook sets `NPM_CONFIG_PREFIX=$PWD/.npm-global` and adds it to `PATH`, so npm global installs are local to the project directory.

## Key Midnight SDK Packages (from arc-mn-tui)

- `@midnight-ntwrk/wallet-sdk-facade` — `WalletFacade`: unified wallet interface (shielded + unshielded + dust)
- `@midnight-ntwrk/wallet-sdk-hd` — HD key derivation from BIP39 mnemonics
- `@midnight-ntwrk/wallet-sdk-shielded`, `wallet-sdk-unshielded-wallet`, `wallet-sdk-dust-wallet` — wallet components
- `@midnight-ntwrk/midnight-js-contracts` — `deployContract`, `findDeployedContract`
- `@midnight-ntwrk/midnight-js-indexer-public-data-provider` — indexer provider (WebSocket + HTTP)
- `@midnight-ntwrk/midnight-js-http-client-proof-provider` — ZK proof server (30–60s per proof)
- `@midnight-ntwrk/midnight-js-level-private-state-provider` — LevelDB private state (needed for contract operations, not for balance reading)
- `@midnight-ntwrk/midnight-js-node-zk-config-provider` — ZK config
- `@midnight-ntwrk/ledger-v8` — key derivation, transaction signing
- `rxjs` ^7.8.2 — wallet state is exposed as RxJS observables; bridge to promises with `firstValueFrom`/`lastValueFrom`

### Key SDK patterns (from arc-mn-tui/src/keys.ts and hooks/useWalletSync.ts)

Address derivation (no network): `deriveFromMnemonic(mnemonic, networkName)` in `src/runtime/wallet.ts` mirrors `keys.ts` from arc-mn-tui.

WalletFacade startup: derive keys → construct ShieldedWallet/UnshieldedWallet/DustWallet → `WalletFacade.init(...)` → `facade.start(shieldedSecretKeys, dustSecretKey)` → subscribe `facade.state()` → `filter(s => s.isSynced)`.

The SDK uses many `as any` casts because TypeScript types are loose/incomplete; follow arc-mn-tui's pattern.

## DSL Overview

See `design-history.md` for the full design. Key points:

- **Syntax**: YAML (currently implemented) as canonical serialization; line-oriented text syntax planned for REPL
- **Execution model**: Petri net (implicit in runtime): places = UTXOs/balances, transitions = transactions
- **`parallel:` blocks** have an implicit barrier at the end (all branches must complete before continuing)
- **`defer:`** runs cleanup on scenario exit (success or failure) — scoped to the whole scenario
- **No faucet primitive**: the `faucet` statement was removed. Fund wallets via regular `send:` from a wallet loaded through `import:`. Sweep funds back with `sweep:`.
- **Contract artifacts** (compiled Compact + ZK keys) are assumed present at scenario start; `inspect-contract:` shows entry points and ZK keys for a managed/ directory
- **Error handling**: `on_fail=continue|expect`, `retry=N`, optional `delay`/`backoff` annotations on any fallible statement — see `design-history.md`

### Implicit wallet auto-sync

Transaction operations (`send`, `designate`, `dedesignate`, `deploy`, `mint`, `sweep`) automatically call `startAndSync()` when `instance.facade === null`. An explicit `wait: { synced: <wallet> }` before these operations is therefore **not required**.

`wait synced:` **is** required before `inspect:` (which reads `instance.balances` set during sync) and whenever you want to assert fresh balances before a balance-sensitive decision. If the facade is already running, `wait synced:` calls `refreshSync()` to pull the latest balances without tearing down the connection.

## Current Source Layout

```
src/
  ast.ts            # AST node type definitions (Scenario, Stmt, etc.)
  parser/
    yaml.ts         # YAML → AST
    text.ts         # line-oriented text syntax → AST (used by REPL)
  runtime/
    network.ts      # NetworkConfig, NETWORK_DEFAULTS, URL helpers
    wallet.ts       # address derivation + WalletFacade lifecycle
    context.ts      # ExecutionContext (wallets, txs, contracts, tokens)
    executor.ts     # AST walker, statement handlers
  tools/
    yaml-to-repl.ts # convert parsed Scenario to REPL text commands
  repl.ts           # interactive REPL (readline loop)
  index.ts          # CLI entry point (run file | --to-repl | REPL)
examples/           # runnable scenario files; see README.md for descriptions
```

## YAML Schema

`schema/dsl.json` is a JSON Schema (draft-07) covering every statement type. It is wired to `examples/*.yaml` and `local/**/*.yaml` via `.vscode/settings.json` (requires the VS Code YAML extension). **Keep `schema/dsl.json` in sync whenever statement types are added, removed, or modified.** The schema is the authoritative machine-readable specification for the DSL's surface syntax.

## Repository Conventions

- **`design-history.md`**: append-only design log. New design decisions are added as `## <Title>` sections. Never alter previous sections. At some point this will be collapsed into a full design document.
- **`lessons-learned.md`**: running log of problems encountered and their resolutions. Add entries as issues arise.
