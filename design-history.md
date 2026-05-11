# Design History

This is an append-only log of design decisions for the Midnight TX DSL. Each `##` section records a design phase or revision. Earlier sections are never modified. At some point this log will be collapsed into a full design document.

---

## Initial Design

### Goals

- Standalone DSL interpreted by a TypeScript interpreter, with a REPL
- Primary use case: orchestrating on-chain tests of Compact smart contracts on Midnight
- Secondary use case: submitting batches of transactions for testnet load testing
- Target network: real Midnight network (preprod/preview/mainnet)

### Serialization Strategy

Two surface forms over a single JSON/YAML-serializable AST:

1. **Text syntax** (primary): line-oriented, REPL-friendly, indentation for blocks
2. **YAML** (canonical serialization): for files, storage, sharing, replay

Both forms parse to identical AST nodes. Files may use either form. The REPL accepts the text syntax. A session can be exported as YAML for replay.

Other formats considered and rejected:
- Pure YAML: whitespace-sensitive, multi-line blocks awkward in REPL
- HCL: JSON-bijective and designed for infra orchestration, but unfamiliar and requires a non-trivial parser
- S-expressions: trivially REPL-friendly and map cleanly to YAML, but less familiar to the target audience

### Execution Model: Implicit Petri Net

The runtime maintains a Petri net internally; users do not write Petri net syntax directly.

- **Places** = named UTXOs, wallet balances, contract state slots
- **Transitions** = transactions (consume input places, produce output places)
- **Tokens** = coins/UTXOs present at a place
- **`parallel:` block** = independent transitions that fire concurrently; implicit barrier at end (all branches join before continuing)
- **`wait` statement** = block execution until a token arrives at a place (balance predicate, confirmation, block height, wallet sync)
- **`defer:` block** = compensating arcs — cleanup transitions registered at scenario open, triggered on scenario exit (success or failure)
- **Conflict detection**: the runtime can detect at plan time if two `parallel:` branches would consume the same UTXO

### Language Constructs (Text Syntax)

```
scenario "name":

  # Network configuration (can also come from a config file or CLI flags)
  config network=preprod indexer="wss://..." proof-server="https://..."

  # Wallet creation / import
  wallet alice mnemonic="abandon abandon..."
  wallet bob                               # ephemeral

  # Faucet: fund a wallet from a known funded seed (seed loaded from --secrets file)
  faucet -> bob amount=500 NIGHT

  # Variable binding
  let fee = 10

  # Transaction submission — result bound to name (.id, .outputs, .block)
  tx fund_bob = send 500 NIGHT from alice to bob

  # Wait conditions (Petri net: token arrives at place)
  wait confirmed fund_bob
  wait balance bob.NIGHT >= 100
  wait block >= 5000
  wait synced alice

  # Parallel block with implicit end-barrier
  parallel:
    tx t1 = call counter.increment from alice
    tx t2 = call counter.increment from bob
  # both t1 and t2 confirmed before continuing

  # Contract operations
  let counter = deploy Counter.contract from alice
  tx r = call counter.increment n=5 from alice

  # Loop
  for i in range(0, 10):
    tx = send 1 NIGHT from alice to bob

  # Assertions (halt scenario on failure)
  assert alice.balance.NIGHT >= 0
  assert counter.state.count == 10

  # Defer: cleanup runs on scenario exit even on failure
  # Scoped to the whole scenario (not to individual blocks)
  defer:
    tx = send alice.balance.NIGHT NIGHT from alice to treasury
```

### YAML Canonical Form (same AST)

```yaml
scenario:
  name: token-mint-test
  config:
    network: preprod
    indexer: "wss://..."
    proof-server: "https://..."
  steps:
    - wallet: { name: alice, mnemonic: "abandon abandon..." }
    - wallet: { name: bob }
    - faucet: { to: bob, amount: 500, token: NIGHT }
    - let: { name: fee, value: 10 }
    - tx: { name: fund_bob, op: send, amount: 500, token: NIGHT, from: alice, to: bob }
    - wait: { confirmed: fund_bob }
    - wait: { balance: "bob.NIGHT", gte: 100 }
    - wait: { block_gte: 5000 }
    - wait: { synced: alice }
    - parallel:
        - tx: { name: t1, op: call, contract: counter, method: increment, from: alice }
        - tx: { name: t2, op: call, contract: counter, method: increment, from: bob }
    - let: { name: counter, value: { deploy: { artifact: Counter.contract, from: alice } } }
    - tx: { name: r, op: call, contract: counter, method: increment, args: { n: 5 }, from: alice }
    - for: { var: i, in: { range: [0, 10] }, steps:
        - tx: { op: send, amount: 1, token: NIGHT, from: alice, to: bob }
      }
    - assert: { gte: ["alice.balance.NIGHT", 0] }
    - assert: { eq: ["counter.state.count", 10] }
    - defer:
        - tx: { op: send, amount: "alice.balance.NIGHT", token: NIGHT, from: alice, to: treasury }
```

### REPL Design

```
midnight-tx> wallet alice network=preprod
[alice] Syncing... done. Balance: 1000 NIGHT

midnight-tx> send 100 NIGHT from alice to "mn1abc..."
[tx:a3f2] Building... Proving (ZK)... Submitted. Pending.

midnight-tx> wait confirmed last
[tx:a3f2] Confirmed at block 4821.

midnight-tx> inspect alice
wallet: alice | NIGHT: 900 | DUST: 42 | synced: true

midnight-tx> load scenario.mnt        # parse and run a scenario file
midnight-tx> replay scenario.yaml     # run from YAML canonical form
midnight-tx> export last-session      # dump current session as replayable YAML
```

- `last` refers to the most recent `tx` result
- Session state accumulates (wallets, `let` bindings, deployed contracts persist within session)
- `export` dumps session as valid YAML scenario

### Contract Artifact Handling

Compiled Compact artifacts and ZK keys are assumed present at scenario start. A separate helper script/tool generates YAML metadata for a contract artifact, including:
- Method signatures (name, argument types, return type)
- Whether a JS witness initializer snippet is needed, and its path
- Expected private state schema

This metadata is referenced in scenarios to enable type-checking of `call` arguments at parse/plan time.

### CLI Interface

```bash
midnight-tx run scenario.mnt --secrets secrets.yaml
midnight-tx run scenario.yaml --secrets secrets.yaml
midnight-tx repl --secrets secrets.yaml
midnight-tx inspect-artifact Counter.contract  # generate contract YAML metadata
```

`secrets.yaml` contains the faucet wallet seed (and possibly other privileged keys). The `faucet` primitive draws from the wallet defined there.

### Planned Source Layout

```
src/
  parser/
    lexer.ts        # tokenize text syntax
    parser.ts       # text → AST
    yaml.ts         # YAML ↔ AST conversion
    ast.ts          # AST node type definitions
  runtime/
    executor.ts     # AST walker, async execution orchestration
    petri.ts        # Petri net: place/transition tracking, conflict detection
    wallet.ts       # WalletFacade lifecycle, RxJS → Promise bridging
    providers.ts    # indexer, proof server, private state, node provider setup
    context.ts      # execution context: variable bindings, defer stack, tx history
  repl/
    repl.ts         # readline loop, feeds lines to parser → executor
    display.ts      # formatted status output
  index.ts          # CLI entry point
```

### Resolved Design Questions

| Question | Decision |
|---|---|
| `defer` scoping | Whole scenario only (not per-block) |
| `parallel:` join | Implicit barrier at end of block |
| Contract artifacts | Pre-loaded at scenario start; helper script generates YAML metadata |
| Faucet | Built-in `faucet` primitive; seed loaded from `--secrets` CLI flag |
| Retry on tx | Optional `retry N times` annotation on `tx` statements |

### Open Design Areas

**Error handling** — the interaction between `defer`, retry, and expected-failure semantics is flagged as high risk for design flaws and is deferred for a dedicated design discussion. Known requirements:

- Some test scenarios expect a transaction to fail (negative testing). If it fails as expected, execution continues. If it succeeds when failure was expected, the scenario should halt/error.
- `defer` must run even when an unexpected error aborts the scenario.
- Retry logic on individual `tx` statements.
- The interaction of `parallel:` barriers with partial failures (one branch fails, other succeeds) needs to be specified.

---

## Error Handling Design

### Failure Taxonomy

| Class | Examples | Retryable? |
|---|---|---|
| **Transient** | Network timeout, proof server overload | Yes |
| **Rejection** | Chain rejects tx (bad args, constraint violation) | No — same tx will fail again |
| **Assertion** | `assert` condition not met | No |
| **DSL error** | Type error, undefined variable | No |

Retry only applies to transient failures. Chain rejections are not retried regardless of `retry=N`.

### Two Orthogonal Mechanisms

**Mechanism 1 — trailing annotations on any fallible statement**

Annotations apply to any statement involving external I/O (network, blockchain), not just `tx`. Fallible statements include: `tx`, `deploy`, `call`, `faucet`, `drain`, `let x = query ...`, `wait ... timeout=...`. Pure local operations (`let x = 5`, `assert`) are not annotatable.

```
# on_fail variants
tx r = call counter.badMethod from alice  on_fail=continue
# r.status == "failed", r.error.class, r.error.message; execution continues

tx r = call counter.restrict from alice   on_fail=expect
# if tx FAILS: r.status == "failed", execution continues
# if tx SUCCEEDS: scenario halts with "expected failure, got success"

# retry variants
tx r = send 100 NIGHT from alice to bob   retry=3
# default exponential backoff (2s → 4s → 8s, capped at 60s)

tx r = send 100 NIGHT from alice to bob   retry=3 delay=5s
# fixed delay between retries

let s = query counter.publicState          retry=5 backoff=1s..30s
# exponential backoff between 1s and 30s

# wait with timeout
wait confirmed t1  timeout=120s on_fail=continue
```

`on_fail=expect` is only meaningful for blockchain operations (testing chain rejection). It is a parse/plan-time error if applied to `wait` or `query`.

**Mechanism 2 — scenario-level `defer:` block**

```
scenario "test":
  let counter = deploy Counter.contract from alice
  defer:
    tx = call counter.cleanup from alice  on_fail=continue
  # ... rest of scenario
```

- Runs at scenario exit regardless of how it exits (success, failure, assertion error)
- `defer` steps default to `on_fail=continue` (cleanup is best-effort by default)
- Failures within `defer` are logged but do not override the original exit reason
- `on_fail=abort` is allowed but unusual

### `drain` Primitive

The primary use of `defer` is returning funds to the faucet. `drain` handles this:

```
drain alice to faucet             # send all NIGHT + unshield, return to faucet
drain alice to "mn1abc..."        # drain to an explicit address
drain-all to faucet               # drain all wallets in scope to faucet
```

`drain` implicitly waits for any pending txs to settle, unshields shielded NIGHT if configured, then sends the total balance. It is itself a tx (or two), so `on_fail=continue` is important in `defer`.

Typical cleanup pattern:
```
defer:
  drain alice to faucet   on_fail=continue
  drain bob to faucet     on_fail=continue
```

### `parallel:` + Error Handling

- **Pre-flight**: Petri net conflict check before any branch executes. If two branches share an input UTXO, fail immediately — no submissions occur.
- **Execution**: All branches run concurrently. No cross-branch cancellation once started.
- **Barrier**: Collects all branch results. Branches with `on_fail=continue/expect` that triggered their annotation are **not** counted as barrier failures. Unhandled failures propagate as an aggregate error.
- **Consequence**: Transactions already submitted to the chain cannot be undone. `defer` provides the only recovery path.

### Interaction Table

| Construct | Scope | Purpose |
|---|---|---|
| `on_fail=continue` | Per-statement | Capture failure, keep going |
| `on_fail=expect` | Per-statement (tx/call/deploy only) | Assert tx fails; halt if it doesn't |
| `retry=N` | Per-statement | Retry transient failures N times |
| `retry=N delay=Xs` | Per-statement | Fixed delay between retries |
| `retry=N backoff=Xs..Ys` | Per-statement | Exponential backoff |
| `defer:` | Whole scenario | Best-effort cleanup on any exit; steps default to `on_fail=continue` |
| `parallel:` barrier | Block end | Collect all branch results; aggregate unhandled failures |

No `try/catch`. No block-level error grouping — deferred until a concrete use case demands it.

---

## Implementation Phase 1: Wallet Inspection and REPL

This section records design decisions made during the first implementation sprint. The focus was on two use cases: (1) deriving wallet addresses without connecting to the network, and (2) syncing a wallet and querying its balances. A REPL was also added.

### Network-Agnostic Wallet Design

The initial design had a `network` field on the `wallet:` statement. This was removed: BIP39 seed derivation is pure cryptography and produces the same key material regardless of network. Bech32 addresses are encoded per-network, but only when needed. The implementation caches addresses per network inside `WalletInstance.addressCache: Map<NetworkName, WalletAddresses>`.

Consequence: `wallet:` statements can appear before `config network:` in a scenario, and wallets can be reused across networks within the same session.

### Import Directive

Scenarios support `import: <relative-path>` as a parse-time directive that inlines the contents of a flat YAML step array. Paths are resolved relative to the importing file's directory. The primary use case is separating secrets (mnemonics) from scenario logic:

```
scenarios/my-test.yaml  →  import: ../secrets.yaml
```

`secrets.yaml` is `.gitignore`d. `secrets.example.yaml` is committed with placeholder mnemonics.

Import files are flat arrays of steps (no `scenario:` wrapper). They can themselves contain `import:` directives; resolution is recursive.

### Logging Facility

A singleton `logger` (exported from `src/logger.ts`) supports:
- Console output to `stderr` with ANSI colour-coded level labels
- Optional JSONL append-only file output (BigInt-safe via `safeJson`)
- Independent level thresholds for console and file
- Configured at runtime via the `logging:` statement:

```yaml
- logging:
    consoleLevel: debug
    file: scenario.jsonl
    fileLevel: debug
```

Per-block state emissions during wallet sync are logged at `TRACE` to avoid flooding the log file. High-level lifecycle events (restore, sync started, synced) are at `INFO`. Debug detail (path checks, emission counts) is at `DEBUG`.

### Wallet Sync State Caching

Each wallet can specify cache directories in its `cache_paths:` YAML block:

```yaml
- wallet:
    name: alice
    mnemonic: "..."
    cache_paths:
      level-db:   ~/.cache/mn-tx/alice/level-db
      sync-state: ~/.cache/mn-tx/alice/sync-state
```

`~/` is expanded via `os.homedir()` at key-derivation time.

**sync-state**: After the first successful sync (`isSynced === true`), the shielded, unshielded, and dust sub-wallet states are serialised via `serializeState()` to `{shielded,unshielded,dust}.dat` files. On subsequent runs, `restore(saved)` is called for each sub-wallet. If restore fails (version mismatch, corruption), the bad file is evicted and the sub-wallet starts fresh.

**level-db**: Reserved for contract private state (`midnight-js-level-private-state-provider`). Not yet wired up — stored in `cachePaths` for future use when contract operations are added.

### REPL

`npm start` (no arguments) drops into an interactive REPL with a line-oriented text syntax. A scenario file is still run with `npm start -- <file>`. The REPL maintains a persistent `ExecutionContext` across commands.

Text syntax supported in the REPL:

| Command | Effect |
|---|---|
| `import <file>` | Load and execute a YAML step file (relative to cwd) |
| `inspect <wallet>` | Print addresses and balances |
| `wait synced <wallet>` | Sync wallet to chain tip |
| `config network <name>` | Set active network |
| `config indexer\|relay\|proof <url>` | Override individual URLs |
| `logging <level>` | Set console log level |
| `logging file <path> [<level>]` | Enable JSONL file logging |
| `wallet <name> <mnemonic...>` | Load a wallet |

`import` is handled directly in the REPL (not via `parseTextStmt`) because it expands to multiple statements. All other commands produce a single `Stmt` routed through the same executor as scenario files.

### Process Exit

The WalletFacade holds open WebSocket subscriptions that keep the Node.js event loop alive indefinitely. `process.exit(0)` is called explicitly after a scenario completes or the REPL exits.

---

## Faucet Primitive — Removed

The initial design included a `faucet` primitive for funding wallets from a known funded seed loaded via `--secrets`. This has been removed for the following reasons:

1. **Not needed in practice**: The primary use case (on-chain contract testing) always starts from pre-funded wallets loaded via `import:` / `wallet:` statements. A faucet round-trip adds latency and introduces a dependency on a faucet wallet with adequate balance.
2. **Implementable as a `send`**: Any scenario that previously needed `faucet -> bob amount=500 NIGHT` can be expressed as `send: { from: faucet, to: bob, unshielded: { NIGHT: "500" } }`, where `faucet` is a named wallet loaded from secrets. This is more explicit and follows the same pattern as all other transfers.
3. **Simpler design**: Removing it eliminates the `--secrets` CLI flag, the faucet wallet management code, and the special-case parsing.

The `drain` primitive (sweeping funds back to a faucet at cleanup) is replaced by `sweep:`, which sends all available tokens from a wallet to a specified destination.

---

## Implementation Phase 2: Contract Operations, Logging, and DSL Extensions

### Contract Operations

Three new statement types were added: `deploy`, `mint`, and `contract`.

**`deploy`**: Deploys a compiled Compact contract from its `managed/` directory (containing `contract/index.js` and ZK keys). Takes an optional `witnesses:` path pointing to a JS module that exports a factory function `(walletProvider) => witnessesObject`. If omitted, `CompiledContract.withVacantWitnesses` is used. Binds the resulting contract address under an optional `name:` for use in subsequent `mint` or `contract` statements.

**`mint`**: Mints fungible tokens via a deployed contract. Supports `pool: shielded` (default) and `pool: unshielded`. The shielded path returns a token type ID (`result.private.newCoins[0].type`) that differs from the contract address; this is bound via the optional `token-name:` field and stored in a separate `tokens` map in `ExecutionContext`. The unshielded path uses the contract address as the token type ID directly.

**`contract`**: Queries the public ledger state of a deployed contract. With `managed:` path, the state is decoded via the compiled contract's `ledger()` function (which accepts a `ChargedState` WASM object). Without `managed:`, `contractState.data.toString()` produces a JSON string that is parsed and returned as a structured object.

All three operations wrap their core SDK calls in a `withRetry` helper (2 attempts, 10-second delay) to handle transient submission errors.

### Provider Assembly

Contract operations require a `walletProvider` adapter (for `deployContract`/`findDeployedContract`) and a full `providers` bundle (private state, public data, ZK config, proof server). These are assembled in `buildWalletProvider()` and `buildContractProviders()` in `wallet.ts`. Key detail: `balanceTx` must call `signTransactionIntents` on both the base and balancing transactions before finalising (ported from arc-mn-tui).

### Token and Contract Bindings in ExecutionContext

`ExecutionContext` was extended with two new maps:
- `contracts: Map<string, string>` — set by `deploy` (`name:`), read by `mint` and `contract`
- `tokens: Map<string, string>` — set by `mint` (`token-name:`), read by `send`

`resolveTokenId(name)` checks `tokens` first, then `contracts`, then returns the string as-is (allowing raw hex token IDs). This means a token bound via `token-name:` can be used directly in a `send` statement's shielded/unshielded pool map.

### YAML Log Format

Console log output was changed from inline JSON to indented YAML blocks. The `safeYaml()` function in `logger.ts` uses `js-yaml`'s `dump()` with `lineWidth: -1` (no line wrapping). The JSONL file output is unchanged. BigInt, Uint8Array, Map, and Set values are converted to serialisable forms before YAML rendering.

### New DSL Statements

**`comment`**: Emits a message to the log at INFO level. Useful for annotating scenario output. YAML: `- comment: "message"`. Text: `comment <message...>`.

**`sleep`**: Pauses execution for a given number of seconds. Accepts fractional values. YAML: `- sleep: 30`. Text: `sleep 30`. Logs `sleep: waiting Ns` at INFO.

### `inspect` DUST Generating UTXO Count

The `inspect` output now includes `DUST_generating_utxos`: the count of unshielded NIGHT UTXOs with `meta.registeredForDustGeneration === true` in the synced facade state. This is populated in both `startAndSync` and `refreshSync`. A non-zero count means DUST is accruing; zero means the wallet is not designated (or has no NIGHT UTXOs).

### `designate` / `dedesignate` Examples

`examples/designate.yaml` demonstrates the full deregister-then-reregister cycle, using `inspect` before and after each operation to observe the DUST balance and `DUST_generating_utxos` count. The optional `to: <wallet>` field on `designate` is shown commented out.

### Hash Format Detection in `waitForConfirmation`

The indexer's GraphQL `transactions` query accepts two offset variants: `{ identifier: ... }` (33-byte SDK identifier, 66 hex chars) for transactions submitted via `facade.submitTransaction()`, and `{ hash: ... }` (32-byte hash, 64 hex chars) for transactions from `callTx.*`. The format is detected by checking `txHash.replace(/^0x/, '').length === 66`.

### Implicit Wallet Auto-Sync

**Problem**: Scenarios previously required an explicit `wait: { synced: <wallet> }` step before every transaction operation (`send`, `designate`, `dedesignate`, `deploy`, `mint`). This was verbose boilerplate — the only reason to sync first was to initialise the `WalletFacade`, which the operation itself could do.

**Decision**: When a transaction function detects that `instance.facade === null` (facade never initialised), it automatically calls `startAndSync()` before proceeding. The four affected functions are `sendTokens`, `designateForDust`, `dedesignateFromDust`, and `buildWalletProvider` (used by `deploy`/`mint`/`sweep`).

**What this means for scenarios**:
- Explicit `wait: { synced: <wallet> }` before a transaction is no longer required.
- `wait: { synced: <wallet> }` **before `inspect:`** is still required because `inspect` reads `instance.balances`, which is only populated by a sync. Auto-sync inside `inspect` itself was not added because the inspect result would be stale immediately for long-running scenarios.
- `wait: { synced: <wallet> }` is still useful as an explicit re-sync: if a wallet's `facade` is already running (from a previous auto-sync or explicit sync), a second `wait synced` call triggers `refreshSync()` to pull the latest balances.

**Rule of thumb**: Use `wait synced:` explicitly when you need fresh balances for display (`inspect`) or when you want to assert the wallet is caught up before a balance-sensitive decision. Omit it before pure transaction submissions — the runtime will sync on demand.

---

## Implementation Phase 3: Utility Commands and Negative Testing

### New Statement Types

**`chain-tip`**: Queries the indexer's `blockchainState { height }` endpoint via a raw GraphQL POST and logs the current block height. Requires no wallet or signing. YAML: `- chain-tip: ~`. Text: `chain-tip`.

**`new-wallet`**: Generates a random 24-word BIP39 mnemonic via `bip39.generateMnemonic(256)`, calls `deriveKeys()` to produce a `WalletInstance`, and registers it in the context. The seed phrase is logged at INFO level — the user must save it. YAML: `- new-wallet: { name: alice }`. Text: `new-wallet alice`.

**`sweep`**: Sends all available token balances from a source wallet to a destination. Shielded tokens are sent in full (fees in DUST). Unshielded NIGHT is sent minus a 0.01 NIGHT (10 000 raw-unit) fee buffer to prevent the transaction from failing due to insufficient fee funds. Unshielded non-NIGHT tokens are sent in full. If no tokens are available, the statement succeeds silently. YAML: `- sweep: { from, to, name? }`. Text: `sweep from <w> to <dest> [as <name>]`.

**`tx-info`**: Queries the indexer for a transaction by named binding or raw hex hash and logs the block height and status. Uses the same `transactions(offset: { identifier: ... })` query as `waitForConfirmation`. YAML: `- tx-info: { tx }`. Text: `tx-info <tx-name-or-hash>`.

**`expect-fail`**: Wraps a single inner statement and asserts that it throws. If the inner statement succeeds, `expect-fail` itself throws — failing the scenario. An optional `message:` field requires the error message to contain a given fragment (case-insensitive). Enables negative testing without special test runners. YAML: `- expect-fail: { <inner-step-key>: { ... } }`. No text syntax (uses a comment form in the REPL converter).

**`inspect-contract`**: Loads a compiled Compact contract from its `managed/` directory and logs the entry points (from `Contract.prototype`), ZK key files (`.zkir`, `.key`, `.vk`), and whether a `ledger()` decoder is exported. Requires no wallet or network. YAML: `- inspect-contract: { managed }`. Text: `inspect-contract <managed-path>`.

### YAML-to-REPL Converter

`src/tools/yaml-to-repl.ts` exports `scenarioToRepl(scenario: Scenario): string`. Each statement type is mapped to its one-line text-syntax equivalent. Statements with no text equivalent (e.g. `expect-fail`) are emitted as `#` comment lines. Invoked via the CLI flag `--to-repl <file.yaml>`.

### `sweep` Fee Buffer Rationale

The 0.01 NIGHT buffer for unshielded NIGHT was chosen as a safe default: current Midnight testnet unshielded transfer fees are well below this value. The correct fee depends on transaction complexity and ledger parameters and cannot be precisely estimated without a dry run. Users who need a precise sweep should use a manual `send:` instead.

---

## Implementation Phase 4: DUST Balance Polling and GraphQL Command

### `wait dust gte` — Poll for DUST Balance

**Problem**: DUST accrues passively at a rate determined by the number of designated NIGHT UTXOs, the block time, and the chain's fee parameters. A scenario that relies on DUST for fees (e.g. shielded sends) may need to wait until a wallet has accumulated enough DUST before proceeding. Without this command, the user had to use `sleep:` with a rough estimate, or manually check balances.

**Command**: `wait: { dust: { wallet: <name>, gte: <amount> } }`
Text syntax: `wait dust <wallet> gte <amount>`

**Amount format**: Decimal string with 15 implied decimal places — the same encoding as the DUST balance displayed by `inspect:`. Example: `"0.001"` = 10^12 raw DUST units.

**Implementation**: `waitForDustBalance(instance, network, threshold, timeoutMs)` in `src/runtime/wallet.ts`. If the wallet has no active facade, `startAndSync` is called first. The function then subscribes to `facade.state()` via an RxJS observable and filters for `isSynced=true` states where `dust.balance(new Date()) >= threshold`. `Rx.firstValueFrom` with `Rx.timeout(timeoutMs)` (default 10 minutes) drives the poll — the facade naturally emits on each new block (~20 s on preprod), so no explicit sleep loop is needed. When the threshold is met, `instance.balances` is updated so subsequent statements see fresh values.

**Timeout**: Defaults to 10 minutes. If the threshold is not reached within the timeout window, `Rx.timeout` throws a `TimeoutError`. The scenario stops at that point; users should either increase the wait time via a `sleep:` before this statement or reduce the threshold.

---

## Contract Call Design Sketch

The `call` statement is the planned mechanism for invoking arbitrary Compact contract entry points. It generalises the existing `mint` statement to any method name with any argument list.

### Proposed YAML syntax

```yaml
- call:
    wallet: alice                                  # fee payer
    contract: ft                                   # named deploy binding or hex address
    managed: ./contracts/managed/fungible-token    # for ZK keys + contract/index.js
    witnesses: ./contracts/witness-provider/ft.js  # optional, same as deploy
    method: transfer                               # entry point name
    args:                                          # positional args as YAML values
      - "0xdeadbeef..."                            # Bytes<32> — hex string
      - 1000000                                    # integer
    name: call1                                    # optional binding for wait confirmed
    token-name: ft-token                           # optional — binds result.private.newCoins[0].type
```

### Argument encoding

YAML values are coerced to Compact types by convention:

| YAML type | Compact type | Rule |
|---|---|---|
| Integer / quoted integer | `Field` / `Uint<N>` | Pass as `BigInt(value)` |
| Hex string `"0x..."` or 64-hex chars | `Bytes<32>` | Decode with `Buffer.from(hex, 'hex')` → `Uint8Array` |
| Boolean | `Boolean` | Pass as-is |
| Array | Tuple / vector | Recurse |

Compact's WASM layer performs runtime type checking; the DSL does best-effort coercion from YAML strings.

### Return value binding

`callTx.<method>()` returns `{ public: { txId, txHash, ... }, private: { ... } }`. The existing `name:` binding stores `txId` in `ctx.txs`. The `token-name:` binding stores `result.private.newCoins[0].type` in `ctx.tokens` (same as `mint`). Other private return fields are logged but not bound.

### Implementation path

`call` is a strict generalisation of `mint`. The implementation would:
1. Call `buildWalletProvider` and `findDeployedContract` (same as `mint`).
2. Dynamically invoke `contract.callTx[method](...args)`.
3. Store `result.public.txId` and optionally `result.private.newCoins[0].type`.
4. Wrap in `withRetry`.

The main open question is argument encoding: should the DSL enforce types using pre-generated contract metadata (a separate `inspect-contract` output), or do best-effort coercion at runtime? The current design favours runtime coercion for simplicity, with a path to metadata-driven validation later.

---

## Implementation Phase 5: Parallel Execution

### `parallel:` statement

The `parallel:` statement runs a list of steps concurrently and blocks until all have completed (implicit barrier). Each item in the list is an independent concurrent branch executed as a single statement.

**YAML syntax:**
```yaml
- parallel:
    - send: { from: alice, to: bob, unshielded: { NIGHT: "10" }, name: t1 }
    - send: { from: bob, to: alice, unshielded: { NIGHT: "10" }, name: t2 }
```

**REPL syntax:**
```
mn> parallel
mn parallel>   send 10 NIGHT from alice to bob as t1
mn parallel>   send 10 NIGHT from bob to alice as t2
mn parallel> end
```

### AST

`ParallelStmt` holds a flat `steps: Stmt[]`. Each element is one concurrent branch. Multi-statement branches (via a `branch:` wrapper) are deferred until a concrete use case demands it.

### Executor semantics

- `Promise.allSettled` waits for all branches regardless of individual failures — consistent with "no cross-branch cancellation once started."
- After the barrier, any unhandled branch failures are aggregated into a single error: `parallel: N of M branch(es) failed: <msg1>; <msg2>`.
- The shared `ExecutionContext` is visible to all branches. Bindings written by branches (e.g. `ctx.addTx("t1", ...)`) are available to sequential steps after the barrier. Last-write-wins if two branches bind the same name — this is a user-level concern.

### Wallet concurrency constraint

`startAndSync()` is not idempotent: calling it concurrently for the same `WalletInstance` causes the second call to tear down the first facade. **Parallel branches must use distinct wallets.** This is documented as a constraint rather than enforced at runtime. A per-wallet startup mutex (storing a `Promise<void>` on the instance) would be the correct fix if concurrent same-wallet access is needed.

### `import:` disallowed inside `parallel:`

`import:` expands to multiple statements at parse time. Allowing it inside a `parallel:` block would produce a branch wrapping an arbitrary number of statements — semantically ambiguous (should they run sequentially within the branch, or each become their own branch?). It is rejected with a parse error.

### REPL parallel mode

The REPL accumulates branch statements between `parallel` and `end`. `rl.setPrompt('mn parallel> ')` gives visual feedback. On `end`, the buffer is wrapped in a `ParallelStmt` and executed. Empty blocks, nested `parallel`, and `import` inside the block are all rejected with a parse error. Ctrl-D while in parallel mode discards the accumulated buffer with a warning.

### `yaml-to-repl` converter

`parallel` steps are emitted as `parallel` / indented branch lines / `end`. The indentation is cosmetic — `parseTextStmt` trims leading whitespace.

---

## Logging File Path Resolution

### Problem

The `logging: { file: ... }` path was previously interpreted relative to the process CWD (where the CLI is invoked). This meant a scenario file had to know the invocation directory to use a relative path, making the examples non-portable and the common pattern (`file: scenario.jsonl`) landing in the wrong place when invoked from outside the `examples/` directory.

### Decision

Log file paths in YAML scenarios are now resolved relative to the YAML file's own directory — the same convention used by `import:`. The resolution happens in the YAML parser's `logging:` case using `path.resolve(baseDir, body.file)`. The resulting absolute path is stored in the AST and passed directly to the logger.

**Consequence for examples**: each example now specifies its own name as the log file (e.g. `examples/parallel.yaml` uses `file: parallel.jsonl`). The log file always appears alongside the scenario file regardless of where the CLI is invoked.

**REPL**: the REPL has no associated file, so log file paths entered interactively are still relative to CWD. This is the correct and expected behaviour for an interactive session.

---

## Implementation Phase 6: For Loops

### Design

`for:` loops iterate over a range or list of values, executing a body of steps for each value. The loop variable is substituted into string fields of body steps using `{varname}` syntax. Two execution modes are supported:

- **Sequential** (`parallel: false`, the default): iterations run one after another.
- **Parallel** (`parallel: true`): all iterations run concurrently with an implicit barrier at the end (`for-parallel` in REPL syntax).

### Variable binding via `{varname}` interpolation

Rather than introducing scoped environments or threading `vars` through every handler signature, `applyVars(stmt, vars)` pre-processes the AST node for each iteration before passing it to `executeStmt`. The function returns a shallow copy with all string fields interpolated. For parallel iterations, each iteration captures its own frozen `vars` snapshot in the closure, preventing cross-iteration clobbering even though all iterations share the same `ExecutionContext`.

`{varname}` in string fields (e.g. `name: "tx{i}"`, `from: "{wallet}"`) expands to the loop variable's current value. Unknown `{varname}` references are left unchanged.

### `ForRange` discriminated union

```typescript
type ForRange =
  | { kind: 'range'; lo: number; hi: number; step: number }
  | { kind: 'list';  values: string[] };
```

**YAML syntax:**
```yaml
in:
  range: { hi: 10 }          # 0..9, step 1 (lo and step optional)
  range: { lo: 2, hi: 8 }    # 2..7, step 1
  range: { lo: 0, hi: 9, step: 3 }  # 0, 3, 6
  list: [alice, bob, charlie]
```

**REPL syntax:**
```
for i in range(10)
for i in range(2, 8)
for i in range(0, 9, 3)
for wallet in list alice bob charlie
for-parallel wallet in list alice bob charlie
```

### Nesting restriction

`for:`, `parallel:`, and `import:` are rejected inside loop bodies (and `parallel:` bodies) with a parse error. This keeps the execution model flat and avoids combinatorial complexity. Nesting may be reconsidered in a future iteration.

### Wallet concurrency constraint (parallel for)

The same constraint as `parallel:` applies: each iteration of a `for-parallel` loop must use a distinct wallet. The loop variable typically satisfies this naturally (e.g. iterating over `[worker0, worker1, worker2]`).

### `yaml-to-repl` converter

`for:` steps are emitted as `for [var] in [range] / for-parallel [var] in [range]` followed by indented body steps and `end`. Range is converted back to text form (`range(n)`, `range(lo, hi)`, `range(lo, hi, step)`, or `list v1 v2 ...`).

### Schema update

`BodyStep` is introduced as a subset of `Step` that excludes `import:`, `for:`, and `parallel:`. Both `parallel:` and `for:` body steps now reference `BodyStep` rather than `Step`.

## Implementation Phase 7: Defer Statement

### Motivation

`parallel-for.yaml` demonstrates a pattern where a temporary wallet (`carol`) is created mid-scenario. Without cleanup, any failure after the `new-wallet` step strands funds in carol's wallet. A `defer:` statement provides Go-style try/finally semantics scoped to the whole scenario.

### Semantics

- `defer:` takes a list of steps (the cleanup body) and registers them in `ExecutionContext.deferredSteps`.
- `executeScenario` wraps the main step loop in `try/finally`; the finally block iterates `deferredSteps` in **LIFO order** (last registered = first executed), matching Go's `defer` stack behavior.
- Each deferred step is individually error-isolated: a failure in one deferred step is logged as a warning but does not prevent subsequent deferred steps from running.
- Multiple `defer:` blocks in a single scenario accumulate: steps from the first `defer:` run last.
- In the REPL, deferred steps run when the session closes (Ctrl-D / `exit`).

### Restrictions

`for:`, `parallel:`, and `defer:` are not allowed inside a `defer:` body (nesting not supported). `import:` **is** allowed inside `defer:` bodies (useful for shared cleanup files).

### REPL syntax

```
mn> defer
mn defer>   sweep from carol to alice
mn defer> end
```

The REPL accumulates body lines exactly like `parallel` and `for` blocks. The `defer` block is executed immediately on `end` (registering the steps); the steps themselves run at REPL close.

### Schema

`DeferStep` added to `Step.oneOf`. A new `DeferBodyStep` definition (same as `BodyStep` plus `ImportStep`, minus `ForStep`/`ParallelStep`/`DeferStep`) is used for defer body validation.

### yaml-to-repl

`defer:` is emitted as `defer` / indented body / `end`, consistent with `parallel:`.

## Fast-Sync Pre-Seeding for New Wallets

### Problem

The Midnight SDK offers no "start from tip" API. When `startAndSync()` is called for a wallet with no local cache, it calls `startWithSecretKeys()` which walks the entire chain from genesis — potentially many minutes for a mature testnet. This makes `new-wallet:` followed by any sync operation (explicit `wait: synced:` or implicit auto-sync on `send`) very slow in practice.

### Approach

`preSeedSyncState(newWallet, reference, network)` synthesises valid "empty at the current tip" serialised wallet states for all three SDK sub-wallets (shielded, unshielded, dust) and writes them to disk. Concretely, it:

1. Serialises the reference wallet's three facades to extract the current chain `offset` and `protocolVersion` (both opaque bigints encoded as decimal strings by Effect Schema).
2. Constructs minimal snapshots for the new wallet's public keys: an empty `ZswapLocalState`, empty `availableUtxos`/`pendingUtxos`, and an empty `DustLocalState(dustParams)`.
3. Saves all three `.dat` files to the new wallet's cache directory.

When `startAndSync()` subsequently runs, it finds the `.dat` files and calls `restore()` instead of `startWithSecretKeys()`. The wallet connects to the chain at the tip and declares itself synced within seconds.

`preSeedSyncState` is a no-op if the cache already contains state files, making it safe to call redundantly.

### Restriction: new wallets only

Pre-seeding is **only ever applied to wallets whose address was generated by the app** (`isNew: true`, set only in `generateWallet()`). Wallets imported from a user-supplied mnemonic (Lace, Midnight Wallet, etc.) may have prior on-chain history; pre-seeding would cause those transactions to be permanently invisible. Even if no local cache files exist, imported wallets must sync from genesis.

The `isNew` flag is set on `WalletInstance`:
- DSL: `generateWallet()` sets `isNew: true`; `deriveKeys()` always sets `isNew: false`
- TUI: Keys.tsx tags the `add-passphrase` step with `isNew: true` for the create flow and `isNew: false` for the import flow; this propagates to `useWalletSync` via `useWallet.isActiveWalletNew`

### Lazy callback: `preSeedFn`

The timing challenge: `new-wallet:` runs before other wallets have started syncing (no facade available), but `startAndSync()` is called later (at the first `wait: synced:`, `send:`, etc.) when facades are running. Pre-seeding must therefore be deferred.

`WalletInstance.preSeedFn: (() => Promise<void>) | null` is a lazy callback:
- Set at `new-wallet:` time by `executeNewWallet`, closing over `ctx` to find a reference wallet at call time
- Invoked by `startAndSync()` in `wallet.ts` before any sync logic runs, then immediately cleared
- Covers **all** call sites — both explicit (`wait: synced:`) and implicit (`sendTokens`, `designateForDust`, etc.)

The TUI sets `preSeedFn` in `useWalletSync` when `isNew=true`, using `instanceRef.current` (the previously active wallet) as the reference.

### Fallback

If no reference wallet with a running facade is available when `preSeedFn` fires, `preSeedSyncState` returns early and `startAndSync` falls through to the normal genesis sync. Pre-seeding is best-effort.

## Empty-Reference Cache for Fast New-Wallet Sync

### Problem

New wallets created by `new-wallet:` (or in the TUI) were slow to sync because all three sub-wallets started from genesis:

- **Shielded** — must replay the full ZSwap commitment tree (~6,500+ events)
- **Unshielded** — must scan all transaction history
- **Dust** — must replay the full dust commitment tree (~263,000+ events); the dominant cost

Running three wallets in parallel (as in `load-test.yaml`) caused 3+ GB memory usage and OOM crashes.

### Approach: Empty-Reference Cache

A dedicated "empty reference" wallet is maintained on disk at:

```
{XDG_CACHE_HOME|~/.cache}/mn-tui/empty-ref/{network}/
  mnemonic.txt     — plain text; safe because funds are NEVER sent here
  shielded.dat     — serialised ShieldedWallet state at chain tip
  unshielded.dat   — serialised UnshieldedWallet state at chain tip
  dust.dat         — serialised DustWallet state at chain tip
```

On first use this wallet syncs from genesis (one-time cost). On subsequent runs it restores from the saved state and syncs only the delta since last use. The result is made available in-process via `ensureEmptyRefCache(network)` with a singleton Promise per network so concurrent `new-wallet` calls share a single sync.

### How Pre-Seeding Uses the Empty Reference

`preSeedSyncState(newWallet, network)` builds wallet-specific snapshots:

| Sub-wallet | State blob source | Personal data |
|---|---|---|
| Shielded | Reference's `ZswapLocalState` hex (global tree, no coins) | New wallet's `publicKeys`; empty `coinHashes` |
| Unshielded | Empty `{ availableUtxos: [], pendingUtxos: [] }` | New wallet's `publicKey`; reference's `appliedId` cursor |
| Dust | Reference's dust blob directly | None needed — `dustCfg.dustSecretKey` governs future events |

The dust blob is safe to copy because the reference wallet is empty: its personal dust coin records are empty, so only the global commitment tree is present.

### Persistent vs. Ephemeral Wallets

- **Wallets with `cachePaths.syncState`** (TUI, explicitly configured DSL wallets): states are written to disk. `startAndSync` reads them via `loadSyncState` on the next run.
- **Ephemeral DSL wallets** (no `cache_paths:` — e.g. `new-wallet: carol`): states are stored in `instance.seedStates` (new in-memory field on `WalletInstance`). `startAndSync` consumes them once via the `else if (seedStates?.*)` branches. No disk space used.

### Feature Flag

`EMPTY_REF_CACHE_ENABLED` in `src/core/wallet.ts`. Set to `false` to revert to genesis sync for all new wallets.

## `destroy-wallet` Statement

Sweeps all funds to a specified destination, waits for the sweep transaction to confirm, stops the wallet facade, then deletes the on-disk sync-state cache directory. The cache is only deleted after confirmation, guaranteeing funds are not stranded if the transaction fails.

```yaml
- destroy-wallet:
    wallet: worker0
    to: alice
    name: destroy_worker0   # optional — bind for wait confirmed
```

Text/REPL syntax: `destroy-wallet <wallet> to <dest> [as <name>]`

If the wallet has no funds (sweep is a no-op), the cache is still deleted.

## REPL Output Syntax Coloring (deferred)

The REPL and DSL CLI currently emit all structured output through the logger, which colors lines by log level only (e.g. `INFO` in green, `WARN` in yellow). A richer coloring scheme would improve readability during interactive sessions.

### Proposed scheme

Each log line produced by an executor function has three visually distinct parts:

| Part | Example | Proposed color |
|---|---|---|
| Command name (prefix before `:`) | `inspect:` | **bold cyan** |
| Summary text (after `:`, before the data object) | `wallet "demo" on preprod` | default / white |
| Structured data (the YAML-style key/value block) | `unshielded: "mn_addr…"` | dim / grey |

Log level badges (`INFO`, `WARN`, etc.) retain their existing coloring and continue to appear at the left margin.

### Implementation path

The cleanest approach is to add an optional `style` hint to the logger's call signature rather than adding ANSI codes at every call site:

1. **`src/core/logger.ts`** — add an optional third argument (or a tagged-template helper) that wraps the message prefix in the command-name color and dims the data keys.
2. **`src/dsl/runtime/executor.ts`** — update the handful of `logger.info(…)` calls that follow the `command: summary` convention to opt in to the new style. No change needed for calls that don't follow that pattern.
3. **`src/dsl/repl.ts`** — no changes needed; the logger handles rendering.

ANSI codes should be suppressed when stdout is not a TTY (i.e. when output is piped or redirected). Node's `process.stdout.isTTY` is the standard gate.

### Scope note

This is a pure presentation change with no effect on the AST, parser, executor logic, or file formats. It can be implemented incrementally: adding coloring to a single executor function at a time is safe.

## SIGINT (Ctrl-C) in the REPL

### Current behaviour

`readline.createInterface` is created with `terminal: true` and no `'SIGINT'` handler registered. Node.js readline's built-in default for an unhandled `SIGINT` is to call `rl.close()`, which fires the `'close'` event. The `close` handler runs all registered `defer:` groups in LIFO order and then resolves the outer `startRepl()` Promise, after which `cli.ts` calls `process.exit(0)`.

Consequence:
- **Ctrl-C at the `mn>` prompt** — clean exit, deferred steps run normally.
- **Ctrl-C while a command is running** — readline closes immediately. The deferred steps begin executing. But the in-flight async command (`executeStmt`) is still running as a dangling Promise, concurrently with the deferred steps. When the in-flight command eventually resolves or rejects, it calls `rl.resume()` / `rl.prompt()` on the closed interface (no-ops). The process exits after `process.exit(0)` is called at the end of `close`, regardless of the dangling command's fate.

### Why "interrupt current command" is unsafe for transaction operations

The SDK does not provide command-level atomicity. A transaction operation (`send`, `deploy`, `mint`, `designate`, `sweep`) passes through three stages:

1. **Balancing** — `stateRef.modifyEffect` atomically updates the unshielded wallet's in-memory state: the inputs selected by `makeTransfer → #prepareOffer → CoreWallet.spendUtxos` are moved from `availableUtxos` to `pendingUtxos`. This happens before any network call.
2. **Proving** — the ZK proof is computed locally (CPU-intensive, 30–60 s). Network has not been touched yet.
3. **Submission** — the signed, finalised transaction is submitted to the relay node via WebSocket.

Interrupting at any of these stages leaves the wallet in a state that cannot be cleaned up without the transaction object (needed for `facade.revertTransaction`) or a full restart:

- Interrupt during **balancing**: inputs are pending in `stateRef`. No external API exists to roll back a `stateRef.modifyEffect` call after it has returned.
- Interrupt during **proving**: same pending-inputs problem; proof server connection is leaked.
- Interrupt during **submission**: the transaction may or may not have reached the relay. The inputs are pending. Whether the transaction eventually confirms on-chain cannot be determined without an external indexer query.

In all three cases, the wallet facade's in-memory state is inconsistent until either (a) the transaction confirms and `applyUpdate` clears the pending set, or (b) the facade is stopped and restarted, which triggers a fresh subscription and reconciles pending state against confirmed chain state.

**Polling-only operations** (`wait synced`, `wait confirmed`, `wait dust`, `wait night`) are safe to interrupt. They modify no wallet state — they only read from the indexer or from the running facade's observable. Interrupting a polling loop via a shared `AbortController` / cancellation token is technically feasible and would not leave the system inconsistent.

### Recommendation

The cleanest safe augmentation — without a full refactor to thread `AbortController` through all executor functions — is a **two-press escape hatch**:

- First Ctrl-C: print `\n^C (press again to force-exit; deferred steps may be skipped)` and set a flag.
- Second Ctrl-C within ~3 s: call `rl.close()` immediately, exiting without waiting for any in-flight command.
- If no second Ctrl-C arrives, clear the flag.

This matches the behaviour of many long-running CLI tools (e.g. `git push`, certain `npm` commands). Users who need a clean exit simply wait for the current command to finish; users who need to force-quit can do so at the cost of possibly skipping deferred cleanup and leaving a pending wallet state.

Implementing selective interrupt only for polling operations (without the two-press pattern) is also feasible via a module-level `AbortController` that `waitForConfirmation`, `waitForDustBalance`, and `waitForNightBalance` check at each poll interval. This would let Ctrl-C unblock a long `wait confirmed` or `wait dust` without touching transaction state.

Both augmentations are deferred pending user demand.
