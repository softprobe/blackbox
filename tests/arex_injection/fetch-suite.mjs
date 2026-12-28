import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const commit = "20c9075595ecd31ce6a71ae40e94f28852625160";
const source = `https://raw.githubusercontent.com/softprobe/demo-ota/${commit}/tests/arex-inject`;
const files = readFileSync("suite.sha256", "utf8").trim().split("\n");
for (const line of files) {
  const [expected, path] = line.split("  ");
  const contents = execFileSync("curl", [
    "--fail", "--silent", "--show-error", "--max-time", "30", "--retry", "3",
    `${source}/${path}`,
  ]);
  if (createHash("sha256").update(contents).digest("hex") !== expected) {
    throw new Error(`Suite checksum mismatch for ${path}`);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}
console.log(`Verified ${files.length} Playwright suite files from demo-ota@${commit}`);
