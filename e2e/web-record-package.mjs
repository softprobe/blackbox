import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const npmCache = join(scriptDir, ".cache", "npm");
const candidateRef = "3d8058a571d316f6a08fa49ba73a5ce9f04e5182";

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
  const version = env.WEB_RECORD_VERSION?.trim();
  return version ? { version } : { ref: candidateRef };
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

async function installCandidateWebRecord(directory, ref, env) {
  const source = join(directory, "source");
  const tarballs = join(directory, "tarballs");
  await mkdir(source);
  await mkdir(tarballs);
  const git = (args) => runCommand("git", args, { cwd: source, env }, "Checking out the browser SDK candidate");
  await git(["init", "--quiet"]);
  await git(["fetch", "--depth=1", "--no-tags", "https://github.com/softprobe/softprobe-js.git", ref]);
  await git(["checkout", "--quiet", "--detach", "FETCH_HEAD"]);
  const workspaces = ["-w", "@softprobe/tracing", "-w", "@softprobe/web-record"];
  await installPackages(source, ["ci", ...workspaces, "--include-workspace-root"], env);
  await runCommand("npm", ["run", "build", ...workspaces], { cwd: source, env }, "Building the browser SDK candidate");
  await runCommand(
    "npm",
    ["pack", ...workspaces, "--ignore-scripts", "--pack-destination", tarballs],
    { cwd: source, env },
    "Packing the browser SDK candidate",
  );
  return installTarballWebRecord(join(directory, "installed"), tarballs, { env });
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
  browserPath = join(tempDir, "softprobe-web-record.umd.js"),
  env = process.env,
}) {
  const { tarballDir, version, ref } = resolveWebRecordSource(env);
  await mkdir(tempDir, { recursive: true });
  const packageDir = await mkdtemp(join(tempDir, "sdk-"));
  try {
    const recordEntry = ref
      ? await installCandidateWebRecord(packageDir, ref, env)
      : tarballDir
        ? await installTarballWebRecord(packageDir, tarballDir, { env })
        : await installPublishedWebRecord(packageDir, version, env);
    const distDir = dirname(recordEntry);
    const { version: packageVersion } = JSON.parse(await readFile(join(distDir, "../package.json"), "utf8"));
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
    await copyFile(join(distDir, "browser.js"), browserPath);
    const source = ref ? `softprobe/softprobe-js@${ref}` : tarballDir ? "local tarballs" : "npm";
    return { bundlePath, browserPath, packageVersion, source };
  } finally {
    await rm(packageDir, { recursive: true, force: true });
  }
}
