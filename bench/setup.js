'use strict';

/**
 * Creates the database if it does not exist, then builds and seeds the schema.
 *
 *   npm run setup
 *
 * Row counts scale with SCALE in .env (1 => ~1M orders / ~3M order_items).
 */

const fs = require('fs');
const path = require('path');
const db = require('./lib/db');

const SQL_DIR = path.join(__dirname, '..', 'sql');
const BASE = { customers: 50000, products: 200000, orders: 1000000 };

async function ensureDatabase(name) {
  // Connect to the always-present maintenance database to test for ours.
  const admin = await db.connect({ database: 'postgres' });
  try {
    const { rows } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (rows.length) {
      console.log(`database "${name}" already exists`);
      return;
    }
    // Identifier cannot be parameterised; quote it instead.
    await admin.query(`CREATE DATABASE "${name.replace(/"/g, '""')}"`);
    console.log(`created database "${name}"`);
  } finally {
    await admin.end();
  }
}

async function main() {
  const scale = Number(process.env.SCALE || 1);
  if (!Number.isFinite(scale) || scale <= 0) throw new Error(`invalid SCALE: ${process.env.SCALE}`);

  const counts = {
    customers: Math.max(1000, Math.round(BASE.customers * scale)),
    products: Math.max(1000, Math.round(BASE.products * scale)),
    orders: Math.max(10000, Math.round(BASE.orders * scale)),
  };

  const target = db.config().database;
  await ensureDatabase(target);

  const client = await db.connect();
  try {
    console.log(`\nSCALE=${scale} ->`, counts);

    console.log('\napplying sql/01_schema.sql');
    await client.query(fs.readFileSync(path.join(SQL_DIR, '01_schema.sql'), 'utf8'));

    for (const [key, value] of Object.entries(counts)) {
      await client.query(`SET pg_perf_lab.${key} = '${value}'`);
    }

    console.log('applying sql/02_seed.sql (this is the slow part)');
    client.on('notice', (n) => console.log('  ' + String(n.message).trim()));
    const started = Date.now();
    await client.query(fs.readFileSync(path.join(SQL_DIR, '02_seed.sql'), 'utf8'));
    console.log(`seed completed in ${((Date.now() - started) / 1000).toFixed(1)}s`);

    // Bulk-loaded pages are not marked all-visible, and without that no
    // index-only scan is possible however good the index is (see case 08).
    console.log('\nvacuuming so the visibility map is populated');
    for (const t of ['customers', 'products', 'orders', 'order_items']) {
      await client.query(`VACUUM (ANALYZE) ${t}`);
      console.log(`  vacuumed ${t}`);
    }

    console.log('\nloaded:');
    for (const row of await db.tableStats(client)) {
      console.log(`  ${row.table_name.padEnd(12)} ${String(row.live_rows).padStart(10)} rows   ${row.total_size}`);
    }
    console.log('\nready -- run `npm run bench`');
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('\nsetup failed:', err.message);
  process.exit(1);
});
