# Lessons Learned

Running log of problems encountered and their resolutions. Add entries as issues arise during development.

---

## 1. 2026-04-30: `/usr/bin/env` missing in Nix container

**Context**: First `npm install` in the Nix-based Podman container.

**Problem**: npm post-install scripts (including `node-gyp-build` for `classic-level`) fail with `bad interpreter: No such file or directory` because they use `#!/usr/bin/env node` as their shebang, and `/usr/bin/env` does not exist in the Nix store layout. `/usr` is also read-only inside the container, so we cannot create a symlink there.

**Resolution**:
- Use `npm install --ignore-scripts` to skip post-install scripts. Native packages like `classic-level` ship with prebuilt binaries that load correctly at runtime without needing to rebuild.
- In `package.json` scripts, invoke tooling via `node node_modules/...` rather than the `.bin/` wrappers, which also have the same shebang problem. Example:
  ```json
  "typecheck": "node node_modules/typescript/bin/tsc --noEmit",
  "start":     "node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts"
  ```

**Implication**: Always use `npm install --ignore-scripts` in this environment. Document in CLAUDE.md.

---

## 2. 2026-04-30: WalletFacade keeps Node.js event loop alive

**Problem**: After a scenario completes all steps, the process hangs indefinitely. The WalletFacade maintains active WebSocket subscriptions to the indexer and relay node. These prevent the Node.js event loop from draining naturally.

**Resolution**: Call `process.exit(0)` explicitly after `executeScenario()` returns (and after `startRepl()` resolves on EOF/`exit`). There is no public `facade.stop()` or `facade.destroy()` API in the current SDK version.

---

## 3. 2026-04-30: Sync state cache location — container vs host

**Context**: Running the DSL in a Nix devshell on the host while using a separate `podman exec` root shell to inspect/copy files inside the container.

**Problem**: Wallet sync state files were copied to `/home/claude/.cache/mn-tx/` inside the Podman container (as root). The Nix devshell runs on the host where `/home/claude/.cache/mn-tx/` is a different filesystem. `fs.existsSync` returned `false` for the files even though `ls` inside the container showed them present.

**Diagnosis**: The stateDir path in the logs (`/home/bbush/.cache/mn-tx/...`) confirmed the devshell's `os.homedir()` resolves to the host home directory, not the container's. The two environments share `/extra/` via a bind mount but not `/home/`.

**Resolution**: Copy files from inside the container to the host using `podman cp`:
```bash
podman cp <container>:/home/claude/.cache/mn-tx/minuit/sync-state/shielded.dat \
          ~/.cache/mn-tx/minuit/sync-state/shielded.dat
```
Alternatively, point `cache_paths.sync-state` to a path under `/extra/` that is bind-mounted and accessible from both environments.

---

## 4. Wallet sync state: three wallets serialized separately

**Problem:** `WalletFacade` wraps three distinct wallet instances (shielded, unshielded, dust). Each exposes `serializeState()` / `.restore()` but they have different constructor signatures and restore paths (see item 14 below). There is no single facade-level `serializeState()`.

**Approach:** Serialize/restore each wallet independently in `src/core/wallet.ts`. Cache files are stored at:

```
~/.cache/mn-tx/<wallet-name>/sync-state/{shielded|unshielded|dust}.dat
```

The unshielded address (deterministic from the public key) scopes the sync-state directory so no extra persistent identifier is needed. Stale/incompatible cache entries are detected by a try/catch around the restore call; on any error the cache file is deleted and a fresh sync starts.

**Historical note:** The former `arc-mn-tui` repo used a different layout under `~/.cache/mn-tui/sync-state/{network}/`:
```
{unshielded-address}-shielded.state
{unshielded-address}-unshielded.state
{unshielded-address}-dust.state
```
The serialized content is compatible — both use the same SDK `serializeState()`/`restore()`. To migrate, copy and rename:
```bash
SRC=~/.cache/mn-tui/sync-state/preprod/<address>
DST=~/.cache/mn-tx/<name>/sync-state
cp "$SRC-shielded.state"   "$DST/shielded.dat"
cp "$SRC-unshielded.state" "$DST/unshielded.dat"
cp "$SRC-dust.state"       "$DST/dust.dat"
```

---

## 5. 2026-05-01: `wait confirmed` hangs for mint transactions

**Problem**: `wait confirmed` polled indefinitely for a txHash returned by `callTx.mint()`, even though the Midnight Explorer showed the transaction confirmed immediately.

**Root cause**: `facade.submitTransaction()` returns a 33-byte identifier (66 hex chars), which maps to GraphQL field `{ identifier: txHash }`. But `callTx.mint()` (and `callTx.*` in general) returns a 32-byte hash (64 hex chars), which must be queried with `{ hash: txHash }`. We were always using `{ identifier: ... }`, so the GraphQL query never matched mint transactions.

**Resolution**: Auto-detect hash format by checking hex length:
```typescript
const offset = txHash.replace(/^0x/, '').length === 66
  ? { identifier: txHash }
  : { hash: txHash };
```

**Implication**: Any new transaction-producing operation must be checked: does it come from `facade.submitTransaction()` (33-byte identifier) or from `callTx.*` (32-byte hash)?

---

## 6. 2026-05-01: Contract raw state — ChargedState is an opaque WASM object

**Problem**: Querying contract state without a `managed:` path (raw mode) threw `TypeError: The first argument must be of type string or an instance of Buffer... Received an instance of ChargedState`. A subsequent attempt using `Buffer.from(state.serialize())` still failed (no `serialize()` on `ChargedState`). Passing the object to the recursive `serializeContractState()` helper printed only `{ __wbg_ptr: 1250824 }`.

**Root cause**: `ChargedState` and `ContractState` are WASM-bindgen objects from `@midnight-ntwrk/ledger-v8` / `@midnight-ntwrk/onchain-runtime-v3`. Their only enumerable JS property is `__wbg_ptr` (a WASM heap pointer). They do not implement `Symbol.iterator` or expose their fields as JS properties.

**Correct resolution**: Use the `StateValue` API. `ChargedState.state` returns a `StateValue` WASM object; `StateValue.encode()` returns a plain JS value (object/array/primitive) regardless of the state's runtime shape. Pass that to `serializeContractState()`:
```typescript
const stateValue = charged.state;
const encoded    = stateValue.encode();
return serializeContractState(encoded);
```
The managed case is unaffected — it calls the compiled contract's `ledger()` function which accepts the `ChargedState` directly via WASM.

**How to discover**: Inspect the WASM-bindgen JS wrapper at `node_modules/@midnight-ntwrk/onchain-runtime-v3/midnight_onchain_runtime_wasm_bg.js`. Every WASM class lists its methods explicitly. `ChargedState` exposes `.state` (returns `StateValue`) and `.toString(compact?)`. `StateValue` exposes `.encode()` (returns `any`) and `.decode(any)` — the right round-trip API.

---

## 7. 2026-05-01: Intermittent "Transaction submission error"

**Problem**: Occasional `Transaction submission error` during `deploy` or `mint`, apparently not reproducible on retry.

**Context**: Failures were observed while using the official Midnight preprod services (indexer, relay, proof server), which may have been under load at the time. They did not recur when using a local node.

**Resolution**: Wrapped `deployContract()` and `callTx.mint*()` calls in a `withRetry` helper (2 attempts, 10-second delay). One retry is sufficient for the observed transient failures.

**Implication**: Any new network-touching operation should be evaluated for whether it warrants retry wrapping.

---

## 8. 2026-05-04: "root should be in the arena" — stale sync state causes deploy/send rejection

**Symptom**: Contract deployment (and possibly `send`, `designate`) fails at submission with:
```
1002: Verification Error: Runtime error: ... root should be in the arena ...
BackendLoader::get(): key <hash> not in storage arena.
Are you sure you persisted this key or one of its ancestors?
```
The error originates in `midnight_node_ledger::host_api::ledger_8` during `validate_transaction` → `get_transaction_cost`.

**Root cause**: The Midnight node prunes old state trie roots. When the wallet facade is restored from a cached sync state that is several blocks old, the transaction it builds internally references the old restored-from root. Even though the facade re-syncs to the current tip (emitting `isSynced=true` after a few emissions), the balanced transaction is anchored at the stale restore root, which has since been pruned from the node. The node rejects it immediately at submission. Retrying will never succeed — the root is gone.

**Resolution**: Evict the stale sync state and let the wallet re-sync fresh from the current tip:
```bash
rm ~/.cache/mn-tx/<wallet-name>/sync-state/*.dat
```
The next run falls back to a full sync, anchors the transaction at the current chain tip, and the deployment succeeds.

**Rule**: If a deploy/send fails with `storage arena` and all retries are exhausted, the sync state cache is the first thing to evict. This is distinct from transient `Transaction submission error` failures, which retrying can resolve.

---

## 9. 2026-05-04: chain-tip GraphQL field is `block.height`, not `blockchainState.height`

**Problem**: The initial `chain-tip` query used `query { blockchainState { height } }`. The live preprod indexer returned `Unknown field "blockchainState" on type "Query"`.

**Root cause**: The Midnight indexer v4 GraphQL schema exposes `block { height }` at the top level, not `blockchainState`. This was confirmed by examining `src/hooks/useMidnightNode.ts`, which uses `{ block { height } }` for its indexer height polling.

**Resolution**: Updated `CHAIN_TIP_QUERY` in `src/core/wallet.ts` to `{ block { height } }` and updated the response path from `json.data.blockchainState.height` to `json.data.block.height`.

---

## 10. 2026-05-01: `callTx.*` results contain two distinct hash fields — always use `txId`

**Problem**: `callTx.mint()` (and other `callTx.*` operations) return a result whose `public` object spreads the return value of `watchForTxData`. That object contains **two different hash fields**:

- `txId` — the 33-byte `TransactionIdentifier` (66 hex chars) originally returned by `facade.submitTransaction()` inside the SDK
- `txHash` — the 32-byte `transaction.hash` (64 hex chars) from the indexer's GraphQL `transactions` response

We were reading `result.public.txHash` (32 bytes) for mint operations, while `sendTokens`, `designateForDust`, and `dedesignateFromDust` all store the 33-byte identifier from `facade.submitTransaction()` directly. This inconsistency required a fragile length-sniffing workaround in `waitForConfirmation`.

**Resolution**: Always read `result.public.txId` from `callTx.*` results. Every hash stored in `ExecutionContext.txs` is now a uniform 33-byte `TransactionIdentifier`, and `waitForConfirmation` unconditionally queries with `{ identifier: txHash }`.

**How to verify**: Inspect `node_modules/@midnight-ntwrk/midnight-js-indexer-public-data-provider/dist/index.cjs`, function `watchForTxData`. The returned object explicitly includes both `txId` (passed in as the argument) and `txHash: transaction.hash` (read from the GraphQL result).

**Rule**: When consuming a `callTx.*` or `deployContract` result, use `.public.txId` for any purpose that requires querying the indexer (e.g. `wait confirmed`). The `.public.txHash` field is a 32-byte block-level hash only useful for cross-referencing with block explorers.

---

## 11. 2026-05-05: Burning shielded fungible tokens requires a contract circuit

**Context**: Investigating how to implement a "burn" operation for the fungible-token contract using `shieldedBurnAddress()` from the Compact standard library.

**What `shieldedBurnAddress()` is**: A Compact standard-library circuit function that returns `Either<ZswapCoinPublicKey, ContractAddress>` — a specific ZswapCoinPublicKey that the Midnight ledger treats as a guaranteed burn sink. Any shielded coin created with this address as recipient is immediately and permanently destroyed by the protocol.

**Why it requires a contract change**: `shieldedBurnAddress()` is **circuit-only** — it cannot be called from JavaScript. It is not exported by `ledger-v8`, `compact-runtime`, or `onchain-runtime-v3`. To burn user-held tokens, a `burn` circuit must be added to the contract. The circuit calls `mintShieldedToken(..., shieldedBurnAddress())`, which the wallet SDK balances by providing the caller's existing coins as inputs.

**Proposed `burn` circuit**:
```compact
export circuit burn(amount: Uint<64>, token_id_bytes: Bytes<32>): [] {
    const disclosed_amount   = disclose(amount);
    const disclosed_token_id = disclose(token_id_bytes);
    total_supply = (total_supply - disclosed_amount) as Uint<64>;
    mint_nonce   = (mint_nonce + 1) as Uint<64>;
    mintShieldedToken(
        disclosed_token_id, disclosed_amount,
        (mint_nonce as Field) as Bytes<32>,
        shieldedBurnAddress()
    );
}
```

**Implication**: Burning requires redeploying a new contract instance — existing deployed contracts cannot be upgraded.

---

## 12. 2026-05-05: DUST coin provenance is opaque by design — privacy property of the DUST system

**Context**: Building the Designate screen to show which NIGHT UTXOs are generating DUST for a wallet, including cross-wallet designations.

**Observation**: The dust wallet SDK (`wallet-sdk-dust-wallet`) exposes each DUST coin via `availableCoinsWithFullInfo()` with a `token.backingNight: DustInitialNonce` field (an opaque string) and `token.owner: DustPublicKey` (a bigint). Neither field identifies the backing NIGHT UTXO (`intentHash#outputNo`) or the NIGHT holder's unshielded address.

**Root cause**: This is a deliberate privacy property. A NIGHT holder designates to a *dust public key* (the receiver's key). The designation transaction is publicly visible on-chain, but the DUST wallet's internal state does not re-expose this link. From the DUST receiver's perspective, they cannot determine which specific NIGHT UTXO or unshielded address is generating their DUST.

**Practical implication**: The Designate screen can show the backing NIGHT amount (`coin.maxCap / nightDustRatio`), registration date (`token.ctime`), and whether the backing NIGHT has been spent (`dtime`), but cannot show the NIGHT holder's address or UTXO identity without an additional indexer query — which is out of scope for the current wallet-state-only approach.

**Note on spent coins**: DUST coins whose backing NIGHT UTXO has been spent (`dtime` set) have `maxCap = 0` and `rate = 0` — they contribute nothing to generation capacity and should be filtered out of the contributor list.

---

## 13. `ledger-v7` 7.0.0/7.0.1 — `ZswapChainState::tryApply` panic ✅ RESOLVED

**Problem:** `@midnight-ntwrk/ledger-v7` 7.0.0 and 7.0.1 contain a bug in the Rust WASM layer where `MerkleTree::collapse` panics on any non-empty tree when the code tries to produce shielded outputs (e.g. during minting, shielded transfers, or contract deployment). This manifests as an uncaught exception thrown from deep inside the WASM bundle with no useful stack trace.

**Impact:** Shielded minting and any transaction that creates a shielded output will crash unless the workaround is in place.

**Status:** Fixed in `ledger-v7` 7.0.2+ and not present in `ledger-v8`. The project uses `ledger-v8 ^8.0.3` (via `wallet-sdk-facade ^3.0.0`). The monkey-patch was removed from `src/hooks/useWalletSync.ts` and `src/night-tps.ts` on 2026-04-20.

**Reference:** https://github.com/geofflittle/tryapply-crash-repro

---

## 14. `signTransactionIntents` required for deployment (not documented)

**Problem:** `deployContract` from `@midnight-ntwrk/midnight-js-contracts` calls `walletProvider.balanceTx` with a transaction that contains unshielded transaction intents (segments of a balanced recipe that need to be signed with the NightExternal key). The SDK does not document that the `balanceTx` callback must explicitly sign these intents before returning. If it doesn't, the deployment transaction is submitted with unsigned intents and rejected by the node.

**Workaround:** Ported `signTransactionIntents` from the `shielding-contracts` reference implementation (see `src/core/wallet.ts`). This function iterates over `tx.intents`, deserializes each intent with the correct proof marker, signs it with the NightExternal key, and reattaches the signed intent. Both `fallibleUnshieldedOffer` and `guaranteedUnshieldedOffer` paths must be handled.

**Note:** This is fragile because it depends on internal ledger serialization details (`Intent.deserialize`, `addSignatures`). If the ledger format changes in a future SDK version, this code will need to be updated.

---

## 15. `registerNightUtxosForDustGeneration`: do not call `balanceUnprovenTransaction`

**Problem:** Two separate bugs caused DUST registration ("Designate") to fail:

1. **Raw string for dust receiver**: The 4th argument to `registerNightUtxosForDustGeneration` must be a `DustAddress` object (or `undefined`), not a raw Bech32m string. Passing a string caused the SDK to embed invalid bytes in the transaction, which the node rejected. Fix: parse via `MidnightBech32m.parse(addr).decode(DustAddress, networkName)`.

2. **`balanceUnprovenTransaction` hangs**: Unlike deregistration (which sets `allowFeePayment=0n` and needs an explicit fee-balancing step), `registerNightUtxosForDustGeneration` returns an **already-proven** recipe (`{type, transaction}`) — the fee is covered by future DUST accrual. Calling `balanceUnprovenTransaction` on it causes the proving server to hang indefinitely. Fix: pass `recipe` (not `recipe.transaction`) directly to `finalizeRecipe`.

**Correct registration flow:**
```typescript
const recipe    = await facade.registerNightUtxosForDustGeneration(utxos, pubKey, signFn, dustReceiverObj);
const finalized = await facade.finalizeRecipe(recipe);
const txHash    = await facade.submitTransaction(finalized);
```

**Correct deregistration flow (needs balance step):**
```typescript
const recipe         = await facade.deregisterFromDustGeneration(utxos, pubKey, signFn);
const balancedRecipe = await facade.balanceUnprovenTransaction(recipe.transaction, keys, opts);
const finalized      = await facade.finalizeRecipe(balancedRecipe);
const txHash         = await facade.submitTransaction(finalized);
```

---

## 16. DUST balance frozen between chain events

**Problem:** `dustWalletState.walletBalance(now: Date)` is a time-dependent computation (DUST accrues continuously by rate × elapsed time), but the wallet facade's RxJS state observable only emits when the chain advances or the coin set changes. In a fully-synced steady state the observable can be silent for minutes, causing the displayed DUST balance on the Dashboard to appear frozen even though it is actually increasing.

**Workaround:** Expose a `refreshDustBalance()` callback from `useWalletSync`. This re-calls `walletBalance(new Date())` without waiting for a state emission and updates the React state if the value changed. The Dashboard calls this callback inside a `useEffect([node])` — i.e. on every chain-section poll (~6 s) — so the DUST display updates on the same clock as the chain section without requiring a separate independent timer (which caused flickering).

---

## 17. Stale DUST generation data after cross-wallet registration

**Problem:** After registering NIGHT UTXOs to direct DUST to a *different* wallet, the SDK's `availableCoinsWithFullInfo(now)` on the dust wallet still returns the registered coins from this wallet with their rate and fill time. The dust wallet has no API to determine whether it is actually the *receiver* of the DUST. As a result, the DUST Generation box shows a positive accrual rate and fill time even though no DUST is arriving.

**Workaround:** Maintain a rolling 60-second window of `walletBalance(now)` samples. If UTXOs are registered but no sample in the window shows an increase relative to the first sample, set `dustAccruing = false`. The DustMonitor hides the rate/fill-time columns and shows a red warning instead. The heuristic resets when the wallet is reloaded.

**Limitation:** The 60-second window means it takes up to a minute after app launch to confirm cross-registration. During that window `dustAccruing` is `null` and the potentially-misleading stats are shown. This is acceptable given the absence of any SDK API for cross-registration detection.

---

## 18. Wallet constructor configs differ; `DustWallet` type export omits `indexerClientConnection`

**Problem:** All three wallet types look similar on the surface but each requires a distinct config object and key-import API:

- `ShieldedWallet(cfg)` accepts `{networkId, indexerClientConnection, provingServerUrl, relayURL}`.
- `UnshieldedWallet(cfg)` accepts `{networkId, indexerClientConnection, txHistoryStorage}`; does NOT accept `provingServerUrl` / `relayURL`.
- `DustWallet(cfg)` accepts `{networkId, costParameters, indexerClientConnection}`.

**DustWallet type trap:** The exported `DefaultDustConfiguration` type is `{networkId, costParameters}` only — `indexerClientConnection` is absent from the type but is accessed at runtime by the wallet's sync service (`Sync.js:98`). Omitting it causes `TypeError: Cannot read properties of undefined (reading 'indexerHttpUrl')` on the first sync attempt. Always pass `indexerClientConnection` even though TypeScript will not warn you.

Additional differences:
- `UnshieldedWallet` requires an explicit `txHistoryStorage` (we use `InMemoryTransactionHistoryStorage`, so history is lost on restart).
- Keys are imported via `startWithPublicKey(PublicKey.fromKeyStore(keystore))` rather than `startWithSecretKeys(…)`.
- The restore path for each wallet uses the same reduced config as the factory call.

Mixing up the configs causes silent failures or cryptic TypeScript errors.

---

## 19. Bech32 addresses are network-specific

**Problem:** Midnight addresses encode the network name in the Bech32 human-readable part (`mn_addr_preprod1…`, `mn_addr_preview1…`, `mn_addr_mainnet1…`). An address derived for preprod is syntactically invalid on preview and vice versa. Early config designs stored a single flat set of addresses per wallet, which showed the wrong addresses after switching networks.

**Resolution:** Store addresses in a `Partial<Record<NetworkName, WalletAddresses>>` map inside each `PersistedWallet`. When the user switches networks, if the wallet's mnemonic is cached in session memory, the missing addresses for the new network are derived automatically and persisted. If the mnemonic is not cached (wallet locked), the Keys screen shows a prompt to unlock so the addresses can be derived.

---

## 20. `globalThis.WebSocket` must be set manually in Node.js

**Problem:** The wallet SDK internals use `globalThis.WebSocket` for GraphQL subscriptions. Node.js 20+ ships with a native `WebSocket` but it is not exposed on `globalThis` by default. The wallet silently fails to subscribe to the indexer unless the global is set.

**Fix (one line, near the top of `src/core/wallet.ts`):**

```typescript
import { WebSocket } from 'ws';
(globalThis as any).WebSocket = WebSocket;
```

---

## 21. Shielded batch transfers of multiple token types fail with `Wallet.InsufficientFunds`

**Problem:** Calling `facade.transferTransaction` with multiple entries (each with a different shielded token ID) fails with `Wallet.InsufficientFunds` thrown inside `wallet-sdk-shielded/dist/v1/Transacting.js`. The same call succeeds when only one token type is included.

**Likely cause:** The shielded ZK circuit has a fixed number of coin-input slots. Batching N different token types requires N independent coin selections; once the total exceeds the circuit capacity the coin selector throws `InsufficientFunds`.

**Status:** Confirmed on preprod. Batches of 1 or 2 shielded token types succeed; 5 fail. The threshold between 2 (works) and 5 (fails) is unknown. The TUI shows a warning when a draft batch exceeds this limit.

---

## 22. `deployContract` requires a `levelPrivateStateProvider` even for simple contracts

**Problem:** The `deployContract` helper from `@midnight-ntwrk/midnight-js-contracts` expects a full `walletProvider` including a `privateStateProvider` backed by a LevelDB store. Passing `undefined` or an in-memory stub causes a runtime failure when the contract deployment tries to write its initial private state.

**Fix:** Use `levelPrivateStateProvider` with a directory path scoped to the contract address or a temp dir. In `src/core/wallet.ts` we use `os.tmpdir() + '/mn-tui-private-state'` as a throw-away store since we don't need to query private contract state after deployment.

**Note (newer SDK versions):** Later releases of this package added two further required options that throw if absent:

- `privateStoragePasswordProvider: () => string` — returns a password (≥ 16 chars) for encrypting the LevelDB store.
- `accountId: string` — a wallet identifier to scope storage and prevent cross-account data access.

The wallet's unshielded Bech32 address satisfies both: it is deterministic, always ≥ 16 characters, and wallet-specific. Call `.toString()` explicitly — `getBech32Address()` returns an address object, not a plain string, and the SDK calls `.trim()` on these values which will throw if they are not primitives.

---

## 23. Compact compiler / `compact-js` runtime version pairing

**Problem:** `compact-js` runtime and the Compact compiler binary are versioned independently. The compiled `.js` output contains a `checkRuntimeVersion('x.y.z')` call that must match the `@midnight-ntwrk/compact-runtime` version bundled inside the installed `compact-js` package. A mismatch produces:

```
Version mismatch: compiled code expects 0.14.0, runtime is 0.15.0
```

**The `compact` CLI is a version manager**, not the compiler itself. Use `compact list` to see available inner compiler versions and `compact update <ver>` to switch. The installed toolchain manager (`~/.local/bin/compact`) stays at its own version (e.g. 0.4.0) independently of the inner compiler.

**Pairing table (as of 2026-04-20):**

| Inner compiler | Compact language | `compact-runtime` | `compact-js` |
|---|---|---|---|
| 0.29.0 | 0.21 | 0.14.0 | 2.4.x |
| 0.30.0 | 0.22 | 0.15.0 | 2.5.0 |

**Breaking changes in language 0.22 (compiler 0.30.0):**
- `NativePoint` renamed to `JubjubPoint`
- `JubjubPoint` is now an opaque type — `.x`/`.y` field access removed; compare points directly with `==`
- `send` added to `CompactStandardLibrary`; contracts that export `circuit send` must rename that circuit
- Exact `pragma language_version 0.21;` rejected; use `>= 0.21` or `>= 0.22`

**Always `cd` into the project directory before running `compact compile`.** Relative paths like `contracts/managed/fungible-token` resolve against cwd; running from the repo root silently writes output to the wrong location and overwrites existing managed artifacts.

---

## 24. Compact `assert` syntax: parentheses and comma are required

**Problem:** Compact's `assert` statement requires parentheses around the condition and a comma before the message string:

```compact
assert(condition, "message");
```

Writing `assert condition "message"` (no parens, no comma) is a parse error. Additionally, Compact does not have a `!` unary boolean negation operator — use `== false` instead:

```compact
// Wrong — two separate errors:
assert !device_registered "device already registered";

// Correct:
assert(device_registered == false, "device already registered");
```

---

## 25. ZswapLocalState must not be freshly initialised for pre-seeding

**Problem:** When pre-seeding a new wallet's shielded sync state, the initial implementation created `new ledger.ZswapLocalState()` to produce an empty tree. This initialises the ZSwap commitment tree at index 0. When the syncing wallet receives its first chain events (which start at the current chain tip index, e.g. 6561), the WASM layer rejects them: _"values inserted non-linearly into zswap commitment tree; expected to insert index 0, but received 6561"_.

The same error occurs for the dust sub-wallet if its serialised state is crafted with a freshly initialised tree.

**Fix:** Copy the reference wallet's `refSh.state` blob (the serialised `ZswapLocalState`) directly into the shielded snapshot. This is the global commitment tree at the current tip — it contains no personal coin data. Personal shielded coins are tracked separately in `coinHashes`, which is explicitly set to `{}` so the new wallet starts with no spendable coins.

The dust sub-wallet is omitted from pre-seeding entirely: its serialised state mixes global commitment-tree data with the reference wallet's personal dust coins in a way that cannot be cleanly separated.

---

## 26. DSL wallets must not auto-derive cache paths

**Problem:** `startAndSync` previously auto-derived `cachePaths.syncState` (under `~/.cache/mn-tui/...`) for any wallet that didn't specify one explicitly. This caused every DSL wallet — including temporary wallets like `carol` — to write persistent sync state to disk.

**Fix:** Removed the auto-derive block from `startAndSync` and from `preSeedSyncState`. Cache is now used only when `cache_paths:` is explicitly set in the YAML (or when the TUI sets `instance.cachePaths.syncState` directly before calling `startAndSync`). The TUI was unaffected because it already sets `cachePaths.syncState` via `syncStateDirForWallet` before calling `startAndSync`.

## 27. Preprod relay closes WebSocket connections under concurrent load

**Problem:** The preprod relay (`wss://rpc.preprod.midnight.network`) intermittently closes WebSocket connections with `1000 Normal Closure` during `submitAndWatchExtrinsic`. This was observed consistently when three wallets submitted transactions simultaneously, and also with a single wallet (the connection appeared to be closed after sitting idle during recipe preparation). The symptom was `Transaction submission error` from `designateForDust`, `sendTokens`, etc., even though the transaction was fully formed.

**Root cause:** The relay applies connection-level rate limiting or idle timeouts. The `1000 Normal Closure` code means the server chose to close the connection gracefully, not that a protocol error occurred. The Polkadot.js SDK logs the event but does not automatically retry the in-flight submission.

**Fix (partial):** Added `withRetry` (3 attempts, 5s delay) around all `submitTransaction` calls in `wallet.ts`. The finalized transaction is already fully formed at that point, so retrying is safe. If the first attempt actually reached the node, a duplicate submission will be rejected with a different error (not `Transaction submission error`), so the retry will fail cleanly on the second attempt with a meaningful error rather than silently double-submitting.

**Remaining need:** A global concurrency throttle for relay requests is needed for scenarios with many parallel wallets. As of this writing, the throttle has not been implemented; parallel scenarios should be tested with small wallet counts until the relay's effective concurrency limit is understood.

---

## 28. 2026-05-09: `mintUnshieldedTokens` returned the wrong token type — send with bound name failed

**Problem:** `send 75 ft_unshielded from demo to alice` failed even though the wallet demonstrably held the tokens. Using the literal hex token ID worked.

**Root cause (two layers):**

*Layer 1 (previous fix, now superseded):* The function was computing `tokenType = cleanAddr.substring(0, 64)` on the theory that the unshielded token type equals the raw contract address bytes. For a 32-byte contract address that is the entire address string — so the token type was bound to `9e5c7abd...` (the contract address).

*Layer 2 (actual root cause):* The correct token type is NOT the raw contract address bytes. The Zswap layer applies `rawTokenType(domainSeparator, contractAddress)` to compute the canonical token type ID. This function is exported by `@midnight-ntwrk/ledger-v8`. Passing `tokenIdBytes` (the 32-byte domain separator) and `cleanAddr` to `rawTokenType` returns `32097bd3...`, which is what the wallet balance ledger actually uses as the key — for both shielded and unshielded coins of the same contract.

Because `9e5c7abd...` ≠ `32097bd3...`, any send using a token name bound at unshielded-mint time would try to transfer a token type the wallet had no coins for, and the SDK would reject it with insufficient funds.

**Why using the literal hex worked:** The literal `32097bd3...` was read directly from the `inspect` output, which reflects the actual balance ledger keys — so it matched.

**Fix:** Replace the hardcoded computation in `mintUnshieldedTokens` with:
```typescript
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const tokenType = (ledger as any).rawTokenType(tokenIdBytes, cleanAddr) as string;
```
This is the same transformation the Zswap layer performs internally and produces `32097bd3...` — identical to `result.private.newCoins[0].type` in the shielded case.

**Rule:** Never compute a Zswap token type by concatenating or truncating contract address bytes. Always use `ledger.rawTokenType(domainSeparator, contractAddress)` where `domainSeparator` is the `token_id_bytes` passed to the circuit.

---

## 29. 2026-05-08: Shielded and unshielded variants of the same fungible token share the same token type ID

**Context:** After the fix in lesson 28, both `ft_shielded` and `ft_unshielded` are bound to the same 64-char hex string (the first 32 bytes of the contract address). A user asked whether this causes ambiguity when sending by literal hex in the REPL.

**Finding:** No problem in practice. The pool (shielded vs unshielded) is always specified separately:
- In YAML: the key structure distinguishes pools — `shielded: { ft_shielded: 75 }` vs `unshielded: { ft_unshielded: 75 }`.
- In the REPL: the `shielded` keyword is explicit — `send 75 ft_shielded from demo to alice shielded` vs the default unshielded path.

If a user passes a literal hex token ID (bypassing the name registry), the REPL cannot infer the pool from the ID alone — but that is already the case for NIGHT (token ID = 64 zero chars) and is not a new problem.

**Rule:** Token names in `ctx.addToken` are UI convenience labels, not carriers of pool information. Pool is always specified at send/inspect time, never inferred from the token ID.
