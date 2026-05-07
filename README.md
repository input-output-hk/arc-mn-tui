# Midnight TUI & Transaction DSL

Two complementary tools for working with the Midnight blockchain:

- **TUI** — a full-screen terminal wallet manager. Manage wallets, monitor balances, send tokens, deploy contracts, and register for DUST generation — all interactively.
- **Transaction DSL** — a YAML scenario language and interactive REPL for scripting and automating Midnight transactions. Primary use case: on-chain testing of Compact smart contracts. Secondary: testnet load testing via batch transaction submission.

Both tools share the same wallet core (`src/core/`) and sync-state cache, so a wallet synced in one is immediately usable in the other.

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
node node_modules/tsx/dist/cli.mjs src/index.tsx

# Run a DSL scenario file
node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts examples/wallet-addresses.yaml

# Start the DSL interactive REPL
node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts

# Convert a YAML scenario to equivalent REPL commands
node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts --to-repl examples/wallet-balances.yaml
```

---

## TUI

### Navigation

Press **M-m** (Alt+m) to activate the menu, then a digit to switch screens:

| Key | Screen | Description |
|---|---|---|
| `0` | Network | Configure network endpoints and view chain status |
| `1` | Dashboard | Active wallet balances (NIGHT, DUST, tokens) and DUST generation stats |
| `2` | Send | Send NIGHT or custom tokens (shielded or unshielded) |
| `3` | Contract | Query a deployed contract's public ledger state |
| `4` | Deploy | Deploy a compiled Compact contract |
| `5` | Mint | Mint fungible tokens into the shielded or unshielded pool |
| `6` | Designate | Register/deregister NIGHT UTXOs for DUST generation |
| `7` | Keys | Manage wallets: create, import, unlock, delete, clear sync cache |
| `8` | Logs | Live log viewer |

Global shortcuts (active on any screen):

| Shortcut | Action |
|---|---|
| M-m | Open/close navigation menu |
| M-p | Pause / resume wallet sync |
| M-q | Quit |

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

### Examples

| Example | Description |
|---|---|
| [`wallet-addresses.yaml`](examples/wallet-addresses.yaml) | Derive wallet addresses from a mnemonic — no network needed |
| [`wallet-balances.yaml`](examples/wallet-balances.yaml) | Sync a wallet and print its NIGHT/DUST/token balances |
| [`new-wallet.yaml`](examples/new-wallet.yaml) | Generate a fresh random wallet and print its seed phrase |
| [`chain-tip.yaml`](examples/chain-tip.yaml) | Query the current block height from the indexer |
| [`send-tokens.yaml`](examples/send-tokens.yaml) | Send NIGHT tokens between wallets (unshielded) |
| [`sweep.yaml`](examples/sweep.yaml) | Sweep all tokens from one wallet to another |
| [`tx-info.yaml`](examples/tx-info.yaml) | Display interpretable fields for a submitted transaction |
| [`designate.yaml`](examples/designate.yaml) | Register NIGHT UTXOs for DUST generation, then deregister |
| [`wait-dust.yaml`](examples/wait-dust.yaml) | Poll until a wallet accumulates a DUST threshold |
| [`deploy.yaml`](examples/deploy.yaml) | Deploy a compiled Compact contract |
| [`mint.yaml`](examples/mint.yaml) | Mint fungible tokens (shielded and unshielded) |
| [`contract.yaml`](examples/contract.yaml) | Query a contract's public ledger state |
| [`inspect-contract.yaml`](examples/inspect-contract.yaml) | Show entry points and ZK keys for a compiled contract |
| [`graphql.yaml`](examples/graphql.yaml) | Execute arbitrary GraphQL queries against the indexer |
| [`expect-fail.yaml`](examples/expect-fail.yaml) | Negative testing — assert that a step fails as expected |
| [`parallel.yaml`](examples/parallel.yaml) | Submit two transactions concurrently (alice and bob send NIGHT to each other) |
| [`parallel-for.yaml`](examples/parallel-for.yaml) | Parallel `for` over a list — alice and bob each send NIGHT to carol; `defer:` sweeps carol's funds back to alice at exit |
| [`load-test.yaml`](examples/load-test.yaml) | Sequential `for` funds 3 wallets from alice; parallel `for` submits transactions from each |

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

| Statement | Description |
|---|---|
| `logging: { consoleLevel, file, fileLevel }` | Configure log output. `file` path is resolved relative to the scenario file's directory. |
| `config: { network, nodeUrl, indexerUrl, proofServerUrl }` | Set network endpoints |
| `chain-tip: ~` | Query and print the current block height |

#### Wallets

| Statement | Description |
|---|---|
| `wallet: { name, mnemonic, cache_paths? }` | Load a wallet from a BIP39 mnemonic |
| `new-wallet: { name }` | Generate a random wallet and print the seed phrase |
| `inspect: { wallet }` | Print addresses and balances |
| `wait: { synced: <wallet> }` | Sync wallet to chain tip (or refresh if already running) |

#### Transfers

| Statement | Description |
|---|---|
| `send: { from, to, shielded?, unshielded?, name? }` | Send tokens from a wallet |
| `sweep: { from, to, name? }` | Send all tokens from a wallet to a destination |
| `wait: { confirmed: <tx-name> }` | Wait for a transaction to appear in a block |
| `tx-info: { tx }` | Query and display transaction details |

#### DUST generation

| Statement | Description |
|---|---|
| `designate: { wallet, receiver?, name? }` | Register NIGHT UTXOs for DUST generation |
| `dedesignate: { wallet, name? }` | Deregister all NIGHT UTXOs from DUST generation |
| `wait: { dust: { wallet, gte } }` | Poll until a wallet's DUST balance reaches a threshold |

#### Contracts

| Statement | Description |
|---|---|
| `deploy: { wallet, managed, witnesses?, name? }` | Deploy a compiled Compact contract |
| `mint: { wallet, contract, managed, amount, pool?, name?, token-name? }` | Mint fungible tokens |
| `contract: { address, managed? }` | Query contract public ledger state |
| `inspect-contract: { managed }` | Show entry points, ZK keys, and decoder info |
| `graphql: { query, variables?, name? }` | Execute arbitrary GraphQL against the indexer |

#### Control flow

| Statement | Description |
|---|---|
| `sleep: <seconds>` | Pause execution for a given number of seconds |
| `comment: <text>` | Emit a message to the log |
| `expect-fail: <inner-step>` | Assert that the inner step throws; fail if it succeeds |
| `parallel: [<step>, ...]` | Run all listed steps concurrently; implicit barrier waits for all to finish |
| `for: { var, in: { range: {hi} \| list: [...] }, steps: [...], parallel? }` | Loop over a range or list; use `{var}` in string fields of body steps; set `parallel: true` for concurrent iterations |
| `defer: [<step>, ...]` | Register cleanup steps that run at scenario exit, even on failure (try/finally); multiple `defer:` blocks accumulate LIFO |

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
