import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serialize } from 'node:v8';
import { gzipSync } from 'node:zlib';

// Keep dynamic ESM imports, browser workers and templates at their real paths.
// Use only locked production dependencies, never the contents of a developer's project.
const files = [];
function collect(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.endsWith('.map')) continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) collect(file);
    else if (entry.isFile()) files.push([file, readFileSync(file), entryMode(file)]);
  }
}
function entryMode(file) {
  return statSync(file).mode & 0o111 ? 0o700 : 0o600;
}
const { name, type, version } = JSON.parse(readFileSync('package.json', 'utf8'));
files.push(['package.json', Buffer.from(JSON.stringify({ name, type, version })), 0o600]);
// Build the file list from source. A prior build may have left old modules in dist/.
for (const entry of readdirSync('src')) {
  if (entry.endsWith('.ts') && entry !== 'telemetry.ts') {
    const file = path.join('dist', entry.slice(0, -3) + '.js');
    files.push([file, readFileSync(file), 0o600]);
  }
}
files.push(['dist/qa-site.mjs', readFileSync('dist/qa-site.mjs'), 0o600]);
for (const entry of readdirSync('src/templates')) {
  const file = path.join('dist/templates', entry);
  files.push([file, readFileSync(file), 0o600]);
}
const { packages } = JSON.parse(readFileSync('package-lock.json', 'utf8'));
for (const [directory, pkg] of Object.entries(packages)) {
  if (!directory || pkg.dev || pkg.devOptional) continue;
  if (!statSync(directory, { throwIfNoEntry: false }) && pkg.optional) continue;
  collect(directory);
}
const dir = mkdtempSync(path.join(tmpdir(), 'twright-build-'));
try {
  const runtime = path.join(dir, 'runtime.gz');
  writeFileSync(runtime, gzipSync(serialize(files)));
  const config = path.join(dir, 'sea.json');
  mkdirSync('dist/bin', { recursive: true });
  const output = path.resolve('dist/bin/twright');
  writeFileSync(config, JSON.stringify({
    main: 'scripts/launcher.mjs',
    mainFormat: 'module',
    output,
    disableExperimentalSEAWarning: true,
    assets: { runtime },
  }));
  execFileSync(process.execPath, ['--build-sea=' + config], { stdio: 'inherit' });
  chmodSync(output, 0o755);
  if (process.platform === 'darwin') execFileSync('codesign', ['--sign', '-', '--force', output]);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
