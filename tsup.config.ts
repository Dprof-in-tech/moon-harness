import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/index.ts", serve: "src/server/serve.ts" },
  format: ["esm"],
  target: "node22",
  platform: "node",
  dts: { entry: { index: "src/index.ts" } },
  sourcemap: true,
  clean: true,
  // Dependencies stay external; only this repo's code is bundled.
  skipNodeModulesBundle: true,
});
