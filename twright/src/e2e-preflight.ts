import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readTraceEntry } from '@e2e-dev/core/lib/cache/trace-read';
import { type E2EPlan, invocationSuffix } from './e2e-lock.js';
import { type Document, FlowError, type Workspace } from './model.js';
import { contextsFor } from './workspace.js';

const recordingName = /^[a-f0-9]{64}\.json$/;

export async function preflightE2E(
  ws: Workspace,
  flow: Document,
  plan: E2EPlan,
  directory: string,
  checkSecrets = true,
): Promise<void> {
  const declaredSecrets = new Set([flow, ...ws.skills, ...ws.contexts].flatMap((doc) => doc.frontmatter.secrets));
  async function document(
    doc: Document,
    stack: string[],
    parentId?: string,
    inheritedSecrets = new Map<string, string>(),
  ): Promise<void> {
    const capturedValues = new Set<string>();
    const source = path.relative(ws.root, doc.path).split(path.sep).join('/');
    if (stack.includes(source))
      throw new FlowError('SKILL_CIRCULAR_DEPENDENCY', `Skill cycle: ${[...stack, source].join(' -> ')}`);
    const scopedSecrets = new Map(inheritedSecrets);
    for (const declared of [...contextsFor(ws, doc), doc])
      for (const key of declared.frontmatter.secrets) {
        if (checkSecrets && !process.env[key])
          throw new FlowError('CONFIG_SECRET_MISSING', `Missing environment variable ${key}`);
        if (!scopedSecrets.has(key)) scopedSecrets.set(key, key);
      }
    const invocation = invocationSuffix(parentId);
    for (const section of ['setup', 'steps', 'teardown'] as const) {
      const steps = doc.sections[section] ?? [];
      if (!steps.length) continue;
      const bindingKey = `${source}:${section}${invocation}`;
      const binding = plan.bindings[bindingKey];
      if (!binding) throw new FlowError('LOCK_INCOMPLETE', `Missing compiled section ${bindingKey}`, 3);
      const calls = new Map(binding.calls.map((call) => [call.step, call]));
      const checks = new Set(binding.checks);
      const afterActions = new Set((binding.afterActions ?? []).map((entry) => entry.step));
      const valueOperations = new Map((binding.values ?? []).map((entry) => [entry.step, entry]));
      if (
        calls.size !== binding.calls.length ||
        checks.size !== binding.checks.length ||
        afterActions.size !== (binding.afterActions ?? []).length ||
        valueOperations.size !== (binding.values ?? []).length ||
        [...calls.keys(), ...checks, ...afterActions, ...valueOperations.keys()].some(
          (index) => index > steps.length,
        ) ||
        [...valueOperations.keys()].some((index) => calls.has(index) || checks.has(index) || afterActions.has(index)) ||
        [...afterActions].some((index) => checks.has(index)) ||
        [...checks].some((index) => calls.has(index))
      )
        throw new FlowError('LOCK_INVALID', `Invalid compiled section ${bindingKey}`, 3);
      for (const [index, item] of steps.entries()) {
        const ordinal = index + 1;
        const key = `${source}:${section}:${ordinal}${invocation}`;
        const valueOperation = valueOperations.get(ordinal);
        if (valueOperation) {
          if (valueOperation.source.level !== undefined && valueOperation.source.role !== 'heading')
            throw new FlowError('LOCK_INVALID', 'Heading level requires a heading source', 3);
          if (valueOperation.operation === 'capture') capturedValues.add(valueOperation.key);
          else if (!capturedValues.has(valueOperation.key))
            throw new FlowError('LOCK_INVALID', 'A value comparison precedes its capture', 3);
          continue;
        }
        if (afterActions.has(ordinal) && !plan.assertions[`${key}:after`])
          throw new FlowError('LOCK_INCOMPLETE', `Missing assertion ${key}:after`, 3);
        const call = calls.get(ordinal);
        if (checks.has(ordinal)) {
          if (!plan.assertions[key]) throw new FlowError('LOCK_INCOMPLETE', `Missing assertion ${key}`, 3);
        } else if (call) {
          const skill = ws.skills.find((candidate) => candidate.frontmatter.name === call.skill);
          if (!skill) throw new FlowError('SKILL_NOT_FOUND', `Unknown skill ${call.skill}`);
          const inputNames = new Set<string>();
          const childSecrets = new Map(scopedSecrets);
          for (const input of skill.frontmatter.inputs)
            if (input.default !== undefined) childSecrets.delete(input.name);
          for (const input of call.inputs) {
            if (inputNames.has(input.name) || !skill.frontmatter.inputs.some((def) => def.name === input.name))
              throw new FlowError('LOCK_INVALID', `Invalid input ${input.name} for ${call.skill}`, 3);
            inputNames.add(input.name);
            if (input.type === 'secret' && !declaredSecrets.has(input.value))
              throw new FlowError('LOCK_INVALID', `Undeclared secret ${input.value}`, 3);
            if (input.type === 'secret' && checkSecrets && !process.env[input.value])
              throw new FlowError('CONFIG_SECRET_MISSING', `Missing environment variable ${input.value}`);
            if (input.type === 'secret') childSecrets.set(input.name, input.value);
            else childSecrets.delete(input.name);
          }
          for (const input of skill.frontmatter.inputs)
            if (input.required && input.default === undefined && !inputNames.has(input.name))
              throw new FlowError('LOCK_INVALID', `Missing input ${input.name} for ${call.skill}`, 3);
          const id = `${parentId ? `${parentId}>` : ''}${source}:${item.line}`;
          await document(skill, [...stack, source], id, childSecrets);
        } else {
          const action = plan.actions[key];
          if (!action?.instruction) throw new FlowError('LOCK_INCOMPLETE', `Missing action ${key}`, 3);
          const methods =
            Number(action.recordings.length > 0) +
            Number(!!action.secretFill) +
            Number(!!action.literalFill) +
            Number(!!action.tap) +
            Number(!!action.navigation) +
            Number(!!action.stateCheck);
          if (!methods) throw new FlowError('LOCK_INCOMPLETE', `No recording for ${key}`, 3);
          if (action.recordings.length > 1)
            throw new FlowError('LOCK_INVALID', `Ambiguous action recordings for ${key}`, 3);
          if (methods > 1) throw new FlowError('LOCK_INVALID', `Multiple action recordings for ${key}`, 3);
          if (action.secretFill && !declaredSecrets.has(action.secretFill.secret))
            throw new FlowError('LOCK_INVALID', `Undeclared secret ${action.secretFill.secret}`, 3);
          if (action.secretFill && checkSecrets && !process.env[action.secretFill.secret])
            throw new FlowError('CONFIG_SECRET_MISSING', `Missing environment variable ${action.secretFill.secret}`);
          if (action.secretFill && !action.secretFill.parameter)
            throw new FlowError('LOCK_INCOMPLETE', `Missing secret parameter binding for ${key}`, 3);
          if (
            action.secretFill?.parameter &&
            scopedSecrets.get(action.secretFill.parameter) !== action.secretFill.secret
          )
            throw new FlowError('LOCK_INVALID', `Secret parameter binding changed for ${key}`, 3);
          if (
            action.navigation &&
            new URL(action.navigation.path, ws.config.target.baseUrl).origin !==
              new URL(ws.config.target.baseUrl).origin
          )
            throw new FlowError('LOCK_INVALID', `Navigation leaves the configured origin for ${key}`, 3);
          for (const name of action.recordings) {
            if (!recordingName.test(name))
              throw new FlowError('LOCK_INVALID', `Invalid recording reference in ${key}`, 3);
            let data: unknown;
            try {
              data = JSON.parse(await readFile(path.join(directory, name), 'utf8'));
            } catch {
              throw new FlowError('LOCK_INCOMPLETE', `Missing or invalid recording ${name} for ${key}`, 3);
            }
            const entry = readTraceEntry(data);
            if (!entry || entry.payload.recordedFor?.testId !== `core:${key}`)
              throw new FlowError('LOCK_INVALID', `Invalid recording or action identity for ${name}`, 3);
            if (entry.payload.truncated || entry.payload.actions.some((action) => action.name === 'tool'))
              throw new FlowError('LOCK_INCOMPLETE', `Recording ${name} cannot replay without the model`, 3);
          }
        }
      }
    }
    const section = doc === flow ? 'expected outcome' : 'postconditions';
    for (const item of doc.sections[section] ?? []) {
      const key = `${source}:${section}:${item.line}${invocation}`;
      if (!plan.assertions[key]) throw new FlowError('LOCK_INCOMPLETE', `Missing assertion ${key}`, 3);
    }
  }
  await document(flow, []);
}
