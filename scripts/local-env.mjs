import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

export function loadLocalEnv(file = new URL('../.env', import.meta.url), environment = process.env) {
  let contents;
  try {
    contents = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }

  for (const [name, value] of Object.entries(parseEnv(contents))) {
    const inherited = environment[name];
    if (inherited === undefined || (name === 'GEMINI_API_KEY' && !inherited.trim())) {
      environment[name] = value;
    }
  }
}
