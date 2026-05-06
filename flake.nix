{
  description = "Midnight TUI & Transaction DSL";

  inputs = {
    nixpkgs.url = "github:Nixos/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = import nixpkgs {
          inherit system;
          config = { allowUnfree = true; };
        };
        node = pkgs.nodejs_24;

        mn-pkg = pkgs.buildNpmPackage {
          pname   = "midnight-tui-dsl";
          version = "0.2.0";
          src     = ./.;

          # Recompute with:
          #   nix run nixpkgs#prefetch-npm-deps -- package-lock.json
          npmDepsHash = "sha256-lgZr4n3Qdl01UYpAZ9tX5rs55tg0fCsAK4NkRczoblg=";

          # The lock file has an unresolvable smoldot peer-dep conflict inherited
          # from @substrate/connect (a transitive dep of the Midnight SDK).
          # --legacy-peer-deps suppresses the ERESOLVE error without changing
          # which packages are actually installed.
          npmFlags = [ "--legacy-peer-deps" ];

          nativeBuildInputs = [ pkgs.makeWrapper ];

          # No tsc build step: we run TypeScript source directly via tsx.
          # tsc with moduleResolution=Bundler does not emit `with { type: "json" }`
          # import attributes, which Node 22+ requires for JSON imports in ESM;
          # tsx's loader handles them transparently.
          dontNpmBuild = true;

          # Install layout:
          #   $out/lib/mn-tui/src/          TypeScript source
          #   $out/lib/mn-tui/contracts/    bundled fungible-token contract artifacts
          #   $out/lib/mn-tui/node_modules/ runtime deps + tsx
          #   $out/lib/mn-tui/package.json  needed by Node ESM resolution
          #   $out/lib/mn-tui/tsconfig.json needed by tsx
          #   $out/bin/mn-tui               wrapper → tsx src/index.tsx   (TUI)
          #   $out/bin/mn-dsl               wrapper → tsx src/dsl/cli.ts  (DSL)
          installPhase = ''
            runHook preInstall

            local libdir="$out/lib/mn-tui"
            mkdir -p "$libdir"
            cp -r src          "$libdir/"
            cp -r contracts    "$libdir/"
            cp -r node_modules "$libdir/"
            cp    package.json "$libdir/"
            cp    tsconfig.json "$libdir/"

            mkdir -p "$out/bin"

            # Use node explicitly (no /usr/bin/env) to match the project's own
            # npm scripts, which invoke tsx via its CJS entry point directly.
            makeWrapper "${node}/bin/node" "$out/bin/mn-tui" \
              --add-flags "$libdir/node_modules/tsx/dist/cli.mjs" \
              --add-flags "$libdir/src/index.tsx"

            makeWrapper "${node}/bin/node" "$out/bin/mn-dsl" \
              --add-flags "$libdir/node_modules/tsx/dist/cli.mjs" \
              --add-flags "$libdir/src/dsl/cli.ts"

            runHook postInstall
          '';
        };

        tuiApp = flake-utils.lib.mkApp { drv = mn-pkg; name = "mn-tui"; };
        dslApp = flake-utils.lib.mkApp { drv = mn-pkg; name = "mn-dsl"; };

      in
      {
        packages.default = mn-pkg;
        packages.mn-tui  = mn-pkg;

        apps.tui     = tuiApp;
        apps.dsl     = dslApp;
        apps.default = tuiApp;

        devShells.default = pkgs.mkShell {
          buildInputs = [ node ];

          shellHook = ''
            export PS1=$(printf '\n\001\033[1;32m\002[nix develop:\\w]\\$\001\033[0m\002 ')
            # Local npm prefix to avoid sudo
            export NPM_CONFIG_PREFIX="$PWD/.npm-global"
            export PATH="$NPM_CONFIG_PREFIX/bin:$PATH"
          '';
        };
      }
    );
}
