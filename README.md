# Midnight TX DSL

A standalone DSL for orchestrating Midnight blockchain transaction scenarios. Scenarios are written in YAML (or entered interactively in a REPL) and executed by a TypeScript interpreter that drives the Midnight wallet SDK.

**Primary use case**: on-chain testing of Compact smart contracts on Midnight.
**Secondary use case**: testnet load testing via batch transaction submission.

---

## Quick start

```bash
npm install --ignore-scripts

# Run a scenario file
node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts examples/wallet-addresses.yaml

# Start the interactive REPL
node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts

# Convert a YAML scenario to equivalent REPL commands
node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts --to-repl examples/wallet-balances.yaml
```

---

## Examples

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

---

## Scenario structure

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

---

## Statement reference

### Network and configuration

| Statement | Description |
|---|---|
| `logging: { consoleLevel, file, fileLevel }` | Configure log output |
| `config: { network, nodeUrl, indexerUrl, proofServerUrl }` | Set network endpoints |
| `chain-tip: ~` | Query and print the current block height |

### Wallets

| Statement | Description |
|---|---|
| `wallet: { name, mnemonic, cache_paths? }` | Load a wallet from a BIP39 mnemonic |
| `new-wallet: { name }` | Generate a random wallet and print the seed phrase |
| `inspect: { wallet }` | Print addresses and balances |
| `wait: { synced: <wallet> }` | Sync wallet to chain tip (or refresh if already running) |

### Transfers

| Statement | Description |
|---|---|
| `send: { from, to, shielded?, unshielded?, name? }` | Send tokens from a wallet |
| `sweep: { from, to, name? }` | Send all tokens from a wallet to a destination |
| `wait: { confirmed: <tx-name> }` | Wait for a transaction to appear in a block |
| `tx-info: { tx }` | Query and display transaction details |

### DUST generation

| Statement | Description |
|---|---|
| `designate: { wallet, receiver?, name? }` | Register NIGHT UTXOs for DUST generation |
| `dedesignate: { wallet, name? }` | Deregister all NIGHT UTXOs from DUST generation |
| `wait: { dust: { wallet, gte } }` | Poll until a wallet's DUST balance reaches a threshold |

### Contracts

| Statement | Description |
|---|---|
| `deploy: { wallet, managed, witnesses?, name? }` | Deploy a compiled Compact contract |
| `mint: { wallet, contract, managed, amount, pool?, name?, token-name? }` | Mint fungible tokens |
| `contract: { address, managed? }` | Query contract public ledger state |
| `inspect-contract: { managed }` | Show entry points, ZK keys, and decoder info |
| `graphql: { query, variables?, name? }` | Execute arbitrary GraphQL against the indexer |

### Control flow

| Statement | Description |
|---|---|
| `sleep: <seconds>` | Pause execution for a given number of seconds |
| `comment: <text>` | Emit a message to the log |
| `expect-fail: <inner-step>` | Assert that the inner step throws; fail if it succeeds |

---

## REPL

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
mn> help
```

The REPL maintains session state (wallets, named transactions, contracts) across commands.

---

## Credential files

Wallet secrets and network URLs are kept out of scenario files and loaded via `import:`:

```
local/
  secrets/
    alice.yaml          # wallet statement with real mnemonic (gitignored)
  networks/
    preprod.yaml        # config statement with preprod endpoints
```

See `examples/secrets.example.yaml` for the expected shape of a secrets file.

---

## Environment notes

- Node.js 24, Nix devshell. `npm install --ignore-scripts` is required (no `/usr/bin/env` in container).
- Tools must be invoked as `node node_modules/<pkg>/...` rather than via `.bin/` wrappers.
- See `lessons-learned.md` for known issues and resolutions.
