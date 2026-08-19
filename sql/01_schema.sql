-- ---------------------------------------------------------------------------
-- pg-perf-lab : schema
--
-- Deliberately indexed with PRIMARY KEYs ONLY.
--
-- Every secondary index in this project is created by a benchmark case, so
-- that each case measures a baseline that genuinely lacks the index under
-- test. Foreign keys are declared but NOT backed by indexes on the
-- referencing columns -- PostgreSQL does not create those for you, which is
-- the root cause of case 01.
-- ---------------------------------------------------------------------------

DROP TABLE IF EXISTS order_items CASCADE;
DROP TABLE IF EXISTS orders      CASCADE;
DROP TABLE IF EXISTS products    CASCADE;
DROP TABLE IF EXISTS customers   CASCADE;

CREATE TABLE customers (
    id           bigserial PRIMARY KEY,
    email        text        NOT NULL,
    full_name    text        NOT NULL,
    country_code char(2)     NOT NULL,
    created_at   timestamptz NOT NULL
);

CREATE TABLE products (
    id          bigserial PRIMARY KEY,
    sku         text          NOT NULL,
    name        text          NOT NULL,
    category    text          NOT NULL,
    unit_price  numeric(10,2) NOT NULL
);

CREATE TABLE orders (
    id           bigserial PRIMARY KEY,
    customer_id  bigint        NOT NULL,
    ordered_at   timestamptz   NOT NULL,
    status       text          NOT NULL,
    total_amount numeric(12,2) NOT NULL
);

CREATE TABLE order_items (
    id         bigserial PRIMARY KEY,
    order_id   bigint        NOT NULL,
    product_id bigint        NOT NULL,
    quantity   integer       NOT NULL,
    unit_price numeric(10,2) NOT NULL
);
