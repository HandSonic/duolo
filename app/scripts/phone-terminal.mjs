// Writes the xterm.js files of the phones' terminal page (mobile/terminal/vendor) from this app's packages, in
// JavaScript that old Android WebViews read: phones without Google Play keep the one they came with for years, and one
// that can't parse xterm.js shows an empty terminal. What such a WebView lacks beside syntax is in
// mobile/terminal/compat.js. `pnpm build` runs it with --check, which only tells whether the files are up to date.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { transformWithEsbuild } from "vite";

/** The oldest WebView it is written for: the first with ResizeObserver and `\p{…}` in regular expressions. */
const TARGET = "chrome64";
const PACKAGES = ["xterm", "addon-unicode11", "addon-web-links"];

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const check = process.argv.includes("--check");
const old = [];
for (const name of PACKAGES) {
  const source = readFileSync(path(`../node_modules/@xterm/${name}/lib/${name}.js`), "utf8").replace(/^\/\/# sourceMappingURL=.*\n?/m, "");
  const { code } = await transformWithEsbuild(source, `${name}.js`, { target: TARGET, minify: true, legalComments: "none", sourcemap: false });
  const file = path(`../../mobile/terminal/vendor/${name}.js`);
  if (check && readFileSync(file, "utf8") !== code) old.push(name);
  if (!check) writeFileSync(file, code);
}
// The page's own scripts are packed as they are.
for (const name of ["compat.js", "terminal.js"]) {
  const source = readFileSync(path(`../../mobile/terminal/${name}`), "utf8");
  const print = async (target) => (await transformWithEsbuild(source, name, { target, sourcemap: false })).code;
  if ((await print(TARGET)) !== (await print("esnext"))) {
    console.error(`mobile/terminal/${name} uses JavaScript newer than ${TARGET}`);
    process.exit(1);
  }
}
if (old.length > 0) {
  console.error(`mobile/terminal/vendor is not from this app's xterm.js (${old.join(", ")}): run node scripts/phone-terminal.mjs`);
  process.exit(1);
}
