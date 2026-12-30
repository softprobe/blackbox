import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { getRawAsset } from 'node:sea';
import { runMain } from 'node:module';
import { deserialize } from 'node:v8';
import { gunzipSync } from 'node:zlib';

function privateDirectory(directory) {
  const info = lstatSync(directory, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077))
    throw new Error('Expected a private Twright cache directory at ' + directory);
  return true;
}

// First launches can overlap. Never expose partially written modules to another process.
const payload = Buffer.from(getRawAsset('runtime'));
const cache = path.join(homedir(), '.cache', 'twright');
mkdirSync(cache, { recursive: true, mode: 0o700 });
privateDirectory(cache);
const root = path.join(cache, createHash('sha256').update(payload).digest('hex'));
if (!privateDirectory(root)) {
  const stage = mkdtempSync(path.join(cache, 'install-'));
  try {
    for (const [file, bytes, mode] of deserialize(gunzipSync(payload))) {
      const destination = path.join(stage, file);
      mkdirSync(path.dirname(destination), { recursive: true });
      writeFileSync(destination, bytes, { mode, flag: 'wx' });
    }
    try {
      renameSync(stage, root);
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || !privateDirectory(root)) throw error;
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

// Node child_process.fork and execFile use process.execPath. Dispatch only
// the packaged entrypoints needed by MCP and Playwright's browser installer.
const cli = path.join(root, 'dist/cli.js');
const workers = [
  cli,
  path.join(root, 'node_modules/playwright/cli.js'),
  path.join(root, 'node_modules/playwright-core/lib/entry/oopBrowserDownload.js'),
];
const worker = workers.includes(process.argv[2]);
if (worker) process.argv.splice(1, 1);
runMain(worker ? process.argv[1] : cli);
