'use strict';

require('dotenv').config();
const { Client } = require('pg');

/** Settings worth recording alongside any timing, because they change it. */
const REPORTED_SETTINGS = [
  'server_version',
  'shared_buffers',
  'work_mem',
  'effective_cache_size',
  'max_parallel_workers_per_gather',
  'jit',
  'random_page_cost',
];

function config() {
  return {
    host: process.env.PGHOST || 'localhost',
    port: Number(process.env.PGPORT || 5432),
    database: process.env.PGDATABASE || 'pg_perf_lab',
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD || undefined,
  };
}

async function connect({ database } = {}) {
  const client = new Client({ ...config(), ...(database ? { database } : {}) });
  await client.connect();
  return client;
}

/** Run statements one at a time, outside any transaction (VACUUM needs that). */
async function exec(client, statements) {
  for (const sql of statements || []) {
    await client.query(sql);
  }
}

async function settings(client) {
  const out = {};
  for (const name of REPORTED_SETTINGS) {
    const { rows } = await client.query('SELECT current_setting($1, true) AS v', [name]);
    out[name] = rows[0].v;
  }
  return out;
}

async function tableStats(client) {
  const { rows } = await client.query(`
    SELECT relname AS table_name,
           n_live_tup AS live_rows,
           pg_size_pretty(pg_total_relation_size(relid)) AS total_size
      FROM pg_stat_user_tables
     WHERE relname IN ('customers', 'products', 'orders', 'order_items')
     ORDER BY n_live_tup DESC`);
  return rows;
}

/** Size of one index, or null when it does not exist. */
async function indexSize(client, name) {
  const { rows } = await client.query(
    `SELECT pg_size_pretty(pg_relation_size(c.oid)) AS pretty,
            pg_relation_size(c.oid)                 AS bytes
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = $1 AND c.relkind = 'i'`,
    [name]
  );
  return rows[0] || null;
}

module.exports = { connect, exec, settings, tableStats, indexSize, config, REPORTED_SETTINGS };
