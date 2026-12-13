import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadLocalEnv } from './local-env.mjs';

loadLocalEnv();
console.log(process.env.GEMINI_API_KEY?.trim()
  ? 'FitCheck: Gemini key loaded.'
  : 'FitCheck: starting in text mode. Set GEMINI_API_KEY in .env to enable Live voice.');

const root = fileURLToPath(new URL('../', import.meta.url));
const python = fileURLToPath(new URL('../.venv/bin/python3', import.meta.url));
const server = spawn(python, [
  '-m', 'uvicorn', '--app-dir', 'services/api', 'fitcheck.main:app',
  '--host', '127.0.0.1', '--port', process.env.PORT || '8000',
], { cwd: root, stdio: 'inherit' });
server.on('error', () => {
  console.error('Could not start FitCheck. Create .venv and install the API requirements first.');
  process.exitCode = 1;
});
process.on('SIGTERM', () => server.kill('SIGTERM'));
server.on('exit', code => { process.exitCode = code ?? 1; });
