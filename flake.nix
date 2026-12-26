{
  description = "Push apps to a private server on your tailnet and get a URL back";

  inputs.nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";

  outputs = {
    self,
    nixpkgs,
  }: let
    systems = ["x86_64-linux" "aarch64-linux" "aarch64-darwin"];
    forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
  in {
    packages = forAll (pkgs: let
      slipway = pkgs.callPackage ./package.nix {};
    in
      {
        default = slipway;
        inherit slipway;
      }
      // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
        # For self-hosting (docs/self-hosting.md): `docker load < result`. Run it with the host's
        # network, so it listens on the host's loopback behind the TLS proxy, and with the host's
        # tailscaled socket mounted for `tailscale whois`. Runs as uid 1000, not root; a new volume
        # on /data takes the image's ownership of it.
        image = pkgs.dockerTools.buildLayeredImage {
          name = "slipway";
          tag = slipway.version;
          contents = [slipway pkgs.tailscale pkgs.cacert pkgs.busybox];
          fakeRootCommands = "mkdir -p tmp data && chmod 1777 tmp && chown 1000:1000 data";
          enableFakechroot = true;
          config = {
            User = "1000:1000";
            Entrypoint = ["${pkgs.lib.getExe slipway}"];
            Cmd = ["serve"];
            Env = ["SLIPWAY_HOME=/data" "HOME=/data" "SSL_CERT_FILE=${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt"];
            Volumes."/data" = {};
          };
        };
      });

    checks = forAll (pkgs: let
      slipway = self.packages.${pkgs.stdenv.hostPlatform.system}.default;
      src = pkgs.lib.fileset.toSource {
        root = ./.;
        fileset = pkgs.lib.fileset.unions [./src ./test ./skill ./scripts/strip-types.mjs ./tsconfig.json ./package.json];
      };
    in {
      # The suite needs no npm packages; it runs the packaged CLI on loopback.
      test =
        pkgs.runCommand "slipway-test" {
          nativeBuildInputs = [pkgs.nodejs_24 pkgs.git pkgs.jujutsu];
          __darwinAllowLocalNetworking = true;
        } ''
          cd ${src}
          export HOME=$TMPDIR SLIPWAY_BIN=${pkgs.lib.getExe slipway}
          node --test test/*.test.ts
          touch $out
        '';
      typecheck = let
        nodeModules = pkgs.importNpmLock.buildNodeModules {
          npmRoot = ./.;
          nodejs = pkgs.nodejs_24;
        };
      in
        pkgs.runCommand "slipway-typecheck" {nativeBuildInputs = [pkgs.nodejs_24];} ''
          cp -r ${src} src && chmod -R u+w src && cd src
          ln -s ${nodeModules}/node_modules node_modules
          node_modules/.bin/tsc -p .
          touch $out
        '';
    });

    devShells = forAll (pkgs: {
      default = pkgs.mkShell {packages = [pkgs.nodejs_24];};
    });

    formatter = forAll (pkgs: pkgs.alejandra);
  };
}
