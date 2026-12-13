export const metricLabels = {
  setup: 'Start voice to Live ready',
  firstAudio: 'Speech-end signal to ordinary reply',
  firstAudioWithTool: 'Speech-end signal to reply with a tool',
  tool: 'Tool call to result ready',
  interrupt: 'Interruption signal to playback stop request',
  '/confirm': 'Confirmation to updated cards',
};

export function summarizeMetrics(samples) {
  return Object.entries(metricLabels).flatMap(([name, label]) => {
    const values = samples.filter(sample => sample.name === name &&
      Number.isFinite(sample.milliseconds) && sample.milliseconds >= 0)
      .map(sample => sample.milliseconds).sort((a, b) => a - b);
    if (!values.length) return [];
    const percentile = fraction => Math.round(values[Math.ceil(values.length * fraction) - 1]);
    return [{ name, label, count: values.length, p50: percentile(0.5), p95: percentile(0.95) }];
  });
}
