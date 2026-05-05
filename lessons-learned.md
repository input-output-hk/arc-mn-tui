# Lessons Learned

Running log of problems encountered and their resolutions. Add entries as issues arise during development.

---

## 2026-04-30: `/usr/bin/env` missing in Nix container

**Context**: First `npm install` in the Nix-based Podman container.

**Problem**: npm post-install scripts (including `node-gyp-build` for `classic-level`) fail with `bad interpreter: No such file or directory` because they use `#!/usr/bin/env node` as their shebang, and `/usr/bin/env` does not exist in the Nix store layout. `/usr` is also read-only inside the container, so we cannot create a symlink there.

**Resolution**:
- Use `npm install --ignore-scripts` to skip post-install scripts. Native packages like `classic-level` ship with prebuilt binaries that load correctly at runtime without needing to rebuild.
- In `package.json` scripts, invoke tooling via `node node_modules/...` rather than the `.bin/` wrappers, which also have the same shebang problem. Example:
  ```json
  "typecheck": "node node_modules/typescript/bin/tsc --noEmit",
  "start":     "node node_modules/tsx/dist/cli.mjs src/index.ts"
  ```

**Implication**: Always use `npm install --ignore-scripts` in this environment. Document in CLAUDE.md.

---

## 2026-04-30: WalletFacade keeps Node.js event loop alive

**Problem**: After a scenario completes all steps, the process hangs indefinitely. The WalletFacade maintains active WebSocket subscriptions to the indexer and relay node. These prevent the Node.js event loop from draining naturally.

**Resolution**: Call `process.exit(0)` explicitly after `executeScenario()` returns (and after `startRepl()` resolves on EOF/`exit`). There is no public `facade.stop()` or `facade.destroy()` API in the current SDK version.

---

## 2026-04-30: Sync state cache location — container vs host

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

## 2026-04-30: arc-mn-tui sync state format differs from ours

**Context**: Attempting to bootstrap wallet sync from arc-mn-tui's existing cache to avoid a full re-sync from genesis.

**arc-mn-tui format** (`~/.cache/mn-tui/sync-state/<network>/`):
```
<unshielded-bech32-address>-shielded.state
<unshielded-bech32-address>-unshielded.state
<unshielded-bech32-address>-dust.state
```

**Our format** (`~/.cache/mn-tx/<wallet-name>/sync-state/`):
```
shielded.dat
unshielded.dat
dust.dat
```

The **serialized content** is compatible — both use `serializeState()`/`restore()` from the same SDK packages. Only the file names and directory layout differ.

**Resolution**: To reuse arc-mn-tui's cache, identify the wallet's unshielded address (run `inspect <wallet>` first), then copy and rename:
```bash
SRC=~/.cache/mn-tui/sync-state/preprod/<address>
DST=~/.cache/mn-tx/<name>/sync-state
cp "$SRC-shielded.state"   "$DST/shielded.dat"
cp "$SRC-unshielded.state" "$DST/unshielded.dat"
cp "$SRC-dust.state"       "$DST/dust.dat"
```

---

## 2026-05-01: `wait confirmed` hangs for mint transactions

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

## 2026-05-01: Contract raw state — ChargedState is an opaque WASM object

**Problem**: Querying contract state without a `managed:` path (raw mode) threw `TypeError: The first argument must be of type string or an instance of Buffer... Received an instance of ChargedState`. A subsequent attempt using `Buffer.from(state.serialize())` still failed (no `serialize()` on `ChargedState`). Passing the object to the recursive `serializeContractState()` helper printed only `{ __wbg_ptr: 1250824 }`.

**Root cause**: `ChargedState` and `ContractState` are WASM-bindgen objects from `@midnight-ntwrk/ledger-v8` / `@midnight-ntwrk/onchain-runtime-v3`. Their only enumerable JS property is `__wbg_ptr` (a WASM heap pointer). They do not implement `Symbol.iterator` or expose their fields as JS properties.

**Partial fix (incorrect)**: An earlier attempt called `contractState.data.toString()` and `JSON.parse`'d the result. This worked transiently for a simple initial state, but `ChargedState.toString()` emits a Rust Debug string (e.g. `"Array(2) [field0, field1]"`) not JSON, so it broke once the contract state became non-trivial.

**Correct resolution**: Use the `StateValue` API. `ChargedState.state` returns a `StateValue` WASM object; `StateValue.encode()` returns a plain JS value (object/array/primitive) regardless of the state's runtime shape. Pass that to `serializeContractState()`:
```typescript
const stateValue = charged.state;
const encoded    = stateValue.encode();
return serializeContractState(encoded);
```
The managed case is unaffected — it calls the compiled contract's `ledger()` function which accepts the `ChargedState` directly via WASM.

**How to discover**: Inspect the WASM-bindgen JS wrapper at `node_modules/@midnight-ntwrk/onchain-runtime-v3/midnight_onchain_runtime_wasm_bg.js`. Every WASM class lists its methods explicitly. `ChargedState` exposes `.state` (returns `StateValue`) and `.toString(compact?)`. `StateValue` exposes `.encode()` (returns `any`) and `.decode(any)` — the right round-trip API.

---

## 2026-05-01: Intermittent "Transaction submission error"

**Problem**: Occasional `Transaction submission error` during `deploy` or `mint`, apparently not reproducible on retry.

**Context**: Failures were observed while using the official Midnight preprod services (indexer, relay, proof server), which may have been under load at the time. They did not recur when using a local node.

**Resolution**: Wrapped `deployContract()` and `callTx.mint*()` calls in a `withRetry` helper (2 attempts, 10-second delay). One retry is sufficient for the observed transient failures.

**Implication**: Any new network-touching operation should be evaluated for whether it warrants retry wrapping.

---

## 2026-05-04: "root should be in the arena" — stale sync state causes deploy/send rejection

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

## 2026-05-04: chain-tip GraphQL field is `block.height`, not `blockchainState.height`

**Problem**: The initial `chain-tip` query used `query { blockchainState { height } }`. The live preprod indexer returned `Unknown field "blockchainState" on type "Query"`.

**Root cause**: The Midnight indexer v4 GraphQL schema exposes `block { height }` at the top level, not `blockchainState`. This was confirmed by examining `arc-mn-tui/src/hooks/useMidnightNode.ts`, which uses `{ block { height } }` for its indexer height polling.

**Resolution**: Updated `CHAIN_TIP_QUERY` in `src/runtime/wallet.ts` to `{ block { height } }` and updated the response path from `json.data.blockchainState.height` to `json.data.block.height`.

---

## 2026-05-01: `callTx.*` results contain two distinct hash fields — always use `txId`

**Problem**: `callTx.mint()` (and other `callTx.*` operations) return a result whose `public` object spreads the return value of `watchForTxData`. That object contains **two different hash fields**:

- `txId` — the 33-byte `TransactionIdentifier` (66 hex chars) originally returned by `facade.submitTransaction()` inside the SDK
- `txHash` — the 32-byte `transaction.hash` (64 hex chars) from the indexer's GraphQL `transactions` response

We were reading `result.public.txHash` (32 bytes) for mint operations, while `sendTokens`, `designateForDust`, and `dedesignateFromDust` all store the 33-byte identifier from `facade.submitTransaction()` directly. This inconsistency required a fragile length-sniffing workaround in `waitForConfirmation`.

**Resolution**: Always read `result.public.txId` from `callTx.*` results. Every hash stored in `ExecutionContext.txs` is now a uniform 33-byte `TransactionIdentifier`, and `waitForConfirmation` unconditionally queries with `{ identifier: txHash }`.

**How to verify**: Inspect `node_modules/@midnight-ntwrk/midnight-js-indexer-public-data-provider/dist/index.cjs`, function `watchForTxData`. The returned object explicitly includes both `txId` (passed in as the argument) and `txHash: transaction.hash` (read from the GraphQL result).

**Rule**: When consuming a `callTx.*` or `deployContract` result, use `.public.txId` for any purpose that requires querying the indexer (e.g. `wait confirmed`). The `.public.txHash` field is a 32-byte block-level hash only useful for cross-referencing with block explorers.

---

## 2026-05-05: Burning shielded fungible tokens requires a contract circuit

**Context**: Investigating how to implement a "burn" operation for the fungible-token contract using `shieldedBurnAddress()` from the Compact standard library.

**What `shieldedBurnAddress()` is**: A Compact standard-library circuit function that returns `Either<ZswapCoinPublicKey, ContractAddress>` — a specific ZswapCoinPublicKey that the Midnight ledger treats as a guaranteed burn sink. Any shielded coin created with this address as recipient is immediately and permanently destroyed by the protocol.

**How burning works in Zswap**: A burn transaction works like a regular shielded send:
1. The caller's existing shielded coins are consumed as inputs (wallet SDK selects them automatically).
2. The circuit creates an output coin to `shieldedBurnAddress()`.
3. The ledger destroys this output immediately.
4. Net effect: caller loses coins, nothing survives in the system.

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

**Displaying the burn address**: The actual byte value of `shieldedBurnAddress()` is embedded in the WASM runtime (`onchain-runtime-v3`) and is not accessible as a JS constant. To display it, add a pure circuit to the contract:
```compact
export pure circuit get_burn_address(): Vector<32, Byte> {
    return shieldedBurnAddress().left.bytes;
}
```
Pure circuits can be called from JS without a transaction or ZK proof via `pureCircuits.get_burn_address()` on the compiled contract module.

**Implication**: Burning requires redeploying a new contract instance — existing deployed contracts cannot be upgraded.

---

## 2026-05-05: DUST coin provenance is opaque by design — privacy property of the DUST system

**Context**: Building the Designate screen to show which NIGHT UTXOs are generating DUST for a wallet, including cross-wallet designations.

**Observation**: The dust wallet SDK (`wallet-sdk-dust-wallet`) exposes each DUST coin via `availableCoinsWithFullInfo()` with a `token.backingNight: DustInitialNonce` field (an opaque string) and `token.owner: DustPublicKey` (a bigint). Neither field identifies the backing NIGHT UTXO (`intentHash#outputNo`) or the NIGHT holder's unshielded address. The SDK provides no API to map a DUST coin back to the NIGHT UTXO that created it.

**Root cause — SDK layer**: The dust wallet's private state tracks coins by the opaque `DustInitialNonce` rather than by raw UTXO identity. This nonce is computed inside the WASM runtime (`ledger-v8`) from the NIGHT UTXO during registration; there is no exported JS function to derive or reverse it.

**Root cause — ledger/ZSWAP layer**: This is a deliberate privacy property, not merely an SDK oversight:

- A NIGHT UTXO holder designates to a *dust public key* (the receiver's key derived from their dust secret). The designation transaction is recorded on the unshielded ledger (and is thus publicly visible to any observer querying transaction history), but the DUST wallet's internal state does not re-expose this link.
- From the DUST receiver's perspective, they cannot determine — from wallet state alone — which specific NIGHT UTXO, or which unshielded address, is generating their DUST. Multiple designators sending to the same dust address are indistinguishable at the DUST wallet layer.
- This gives the NIGHT holder a degree of sender privacy toward the receiver: the receiver sees "DUST is accruing" but not "wallet X's UTXO Y is the source."

**Contrast with on-chain visibility**: The *designation transaction itself* is an unshielded transaction and is publicly visible on-chain. A blockchain explorer or indexer query can find which NIGHT UTXO was registered to which dust public key. The privacy is therefore at the wallet-state layer, not a cryptographic guarantee comparable to shielded (ZSWAP) transactions.

**Practical implication for the TUI/DSL**: The Designate screen can show, for cross-wallet dust contributors:
- The backing NIGHT amount (derived as `coin.maxCap / nightDustRatio`)
- The registration date (`token.ctime`)
- Whether the backing NIGHT has since been spent (`dtime !== undefined`)

But it cannot show the NIGHT holder's address or the UTXO identity without an additional indexer query for the designation transaction history — which is out of scope for the current wallet-state-only approach.

**Note on spent coins**: DUST coins whose backing NIGHT UTXO has been spent (`dtime` set) have `maxCap = 0` and `rate = 0` in the SDK — they contribute nothing to generation capacity and should be filtered out of the contributor list.
