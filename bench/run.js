'use strict';

/**
 * Runs every case and writes results/RESULTS.md + results/results.json.
 *
 *   npm run bench                 # all cases
 *   npm run bench -- 04 07        # only these ids
 *
 * Nothing in the report is hand-written: every number below is produced by
 * this script on the machine that ran it.
 */

const fs = require('fs');
const path = require('path');
const db = require('./lib/db');
const { measure } = require('./lib/measure');
const CASES = require('./cases');

const OUT_DIR = path.join(__dirname, '..', 'results');

async function dropIndexes(client, names) {
  for (const name of names || []) {
    await client.query(`DROP INDEX IF EXISTS ${name}`);
  }
}

async function analyze(client, tables) {
  for (const t of tables || []) await client.query(`ANALYZE ${t}`);
}

/**
 * Anchors probe values to the data that is actually loaded, so a case still
 * hits a real row when someone runs at SCALE=0.2 and there is no order 500000.
 */
async function buildContext(client) {
  const { rows } = await client.query(`
    SELECT (SELECT max(id) FROM orders)   AS max_order_id,
           (SELECT max(id) FROM products) AS max_product_id`);
  const maxOrderId = Number(rows[0].max_order_id);
  const maxProductId = Number(rows[0].max_product_id);
  return {
    maxOrderId,
    maxProductId,
    midOrderId: Math.floor(maxOrderId / 2),
    midProductId: Math.floor(maxProductId / 2),
  };
}

/** Resolve `(ctx) => value` param thunks; literals pass through untouched. */
function resolveQuery(query, ctx) {
  return {
    sql: query.sql,
    params: query.params.map((p) => (typeof p === 'function' ? p(ctx) : p)),
  };
}

async function runCase(client, kase, runs, ctx) {
  console.log(`\n[${kase.id}] ${kase.title}`);

  // Start from a known-clean state -- a leftover index from an interrupted run
  // would silently invalidate the baseline.
  await dropIndexes(client, kase.indexes);

  await db.exec(client, kase.preSql);
  await analyze(client, kase.analyze);

  const baseline = await measure(client, resolveQuery(kase.baseline, ctx), runs);
  console.log(`     baseline  ${fmtMs(baseline.medianMs).padStart(11)}   ${baseline.shape.join(' -> ')}`);

  await db.exec(client, kase.fixSql);
  await analyze(client, kase.analyze);

  const optimised = await measure(client, resolveQuery(kase.optimised || kase.baseline, ctx), runs);
  console.log(`     optimised ${fmtMs(optimised.medianMs).padStart(11)}   ${optimised.shape.join(' -> ')}`);

  const speedup = baseline.medianMs / optimised.medianMs;
  console.log(`     speedup   ${speedup.toFixed(1)}x`);

  // Index sizes, where the case asked for a comparison (case 06).
  let sizes = null;
  if (kase.sizeComparison) {
    await db.exec(client, [kase.sizeComparison.full.ddl]);
    await analyze(client, kase.analyze);
    const full = await db.indexSize(client, kase.sizeComparison.full.name);
    const partial = await db.indexSize(client, kase.sizeComparison.partial.name);
    sizes = { full, partial };
    if (full && partial) {
      console.log(`     index     partial ${partial.pretty} vs full ${full.pretty}`);
    }
  }

  await dropIndexes(client, kase.indexes);

  return {
    id: kase.id,
    slug: kase.slug,
    title: kase.title,
    claim: kase.claim,
    problem: kase.problem,
    fix: kase.fix,
    sameSql: !kase.optimised,
    fixKind: kase.fixSql.length ? (kase.optimised ? 'index + rewrite' : 'index') : 'query rewrite',
    baselineSql: kase.baseline.sql,
    optimisedSql: (kase.optimised || kase.baseline).sql,
    fixSql: kase.fixSql,
    preSql: kase.preSql,
    baseline,
    optimised,
    speedup,
    sizes,
  };
}

// --------------------------------------------------------------------------
// report
// --------------------------------------------------------------------------

// Sub-millisecond results are normal once an index does its job; rendering them
// as "0.0 ms" would throw away the very number the reader wants to see.
const fmtMs = (n) => {
  if (n >= 1000) return `${(n / 1000).toFixed(2)} s`;
  if (n >= 100) return `${n.toFixed(0)} ms`;
  if (n >= 10) return `${n.toFixed(1)} ms`;
  if (n >= 1) return `${n.toFixed(2)} ms`;
  return `${n.toFixed(3)} ms`;
};

function summaryTable(results) {
  const rows = results.map((r) => {
    const link = `[${r.id}](#${r.id}--${r.slug})`;
    return `| ${link} | ${r.title} | ${r.fixKind} | ${fmtMs(r.baseline.medianMs)} | ${fmtMs(r.optimised.medianMs)} | **${r.speedup.toFixed(1)}x** |`;
  });
  return [
    '| # | Problem | Fix is a | Before | After | Speed-up |',
    '|---|---------|----------|-------:|------:|---------:|',
    ...rows,
  ].join('\n');
}

function caseSection(r) {
  const out = [];
  out.push(`### ${r.id}  ${r.title}`);
  out.push('');
  out.push(`> ${r.claim}`);
  out.push('');
  out.push(`**Measured:** ${fmtMs(r.baseline.medianMs)} to ${fmtMs(r.optimised.medianMs)} — **${r.speedup.toFixed(1)}x**, median of ${r.baseline.runs} runs.`);
  out.push('');
  out.push(`| | plan | median | min | max |`);
  out.push(`|---|---|---:|---:|---:|`);
  out.push(`| before | \`${r.baseline.shape.join(' → ')}\` | ${fmtMs(r.baseline.medianMs)} | ${fmtMs(r.baseline.minMs)} | ${fmtMs(r.baseline.maxMs)} |`);
  out.push(`| after | \`${r.optimised.shape.join(' → ')}\` | ${fmtMs(r.optimised.medianMs)} | ${fmtMs(r.optimised.minMs)} | ${fmtMs(r.optimised.maxMs)} |`);
  out.push('');
  out.push(`**The problem.** ${r.problem}`);
  out.push('');
  out.push(`**The fix.** ${r.fix}`);
  out.push('');

  if (r.sizes && r.sizes.full && r.sizes.partial) {
    out.push(`**Index size.** Partial index \`${r.sizes.partial.pretty}\` vs full index on the same column \`${r.sizes.full.pretty}\` — ` +
      `${(r.sizes.full.bytes / r.sizes.partial.bytes).toFixed(0)}x smaller, measured.`);
    out.push('');
  }

  if (r.heapNote) {
    out.push(r.heapNote);
    out.push('');
  }

  if (r.sameSql) {
    out.push('Same SQL in both runs — the fix is purely the index:');
    out.push('');
    out.push('```sql');
    out.push(r.baselineSql.trim());
    out.push('```');
  } else {
    out.push('Before:');
    out.push('');
    out.push('```sql');
    out.push(r.baselineSql.trim());
    out.push('```');
    out.push('');
    out.push('After:');
    out.push('');
    out.push('```sql');
    out.push(r.optimisedSql.trim());
    out.push('```');
  }
  out.push('');

  if (r.fixSql.length) {
    out.push('DDL applied for the optimised run:');
    out.push('');
    out.push('```sql');
    out.push(r.fixSql.map((s) => s.trim().replace(/;?$/, ';')).join('\n'));
    out.push('```');
    out.push('');
  }
  if (r.preSql.length) {
    out.push('Held constant across both runs (so the measurement isolates one change):');
    out.push('');
    out.push('```sql');
    out.push(r.preSql.map((s) => s.trim().replace(/;?$/, ';')).join('\n'));
    out.push('```');
    out.push('');
  }

  out.push('<details><summary>EXPLAIN (ANALYZE, BUFFERS) — before</summary>');
  out.push('');
  out.push('```');
  out.push(r.baseline.planText);
  out.push('```');
  out.push('');
  out.push('</details>');
  out.push('');
  out.push('<details><summary>EXPLAIN (ANALYZE, BUFFERS) — after</summary>');
  out.push('');
  out.push('```');
  out.push(r.optimised.planText);
  out.push('```');
  out.push('');
  out.push('</details>');
  out.push('');
  return out.join('\n');
}

function buildReport({ results, settings, tables, generatedAt, runs, scale }) {
  const best = [...results].sort((a, b) => b.speedup - a.speedup)[0];
  const rewrites = results.filter((r) => r.fixKind === 'query rewrite').length;

  return `# Results

Generated by \`npm run bench\` on ${generatedAt}. Every number on this page is
measured output, not an estimate — regenerate it yourself and you will get your
machine's numbers instead of mine.

- **${results.length} cases**, median of **${runs} timed runs** each, after one untimed warm-up.
- Largest win: **case ${best.id}**, ${best.speedup.toFixed(1)}x.
- **${rewrites} of ${results.length}** cases are fixed by rewriting the query, with identical indexes on both sides. Adding an index is not always the answer.

## Summary

${summaryTable(results)}

## Environment

| setting | value |
|---|---|
${Object.entries(settings).map(([k, v]) => `| \`${k}\` | ${v} |`).join('\n')}
| \`SCALE\` | ${scale} |

Parallel query and JIT are left at their defaults rather than switched off. That
costs some run-to-run stability, but it measures what a default PostgreSQL
install actually does, which is the point.

### Data

| table | rows | total size |
|---|---:|---:|
${tables.map((t) => `| \`${t.table_name}\` | ${Number(t.live_rows).toLocaleString('en-US')} | ${t.total_size} |`).join('\n')}

## Cases

${results.map(caseSection).join('\n---\n\n')}
## Method

See [docs/methodology.md](../docs/methodology.md) for how timings are taken and
what these numbers do and do not tell you.
`;
}


/**
 * Rewrites the summary table between the BENCH_SUMMARY markers in README.md.
 * The README therefore never carries a number that was not measured, and
 * cannot drift out of step with results/RESULTS.md.
 */
function updateReadme(results, generatedAt, runs) {
  const readmePath = path.join(__dirname, '..', 'README.md');
  if (!fs.existsSync(readmePath)) return;

  const START = '<!-- BENCH_SUMMARY:START -->';
  const END = '<!-- BENCH_SUMMARY:END -->';
  const readme = fs.readFileSync(readmePath, 'utf8');
  const from = readme.indexOf(START);
  const to = readme.indexOf(END);
  if (from === -1 || to === -1) return;

  const rows = results.map((r) => {
    const anchor = `results/RESULTS.md#${r.id}--${r.slug}`;
    return `| [${r.id}](${anchor}) | ${r.title} | ${r.fixKind} | ${fmtMs(r.baseline.medianMs)} | ${fmtMs(r.optimised.medianMs)} | **${r.speedup.toFixed(1)}x** |`;
  });

  const block = [
    START,
    '',
    '| # | Problem | Fix is a | Before | After | Speed-up |',
    '|---|---------|----------|-------:|------:|---------:|',
    ...rows,
    '',
    `<sub>Median of ${runs} runs, measured ${generatedAt}. Regenerate with \`npm run bench\`. Full plans and environment: [results/RESULTS.md](results/RESULTS.md).</sub>`,
    '',
    END,
  ].join('\n');

  fs.writeFileSync(readmePath, readme.slice(0, from) + block + readme.slice(to + END.length));
  console.log('updated README.md summary table');
}

// --------------------------------------------------------------------------

async function main() {
  const runs = Number(process.env.RUNS || 5);
  const scale = Number(process.env.SCALE || 1);
  const wanted = process.argv.slice(2);
  const selected = wanted.length ? CASES.filter((c) => wanted.includes(c.id)) : CASES;

  if (!selected.length) {
    console.error(`no cases matched ${wanted.join(', ')}. Available: ${CASES.map((c) => c.id).join(', ')}`);
    process.exit(1);
  }

  const client = await db.connect();
  try {
    const { rows } = await client.query(
      `SELECT count(*) AS n FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relname = 'orders' AND c.relkind = 'r' AND n.nspname = current_schema()`
    );
    if (Number(rows[0].n) === 0) {
      throw new Error('table "orders" not found — run `npm run setup` first');
    }

    const settings = await db.settings(client);
    const tables = await db.tableStats(client);
    const ctx = await buildContext(client);

    console.log(`pg-perf-lab — ${selected.length} case(s), ${runs} timed runs each`);
    console.log(`PostgreSQL ${settings.server_version}, shared_buffers=${settings.shared_buffers}, work_mem=${settings.work_mem}`);

    const results = [];
    for (const kase of selected) {
      results.push(await runCase(client, kase, runs, ctx));
    }

    fs.mkdirSync(OUT_DIR, { recursive: true });
    const generatedAt = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

    const md = buildReport({ results, settings, tables, generatedAt, runs, scale });
    fs.writeFileSync(path.join(OUT_DIR, 'RESULTS.md'), md);
    updateReadme(results, generatedAt, runs);
    fs.writeFileSync(
      path.join(OUT_DIR, 'results.json'),
      JSON.stringify({ generatedAt, runs, scale, settings, tables, results }, null, 2)
    );

    console.log('\n----------------------------------------------------------');
    for (const r of results) {
      console.log(`  ${r.id}  ${r.speedup.toFixed(1).padStart(7)}x   ${r.title}`);
    }
    console.log('----------------------------------------------------------');
    console.log('\nwrote results/RESULTS.md and results/results.json');
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('\nbench failed:', err.message);
  process.exit(1);
});
