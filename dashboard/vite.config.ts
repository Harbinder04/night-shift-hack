import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vitest/config";

const fromConfig = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  root: fromConfig("./"),
  plugins: [tailwindcss()],
  esbuild: { jsx: "automatic" },
  build: { outDir: fromConfig("../dist/dashboard-web"), emptyOutDir: true },
  test: {
    environment: "jsdom",
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["**/*.test.{ts,tsx}"],
      reporter: ["text", ["lcovonly", { projectRoot: fromConfig("../") }]],
      reportsDirectory: fromConfig("../coverage/dashboard"),
    },
  },
});
