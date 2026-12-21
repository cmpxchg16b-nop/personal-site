import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Vitest runs the same sources as Next.js, so it needs the same "@/" →
// "src/" alias (tsconfig paths are not read by the test runner). Tests run
// in Node by default; the DOM component tests opt into jsdom per file with
// a `// @vitest-environment jsdom` comment.
export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    environment: "node",
  },
});
