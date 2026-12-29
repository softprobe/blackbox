import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

async function typescriptFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map((entry) => {
      const entryPath = path.join(directory, entry.name);
      return entry.isDirectory() ? typescriptFiles(entryPath) : entry.name.endsWith('.ts') ? [entryPath] : [];
    }),
  );
  return files.flat();
}

for (const file of await Promise.all(['src', 'tests'].map(typescriptFiles)).then((groups) => groups.flat())) {
  const source = await readFile(file, 'utf8');
  const lines = source.split('\n');
  const formatted = lines.flatMap((line, index) => {
    if (
      index > 0 &&
      line.match(/^(?:export\s+)?(?:async\s+)?function\s/) &&
      lines[index - 1] !== ''
    ) {
      return ['', line];
    }
    return [line];
  });
  const result = formatted.join('\n');
  if (result !== source) await writeFile(file, result);
}
