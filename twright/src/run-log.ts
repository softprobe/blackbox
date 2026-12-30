import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** Stores verbose run diagnostics outside the terminal progress summary. */
export class RunLog {
  private pending = Promise.resolve();

  constructor(readonly file: string) {}

  async start() {
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFile(this.file, '');
  }

  write(message: string) {
    this.pending = this.pending.then(() => appendFile(this.file, message));
    return this.pending;
  }

  flush() {
    return this.pending;
  }
}
