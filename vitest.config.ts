import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { readFileSync } from "node:fs";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // Memory checks need Node; they run with vitest.memory.config.ts (npm run test:memory).
  test: { exclude: [...configDefaults.exclude, "test/memory/**"] },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          API_KEY: "test-key",
          MAX_FETCH_BYTES: "1000000",
          // A TTF with Cyrillic, for tests of custom fonts.
          TEST_FONT: readFileSync("test/fixtures/DejaVuSansMono-Oblique.ttf").toString("base64"),
          // JPEGs for /pdf/images tests: a photo, a CMYK photo and a small logo.
          TEST_PHOTO: readFileSync("test/fixtures/photo.jpg").toString("base64"),
          TEST_CMYK: readFileSync("test/fixtures/cmyk.jpg").toString("base64"),
          TEST_LOGO: readFileSync("test/fixtures/logo.jpg").toString("base64"),
        },
        // Previews and JPEG conversion in /pdf/images; tests get the local, low-fidelity version.
        images: { binding: "IMAGES" },
      },
    }),
  ],
});
