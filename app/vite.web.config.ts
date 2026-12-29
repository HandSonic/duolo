import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const out = fileURLToPath(new URL("dist-web", import.meta.url));

/** The build this page belongs to, as `duolo_core::build` says it: the server refuses a page of another. */
function build() {
  const cargo = readFileSync(new URL("../Cargo.toml", import.meta.url), "utf8");
  const version = process.env.DUOLO_VERSION || /^version = "([^"]+)"/m.exec(cargo)![1];
  return version.replace(/^v/, "");
}

/** The page under the name the server gives it (crates/duolo-host/src/web), with the build it is of. */
const page: Plugin = {
  name: "duolo:web-page",
  closeBundle() {
    renameSync(join(out, "web.html"), join(out, "index.html"));
    writeFileSync(join(out, "build.txt"), `${build()}\n`);
  },
};

// The UI for a browser (`duolo serve --web`, docs/design/web-client.md). Apart from the desktop's vite.config.ts, so
// nothing here changes what that builds.
export default defineConfig({
  plugins: [react(), page],
  define: { __WEB__: "true" },
  server: { fs: { allow: [".."] } },
  build: {
    target: "safari15",
    outDir: "dist-web",
    emptyOutDir: true,
    chunkSizeWarningLimit: 2000,
    rollupOptions: { input: fileURLToPath(new URL("web.html", import.meta.url)) },
  },
});
