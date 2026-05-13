# Midnight TUI & Transaction DSL

> [!TIP]
>
> 👉 Please consider using [dusk-wallet](https://github.com/shieldedtech/dusk-wallet) from [ShieldedTech](https://github.com/shieldedtech): it is a non-production reference wallet for Midnight that provides single-command wallet operations across three runtime contexts: non-interactive CLI, browser library, and interactive terminal dashboard.

> [!IMPORTANT]
> This software is feature-complete and no new features are planned. It is casually maintained: bug fixes and dependency upgrades will occur informally as resources permit.

> [!CAUTION]
> This application has not been security-audited. It holds private wallet keys (derived from BIP39 mnemonics) in process memory for the duration of a session. Mnemonics in scenario files and the TUI wallet store can be GPG-encrypted (symmetric passphrase, OpenPGP armored), which is the preferred approach; plain-text mnemonics in local files are also supported but discouraged. Use on mainnet at your own risk.

Two complementary tools for working with the Midnight blockchain:

- **TUI** — a full-screen terminal wallet manager. Manage wallets, monitor balances, send tokens, deploy contracts, and register for DUST generation — all interactively.
- **Transaction DSL** — a YAML scenario language and interactive REPL for scripting and automating Midnight transactions. Primary use case: on-chain testing of Compact smart contracts. Secondary: testnet load testing via batch transaction submission.

Both tools share the same wallet core (`src/core/`) and sync-state cache, so a wallet synced in one is immediately usable in the other.

### Capabilities

| Capability                                            | TUI | DSL / REPL |
| ----------------------------------------------------- |:---:|:----------:|
| Create and import wallets (BIP39)                     | ✓   | ✓          |
| Sync wallet state to chain tip                        | ✓   | ✓          |
| View NIGHT, DUST, and custom token balances           | ✓   | ✓          |
| Send NIGHT and tokens (shielded and unshielded)       | ✓   | ✓          |
| Sweep all funds from a wallet                         |     | ✓          |
| Register / deregister UTXOs for DUST generation       | ✓   | ✓          |
| Cross-designate DUST accrual to another wallet        |     | ✓          |
| Deploy compiled Compact contracts                     | ✓   | ✓          |
| Mint fungible tokens (shielded and unshielded)        | ✓   | ✓          |
| Query contract public ledger state                    | ✓   | ✓          |
| Execute arbitrary GraphQL against the indexer         |     | ✓          |
| Scripted scenarios with loops, parallelism, and defer |     | ✓          |
| Wait conditions (sync, confirmation, DUST, NIGHT)     |     | ✓          |
| Negative testing (`expect-fail`)                      |     | ✓          |
| Live log viewer                                       | ✓   |            |
| Encrypted mnemonic storage (OpenPGP)                  | ✓   |            |

### Interfaces

| Interface                        | Description                                                                                                                              |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **TUI**                          | Full-screen terminal UI (Ink/React). Launch with `nix run .` or `npm run start`.                                                         |
| **DSL scenario files** (`.yaml`) | YAML files run non-interactively: `npm run dsl -- scenario.yaml`.                                                                        |
| **REPL**                         | Interactive line-oriented shell: `npm run dsl`. Accepts the same commands as scenario files, plus `parallel`, `for`, and `defer` blocks. |
| **Piped REPL scripts** (`.mn`)   | Line-oriented text scripts piped into the REPL: `npm run dsl < script.mn`. Generate from YAML with `--to-repl`.                          |
| **Nix flake**                    | `nix run github:input-output-hk/arc-mn-tui` (TUI) and `nix run github:input-output-hk/arc-mn-tui#dsl` (DSL).                             |

---

## Quick start

### With Nix (recommended)

```bash
# TUI — from a cloned repo or directly from GitHub
nix run .
nix run github:input-output-hk/arc-mn-tui

# DSL — run a scenario file or start the interactive REPL
nix run .#dsl -- examples/wallet-addresses.yaml
nix run github:input-output-hk/arc-mn-tui#dsl -- examples/wallet-addresses.yaml
nix run .#dsl
```

> **Note:** arguments after `--` are passed to the app. The `contracts/` artifacts
> needed for minting are bundled inside the Nix package.

### Without Nix

```bash
npm install --ignore-scripts

# Start the interactive TUI
npm run start
node node_modules/tsx/dist/cli.mjs src/index.tsx

# Run a DSL scenario file
npm run dsl -- examples/wallet-addresses.yaml
node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts examples/wallet-addresses.yaml

# Start the DSL interactive REPL
npm run dsl
node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts

# Convert a YAML scenario to equivalent REPL commands
node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts --to-repl examples/wallet-balances.yaml
```

---

## TUI

### Navigation

Press **M-m** (Alt+m) to activate the menu, then a digit to switch screens:

| Key | Screen    | Description                                                            |
| --- | --------- | ---------------------------------------------------------------------- |
| `0` | Network   | Configure network endpoints and view chain status                      |
| `1` | Dashboard | Active wallet balances (NIGHT, DUST, tokens) and DUST generation stats |
| `2` | Send      | Send NIGHT or custom tokens (shielded or unshielded)                   |
| `3` | Contract  | Query a deployed contract's public ledger state                        |
| `4` | Deploy    | Deploy a compiled Compact contract                                     |
| `5` | Mint      | Mint fungible tokens into the shielded or unshielded pool              |
| `6` | Designate | Register/deregister NIGHT UTXOs for DUST generation                    |
| `7` | Keys      | Manage wallets: create, import, unlock, delete, clear sync cache       |
| `8` | Logs      | Live log viewer                                                        |

Global shortcuts (active on any screen):

| Shortcut | Action                     |
| -------- | -------------------------- |
| M-m      | Open/close navigation menu |
| M-p      | Pause / resume wallet sync |
| M-q      | Quit                       |

### Wallet management

The TUI stores wallets in `~/.mn-tui-config.json`. Mnemonics are encrypted with an OpenPGP symmetric passphrase (gpg-compatible). On the **Keys** screen:

- `n` — generate a new random wallet (24-word BIP39)
- `a` — import an existing wallet by pasting its mnemonic
- `↑`/`↓` — navigate the wallet list
- `Enter` — unlock and activate the highlighted wallet
- `c` — clear the sync-state cache for the highlighted wallet (forces full re-sync)
- `x` — remove the highlighted wallet

### Sync-state cache

Wallet state is cached at `~/.cache/mn-tx/<wallet-name>/sync-state/` (three files: `shielded.dat`, `unshielded.dat`, `dust.dat`). The TUI uses the wallet's unshielded address to locate the cache automatically. If a sync fails or balances look stale, clear the cache from the Keys screen (`c`) or delete the `.dat` files manually.

---

## Transaction DSL

For a guided end-to-end walkthrough of the DSL, see **[tutorial.md](tutorial.md)**.

### YAML schema and REPL grammar

**YAML schema** — `schema/dsl.json` is a JSON Schema (draft-07) that covers every statement type in the YAML scenario format. It is wired to `examples/*.yaml` and `local/**/*.yaml` via `.vscode/settings.json` (requires the VS Code YAML extension) and provides inline validation and completion in supported editors.

**REPL grammar** — `grammar/repl.ebnf` is an EBNF (ISO 14977 style) grammar for the line-oriented text syntax accepted by the interactive REPL. It documents all single-line statements, block constructs (`parallel`, `defer`, `for`/`for-parallel`), and their terminals. The REPL grammar is a strict subset of the YAML format — a few statement forms (`expect-fail`, `graphql` with variables, `wallet` with explicit `cache_paths`) are YAML-only.

**Converting YAML to REPL scripts** — use `--to-repl` to translate any YAML scenario into the equivalent `.mn` REPL text script:

```bash
npm run dsl -- --to-repl examples/send-tokens.yaml > examples/send-tokens.mn
node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts --to-repl examples/send-tokens.yaml > examples/send-tokens.mn
```

`.mn` files can be piped directly into the REPL (stdin is read line-by-line until EOF, then deferred steps run):

```bash
npm run dsl < examples/send-tokens.mn
node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts < examples/send-tokens.mn
```

Note: the `mn> ` prompts are written to stdout alongside log output when stdin is not a TTY. Redirect logs to a file with `logging file` at the top of the script to keep output clean.

### Scenario structure

```yaml
scenario:
  name: my-test
  steps:
    - logging:
        consoleLevel: info
    - import: ../local/secrets/alice.yaml   # inline another step file
    - import: ../local/networks/preprod.yaml
    - wait:
        synced: alice
    - inspect:
        wallet: alice
```

Import files are flat YAML arrays of steps (no `scenario:` wrapper). They are resolved relative to the importing file's directory.

### Statement reference

#### Network and configuration

| Statement                                                  | Description                                                                              |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `logging: { consoleLevel, file, fileLevel }`               | Configure log output. `file` path is resolved relative to the scenario file's directory. |
| `config: { network, nodeUrl, indexerUrl, proofServerUrl }` | Set network endpoints                                                                    |
| `chain-tip: ~`                                             | Query and print the current block height                                                 |

#### Wallets

| Statement                                  | Description                                                                                                                                     |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `wallet: { name, mnemonic, cache_paths? }` | Load a wallet from a BIP39 mnemonic. `cache_paths.syncState` persists sync state between runs (REPL: `wallet <name> <mnemonic...> cache <dir>`) |
| `new-wallet: { name }`                     | Generate a random wallet and print the seed phrase                                                                                              |
| `inspect: { wallet }`                      | Print addresses and balances                                                                                                                    |
| `wait: { synced: <wallet> }`               | Sync wallet to chain tip (or refresh if already running)                                                                                        |

#### Transfers

| Statement                                           | Description                                    |
| --------------------------------------------------- | ---------------------------------------------- |
| `send: { from, to, shielded?, unshielded?, name? }` | Send tokens from a wallet                      |
| `sweep: { from, to, name? }`                        | Send all tokens from a wallet to a destination |
| `wait: { confirmed: <tx-name> }`                    | Wait for a transaction to appear in a block    |
| `tx-info: { tx }`                                   | Query and display transaction details          |

#### DUST generation

| Statement                                 | Description                                                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------------ |
| `designate: { wallet, receiver?, name? }` | Register NIGHT UTXOs for DUST generation                                             |
| `dedesignate: { wallet, name? }`          | Deregister all NIGHT UTXOs from DUST generation                                      |
| `wait: { dust: { wallet, gte } }`         | Poll until a wallet's DUST balance reaches a threshold                               |
| `wait: { night: { wallet, gte } }`        | Poll until a wallet's combined shielded+unshielded NIGHT balance reaches a threshold |

#### Contracts

| Statement                                                                | Description                                   |
| ------------------------------------------------------------------------ | --------------------------------------------- |
| `deploy: { wallet, managed, witnesses?, name? }`                         | Deploy a compiled Compact contract            |
| `mint: { wallet, contract, managed, amount, pool?, name?, token-name? }` | Mint fungible tokens                          |
| `contract: { address, managed? }`                                        | Query contract public ledger state            |
| `inspect-contract: { managed }`                                          | Show entry points, ZK keys, and decoder info  |
| `graphql: { query, variables?, name? }`                                  | Execute arbitrary GraphQL against the indexer |

#### Control flow

| Statement                                                                   | Description                                                                                                               |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `sleep: <seconds>`                                                          | Pause execution for a given number of seconds                                                                             |
| `comment: <text>`                                                           | Emit a message to the log                                                                                                 |
| `expect-fail: <inner-step>`                                                 | Assert that the inner step throws; fail if it succeeds                                                                    |
| `parallel: [<step>, ...]`                                                   | Run all listed steps concurrently; implicit barrier waits for all to finish                                               |
| `for: { var, in: { range: {hi} \| list: [...] }, steps: [...], parallel? }` | Loop over a range or list; use `{var}` in string fields of body steps; set `parallel: true` for concurrent iterations     |
| `defer: [<step>, ...]`                                                      | Register cleanup steps that run at scenario exit, even on failure (try/finally); multiple `defer:` blocks accumulate LIFO |

### REPL

Run without arguments to enter the interactive REPL:

```
mn> config network preprod
mn> wallet alice word1 word2 ... word24
mn> wait synced alice
mn> inspect alice
mn> send 1 NIGHT from alice to bob shielded as tx1
mn> wait confirmed tx1
mn> chain-tip
mn> new-wallet temp
mn> parallel
mn parallel>   send 10 NIGHT from alice to bob as t1
mn parallel>   send 10 NIGHT from bob to alice as t2
mn parallel> end
mn> for i in range(3)
mn for>   new-wallet worker{i}
mn for>   send 5 NIGHT from alice to worker{i} as fund{i}
mn for>   wait confirmed fund{i}
mn for> end
mn> for-parallel wallet in list alice bob
mn for>   send 10 NIGHT from {wallet} to carol as {wallet}_to_carol
mn for> end
mn> defer
mn defer>   sweep from carol to alice as carol_sweep
mn defer> end
mn> help
```

`for`/`for-parallel` body lines use `{varname}` to substitute the loop variable into any string field. `for` runs iterations sequentially; `for-parallel` runs them all at once with an implicit barrier. Nesting (`for` inside `for`, `parallel` inside `for`, etc.) is not supported.

The REPL maintains session state (wallets, named transactions, contracts) across commands.

### Examples

Use `run-examples.sh` to run every scenario in `examples/` in sequence and get a pass/fail summary:

```bash
bash run-examples.sh
```

> [!IMPORTANT]
> Scenarios that use `alice` or `bob` wallets (pre-funded wallets loaded from credential files) may run slowly the first time because those wallets must sync from genesis. Similarly, scenarios that generate new wallets (`new-wallet:`) require those wallets to sync to chain tip before any transaction can be submitted. Subsequent runs are faster once the sync-state cache is populated.

| Example                                                   | Description                                           |
| --------------------------------------------------------- | ----------------------------------------------------- |
| YAML                                                      | REPL                                                  |
| ---                                                       | ---                                                   |
| [`wallet-addresses.yaml`](examples/wallet-addresses.yaml) | [`wallet-addresses.mn`](examples/wallet-addresses.mn) |
| [`wallet-balances.yaml`](examples/wallet-balances.yaml)   | [`wallet-balances.mn`](examples/wallet-balances.mn)   |
| [`new-wallet.yaml`](examples/new-wallet.yaml)             | [`new-wallet.mn`](examples/new-wallet.mn)             |
| [`chain-tip.yaml`](examples/chain-tip.yaml)               | [`chain-tip.mn`](examples/chain-tip.mn)               |
| [`send-tokens.yaml`](examples/send-tokens.yaml)           | [`send-tokens.mn`](examples/send-tokens.mn)           |
| [`sweep.yaml`](examples/sweep.yaml)                       | [`sweep.mn`](examples/sweep.mn)                       |
| [`tx-info.yaml`](examples/tx-info.yaml)                   | [`tx-info.mn`](examples/tx-info.mn)                   |
| [`designate.yaml`](examples/designate.yaml)               | [`designate.mn`](examples/designate.mn)               |
| [`wait-dust.yaml`](examples/wait-dust.yaml)               | [`wait-dust.mn`](examples/wait-dust.mn)               |
| [`deploy.yaml`](examples/deploy.yaml)                     | [`deploy.mn`](examples/deploy.mn)                     |
| [`mint.yaml`](examples/mint.yaml)                         | [`mint.mn`](examples/mint.mn)                         |
| [`contract.yaml`](examples/contract.yaml)                 | [`contract.mn`](examples/contract.mn)                 |
| [`inspect-contract.yaml`](examples/inspect-contract.yaml) | [`inspect-contract.mn`](examples/inspect-contract.mn) |
| [`graphql.yaml`](examples/graphql.yaml)                   | [`graphql.mn`](examples/graphql.mn)                   |
| [`expect-fail.yaml`](examples/expect-fail.yaml)           | [`expect-fail.mn`](examples/expect-fail.mn)           |
| [`parallel.yaml`](examples/parallel.yaml)                 | [`parallel.mn`](examples/parallel.mn)                 |
| [`parallel-for.yaml`](examples/parallel-for.yaml)         | [`parallel-for.mn`](examples/parallel-for.mn)         |
| [`load-test.yaml`](examples/load-test.yaml)               | [`load-test.mn`](examples/load-test.mn)               |

---

## Credential files

Wallet secrets and network URLs are kept out of scenario files and loaded via `import:`. Both the TUI and DSL can share the same credential files:

```
local/
  secrets/
    alice.yaml          # wallet statement with real mnemonic (gitignored)
  networks/
    preprod.yaml        # config statement with preprod endpoints
```

See `examples/secrets.example.yaml` for the expected shape of a secrets file. The `networks/` directory at the repo root contains ready-made config files for `preprod`, `preview`, and `mainnet`.

---

## Environment notes

- Node.js 24, Nix devshell. `npm install --ignore-scripts` is required (no `/usr/bin/env` in container).
- Tools must be invoked as `node node_modules/<pkg>/...` rather than via `.bin/` wrappers.
- See `lessons-learned.md` for known issues and resolutions.
- See `design-history.md` for DSL design decisions and rationale.
