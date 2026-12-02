'use strict';
// Runs the whole test suite against a REAL Postgres: TEST_DATABASE_URL=postgres://... npm run test:pg
// WARNING: the tests delete all rows from the data tables of that database. Use a throw-away database, never production.
const { spawnSync } = require('child_process');
if (!process.env.TEST_DATABASE_URL) { console.error('Set TEST_DATABASE_URL to an EMPTY throw-away Postgres database (the tests wipe its tables).'); process.exit(2); }
const r = spawnSync(process.execPath, ['--test', ...require('fs').readdirSync('tests').filter((f) => f.endsWith('.test.js')).map((f) => 'tests/' + f)], { stdio: 'inherit', env: process.env });
process.exit(r.status === null ? 1 : r.status);
