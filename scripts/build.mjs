// SPDX-License-Identifier: Apache-2.0

/** Bundle the server into dist/server.mjs. Usage: node scripts/build.mjs */

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const platformFile = (name) => fileURLToPath(new URL(`../src/platform/${name}`, import.meta.url));

/**
 * Run @cloudflare/workers-oauth-provider on Node.
 *
 * The library fetches client metadata from caller-supplied URLs, and only does
 * so when the Workers flag that blocks private addresses is on. Give it a
 * `fetch` with that same protection and report the flag as on. The two lines
 * belong together: never set the flag without replacing fetch.
 */
const oauthProviderOnNode = {
  name: "oauth-provider-on-node",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: platformFile("workers-runtime.ts") }));
    pluginBuild.onLoad({ filter: /workers-oauth-provider[\\/]dist[\\/]oauth-provider\.js$/ }, async ({ path }) => ({
      contents:
        `import { guardedFetch as fetch } from ${JSON.stringify(platformFile("guarded-fetch.ts"))};\n` +
        `const Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };\n` +
        (await readFile(path, "utf8")),
      loader: "js",
    }));
  },
};

await build({
  absWorkingDir: root,
  entryPoints: ["src/server.ts"],
  outfile: "dist/server.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: true,
  loader: { ".md": "text" },
  // Some bundled packages are CommonJS and call require() for Node built-ins.
  banner: { js: `import { createRequire } from "node:module"; const require = createRequire(import.meta.url);` },
  plugins: [oauthProviderOnNode],
  logLevel: "info",
});
