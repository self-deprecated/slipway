{
  lib,
  stdenvNoCC,
  makeWrapper,
  nodejs_24,
  gnutar,
  gzip,
  qrencode,
}:
stdenvNoCC.mkDerivation {
  pname = "slipway";
  version = (lib.importJSON ./package.json).version;
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [./src ./skill ./package.json];
  };
  nativeBuildInputs = [makeWrapper];
  # Node runs the TypeScript sources directly (type stripping); there is no build step.
  installPhase = ''
    runHook preInstall
    mkdir -p $out/lib/slipway $out/share
    cp -r src package.json $out/lib/slipway/
    cp -r skill $out/share/skill
    makeWrapper ${lib.getExe nodejs_24} $out/bin/slipway \
      --add-flags $out/lib/slipway/src/cli.ts \
      --prefix PATH : ${lib.makeBinPath [nodejs_24 gnutar gzip qrencode]}
    runHook postInstall
  '';
  meta = {
    description = "Push apps to a private server on your tailnet and get a URL back";
    mainProgram = "slipway";
    license = lib.licenses.mit;
  };
}
