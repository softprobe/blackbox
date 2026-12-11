import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const bundlePath = process.env.SOFTPROBE_WEB_RECORD_BUNDLE;
const recordEntry = process.env.SOFTPROBE_WEB_RECORD_ENTRY;
if (!recordEntry || !bundlePath) {
  throw new Error("Set SOFTPROBE_WEB_RECORD_ENTRY and SOFTPROBE_WEB_RECORD_BUNDLE to build the E2E web-record bundle.");
}

export default {
  resolve: {
    alias: [{
      find: "@softprobe/web-record",
      replacement: resolve(recordEntry),
    }],
  },
  build: {
    outDir: dirname(bundlePath),
    emptyOutDir: false,
    lib: {
      entry: resolve(scriptDir, "web-record-init.ts"),
      name: "SoftprobeWebRecordE2E",
      formats: ["iife"],
      fileName: () => basename(bundlePath),
    },
    rollupOptions: {
      output: { inlineDynamicImports: true },
    },
  },
};
