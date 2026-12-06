import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Tests run from source. `npm run build` also compiles them into dist/, and those
    // copies must not be collected a second time.
    exclude: [...configDefaults.exclude, "dist/**", "graph-viewer/dist/**"],
  },
});
