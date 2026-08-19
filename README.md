# pg-perf-lab

**Eight realistic PostgreSQL performance problems, the fix for each, and measured `EXPLAIN ANALYZE` evidence that the fix worked.**

Most advice about SQL performance is asserted. This repo is set up so you can
check it: `npm run setup && npm run bench` builds a ~1M-order dataset on your own
machine, measures every case before and after, and regenerates
[`results/RESULTS.md`](results/RESULTS.md) with your numbers. Nothing in the
report is hand-typed.

Three of the eight cases are fixed by **rewriting the query**, with identical
indexes on both sides. That ratio is the actual point of the repo: reaching for
`CREATE INDEX` is not the same skill as knowing why a query is slow.

<!-- BENCH_SUMMARY:START -->

| # | Problem | Fix is a | Before | After | Speed-up |
|---|---------|----------|-------:|------:|---------:|
| [01](results/RESULTS.md#01--unindexed-foreign-key) | A foreign key with no index behind it | index | 143 ms | 0.012 ms | **11914.3x** |
| [02](results/RESULTS.md#02--non-sargable-date-cast) | Casting an indexed column kills the index | query rewrite | 118 ms | 1.09 ms | **107.9x** |
| [03](results/RESULTS.md#03--leading-wildcard-search) | Substring search with a leading wildcard | index | 115 ms | 1.50 ms | **76.7x** |
| [04](results/RESULTS.md#04--top-n-without-sorted-index) | Latest-20 that sorts a million rows to return twenty | index | 146 ms | 0.028 ms | **5213.1x** |
| [05](results/RESULTS.md#05--offset-pagination) | Deep OFFSET pagination | query rewrite | 78.0 ms | 0.022 ms | **3547.1x** |
| [06](results/RESULTS.md#06--partial-index-skewed-column) | Partial index on a heavily skewed column | index | 89.0 ms | 0.970 ms | **91.8x** |
| [07](results/RESULTS.md#07--correlated-subquery-to-lateral) | Two correlated subqueries where one LATERAL would do | query rewrite | 26.1 ms | 16.7 ms | **1.6x** |
| [08](results/RESULTS.md#08--covering-index-index-only-scan) | Covering index for an index-only scan | index | 110 ms | 3.28 ms | **33.6x** |

<sub>Median of 5 runs, measured 2026-08-19 11:42 UTC. Regenerate with `npm run bench`. Full plans and environment: [results/RESULTS.md](results/RESULTS.md).</sub>

<!-- BENCH_SUMMARY:END -->

## Run it

Needs PostgreSQL 13+ and Node 18+.

```bash
cp .env.example .env      # set PGPASSWORD; drop SCALE to 0.2 for a quick run
npm install
npm run setup             # creates the DB, seeds it, vacuums it
npm run bench             # measures everything, rewrites results/
```

Single case, when you want to read one plan closely:

```bash
npm run bench -- 04
```

Clean up with `npm run teardown`.

## The cases

| # | Problem | Fix is a |
|---|---------|----------|
| 01 | [A foreign key with no index behind it](results/RESULTS.md#01--unindexed-foreign-key) | index |
| 02 | [Casting an indexed column kills the index](results/RESULTS.md#02--non-sargable-date-cast) | query rewrite |
| 03 | [Substring search with a leading wildcard](results/RESULTS.md#03--leading-wildcard-search) | index |
| 04 | [Latest-20 that sorts a million rows to return twenty](results/RESULTS.md#04--top-n-without-sorted-index) | index |
| 05 | [Deep OFFSET pagination](results/RESULTS.md#05--offset-pagination) | query rewrite |
| 06 | [Partial index on a heavily skewed column](results/RESULTS.md#06--partial-index-skewed-column) | index |
| 07 | [Two correlated subqueries where one LATERAL would do](results/RESULTS.md#07--correlated-subquery-to-lateral) | query rewrite |
| 08 | [Covering index for an index-only scan](results/RESULTS.md#08--covering-index-index-only-scan) | index |

A few things the cases are built to show that are easy to get wrong:

- **PostgreSQL does not index foreign keys.** It indexes the *referenced*
  column, because that is what the constraint check needs. The referencing
  column is yours to handle (case 01).
- **You cannot always fix a non-sargable predicate with an expression index.**
  `timestamptz::date` depends on the session `TimeZone`, making it `STABLE`
  rather than `IMMUTABLE`, and PostgreSQL will refuse to index it. The rewrite is
  the only option (case 02).
- **An index-only scan needs the visibility map.** A freshly bulk-loaded table
  will not get one, however perfect the covering index is, until it has been
  vacuumed — which is why `setup` vacuums and why case 08 does too.
- **`LEFT JOIN LATERAL ... ON true`, not `JOIN LATERAL`.** A plain lateral join
  silently drops rows with no match, quietly changing the result set relative to
  the correlated-subquery version it replaced (case 07).

## Layout

```
sql/01_schema.sql     tables and PKs only -- every secondary index belongs to a case
sql/02_seed.sql       deterministic seed (setseed), row counts from session settings
bench/cases.js        the eight experiments: problem, fix, DDL, before/after SQL
bench/lib/measure.js  EXPLAIN ANALYZE timing, median-of-N, plan-shape extraction
bench/run.js          runs the cases, writes results/
docs/methodology.md   how timings are taken, and what they do not tell you
```

## Measurement

Timings are PostgreSQL's own `Execution Time` from
`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` — median of five runs after an untimed
warm-up — so client and network overhead are excluded. Each case drops its
indexes before and after itself so cases cannot contaminate each other, and
`ANALYZE` runs after every DDL change so the planner is never working from stale
statistics.

Parallel query and JIT are left at their defaults rather than disabled for
tidier numbers, and the report publishes the settings it ran under.
[`docs/methodology.md`](docs/methodology.md) covers the trade-offs and the
limits — including what these single-connection, warm-cache numbers cannot tell
you about production.

## License

MIT
