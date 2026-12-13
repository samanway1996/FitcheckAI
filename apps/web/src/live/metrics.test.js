import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeMetrics } from './metrics.js';

test('rehearsal percentiles distinguish ordinary, tool, and missing samples', () => {
  const ordinary = Array.from({ length: 20 }, (_, index) => ({
    name: 'firstAudio', milliseconds: (20 - index) * 50,
  }));
  const summary = summarizeMetrics([
    ...ordinary, { name: 'firstAudio', milliseconds: -1 },
    { name: 'firstAudioWithTool', milliseconds: 1200 },
    { name: 'interrupt', milliseconds: NaN },
  ]);
  assert.deepEqual(summary.map(({ name, count, p50, p95 }) => [name, count, p50, p95]), [
    ['firstAudio', 20, 500, 950], ['firstAudioWithTool', 1, 1200, 1200],
  ]);
});
