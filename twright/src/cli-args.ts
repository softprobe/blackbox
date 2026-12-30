export function parseCliArgs(args: string[]) {
  const headed = args.includes('--headed');
  const modeIndex = args.indexOf('--mode');
  const modeSpecified = modeIndex >= 0;
  const mode = modeSpecified ? args[modeIndex + 1] : undefined;
  const selected = args.find((x, i) => !x.startsWith('-') && (!modeSpecified || i !== modeIndex + 1));
  return { headed, modeSpecified, mode, selected };
}

export function applyHeaded(config: { target: { headless: boolean } }, headed: boolean) {
  if (headed) config.target.headless = false;
}
