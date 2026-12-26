import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
export default defineConfig({
  resolve: {
    alias: {
      "@mnemic/shared/flags": fileURLToPath(
        new URL("../../packages/shared/src/flags.ts", import.meta.url),
      ),
      "@mnemic/shared/memory": fileURLToPath(
        new URL("../../packages/shared/src/memory.ts", import.meta.url),
      ),
      "@mnemic/shared": fileURLToPath(
        new URL("../../packages/shared/src/index.ts", import.meta.url),
      ),
    },
  },
});
