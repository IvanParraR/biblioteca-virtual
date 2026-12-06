// Prueba las migraciones contra un MySQL REAL. Solo corre con INTEGRATION_DB=1.
const test = require('node:test');

if (process.env.INTEGRATION_DB !== '1') {
  test('integración con MySQL omitida (define INTEGRATION_DB=1 y las variables DB_*)', { skip: true }, () => {});
  return;
}

const assert = require('node:assert/strict');
const path = require('node:path');
const { pool } = require('../../config/db');
const { runMigrations } = require('../../utils/migrationRunner');
const { resetDatabase, ROOT } = require('./helpers');

const silent = { log() {}, warn() {} };
const opts = {
  dir: path.join(ROOT, 'database', 'migrations'),
  baselineDir: path.join(ROOT, 'database'),
  logger: silent,
};
const q = async (sql, params) => (await pool.query(sql, params))[0];

test.after(() => pool.end());

const TABLAS = [
  'books', 'categories', 'admins', 'site_settings', 'login_lockouts', 'activity_log',
  'students', 'loans', 'loan_waitlist', 'saved_references', 'site_modules',
  'allowed_email_domains', 'allowed_student_email_domains', 'sessions', 'schema_migrations',
];

async function columnas(tabla) {
  const rows = await q('SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?', [tabla]);
  return rows.map((r) => r.c);
}

test('una base VACÍA se arma completa: esquema base + migraciones antiguas + nuevas', async () => {
  await resetDatabase(pool);
  await runMigrations(pool, opts);

  const existentes = (await q('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()')).map((r) => r.t);
  for (const t of TABLAS) assert.ok(existentes.includes(t), `falta la tabla ${t}`);

  assert.ok((await columnas('books')).includes('category_id'), 'books.category_id (migración de categorías)');
  assert.ok((await columnas('admins')).includes('must_change_password'));
  assert.ok((await columnas('students')).includes('privacy_accepted_at'));
  assert.ok((await columnas('students')).includes('deleted_at'));
  const log = await columnas('activity_log');
  for (const c of ['actor_type', 'student_id', 'ip_address', 'user_agent']) assert.ok(log.includes(c), `activity_log.${c}`);
});

test('una base nueva queda SIN libros de ejemplo ni administradores, pero con la configuración', async () => {
  assert.equal((await q('SELECT COUNT(*) AS n FROM books'))[0].n, 0);
  assert.equal((await q('SELECT COUNT(*) AS n FROM admins'))[0].n, 0);
  assert.equal((await q('SELECT COUNT(*) AS n FROM site_settings WHERE id = 1'))[0].n, 1);
});

test('volver a arrancar no cambia nada (idempotente)', async () => {
  const applied = await runMigrations(pool, opts);
  assert.deepEqual(applied, []);
});

test('una base ya existente sin registro de migraciones se actualiza sin perder datos', async () => {
  await q("INSERT INTO categories (name) VALUES ('Conservada')");
  const [{ id: cat }] = await q("SELECT id FROM categories WHERE name = 'Conservada'");
  await q("INSERT INTO books (title, author, isbn, category_id, total_copies, available_copies) VALUES ('Libro existente', 'Autor', '111', ?, 1, 1)", [cat]);
  await q('DROP TABLE schema_migrations'); // como una instalación anterior a este ejecutor
  const applied = await runMigrations(pool, opts);
  assert.ok(applied.length >= 4, 'las migraciones nuevas se vuelven a aplicar sin error (las columnas que ya existen se omiten)');
  assert.equal((await q("SELECT COUNT(*) AS n FROM books WHERE title = 'Libro existente'"))[0].n, 1, 'no se debe perder ningún dato');
});

test('con includeSamples se cargan los libros de ejemplo', async () => {
  await resetDatabase(pool);
  await runMigrations(pool, { ...opts, includeSamples: true });
  assert.ok((await q('SELECT COUNT(*) AS n FROM books'))[0].n > 0);
});
