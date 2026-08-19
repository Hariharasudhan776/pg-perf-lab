'use strict';

/**
 * Timing comes from PostgreSQL's own `EXPLAIN (ANALYZE)` "Execution Time",
 * not from a client-side stopwatch, so network and driver overhead are
 * excluded. Median of N runs is reported; mean is kept for reference but the
 * median is what the tables use, because a single stall should not decide the
 * result.
 */

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Depth-first walk of an EXPLAIN JSON plan, collecting every node type. */
function nodeTypes(plan, acc = []) {
  if (!plan) return acc;
  if (plan['Node Type']) acc.push(plan['Node Type']);
  for (const child of plan.Plans || []) nodeTypes(child, acc);
  return acc;
}

/** The scan/sort nodes a reader actually cares about, in plan order, deduped. */
function shape(plan) {
  const interesting = new Set([
    'Seq Scan', 'Index Scan', 'Index Only Scan', 'Bitmap Heap Scan',
    'Bitmap Index Scan', 'Sort', 'Incremental Sort', 'Gather', 'Gather Merge',
    'Nested Loop', 'Hash Join', 'Merge Join', 'Materialize', 'Memoize', 'Limit',
  ]);
  const seen = [];
  for (const n of nodeTypes(plan)) {
    if (interesting.has(n) && !seen.includes(n)) seen.push(n);
  }
  return seen;
}

function heapFetches(plan, acc = { total: 0, found: false }) {
  if (!plan) return acc;
  if (typeof plan['Heap Fetches'] === 'number') {
    acc.total += plan['Heap Fetches'];
    acc.found = true;
  }
  for (const child of plan.Plans || []) heapFetches(child, acc);
  return acc;
}

/**
 * @param {import('pg').Client} client
 * @param {{sql: string, params: any[]}} query
 * @param {number} runs timed repetitions
 */
async function measure(client, query, runs) {
  const { sql, params } = query;

  // One untimed run so both sides of a comparison are measured warm. Cold-cache
  // numbers are dominated by whatever the OS happened to be caching, which
  // makes them irreproducible rather than realistic.
  await client.query({ text: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, values: params });

  const timings = [];
  let lastPlan = null;

  for (let i = 0; i < runs; i++) {
    const { rows } = await client.query({
      text: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
      values: params,
    });
    const explain = rows[0]['QUERY PLAN'][0];
    timings.push(explain['Execution Time']);
    lastPlan = explain;
  }

  // A readable plan to paste into the report.
  const { rows: textRows } = await client.query({
    text: `EXPLAIN (ANALYZE, BUFFERS) ${sql}`,
    values: params,
  });
  const planText = textRows.map((r) => r['QUERY PLAN']).join('\n');

  const fetches = heapFetches(lastPlan.Plan);
  const buffers = lastPlan.Plan['Shared Hit Blocks'] != null
    ? {
        hit: lastPlan.Plan['Shared Hit Blocks'],
        read: lastPlan.Plan['Shared Read Blocks'],
      }
    : null;

  return {
    runs,
    timings,
    medianMs: median(timings),
    meanMs: timings.reduce((a, b) => a + b, 0) / timings.length,
    minMs: Math.min(...timings),
    maxMs: Math.max(...timings),
    planningMs: lastPlan['Planning Time'],
    shape: shape(lastPlan.Plan),
    heapFetches: fetches.found ? fetches.total : null,
    buffers,
    planText,
  };
}

module.exports = { measure, median, shape, nodeTypes };
