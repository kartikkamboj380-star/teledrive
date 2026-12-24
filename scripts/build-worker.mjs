// Bundles the remote worker into one Node CommonJS file (dist-worker/hf-worker.cjs).
// npm packages (GramJS etc.) stay external and resolve from node_modules that
// `npm ci` installs in the workflow. CommonJS is used because GramJS relies on
// directory imports that the Node ESM loader does not resolve.
import { build } from "esbuild";

await build({
  entryPoints: ["src/worker/main.ts"],
  outfile: "dist-worker/hf-worker.cjs",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  packages: "external",
  sourcemap: false,
  logLevel: "warning",
});
