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
