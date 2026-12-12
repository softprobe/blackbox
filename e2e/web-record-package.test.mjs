import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

import { resolveWebRecordSource } from "./web-record-package.mjs";

test("defaults to an exact browser SDK candidate checkout", () => {
  assert.match(resolveWebRecordSource({}).ref, /^[a-f0-9]{40}$/);
});

test("honors a published SDK version", () => {
  assert.deepEqual(resolveWebRecordSource({ WEB_RECORD_VERSION: " 1.2.3 " }), { version: "1.2.3" });
});

test("uses explicitly supplied SDK tarballs", () => {
  assert.deepEqual(
    resolveWebRecordSource({ WEB_RECORD_TARBALL_DIR: "./sdk", WEB_RECORD_VERSION: "1.2.3" }),
    { tarballDir: resolve("./sdk") },
  );
});
