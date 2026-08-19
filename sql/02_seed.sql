-- ---------------------------------------------------------------------------
-- pg-perf-lab : deterministic seed data
--
-- Row counts come from session settings so the same file works from psql and
-- from the Node harness. Defaults are ~1M orders / ~3M order_items.
--
--   SET pg_perf_lab.customers = '50000';
--   SET pg_perf_lab.products  = '200000';
--   SET pg_perf_lab.orders    = '1000000';
--
-- setseed() makes the generated data reproducible, so two people running this
-- repo compare like with like.
--
-- Two things in here are easy to get wrong and are done deliberately:
--
--   * Array picks use floor(random() * n), not (random() * (n-1))::int. The
--     latter ROUNDS, so the first and last elements come up at half the rate of
--     everything else -- which quietly halves the size of any result set keyed
--     on them.
--   * Items-per-order is derived from hashint8(o.id), not random(). A volatile
--     random() inside LATERAL generate_series() gets evaluated once for the
--     whole join rather than per row, and every order ends up with an
--     identical item count.
-- ---------------------------------------------------------------------------

DO $seed$
DECLARE
    v_customers bigint := COALESCE(current_setting('pg_perf_lab.customers', true)::bigint, 50000);
    v_products  bigint := COALESCE(current_setting('pg_perf_lab.products',  true)::bigint, 200000);
    v_orders    bigint := COALESCE(current_setting('pg_perf_lab.orders',    true)::bigint, 1000000);
BEGIN
    PERFORM setseed(0.42);

    RAISE NOTICE 'seeding % customers', v_customers;
    INSERT INTO customers (email, full_name, country_code, created_at)
    SELECT
        'user' || g || '@example.com',
        (ARRAY['Alex','Priya','Jonas','Mei','Omar','Sofia','Ravi','Hanna','Diego','Yuki'])[1 + floor(random() * 10)::int]
            || ' ' ||
        (ARRAY['Fischer','Nair','Larsen','Chen','Haddad','Rossi','Iyer','Virtanen','Torres','Sato'])[1 + floor(random() * 10)::int],
        (ARRAY['OM','IN','DE','NL','GB','AE','SE','FR','PL','IE'])[1 + floor(random() * 10)::int],
        timestamptz '2021-01-01' + (random() * 1800) * interval '1 day'
    FROM generate_series(1, v_customers) g;

    RAISE NOTICE 'seeding % products', v_products;
    INSERT INTO products (sku, name, category, unit_price)
    SELECT
        'SKU-' || lpad(g::text, 8, '0'),
        (ARRAY['Titanium','Copper','Alloy','Ceramic','Composite','Carbon','Nylon','Bronze'])[1 + floor(random() * 8)::int]
            || ' ' ||
        -- 'Widget' lands on 1 name in 10, and the trailing number spreads over
        -- 100-999, so case 03's '%widget 42%' matches a selective but
        -- non-trivial slice (~1 product in 900).
        (ARRAY['Widget','Bracket','Flange','Coupling','Bearing','Gasket','Valve','Fastener','Panel','Conduit'])[1 + floor(random() * 10)::int]
            || ' ' || (100 + floor(random() * 900)::int)::text,
        (ARRAY['fasteners','fittings','structural','sealing','electrical','tooling'])[1 + floor(random() * 6)::int],
        round((random() * 490 + 10)::numeric, 2)
    FROM generate_series(1, v_products) g;

    RAISE NOTICE 'seeding % orders', v_orders;
    INSERT INTO orders (customer_id, ordered_at, status, total_amount)
    SELECT
        1 + floor(random() * v_customers)::bigint,
        timestamptz '2023-01-01' + (random() * 1095) * interval '1 day',
        -- Skewed on purpose: 'pending' is ~1% of rows, which is what makes the
        -- partial index in case 06 worth having.
        CASE
            WHEN s.rnd < 0.010 THEN 'pending'
            WHEN s.rnd < 0.030 THEN 'shipped'
            WHEN s.rnd < 0.045 THEN 'cancelled'
            ELSE 'completed'
        END,
        round((random() * 4900 + 100)::numeric, 2)
    FROM (SELECT random() AS rnd FROM generate_series(1, v_orders)) s;

    RAISE NOTICE 'seeding order_items (1-5 per order)';
    INSERT INTO order_items (order_id, product_id, quantity, unit_price)
    SELECT
        o.id,
        1 + floor(random() * v_products)::bigint,
        1 + floor(random() * 10)::int,
        round((random() * 490 + 10)::numeric, 2)
    FROM orders o
    -- hashint8(o.id) varies per row; random() here would not (see header).
    CROSS JOIN LATERAL generate_series(1, 1 + abs(hashint8(o.id) % 5)) AS i;
END
$seed$;

-- Foreign keys are added AFTER the load. Validating every row during a bulk
-- insert is needlessly slow, and deferring them is what a real migration does.
ALTER TABLE orders
    ADD CONSTRAINT orders_customer_fk
    FOREIGN KEY (customer_id) REFERENCES customers (id);

ALTER TABLE order_items
    ADD CONSTRAINT order_items_order_fk
    FOREIGN KEY (order_id) REFERENCES orders (id);

ALTER TABLE order_items
    ADD CONSTRAINT order_items_product_fk
    FOREIGN KEY (product_id) REFERENCES products (id);

-- Without fresh statistics the planner is guessing, and every measurement
-- below would be noise.
ANALYZE customers;
ANALYZE products;
ANALYZE orders;
ANALYZE order_items;
