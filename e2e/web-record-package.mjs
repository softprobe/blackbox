import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const npmCache = join(scriptDir, ".cache", "npm");

function runCommand(command, args, options = {}, description = command) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      stdio: "inherit",
      ...options,
    });
    child.once("error", rejectPromise);
    child.once("close", (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`${description} failed with exit code ${code ?? 1}.`));
    });
  });
}

export function resolveWebRecordSource(env = process.env) {
  const tarballDir = env.WEB_RECORD_TARBALL_DIR?.trim();
  if (tarballDir) return { tarballDir: resolve(tarballDir) };
  return { version: env.WEB_RECORD_VERSION?.trim() || "latest" };
}

function installPackages(directory, args, env) {
  return runCommand(
    "npm",
    [...args, "--ignore-scripts", "--no-audit", "--no-fund", "--cache", npmCache],
    { cwd: directory, env },
    "Installing Blackbox E2E browser dependencies",
  );
}

async function installTarballWebRecord(directory, tarballDir, { env = process.env } = {}) {
  const resolvedTarballDir = resolve(tarballDir);
  if (!existsSync(resolvedTarballDir)) {
    throw new Error(`WEB_RECORD_TARBALL_DIR does not exist: ${resolvedTarballDir}`);
  }
  const files = await readdir(resolvedTarballDir);
  const tracingTgz = files.find((f) => f.startsWith("softprobe-tracing-") && f.endsWith(".tgz"));
  const webRecordTgz = files.find((f) => f.startsWith("softprobe-web-record-") && f.endsWith(".tgz"));
  if (!webRecordTgz) {
    throw new Error(`No softprobe-web-record-*.tgz found in ${resolvedTarballDir}`);
  }
  const deps = {
    "@softprobe/web-record": `file:${join(resolvedTarballDir, webRecordTgz)}`,
  };
  if (tracingTgz) {
    deps["@softprobe/tracing"] = `file:${join(resolvedTarballDir, tracingTgz)}`;
  }
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "package.json"), `${JSON.stringify({
    private: true,
    dependencies: deps,
  }, null, 2)}\n`);
  await installPackages(directory, ["install", "--no-package-lock"], env);
  const entry = join(directory, "node_modules/@softprobe/web-record/dist/index.js");
  if (!existsSync(entry)) {
    throw new Error(`Tarball install from ${resolvedTarballDir} did not include dist/index.js.`);
  }
  return entry;
}

async function installPublishedWebRecord(directory, version, env) {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "package.json"), `${JSON.stringify({
    private: true,
    dependencies: {
      "@softprobe/web-record": version,
    },
  }, null, 2)}\n`);
  await installPackages(directory, ["install", "--no-package-lock", "--prefer-online"], env);
  const entry = join(directory, "node_modules/@softprobe/web-record/dist/index.js");
  if (!existsSync(entry)) {
    throw new Error(`@softprobe/web-record@${version} did not include dist/index.js.`);
  }
  return entry;
}

async function ensureVite(env) {
  const localVite = join(scriptDir, "node_modules/.bin/vite");
  if (!existsSync(localVite)) {
    await installPackages(scriptDir, ["ci"], env);
  }
  return localVite;
}

export async function prepareWebRecordBundle({
  tempDir,
  bundlePath = join(tempDir, "softprobe-web-record.js"),
  env = process.env,
}) {
  const { tarballDir, version } = resolveWebRecordSource(env);
  await mkdir(tempDir, { recursive: true });
  const packageDir = await mkdtemp(join(tempDir, "sdk-"));
  try {
    const recordEntry = tarballDir
      ? await installTarballWebRecord(packageDir, tarballDir, { env })
      : await installPublishedWebRecord(packageDir, version, env);
    const viteBin = await ensureVite(env);
    await mkdir(dirname(bundlePath), { recursive: true });
    await runCommand(
      viteBin,
      ["build", `--config=${join(scriptDir, "web-record-bundle.vite.config.mjs")}`],
      {
        cwd: scriptDir,
        env: {
          ...env,
          SOFTPROBE_WEB_RECORD_ENTRY: recordEntry,
          SOFTPROBE_WEB_RECORD_BUNDLE: bundlePath,
        },
      },
      "Building the @softprobe/web-record browser bundle",
    );
    if (!existsSync(bundlePath)) {
      throw new Error(`The browser bundle was not produced at ${bundlePath}.`);
    }
  } finally {
    await rm(packageDir, { recursive: true, force: true });
  }
  return { bundlePath };
}
