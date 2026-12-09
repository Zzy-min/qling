import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktopRoot = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root: desktopRoot,
  plugins: [react()],
  resolve: {
    alias: {
      "@protocol": resolve(desktopRoot, "../src/desktop/protocol.ts"),
      "@browser-page": resolve(desktopRoot, "../src/tools/browser-page.ts"),
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: [resolve(desktopRoot, "src/test-setup.ts")],
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
