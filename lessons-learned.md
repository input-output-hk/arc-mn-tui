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
