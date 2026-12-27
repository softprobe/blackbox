import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseAllDocuments } from 'yaml';
import { z } from 'zod';
import type { AgentPlan } from './agent-plan.js';
import type { ItemResult } from './agent-run.js';
import { FlowError } from './model.js';

export function validateMaestro(source: string, items: AgentPlan['items']) {
  const docs = parseAllDocuments(source);
  if (docs.length !== 2 || docs.some((d) => d.errors.length))
    throw new FlowError('INVALID_BINDING', 'Expected one Maestro YAML flow');
  const [header, commands] = docs.map((d) => d.toJS());
  if (!(header?.url || header?.appId) || !Array.isArray(commands) || header.onFlowStart || header.onFlowComplete)
    throw new FlowError('INVALID_BINDING', 'Expected a single self-contained flow with a url or appId');
  let offset = 0;
  for (const { id, kind, binding } of items) {
    if (!('commands' in binding)) throw new FlowError('INVALID_BINDING', `${id}: expected a command count`);
    const group = commands.slice(offset, offset + binding.commands);
    if (
      group.some(
        (cmd) =>
          typeof cmd === 'object' &&
          (cmd?.runFlow ||
            cmd?.runScript ||
            cmd?.repeat ||
            Object.values(cmd ?? {}).some((v) => v && typeof v === 'object' && 'optional' in v && v.optional)),
      )
    )
      throw new FlowError('INVALID_BINDING', `${id}: use required top-level commands only`);
    if (
      kind === 'check' &&
      !group.some((cmd) => ['assertVisible', 'assertNotVisible', 'assertTrue'].some((key) => cmd?.[key] !== undefined))
    )
      throw new FlowError('INVALID_BINDING', `${id}: expected a native assertion`);
    offset += binding.commands;
  }
  if (offset !== commands.length) throw new FlowError('INVALID_BINDING', 'Cover every Maestro command exactly once');
}

const records = z.array(
  z.object({
    command: z
      .record(z.string(), z.object({ optional: z.boolean().optional() }))
      .refine((obj) => Object.keys(obj).length === 1),
    metadata: z.object({ depth: z.literal(0), status: z.string(), sequenceNumber: z.number().int().nonnegative() }),
  }),
);

export async function runMaestro(file: string, runDir: string, items: ItemResult[], timeout: number) {
  const destination = path.join(runDir, 'maestro');
  const header = parseAllDocuments(await readFile(file, 'utf8'))[0]!.toJS();
  const args = ['test', ...(header.url ? ['--headless'] : []), '--test-output-dir', destination, file];
  const processError = await promisify(execFile)('maestro', args, { timeout }).then(
    () => null,
    (e: Error) => e,
  );
  const files = await readdir(destination, { recursive: true }).catch(() => [] as string[]);
  const results = files.filter((f) => path.basename(f) === 'commands.json');
  if (results.length !== 1) throw processError ?? new Error('Missing or ambiguous Maestro command evidence');
  const rows = records.parse(JSON.parse(await readFile(path.join(destination, results[0]!), 'utf8')));
  if (rows.some((r, i) => r.metadata.sequenceNumber !== i)) throw new Error('Unexpected Maestro command sequence');
  const commands = rows.filter((r) => !r.command.defineVariablesCommand && !r.command.applyConfigurationCommand);
  let offset = 0;
  for (const item of items) {
    const count = 'commands' in item.binding ? item.binding.commands : 0;
    const group = commands.slice(offset, offset + count);
    if (!group.length) break;
    item.evidence = group.map((c) => Object.keys(c.command)[0] + ' ' + c.metadata.status).join(', ');
    if (
      group.length !== count ||
      group.some((c) => c.metadata.status !== 'COMPLETED' || Object.values(c.command).some((cmd) => cmd.optional)) ||
      (item.kind === 'check' && !group.some((c) => c.command.assertConditionCommand))
    ) {
      item.status = 'failed';
      item.error = 'Incomplete Maestro command or assertion';
      throw processError ?? new Error(item.error);
    }
    item.status = 'passed';
    offset += count;
  }
  if (processError) throw processError;
  if (commands.length !== offset || rows.some((r) => r.metadata.status !== 'COMPLETED'))
    throw new Error('Incomplete Maestro evidence');
}
