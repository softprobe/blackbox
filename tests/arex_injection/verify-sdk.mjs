import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const pins = read("package.json").devDependencies;
const locked = read("package-lock.json").packages;
const installed = read("node_modules/.package-lock.json").packages;
const paths = ["e2e", "injection", "tracing"].map((pkg) => `node_modules/@softprobe/${pkg}`);

for (const packages of [locked, installed]) {
  assert.deepEqual(Object.keys(packages).filter((p) => p.includes("node_modules/@softprobe/")).sort(), paths);
}

const evidence = paths.map((path) => {
  const { name, version } = read(`${path}/package.json`);
  const { resolved, integrity } = locked[path];
  assert.equal(path, `node_modules/${name}`);
  assert.equal(version, pins[name]);
  assert.equal(version, pins["@softprobe/injection"]);
  assert.equal(resolved, `https://registry.npmjs.org/${name}/-/${name.split("/")[1]}-${version}.tgz`);
  assert.match(integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
  for (const pkg of [locked[path], installed[path]]) {
    assert.equal(pkg.version, version);
    assert.equal(pkg.resolved, resolved);
    assert.equal(pkg.integrity, integrity);
  }
  return { name, version, resolved, integrity };
});

const json = JSON.stringify(evidence, null, 2) + "\n";
if (process.argv[2]) writeFileSync(process.argv[2], json);
process.stdout.write(json);
