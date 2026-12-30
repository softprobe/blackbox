import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = path.join(root, 'src', 'templates');
const destination = path.join(root, 'dist', 'templates');

await mkdir(destination, { recursive: true });
await Promise.all(
  ['watch.html', 'suite.html', 'run-viewer.html', 'favicon.svg', 'github.yml'].map((filename) =>
    copyFile(path.join(source, filename), path.join(destination, filename)),
  ),
);
