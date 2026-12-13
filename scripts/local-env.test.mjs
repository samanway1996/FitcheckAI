import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadLocalEnv } from './local-env.mjs';

test('an empty exported Gemini key falls back to the local file', t => {
  const directory = mkdtempSync(join(tmpdir(), 'fitcheck-env-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const file = join(directory, '.env');
  writeFileSync(file, 'GEMINI_API_KEY=example-value\nPORT=8000\n');

  const emptyKey = { GEMINI_API_KEY: ' ', PORT: '8001' };
  loadLocalEnv(file, emptyKey);
  assert.deepEqual(emptyKey, { GEMINI_API_KEY: 'example-value', PORT: '8001' });

  const configuredKey = { GEMINI_API_KEY: 'explicit-value' };
  loadLocalEnv(file, configuredKey);
  assert.deepEqual(configuredKey, { GEMINI_API_KEY: 'explicit-value', PORT: '8000' });
});
