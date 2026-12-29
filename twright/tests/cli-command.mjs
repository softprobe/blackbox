import path from 'node:path';

const binary = process.argv.includes('--binary');
export const command = binary ? path.resolve('dist/bin/twright') : process.execPath;
export const prefix = binary ? [] : [path.resolve('dist/cli.js')];
