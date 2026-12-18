// Copies public/ to dist/ and adds content hashes to styles.css and main.js so
// GitHub Pages' caching never serves a stale stylesheet. No dependencies.
import { createHash } from "node:crypto";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL(".", import.meta.url).pathname;
const src = join(root, "public");
const out = join(root, "dist");

rmSync(out, { recursive: true, force: true });
cpSync(src, out, { recursive: true });

const hash = (file) => createHash("sha256").update(readFileSync(join(out, file))).digest("hex").slice(0, 10);
let html = readFileSync(join(out, "index.html"), "utf8");
for (const asset of ["styles.css", "main.js"]) {
  html = html.replace(`"${asset}"`, `"${asset}?v=${hash(asset)}"`);
}
writeFileSync(join(out, "index.html"), html);
console.log(`Built ${out}`);
