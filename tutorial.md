# Midnight TX DSL — End-to-End Tutorial

This tutorial walks through a complete scenario using the interactive REPL: creating a fresh wallet, funding it from the faucet, generating DUST, minting fungible tokens, transferring them, and cleaning up. It exercises nearly every DSL command in a realistic workflow.

**Files**

| File                             | Description                                                       |
| -------------------------------- | ----------------------------------------------------------------- |
| [`tutorial.yaml`](tutorial.yaml) | Canonical YAML scenario — run with `npm run dsl -- tutorial.yaml` |
| [`tutorial.mn`](tutorial.mn)     | Equivalent REPL script — pipe with `npm run dsl < tutorial.mn`    |

**Regenerating `tutorial.mn` from `tutorial.yaml`**

```bash
npm run dsl -- --to-repl tutorial.yaml > tutorial.mn
# or without npm scripts:
node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts --to-repl tutorial.yaml > tutorial.mn
```

**Running the YAML scenario non-interactively**

```bash
npm run dsl -- tutorial.yaml
# or without npm scripts:
node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts tutorial.yaml
```

This runs every step unattended. The scenario will pause at [step 4](#4-wait-for-faucet-funds) until 1000 NIGHT arrives at the demo wallet's unshielded address.

**Running as a piped REPL script**

```bash
npm run dsl < tutorial.mn
# or without npm scripts:
node node_modules/tsx/dist/cli.mjs src/dsl/cli.ts < tutorial.mn
```

**Running interactively, step by step**

```bash
npm run dsl
```

Then type or paste the commands shown in each step below. Lines beginning with `mn>` are what you type; everything else is REPL output.

For a broader set of standalone scenario examples, see the [Examples table in README.md](README.md#examples).

---

## 1. Network and logging

Set the log level and point the runtime at the preprod network endpoints.

```
mn> logging info
mn> config network preprod
mn> config indexer https://indexer.preprod.midnight.network/api/v4/graphql
mn> config relay https://rpc.preprod.midnight.network
mn> config proof http://localhost:6300
```

```
INFO  10:30:32 config: network=preprod
  {}
INFO  10:30:37 config: network=preprod
  indexer: https://indexer.preprod.midnight.network/api/v4/graphql
  relay: https://rpc.preprod.midnight.network
  proof: http://localhost:6300
```

`config` accumulates settings; each call prints the full current state. `logging info` suppresses debug noise while keeping important transaction events visible.

---

## 2. Create a new wallet

Generate a fresh HD wallet with a random BIP39 mnemonic.

```
mn> new-wallet demo
```

```
INFO  10:30:39 new-wallet: generated mnemonic for "demo"
  mnemonic: index current solution camera pledge describe ship coil confirm minor brown man
            tonight grain tube entry supply head sand true pistol plug runway another
INFO  10:30:39 new-wallet: "demo" created and registered (seed phrase logged above)
```

> **Save the mnemonic.** It is only printed once. To restore this wallet in a future session use:
> 
> ```
> mn> wallet demo <mnemonic words...> cache ~/.cache/mn-tx/demo/sync-state
> ```

---

## 3. Sync and inspect

Sync the wallet to the current chain tip and print its addresses.

```
mn> wait synced demo
```

```
INFO  10:30:42 empty-ref: syncing reference wallet to chain tip (preprod)
INFO  10:30:49 wallet "__empty_ref__": synced after 87 state emission(s)
INFO  10:30:49 wallet "demo": pre-seeded shielded/unshielded in memory (dust syncs from genesis)
INFO  10:30:49 wallet "demo": sync started
  network: preprod
  stateDir: (no cache)
...
INFO  12:03:48 wallet "demo": synced after 36143 state emission(s)
  shielded: 0.000000 NIGHT
  unshielded: 0.000000 NIGHT
```

> **Note on first-time sync time.** A freshly-created wallet with no cache must replay the entire chain from genesis. On preprod this takes roughly 1–2 hours. To skip the wait on subsequent sessions, supply a `cache <dir>` path when loading the wallet — the sync state is saved to disk and restored automatically.

```
mn> inspect demo
```

```
INFO  12:04:14 inspect: wallet "demo" on preprod
  unshielded: mn_addr_preprod1j5r08ec76zac6e5ggpglvq2ar6yxnlgf7xgmcymz9q5yp5svxstsuhtf4g
  shielded:   mn_shield-addr_preprod16x7pmvv04zu7tls56l37wl8m5s9y5jd5j2aysutzxsa6ft0ffqnqrlyd3q5uzpm3wsf8qx3us585cx27ql5uw2d63j98wxqus5tu9nckkgdt7
  dust:       mn_dust_preprod1w0pr4ghfw0mm0qpwex422t6g00wzlru57wzt0s3yyseyhf6vyknqxxqnn2r
INFO  12:04:14 inspect: balances for "demo"
  NIGHT_shielded:     0.000000 NIGHT
  NIGHT_unshielded:   0.000000 NIGHT
  NIGHT_unregistered: 0
  NIGHT_registered:   0
  DUST:               0.000000000000000 DUST
```

Three addresses are shown: an **unshielded** address (for public UTXO-based transactions), a **shielded** address (for privacy-preserving zk-proof transactions), and a **dust** address (used internally by the DUST generation mechanism).

---

## 4. Wait for faucet funds

Send 1000 NIGHT to the demo wallet's **unshielded** address shown above. The preprod faucet is at <https://faucet.preprod.midnight.network/>.

```
mn> wait night demo gte 1000
```

```
INFO  12:04:23 wait: polling NIGHT balance for "demo" (target >= 1000.000000 NIGHT)
INFO  12:05:20 wait: "demo" NIGHT balance reached threshold
  balance:   1000.000000 NIGHT
  threshold: 1000.000000 NIGHT
```

`wait night` polls until the wallet's unshielded NIGHT balance meets the condition. The command unblocks automatically when the faucet transaction is observed — no manual intervention needed.

---

## 5. Designate for DUST generation

Register the NIGHT UTXOs for DUST generation. DUST is the fee token on Midnight — it is earned by locking NIGHT in the designation mechanism.

```
mn> designate demo as des1
```

```
INFO  12:05:23 wallet "demo": designating 1 UTXO(s) for DUST generation
INFO  12:05:43 wallet "demo": designation submitted
  txHash: 00565eabd1f2649e8b251c85fb7c1b2d86396f27cfc96bd86e29bbb44d234a535c
INFO  12:05:43 designate: transaction bound as "des1"
```

```
mn> wait confirmed des1
```

```
INFO  12:05:45 wait: transaction "des1" confirmed
  txHash:        00565eabd1f2649e8b251c85fb7c1b2d86396f27cfc96bd86e29bbb44d234a535c
  blockHeight:   695316
  status:        SUCCESS
  dustPaid:      0.000021440000001 DUST
  dustEstimated: 0.000021440000001 DUST
```

The `as des1` clause binds the transaction hash to the name `des1` so that `wait confirmed` can reference it. All transaction-producing commands support `as <name>`.

---

## 6. Wait for DUST

After designation the wallet begins accumulating DUST. Wait until at least 2 DUST has been earned — enough to pay for the contract operations ahead.

```
mn> wait dust demo gte 2
```

```
INFO  12:05:47 wait: polling DUST balance for "demo" (target >= 2.000000000000000 DUST)
INFO  12:09:03 wait: "demo" DUST balance reached threshold
  balance:   2.058482999999999 DUST
  threshold: 2.000000000000000 DUST
```

On preprod with 1000 NIGHT designated, the rate is roughly 714 DUST/day, so 2 DUST accumulates in about 4 minutes.

---

## 7. Deploy the fungible-token contract

Deploy the example fungible-token contract from the pre-compiled artifacts directory.

```
mn> deploy ./contracts/managed/fungible-token from demo witnesses ./contracts/witness-provider/fungible-token.js as ft
```

```
INFO  12:09:10 deploy: deploying "fungible-token" on preprod
  managed: ./contracts/managed/fungible-token
  indexer: https://indexer.preprod.midnight.network/api/v4/graphql
  proof:   http://localhost:6300
INFO  12:09:33 deploy: "fungible-token" deployed
  contractAddress: 9e5c7abd8bb713b10aaa6dcc5f3bdb1e0ff3d3eb782c0eb6478f97914b53cab9
  network: preprod
INFO  12:09:33 deploy: contract bound as "ft"
  contractAddress: 9e5c7abd8bb713b10aaa6dcc5f3bdb1e0ff3d3eb782c0eb6478f97914b53cab9
```

The contract address is bound to the name `ft`. Subsequent `mint` and `contract` commands refer to it by that name. The `witnesses` path points to the JS witness provider required for ZK proof generation.

---

## 8. Mint shielded tokens

Mint 100 new tokens directly into the shielded pool. The token type is derived from the contract and bound to a name for later reference.

```
mn> mint 100 from demo at ft managed ./contracts/managed/fungible-token token ft_shielded as mint_s
```

```
INFO  12:09:36 mint: minting 100 shielded tokens from contract 9e5c7abd...
INFO  12:10:02 mint: minted 100 shielded tokens
  txHash:    00969d0ec1d36bb26430a74cea29806b9b2b2ca51a6d174269c1d4c1324f22c9ba
  tokenType: 32097bd321b9ed254abd07dbd608f0dff9c3cb00b34358fed91bd62b2506b36d
  contract:  9e5c7abd8bb713b10aaa6dcc5f3bdb1e0ff3d3eb782c0eb6478f97914b53cab9
INFO  12:10:02 mint: token type bound as "ft_shielded"
  tokenType: 32097bd321b9ed254abd07dbd608f0dff9c3cb00b34358fed91bd62b2506b36d
INFO  12:10:02 mint: transaction bound as "mint_s"
```

```
mn> wait confirmed mint_s
```

```
INFO  12:10:04 wait: transaction "mint_s" confirmed
  blockHeight:   695359
  status:        SUCCESS
  dustPaid:      0.000027894000001 DUST
```

The `token ft_shielded` clause binds the on-chain token type ID (a 32-byte hex string) to the name `ft_shielded`. This name can then be used in place of the raw hex in subsequent `send` commands.

---

## 9. Mint unshielded tokens

Mint 100 more tokens directly into the unshielded pool. Shielded and unshielded pools for the same contract share the same on-chain token type ID, so no separate name binding is needed here.

```
mn> mint 100 from demo at ft managed ./contracts/managed/fungible-token unshielded as mint_u
```

```
INFO  12:10:08 mint: minting 100 unshielded tokens from contract 9e5c7abd...
  recipient: mn_addr_preprod1j5r08ec76zac6e5ggpglvq2ar6yxnlgf7xgmcymz9q5yp5svxstsuhtf4g
INFO  12:10:37 mint: minted 100 unshielded tokens
  txHash:    007fa907d36d5cd91b8408cea43fc55568493e9771f6ae54ad85a58eaccb1e4511
  contract:  9e5c7abd8bb713b10aaa6dcc5f3bdb1e0ff3d3eb782c0eb6478f97914b53cab9
```

```
mn> wait confirmed mint_u
```

```
INFO  12:10:39 wait: transaction "mint_u" confirmed
  blockHeight:   695364
  status:        SUCCESS
  dustPaid:      0.000018720000001 DUST
```

The `unshielded` keyword routes the newly-minted tokens to the wallet's unshielded address. Omitting it (as in step 8) routes them to the shielded pool.

---

## 10. Sync and inspect — confirm token balances

Refresh balances to pick up the two mint transactions, then inspect the wallet.

```
mn> wait synced demo
mn> inspect demo
```

```
INFO  12:10:41 wait: re-syncing "demo"
INFO  12:10:50 wait: "demo" re-synced
  shielded:   0.000000 NIGHT
  unshielded: 1000.000000 NIGHT
INFO  12:10:52 inspect: balances for "demo"
  NIGHT_shielded:     0.000000 NIGHT
  NIGHT_unshielded:   1000.000000 NIGHT
  NIGHT_unregistered: 0
  NIGHT_registered:   1
  DUST:               2.043051999999996 DUST
  other:
    32097bd321b9ed254abd07dbd608f0dff9c3cb00b34358fed91bd62b2506b36d:
      shielded:   '100'
      unshielded: '100'
INFO  12:10:52 inspect: DUST generation for "demo"
  designated:   1000.000000 NIGHT (1 UTXO)
  rate_per_day: 714.268800000000000 DUST/day
  limit:        5000.000000000000000 DUST
  fill_time:    2026-05-15T19:10 UTC
```

The `other` section confirms both pools: 100 tokens in the shielded pool and 100 in the unshielded pool. Both use the same token type ID (`32097bd3…`) — the token type is a property of the contract, not the pool.

---

## 11. Send tokens to alice

Three transfers demonstrate the different send modes available.

**Unshielded fungible tokens** — 75 tokens from the unshielded pool to alice's unshielded address:

```
mn> send 75 ft_shielded from demo to mn_addr_preprod19k24rlysy4cj50fkavu9glyqfnsl92fvrgvhsu8lfd2v8s09gzrshfrvfq as send_ft
mn> wait confirmed send_ft
```

```
INFO  12:11:32 send: transaction bound as "send_ft"
INFO  12:11:34 wait: transaction "send_ft" confirmed
  blockHeight: 695374
  status:      SUCCESS
  dustPaid:    0.000020000000001 DUST
```

**Unshielded NIGHT** — 750 NIGHT to alice's unshielded address:

```
mn> send 750 NIGHT from demo to mn_addr_preprod19k24rlysy4cj50fkavu9glyqfnsl92fvrgvhsu8lfd2v8s09gzrshfrvfq as send_night
mn> wait confirmed send_night
```

```
INFO  12:11:55 send: transaction bound as "send_night"
INFO  12:11:56 wait: transaction "send_night" confirmed
  blockHeight: 695378
  status:      SUCCESS
  dustPaid:    0.000042720000001 DUST
```

**Shielded fungible tokens** — 75 tokens from the shielded pool to alice's shielded address. The `shielded` keyword overrides the default (which is inferred from the address type) and forces a shielded transfer.

```
mn> send 75 ft_shielded from demo to mn_shield-addr_preprod1r3gd5fg26d42c0x6hkpt6vgwyc0jqx04zsv5gayhq070yej0su4vyxceq3yqg8x7f9tqrv4uqmr8gtvd6702egzu0u9dx8tp4lhu2mgx6099e shielded as send_s
mn> wait confirmed send_s
```

```
INFO  12:12:26 send: transaction bound as "send_s"
INFO  12:12:42 wait: transaction "send_s" confirmed
  blockHeight: 695383
  status:      SUCCESS
  dustPaid:    0.000042912000001 DUST
```

The `ft_shielded` name works for both shielded and unshielded transfers because shielded and unshielded tokens share the same on-chain token type. The pool is determined by the `shielded` keyword and the recipient address type, not the token name.

---

## 12. Sync after sending

Refresh balances to reflect the three outgoing transfers.

```
mn> wait synced demo
```

```
INFO  12:12:45 wait: re-syncing "demo"
INFO  12:12:45 wait: "demo" re-synced
  shielded:   0.000000 NIGHT
  unshielded: 250.000000 NIGHT
```

After sending 750 NIGHT, 250 NIGHT remains in the unshielded pool.

---

## 13. Inspect transactions

Look up on-chain details for the three submitted transactions.

```
mn> tx-info send_ft
mn> tx-info send_night
mn> tx-info send_s
```

```
INFO  12:12:48 tx-info: transaction details
  hash:        9f28e6f225fc1b853234de1e87d8486d35f5dedbdba9ae0b3d8926e84010673f
  blockHeight: 695374
  status:      SUCCESS

INFO  12:12:49 tx-info: transaction details
  hash:        4afe6d5bc1c75436334dc9b1afa7df485d81b42d4fb86b89ad55350a7ca3f41c
  blockHeight: 695378
  status:      SUCCESS

INFO  12:12:51 tx-info: transaction details
  hash:        32b86ea2311a67a7245ba54d04af61cbf02c0db57c07569ecbd6b7ba2d575ca4
  blockHeight: 695383
  status:      SUCCESS
```

`tx-info` resolves the bound transaction name to its on-chain hash and fetches block height and status from the indexer.

---

## 14. Inspect demo wallet — remaining balances

```
mn> inspect demo
```

```
INFO  12:12:54 inspect: balances for "demo"
  NIGHT_shielded:     0.000000 NIGHT
  NIGHT_unshielded:   250.000000 NIGHT
  NIGHT_unregistered: 0
  NIGHT_registered:   1
  DUST:               1.182320249999993 DUST
  other:
    32097bd321b9ed254abd07dbd608f0dff9c3cb00b34358fed91bd62b2506b36d:
      shielded:   '25'
      unshielded: '25'
INFO  12:12:54 inspect: DUST generation for "demo"
  designated:   1250.000000 NIGHT (2 UTXOs)
  rate_per_day: 892.836000000000000 DUST/day
```

After the three sends: 250 NIGHT remains unshielded, 25 tokens remain in each pool. The DUST generation rate has increased to 892 DUST/day because the incoming unshielded NIGHT (from the change output of the sends) was automatically re-designated.

---

## 15. Query contract state

Read the current on-chain state of the fungible-token contract.

```
mn> contract ft managed ./contracts/managed/fungible-token
```

```
INFO  12:12:58 contract: querying state of 9e5c7abd8bb713b10aaa6dcc5f3bdb1e0ff3d3eb782c0eb6478f97914b53cab9
INFO  12:12:58 contract: state of 9e5c7abd...
  total_supply: '200'
  mint_nonce:   '2'
```

The contract reports a total supply of 200 (100 shielded + 100 unshielded minted in steps 8–9) and a mint nonce of 2 (two mint calls).

---

## 16–17. Load alice and bob

Load two pre-existing wallets by mnemonic. Alice is loaded inline with her sync-state cache path; bob is loaded from a YAML file.

```
mn> wallet alice assume inhale plug service icon amount emerge enable attitude auto session sunny meat calm short flame suggest modify surge deliver mean alpha unfair olympic cache ~/.cache/mn-tx/alice/sync-state
mn> import ./examples/secrets/bob.yaml
```

```
INFO  12:13:18 wallet: loaded "alice"
INFO  12:13:21 wallet: loaded "bob"
```

The `cache <dir>` suffix tells the runtime where to persist (and restore) the wallet's sync state on disk. Wallets loaded this way sync quickly from their last saved position rather than from genesis.

---

## 18. Sync alice and bob

Sync both wallets concurrently using a `parallel` block.

```
mn> parallel
mn parallel> wait synced alice
mn parallel> wait synced bob
mn parallel> end
```

```
INFO  12:13:37 parallel: launching 2 concurrent branch(es)
INFO  12:13:42 wallet "alice": sync state restored from cache (/home/bbush/.cache/mn-tx/alice/sync-state)
INFO  12:13:46 wallet "bob": sync state restored from cache (/home/bbush/.cache/mn-tx/bob/sync-state)
INFO  12:13:50 wallet "alice": synced after 124 state emission(s)
  shielded:   0.000000 NIGHT
  unshielded: 3250.010000 NIGHT
INFO  12:13:54 wallet "bob": synced after 122 state emission(s)
  shielded:   0.000000 NIGHT
  unshielded: 6344.930000 NIGHT
INFO  12:13:54 parallel: all 2 branch(es) finished
```

Both wallets restored from cache and synced in under 15 seconds. Without a cache each would need a full genesis scan (~1–2 hours). The `parallel` block has an implicit barrier — execution continues only after all branches complete.

---

## 19. Inspect alice — confirm receipt

```
mn> inspect alice
```

```
INFO  12:13:56 inspect: wallet "alice" on preprod
  unshielded: mn_addr_preprod19k24rlysy4cj50fkavu9glyqfnsl92fvrgvhsu8lfd2v8s09gzrshfrvfq
  shielded:   mn_shield-addr_preprod1r3gd5fg26d42c0x6hkpt6vgwyc0jqx04zsv5gayhq070yej0su4vyxceq3yqg8x7f9tqrv4uqmr8gtvd6702egzu0u9dx8tp4lhu2mgx6099e
INFO  12:13:56 inspect: balances for "alice"
  NIGHT_shielded:     0.000000 NIGHT
  NIGHT_unshielded:   3250.010000 NIGHT
  NIGHT_unregistered: 0
  NIGHT_registered:   5
  DUST:               841.558647146840000 DUST
  other:
    32097bd321b9ed254abd07dbd608f0dff9c3cb00b34358fed91bd62b2506b36d:
      shielded:   '75'
      unshielded: '75'
```

Alice's wallet shows the 750 NIGHT from step 11 has arrived (bringing her total to 3250.01 NIGHT from prior activity), and 75 tokens are visible in both pools — the 75 unshielded tokens sent in step 11 and the 75 shielded tokens sent via the shielded transfer.

---

## 20. Sweep demo to bob

Transfer all remaining assets from demo to bob in a single transaction.

```
mn> sweep from demo to bob as final_sweep
mn> wait confirmed final_sweep
```

```
INFO  12:14:00 wait: re-syncing "demo"
INFO  12:14:00 wait: "demo" re-synced
  unshielded: 250.000000 NIGHT
INFO  12:14:00 sweep: sweeping 3 token type(s) from "demo" to "bob"
INFO  12:14:25 wallet "demo": transaction submitted
  txHash: 00606d104bc4fed9007969b7885b09aa818adce9053ec60c2beefeaf7451ab5370
INFO  12:14:28 wait: transaction "final_sweep" confirmed
  blockHeight: 695403
  status:      SUCCESS
  dustPaid:    0.000039360000001 DUST
```

`sweep` collects all unshielded balances (NIGHT + any fungible tokens) and sends them to the target wallet's unshielded address in one transaction. Transaction fees on Midnight are paid in DUST, so the entire NIGHT and token balance is transferred — no NIGHT is reserved for fees.

---

## 21. Destroy demo wallet

Verify the wallet is empty and delete its disk cache.

```
mn> destroy-wallet demo to bob
```

```
INFO  12:14:31 wait: re-syncing "demo"
INFO  12:14:50 wait: "demo" re-synced
  shielded:   0.000000 NIGHT
  unshielded: 0.000000 NIGHT
INFO  12:14:50 sweep: wallet "demo" has no tokens to sweep
INFO  12:14:50 destroy-wallet: "demo" complete
```

`destroy-wallet` re-syncs the wallet, asserts that all balances are zero (sweeping any residual dust to the named wallet if found), and deletes the on-disk sync-state cache. The wallet remains accessible in the current session — its in-memory facade is kept running so subsequent `wait synced` calls are fast.

---

## 22. Final sync and inspect

Iterate over all three wallets sequentially using a `for` loop: refresh balances, then inspect each one.

```
mn> for w in list demo alice bob
mn for>   wait synced {w}
mn for>   inspect {w}
mn for> end
```

```
INFO  12:15:06 for: 3 sequential iteration(s) (var=w)

INFO  12:15:06 wait: re-syncing "demo"
INFO  12:15:06 wait: "demo" re-synced
  shielded:   0.000000 NIGHT
  unshielded: 0.000000 NIGHT
INFO  12:15:06 inspect: balances for "demo"
  NIGHT_shielded:     0.000000 NIGHT
  NIGHT_unshielded:   0.000000 NIGHT
  DUST:               0.000000000000000 DUST

INFO  12:15:06 wait: re-syncing "alice"
INFO  12:15:06 wait: "alice" re-synced
  unshielded: 3250.010000 NIGHT
INFO  12:15:06 inspect: balances for "alice"
  NIGHT_unshielded: 3250.010000 NIGHT
  DUST:             843.600602429760000 DUST
  other:
    32097bd321b9ed254abd07dbd608f0dff9c3cb00b34358fed91bd62b2506b36d:
      shielded:   '75'
      unshielded: '75'

INFO  12:15:06 wait: re-syncing "bob"
INFO  12:15:06 wait: "bob" re-synced
  unshielded: 6594.930000 NIGHT
INFO  12:15:06 inspect: balances for "bob"
  NIGHT_unshielded: 6594.930000 NIGHT
  DUST:             5478.445948677071999 DUST
  other:
    32097bd321b9ed254abd07dbd608f0dff9c3cb00b34358fed91bd62b2506b36d:
      shielded:   '25'
      unshielded: '25'
```

The `for` loop iterates over the list `[demo, alice, bob]`, substituting `{w}` at each step. Demo is empty (as expected after the sweep and destroy). Alice holds the tokens received in step 11. Bob holds the funds swept from demo (250 NIGHT + 25 tokens in each pool) plus his prior balance.

The tutorial is complete. The full session ran from wallet creation to cleanup in just under 2 hours, dominated by the one-time genesis sync for the fresh `demo` wallet (steps 2–3). All subsequent wallet loads and resyncs (steps 16–22) completed in seconds thanks to the disk sync-state cache.
