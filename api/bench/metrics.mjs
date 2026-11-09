export function summarizeLatencies(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('Expected at least one sample');
  }
  if (values.some(value => !Number.isFinite(value) || value < 0)) {
    throw new Error('Latency samples must be finite non-negative numbers');
  }

  const sorted = [...values].sort((a, b) => a - b);
  const nearestRank = percentile => sorted[Math.ceil(percentile * sorted.length) - 1];
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    count: sorted.length,
    min_ms: round(sorted[0]),
    p50_ms: round(nearestRank(0.5)),
    p95_ms: round(nearestRank(0.95)),
    p99_ms: round(nearestRank(0.99)),
    mean_ms: round(total / sorted.length),
    max_ms: round(sorted.at(-1)),
  };
}

const round = value => Number(value.toFixed(3));
