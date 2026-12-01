import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");

fs.mkdirSync(distDir, { recursive: true });

// 1. Bundle frontend UI script as self-contained IIFE
const uiResult = await esbuild.build({
  entryPoints: [path.join(rootDir, "src/ui/app.ts")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: false,
  write: false,
});

const uiScript = uiResult.outputFiles[0].text;
const htmlTemplate = fs.readFileSync(path.join(rootDir, "src/ui/index.html"), "utf8");
const finalHtml = htmlTemplate.replace("<!-- INLINE_SCRIPT -->", () => `<script>\n${uiScript}\n</script>`);
fs.writeFileSync(path.join(distDir, "app.html"), finalHtml, "utf8");

// 2. Bundle MCP server as self-contained ESM runnable directly by Node
await esbuild.build({
  entryPoints: [path.join(rootDir, "src/server.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: ["node20"],
  outfile: path.join(distDir, "server.mjs"),
  banner: {
    js: [
      "#!/usr/bin/env node",
      'import { createRequire as __createRequire } from "node:module";',
      "const require = __createRequire(import.meta.url);",
    ].join("\n"),
  },
});

fs.chmodSync(path.join(distDir, "server.mjs"), 0o755);

// 3. Bundle lightweight CLI for hooks & automation workflows
await esbuild.build({
  entryPoints: [path.join(rootDir, "src/cli.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: ["node20"],
  outfile: path.join(distDir, "cli.mjs"),
  banner: {
    js: ["#!/usr/bin/env node"].join("\n"),
  },
});

fs.chmodSync(path.join(distDir, "cli.mjs"), 0o755);
console.log("Built dist/app.html, dist/server.mjs, and dist/cli.mjs successfully.");
