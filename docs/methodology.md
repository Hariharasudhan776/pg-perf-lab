# Methodology

Benchmark numbers are easy to produce and easy to get wrong. This is what the
harness does, and what its output is and is not evidence of.

## How a timing is taken

1. **The clock is PostgreSQL's, not the client's.** Timings come from the
   `Execution Time` field of `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`, so
   network latency, driver overhead, and result serialisation are excluded. A
   client-side stopwatch would measure my laptop's Node.js as much as the query.
2. **One untimed warm-up, then `RUNS` timed repetitions.** Both sides of every
   comparison are measured warm.
3. **The median is reported**, not the mean. One background stall should not
   decide a result. Min and max are published next to it so you can see the
   spread rather than take the median on trust.
4. **`ANALYZE` after every DDL change.** Without fresh statistics the planner is
   guessing, and a "slow query" can be nothing more than a stale row estimate.

## How a case is isolated

Each case declares `preSql` (applied before **both** runs) and `fixSql` (applied
before the optimised run only). Anything that is not the lesson goes in
`preSql`, so the measured difference is attributable to one change.

Case 07 is the clearest example: both runs have the same composite index, so the
difference is purely the query shape. If the index only existed in the optimised
run, the number would be real but it would not mean what the case claims.

Indexes are dropped before **and** after each case. A leftover index from an
interrupted run would silently make the next baseline faster than it should be —
which is exactly the kind of error that produces a confident, wrong report.

## Deliberate choices

**Warm cache, not cold.** Cold-cache numbers are dominated by what the OS
happened to be caching and vary wildly between runs. Warm numbers isolate the
plan, which is the thing under discussion. The trade-off: a query that would be
I/O-bound in production may look better here than it will for you.

**Parallel query and JIT left on.** Both add run-to-run variance and both would
be trivial to disable for tidier numbers. They are left at their defaults
because a default PostgreSQL install has them on, and the report states the
settings it ran under so you can tell what you are comparing against.

**Deterministic data.** `setseed(0.42)` before generation means the same
`SCALE` produces the same rows on any machine, so two people running this repo
are comparing like with like.

## What these numbers do not tell you

- **They are single-connection.** Nothing here measures lock contention,
  connection-pool exhaustion, or how an index changes write throughput under
  concurrency. A partial index is cheap to maintain; a GIN index is not, and
  case 03 does not measure that cost.
- **Absolute values are machine-specific.** Ratios travel between machines
  reasonably well; milliseconds do not. `shared_buffers`, `work_mem`, disk, and
  core count all move the numbers, which is why the environment table is part of
  the report.
- **The dataset is synthetic.** Distributions are chosen to make each lesson
  visible: `status` is skewed so a partial index is worth having, and `Widget`
  appears in about one product name in ten so the trigram case has a selective
  but non-trivial result set. Real data is messier, and skew that helps one query
  usually hurts another.
- **A speed-up factor is not an importance ranking.** Case 05's fix matters
  because deep pagination degrades where nobody tests it, not because of its
  multiplier.

## Reproducing

```bash
cp .env.example .env      # set PGPASSWORD, and SCALE if 1M orders is too many
npm install
npm run setup             # ~1-3 min at SCALE=1
npm run bench
```

`results/RESULTS.md` and `results/results.json` are overwritten with your
machine's numbers. The committed copies are from mine; the environment table at
the top of the report says which.
