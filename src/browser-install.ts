import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium, firefox, webkit } from 'playwright';
import type { Config } from './model.js';

type BrowserName = Config['target']['browser'];

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

export async function ensureBrowserInstalled(browser: BrowserName) {
  const browserType = { chromium, firefox, webkit }[browser];
  const executablePath = browserType.executablePath();
  try {
    await access(executablePath);
    return;
  } catch {
    // Install the configured browser on demand so `npx uwright` works in a fresh project.
  }

  process.stderr.write(`Downloading ${browser} for Uwright's first run...\n`);
  const playwrightCli = path.join(path.dirname(require.resolve('playwright')), 'cli.js');
  await execFileAsync(process.execPath, [playwrightCli, 'install', browser], { maxBuffer: 10 * 1024 * 1024 });
  await access(executablePath);
}
