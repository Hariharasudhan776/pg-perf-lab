/**
 * pg-perf-lab : benchmark cases
 *
 * Each case is a self-contained experiment:
 *
 *   preSql   DDL applied before BOTH runs. Use this to hold constant
 *            everything that is not the lesson, so the measured difference is
 *            attributable to one change and not to a pile of them.
 *   fixSql   DDL applied only before the optimised run -- the actual fix.
 *   indexes  Every index either step creates. Dropped before and after the
 *            case so cases cannot contaminate each other.
 *   analyze  Tables to re-ANALYZE after DDL, so the planner is not working
 *            from stale statistics.
 *
 * Params may be literals or `(ctx) => value` thunks. Thunks are resolved once
 * per run against the live dataset (`ctx.midOrderId`, `ctx.midProductId`), so a
 * case still probes a row that exists when someone runs at SCALE=0.2.
 *
 * `baseline` and `optimised` may share the same SQL (the fix is the index) or
 * differ (the fix is the query shape). Cases 02, 05 and 07 are query rewrites
 * with identical indexes in both runs, which is the point: not every
 * performance problem is solved by adding an index.
 */

module.exports = [
  {
    id: '01',
    slug: 'unindexed-foreign-key',
    title: 'A foreign key with no index behind it',
    claim: 'PostgreSQL indexes the referenced column, never the referencing one.',
    problem:
      'Declaring `order_items.order_id REFERENCES orders(id)` creates no index on ' +
      '`order_items`. The constraint is enforced by looking up the *parent* PK, so ' +
      'nothing about the child table is indexed. Every "show me the lines on this ' +
      'order" query therefore scans all 3M rows. The same missing index also makes ' +
      '`DELETE FROM orders` slow, because each delete re-scans the child table to ' +
      'check the constraint.',
    fix: 'Create the index PostgreSQL did not create for you.',
    preSql: [],
    fixSql: ['CREATE INDEX idx_order_items_order_id ON order_items (order_id)'],
    indexes: ['idx_order_items_order_id'],
    analyze: ['order_items'],
    baseline: {
      sql: `SELECT id, product_id, quantity, unit_price
              FROM order_items
             WHERE order_id = $1`,
      params: [(ctx) => ctx.midOrderId],
    },
  },

  {
    id: '02',
    slug: 'non-sargable-date-cast',
    title: 'Casting an indexed column kills the index',
    claim: 'Wrapping the column in a cast or function makes the predicate unindexable.',
    problem:
      '`WHERE ordered_at::date = $1` reads naturally and is extremely common, but ' +
      'the index is on `ordered_at`, not on `ordered_at::date`. The planner cannot ' +
      'use it, so it computes the cast for all 1M rows. Note that you cannot rescue ' +
      'this with an expression index either: casting `timestamptz` to `date` depends ' +
      'on the session TimeZone, which makes it STABLE rather than IMMUTABLE, and ' +
      'PostgreSQL refuses to index a non-immutable expression.',
    fix:
      'Rewrite as a half-open range on the bare column. The predicate becomes ' +
      'sargable, the existing index applies, and the half-open form ' +
      '(`>= d AND < d+1`) is correct regardless of the column precision.',
    preSql: ['CREATE INDEX idx_orders_ordered_at ON orders (ordered_at)'],
    fixSql: [],
    indexes: ['idx_orders_ordered_at'],
    analyze: ['orders'],
    baseline: {
      sql: `SELECT count(*) AS orders, coalesce(sum(total_amount), 0) AS revenue
              FROM orders
             WHERE ordered_at::date = $1::date`,
      params: ['2024-06-15'],
    },
    optimised: {
      sql: `SELECT count(*) AS orders, coalesce(sum(total_amount), 0) AS revenue
              FROM orders
             WHERE ordered_at >= $1::date
               AND ordered_at <  ($1::date + 1)`,
      params: ['2024-06-15'],
    },
  },

  {
    id: '03',
    slug: 'leading-wildcard-search',
    title: 'Substring search with a leading wildcard',
    claim: 'A B-tree cannot help `%foo%`; a trigram GIN index can.',
    problem:
      'A B-tree index is ordered by prefix, so `ILIKE \'%widget 42%\'` has nothing ' +
      'to seek to and PostgreSQL scans all 200k product names. This is the shape of ' +
      'every naive "search box" implementation. Note the `ORDER BY name`: with ' +
      '`ORDER BY id` the planner walks the primary key instead and exits early once ' +
      'it has 50 matches, which hides the problem rather than fixing it.',
    fix:
      'Index trigrams with `pg_trgm` + GIN. PostgreSQL breaks the pattern into ' +
      'three-character sequences, looks each up in the index, intersects the ' +
      'candidates, then rechecks the real pattern on the survivors.',
    preSql: ['CREATE EXTENSION IF NOT EXISTS pg_trgm'],
    fixSql: ['CREATE INDEX idx_products_name_trgm ON products USING gin (name gin_trgm_ops)'],
    indexes: ['idx_products_name_trgm'],
    analyze: ['products'],
    baseline: {
      sql: `SELECT id, sku, name, unit_price
              FROM products
             WHERE name ILIKE $1
             ORDER BY id
             LIMIT 50`,
      params: ['%widget 42%'],
    },
  },

  {
    id: '04',
    slug: 'top-n-without-sorted-index',
    title: 'Latest-20 that sorts a million rows to return twenty',
    claim: 'An index in the right sort order turns a top-N sort into an early exit.',
    problem:
      '"The 20 most recent completed orders" matches ~955k rows. With no usable ' +
      'index the planner scans the table and runs a top-N heapsort over everything ' +
      'it matched, just to discard all but 20 rows.',
    fix:
      'A composite index on `(status, ordered_at DESC)` lets PostgreSQL seek to the ' +
      'first matching entry and walk 20 index tuples in order. No sort node at all, ' +
      'and the cost stops depending on how many rows match.',
    preSql: [],
    fixSql: ['CREATE INDEX idx_orders_status_ordered_at ON orders (status, ordered_at DESC)'],
    indexes: ['idx_orders_status_ordered_at'],
    analyze: ['orders'],
    baseline: {
      sql: `SELECT id, customer_id, ordered_at, total_amount
              FROM orders
             WHERE status = $1
             ORDER BY ordered_at DESC
             LIMIT 20`,
      params: ['completed'],
    },
  },

  {
    id: '05',
    slug: 'offset-pagination',
    title: 'Deep OFFSET pagination',
    claim: 'OFFSET does not skip work -- it does the work and throws it away.',
    problem:
      '`LIMIT 20 OFFSET 500000` reads 500,020 rows and discards 500,000 of them. ' +
      'Page 1 is instant and page 25,000 is not, so this degrades exactly where an ' +
      'API is least likely to be tested. No index fixes it, because the index still ' +
      'has to be walked past every skipped entry.',
    fix:
      'Keyset (cursor) pagination: remember the last key you emitted and seek ' +
      'straight to it. Cost per page is constant no matter how deep you are. The ' +
      'trade-off is that you lose random page access -- you can go next/previous, ' +
      'but not jump to "page 400".',
    preSql: [],
    fixSql: [],
    indexes: [],
    analyze: [],
    baseline: {
      sql: `SELECT id, customer_id, ordered_at
              FROM orders
             ORDER BY id
             LIMIT 20 OFFSET $1`,
      params: [(ctx) => ctx.midOrderId],
    },
    optimised: {
      sql: `SELECT id, customer_id, ordered_at
              FROM orders
             WHERE id > $1
             ORDER BY id
             LIMIT 20`,
      params: [(ctx) => ctx.midOrderId],
    },
  },

  {
    id: '06',
    slug: 'partial-index-skewed-column',
    title: 'Partial index on a heavily skewed column',
    claim: 'Index the 1% you query, not the 99% you never look at.',
    problem:
      '`status` is 95% `completed` and ~1% `pending`. A full index on `status` is ' +
      'mostly entries for rows no query ever asks about -- pure write amplification ' +
      'and wasted cache. But without any index, finding pending orders scans 1M rows.',
    fix:
      'A partial index with `WHERE status = \'pending\'` contains only the ~10k ' +
      'interesting rows. It is a fraction of the size of the full index (the run ' +
      'reports both, measured), stays hot in cache, and adds almost nothing to write ' +
      'cost for the 99% of inserts that are not pending.',
    preSql: [],
    fixSql: ['CREATE INDEX idx_orders_pending ON orders (id) WHERE status = \'pending\''],
    indexes: ['idx_orders_pending', 'idx_orders_status_full'],
    analyze: ['orders'],
    // Built only to report its size next to the partial index, then dropped.
    sizeComparison: {
      full: {
        name: 'idx_orders_status_full',
        ddl: 'CREATE INDEX idx_orders_status_full ON orders (status)',
      },
      partial: { name: 'idx_orders_pending' },
    },
    baseline: {
      sql: `SELECT count(*) AS pending_orders
              FROM orders
             WHERE status = 'pending'`,
      params: [],
    },
  },

  {
    id: '07',
    slug: 'correlated-subquery-to-lateral',
    title: 'Two correlated subqueries where one LATERAL would do',
    claim: 'Pulling N columns from "the latest row" should not mean N lookups.',
    problem:
      'Fetching two fields from each customer\'s most recent order via two scalar ' +
      'subqueries makes PostgreSQL do the same ordered lookup twice per customer. ' +
      'The pattern scales with the number of columns you want, which is why it tends ' +
      'to rot as features get added.',
    fix:
      '`LEFT JOIN LATERAL (... LIMIT 1) ON true` does the lookup once and exposes ' +
      'every column of the matched row. `LEFT` keeps customers with no orders, ' +
      'matching the subquery version\'s NULL behaviour -- a plain LATERAL join would ' +
      'silently drop them. Both runs share the same index, so this measures the ' +
      'query shape alone.',
    preSql: ['CREATE INDEX idx_orders_customer_ordered ON orders (customer_id, ordered_at DESC)'],
    fixSql: [],
    indexes: ['idx_orders_customer_ordered'],
    analyze: ['orders'],
    baseline: {
      sql: `SELECT c.id,
                   c.full_name,
                   (SELECT o.id           FROM orders o
                     WHERE o.customer_id = c.id
                     ORDER BY o.ordered_at DESC LIMIT 1) AS latest_order_id,
                   (SELECT o.total_amount FROM orders o
                     WHERE o.customer_id = c.id
                     ORDER BY o.ordered_at DESC LIMIT 1) AS latest_total
              FROM customers c
             WHERE c.country_code = $1`,
      params: ['OM'],
    },
    optimised: {
      sql: `SELECT c.id,
                   c.full_name,
                   latest.id           AS latest_order_id,
                   latest.total_amount AS latest_total
              FROM customers c
              LEFT JOIN LATERAL (
                   SELECT o.id, o.total_amount
                     FROM orders o
                    WHERE o.customer_id = c.id
                    ORDER BY o.ordered_at DESC
                    LIMIT 1
              ) AS latest ON true
             WHERE c.country_code = $1`,
      params: ['OM'],
    },
  },

  {
    id: '08',
    slug: 'covering-index-index-only-scan',
    title: 'Covering index for an index-only scan',
    claim: 'If the index carries every column you read, the heap is never touched.',
    problem:
      'With an index on `product_id` alone, aggregating `quantity` still requires a ' +
      'heap fetch per matching row to read that column -- effectively random I/O ' +
      'scattered across the table. The query below aggregates a slice of the ' +
      'catalogue rather than a single product, because at ~15 order lines per ' +
      'product a single-product lookup is too small for the heap access to be ' +
      'measurable at all.',
    fix:
      '`INCLUDE (quantity)` stores the payload in the index leaf without adding it ' +
      'to the ordered key. PostgreSQL can then answer entirely from the index. ' +
      'Caveat worth knowing: an index-only scan needs the visibility map marked ' +
      'all-visible, so a freshly bulk-loaded table will NOT get one until it has ' +
      'been vacuumed. That is why this case vacuums, and why `setup` does too.',
    preSql: ['CREATE INDEX idx_order_items_product ON order_items (product_id)'],
    fixSql: [
      'DROP INDEX IF EXISTS idx_order_items_product',
      'CREATE INDEX idx_order_items_product_inc ON order_items (product_id) INCLUDE (quantity)',
      'VACUUM (ANALYZE) order_items',
    ],
    indexes: ['idx_order_items_product', 'idx_order_items_product_inc'],
    analyze: [],
    baseline: {
      sql: `SELECT count(*) AS order_lines, coalesce(sum(quantity), 0) AS units
              FROM order_items
             WHERE product_id BETWEEN $1 AND $2`,
      params: [(ctx) => ctx.midProductId, (ctx) => ctx.midProductId + 2000],
    },
  },
];
