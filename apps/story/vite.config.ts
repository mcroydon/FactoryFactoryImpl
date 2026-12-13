import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

export default defineConfig({
  base: "./",
  plugins: [react()],
  resolve: {
    alias: {
      "@ffimpl/core": path.resolve(import.meta.dirname, "../../packages/core/src/index.ts"),
    },
  },
  build: {
    rolldownOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("/node_modules/react/") || id.includes("/node_modules/react-dom/")) {
            return "react";
          }
          if (id.includes("/node_modules/yaml/") || id.includes("/node_modules/zod/")) {
            return "parser";
          }
          return undefined;
        },
      },
    },
  },
});
