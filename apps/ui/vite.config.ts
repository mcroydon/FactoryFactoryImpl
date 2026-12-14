import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

export default defineConfig({
  base: "/",
  plugins: [react()],
  server: {
    port: 5175,
    proxy: {
      "/api": "http://127.0.0.1:4310",
      "/auth": "http://127.0.0.1:4310",
      "/webhooks": "http://127.0.0.1:4310",
      "/healthz": "http://127.0.0.1:4310",
      "/readyz": "http://127.0.0.1:4310",
    },
  },
  build: {
    outDir: path.resolve(import.meta.dirname, "../../packages/cli/dist/ui-assets"),
    emptyOutDir: true,
    sourcemap: false,
  },
});
