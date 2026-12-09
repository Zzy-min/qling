import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktopRoot = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root: desktopRoot,
  base: "./",
  plugins: [react()],
  resolve: {
    alias: {
      "@protocol": resolve(desktopRoot, "../src/desktop/protocol.ts"),
      "@browser-page": resolve(desktopRoot, "../src/tools/browser-page.ts"),
    },
  },
  build: {
    outDir: resolve(desktopRoot, "dist/renderer"),
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: {
        main: resolve(desktopRoot, "index.html"),
        quickAsk: resolve(desktopRoot, "quick-ask.html"),
      },
    },
  },
});
