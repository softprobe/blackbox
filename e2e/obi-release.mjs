import { spawn } from "node:child_process";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const OBI_VERSION = "1.0.0";
const RELEASE_URL = `https://github.com/open-telemetry/opentelemetry-ebpf-instrumentation/releases/download/v${OBI_VERSION}`;

function run(command, args, { cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: "inherit" });
    child.once("error", (error) => reject(new Error(
      error.code === "ENOENT" ? `Required command '${command}' is unavailable.` : error.message,
    )));
    child.once("close", (code) => code === 0
      ? resolve()
      : reject(new Error(`${command} exited with code ${code ?? 1}`)));
  });
}

async function downloadArchive(filename, outputPath) {
  const response = await fetch(`${RELEASE_URL}/${filename}`);
  if (!response.ok) throw new Error(`Could not download official OBI archive ${filename}: HTTP ${response.status}`);
  await writeFile(outputPath, Buffer.from(await response.arrayBuffer()), { mode: 0o600 });
}

export async function prepareOfficialObi({ directory, architecture }) {
  if (!directory) throw new Error("An OBI temporary directory is required.");
  if (architecture !== "amd64" && architecture !== "arm64") {
    throw new Error(`Unsupported OBI architecture: ${architecture}`);
  }
  const filename = `obi-v${OBI_VERSION}-linux-${architecture}.tar.gz`;
  const archivePath = join(directory, filename);
  const extractDir = join(directory, `obi-v${OBI_VERSION}-${architecture}`);
  await mkdir(directory, { recursive: true });
  await downloadArchive(filename, archivePath);
  await mkdir(extractDir, { recursive: true });
  await run("tar", ["-xzf", archivePath, "-C", extractDir]);
  const binaryPath = join(extractDir, "obi");
  if (!existsSync(binaryPath)) throw new Error(`Official OBI ${filename} did not contain the obi binary`);
  await chmod(binaryPath, 0o755);
  process.stdout.write(`[blackbox-e2e] Downloaded and extracted official OBI ${filename}.\n`);
  return { binaryPath, version: OBI_VERSION, architecture, archivePath };
}
