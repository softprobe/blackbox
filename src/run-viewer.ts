import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withFavicon } from './favicon.js';
import type { RunOutcome } from './model.js';

export type RunEvent = {
  source: string;
  line: number;
  text: string;
  kind: 'action' | 'check' | 'skill' | 'run';
  status: 'passed' | 'failed';
  detail?: string;
  screenshot?: string;
};

/** A local, source-aligned report. Screenshots may contain sensitive UI data. */
export class RunViewer {
  readonly file: string;
  private readonly events: RunEvent[] = [];
  private status: 'running' | 'passed' | 'failed' = 'running';
  private outcome?: RunOutcome;
  constructor(
    private readonly directory: string,
    private readonly title: string,
    private readonly tracePath: string,
  ) {
    this.file = path.join(directory, 'index.html');
  }
  async start() {
    await mkdir(this.directory, { recursive: true });
    await this.write();
  }
  async add(event: RunEvent, screenshot: (file: string) => Promise<unknown>) {
    const filename = `screen-${this.events.length + 1}.png`;
    try {
      await screenshot(path.join(this.directory, filename));
      event.screenshot = filename;
    } catch {
      // The report remains useful if a browser closed before a screenshot.
    }
    this.events.push(event);
    await this.write();
  }
  async finish(status: 'passed' | 'failed', outcome?: RunOutcome) {
    this.status = status;
    this.outcome = outcome;
    await this.write();
  }
  private async write() {
    const data = JSON.stringify({
      title: this.title,
      status: this.status,
      outcome: this.outcome,
      events: this.events,
      tracePath: this.tracePath,
    }).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    const template = await readFile(new URL('./templates/run-viewer.html', import.meta.url), 'utf8');
    const html = await withFavicon(template.replace('__UWRIGHT_REPORT_DATA_JSON__', data));
    const temporary = path.join(this.directory, 'index.tmp');
    await writeFile(temporary, html);
    await rename(temporary, this.file);
  }
}
