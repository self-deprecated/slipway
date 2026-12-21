import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "slipway-cloud",
    compatibilityDate: "2026-01-01",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/index.ts",
    exports: {
      WorkspaceDO: exports.durableObject({ storage: "sqlite" }),
      DirectoryDO: exports.durableObject({ storage: "sqlite" }),
      RelayDO: exports.durableObject({ storage: "sqlite" }),
    },
    triggers: [
      triggers.fetch({ pattern: "slipway.selfdep.com/*", zone: "selfdep.com" }),
      triggers.fetch({ pattern: "slipway-relay.selfdep.com/*", zone: "selfdep.com" }),
      triggers.fetch({ pattern: "slipway.link/*", zone: "slipway.link" }),
      triggers.fetch({ pattern: "*.slipway.link/*", zone: "slipway.link" }),
    ],
    env: {
      API_DOMAIN: bindings.text("slipway.selfdep.com"),
      RELAY_DOMAIN: bindings.text("slipway-relay.selfdep.com"),
      PREVIEW_DOMAIN: bindings.text("slipway.link"),
      CLERK_ISSUER: bindings.text("https://clerk.selfdep.com"),
      CLERK_PUBLISHABLE_KEY: bindings.text("pk_live_Y2xlcmsuc2VsZmRlcC5jb20k"),
      APNS_TOPIC: bindings.text("ai.selfdeprecated.slipway"),
      REQUIRE_MEMBERSHIP: bindings.text("0"),
      BLOBS: bindings.r2({ name: "slipway-cloud-blobs" }),
      WORKSPACE: bindings.durableObject({ worker: "slipway-cloud", exportName: "WorkspaceDO" }),
      DIRECTORY: bindings.durableObject({ worker: "slipway-cloud", exportName: "DirectoryDO" }),
      RELAY: bindings.durableObject({ worker: "slipway-cloud", exportName: "RelayDO" }),
    },
  },
});
