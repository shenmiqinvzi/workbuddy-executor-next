/**
 * Aggregate quota reports without turning unknown values into zero.
 * A total is reported only when every configured executor returns a finite
 * numeric remaining value in the same unit.
 */
export async function aggregateQuota(executors) {
  const sources = [];
  for (const [executorId, executor] of executors) {
    try {
      const result = await executor.quota();
      sources.push({ executorId, ...result });
    } catch (error) {
      sources.push({
        executorId,
        known: false,
        remaining: null,
        unit: null,
        source: null,
        note: `Quota query failed: ${error.message}`
      });
    }
  }
  const allKnown = sources.length > 0 && sources.every((item) => item.known === true && Number.isFinite(item.remaining));
  const units = new Set(sources.map((item) => item.unit));
  if (allKnown && units.size === 1) {
    return {
      known: true,
      remaining: sources.reduce((sum, item) => sum + item.remaining, 0),
      unit: sources[0].unit,
      sources,
      generatedAt: new Date().toISOString()
    };
  }
  return {
    known: false,
    remaining: null,
    unit: null,
    sources,
    note: 'At least one executor did not report a known quota in a compatible unit. Unknown is not zero.',
    generatedAt: new Date().toISOString()
  };
}
