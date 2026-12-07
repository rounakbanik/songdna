import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function execute(database, payload) {
  return JSON.parse(execFileSync('python3', [resolve(app, 'scripts/sqlite_bridge.py')], {
    input: JSON.stringify({ database, ...payload }), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  }));
}
export function openLocalDatabase(database) {
  mkdirSync(dirname(database), { recursive: true });
  // Migration history belongs to local infrastructure, never request handlers.
  execute(database, { statements: [{ sql: 'CREATE TABLE IF NOT EXISTS local_migrations (name TEXT PRIMARY KEY)' }] });
  const name = '0001_ratings.sql';
  const applied = execute(database, { statements: [{ sql: 'SELECT name FROM local_migrations WHERE name = ?', params: [name] }] });
  if (!applied[0].results.length) {
    const sql = readFileSync(resolve(app, 'migrations', name), 'utf8');
    execute(database, { migration: `BEGIN;\n${sql}\nINSERT INTO local_migrations(name) VALUES ('${name}');\nCOMMIT;` });
  }
  function statement(sql, params = []) {
    return {
      sql, params,
      bind(...values) { return statement(sql, values); },
      async first() { return execute(database, { statements: [{ sql, params }] })[0].results[0] ?? null; },
      async all() { return execute(database, { statements: [{ sql, params }] })[0]; },
      async run() { return execute(database, { statements: [{ sql, params }] })[0]; },
    };
  }
  return {
    prepare: sql => statement(sql),
    async batch(statements) { return execute(database, { statements: statements.map(({ sql, params }) => ({ sql, params })) }); },
  };
}
