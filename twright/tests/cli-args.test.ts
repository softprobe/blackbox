import { describe, expect, it } from 'vitest';
import { applyHeaded, parseCliArgs } from '../src/cli-args.js';

describe('parseCliArgs', () => {
  it('reads --headed, --mode, and a selected flow in any order', () => {
    expect(parseCliArgs(['flows/example.flow.md', '--mode', 'strict', '--headed'])).toEqual({
      headed: true,
      modeSpecified: true,
      mode: 'strict',
      selected: 'flows/example.flow.md',
    });
    expect(parseCliArgs(['--headed', '--mode', 'heal', 'Checkout'])).toEqual({
      headed: true,
      modeSpecified: true,
      mode: 'heal',
      selected: 'Checkout',
    });
  });

  it('leaves headed off and mode unset when those flags are absent', () => {
    expect(parseCliArgs(['flows/example.flow.md'])).toEqual({
      headed: false,
      modeSpecified: false,
      mode: undefined,
      selected: 'flows/example.flow.md',
    });
    expect(parseCliArgs([])).toEqual({
      headed: false,
      modeSpecified: false,
      mode: undefined,
      selected: undefined,
    });
  });

  it('marks --mode as specified even when the value is missing', () => {
    expect(parseCliArgs(['--mode'])).toEqual({
      headed: false,
      modeSpecified: true,
      mode: undefined,
      selected: undefined,
    });
    expect(parseCliArgs(['--mode', '--headed', 'flows/example.flow.md'])).toEqual({
      headed: true,
      modeSpecified: true,
      mode: '--headed',
      selected: 'flows/example.flow.md',
    });
  });

  it('does not treat a mode value as the selected flow', () => {
    expect(parseCliArgs(['--mode', 'strict'])).toEqual({
      headed: false,
      modeSpecified: true,
      mode: 'strict',
      selected: undefined,
    });
  });
});

describe('applyHeaded', () => {
  it('forces headless off only when --headed is set', () => {
    const headless = { target: { headless: true } };
    applyHeaded(headless, false);
    expect(headless.target.headless).toBe(true);
    applyHeaded(headless, true);
    expect(headless.target.headless).toBe(false);

    const alreadyHeaded = { target: { headless: false } };
    applyHeaded(alreadyHeaded, true);
    expect(alreadyHeaded.target.headless).toBe(false);
    applyHeaded(alreadyHeaded, false);
    expect(alreadyHeaded.target.headless).toBe(false);
  });
});
