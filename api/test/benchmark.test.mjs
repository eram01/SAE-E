import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeLatencies } from '../bench/metrics.mjs';

test('summarizes benchmark samples with nearest-rank percentiles', () => {
  assert.deepEqual(summarizeLatencies([10, 20, 30, 40, 50]), {
    count: 5,
    min_ms: 10,
    p50_ms: 30,
    p95_ms: 50,
    p99_ms: 50,
    mean_ms: 30,
    max_ms: 50,
  });
});

test('rejects empty or invalid latency samples', () => {
  assert.throws(() => summarizeLatencies([]), /at least one sample/);
  assert.throws(() => summarizeLatencies([1, Number.NaN]), /finite non-negative/);
});
