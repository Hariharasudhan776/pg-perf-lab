'use strict';

/** Drops every table this project created. `npm run teardown` */

const fs = require('fs');
const path = require('path');
const db = require('./lib/db');

async function main() {
  const client = await db.connect();
  try {
    await client.query(fs.readFileSync(path.join(__dirname, '..', 'sql', '99_teardown.sql'), 'utf8'));
    console.log(`dropped pg-perf-lab tables from "${db.config().database}"`);
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('teardown failed:', err.message);
  process.exit(1);
});
