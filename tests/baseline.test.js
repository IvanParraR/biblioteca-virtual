const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runMigrations, baselineStatements, BASELINE_FILES, splitStatements } = require('../utils/migrationRunner');

const dbDir = path.join(__dirname, '..', 'database');
const read = (f) => fs.readFileSync(path.join(dbDir, f), 'utf8');
const silent = { log() {}, warn() {} };

// ---------- la lista de archivos ----------
test('BASELINE_FILES cubre exactamente schema.sql y todos los migrate_*.sql (ni más ni menos)', () => {
  const enDisco = ['schema.sql', ...fs.readdirSync(dbDir).filter((f) => /^migrate_.*\.sql$/.test(f))].sort();
  assert.deepEqual([...BASELINE_FILES].sort(), enDisco, 'hay un migrate_*.sql que falta (o sobra) en BASELINE_FILES');
  assert.equal(new Set(BASELINE_FILES).size, BASELINE_FILES.length, 'archivos repetidos');
  assert.equal(BASELINE_FILES[0], 'schema.sql');
});

test('el orden respeta las dependencias: una tabla se crea antes de modificarla o referenciarla', () => {
  const limpio = (sql) => sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const analisis = BASELINE_FILES.map((f) => {
    const code = limpio(read(f));
    const lista = (re) => [...code.matchAll(re)].map((m) => m[1].toLowerCase());
    return {
      f,
      creates: lista(/CREATE TABLE(?: IF NOT EXISTS)?\s+`?(\w+)`?/gi),
      needs: [...lista(/ALTER TABLE\s+`?(\w+)`?/gi), ...lista(/REFERENCES\s+`?(\w+)`?/gi)],
    };
  });
  const todas = new Set(analisis.flatMap((a) => a.creates));
  const creadas = new Set();
  for (const a of analisis) {
    a.creates.forEach((t) => creadas.add(t));
    for (const t of a.needs) {
      if (!todas.has(t)) continue; // palabras sueltas dentro de textos de SQL dinámico
      assert.ok(creadas.has(t), `${a.f} usa la tabla "${t}" antes de que algún archivo anterior la cree`);
    }
  }
});

// ---------- filtrado de sentencias ----------
test('se quitan USE y CREATE DATABASE de todos los archivos (el nombre de la base lo da DB_NAME)', () => {
  for (const f of BASELINE_FILES) {
    for (const st of baselineStatements(f, read(f), { includeSamples: true })) {
      assert.doesNotMatch(st, /^\s*(USE\b|CREATE\s+DATABASE\b)/i, `${f}: ${st.slice(0, 60)}`);
    }
  }
});

test('schema.sql no trae los libros ni categorías de ejemplo, salvo que se pidan', () => {
  const sin = baselineStatements('schema.sql', read('schema.sql')).join('\n');
  assert.doesNotMatch(sin, /INSERT\s+INTO\s+books/i);
  assert.doesNotMatch(sin, /INSERT\s+INTO\s+categories/i);
  assert.match(sin, /INSERT\s+INTO\s+site_settings/i, 'la fila de configuración sí hace falta');
  const con = baselineStatements('schema.sql', read('schema.sql'), { includeSamples: true }).join('\n');
  assert.match(con, /INSERT\s+INTO\s+books/i);
  assert.match(con, /INSERT\s+INTO\s+categories/i);
});

test('schema.sql ya no crea ningún administrador', () => {
  assert.doesNotMatch(baselineStatements('schema.sql', read('schema.sql'), { includeSamples: true }).join('\n'), /INSERT\s+INTO\s+admins/i);
});

test('el SQL dinámico de las migraciones antiguas se divide bien (PREPARE/EXECUTE y textos con comillas)', () => {
  const st = baselineStatements('migrate_categories.sql', read('migrate_categories.sql'));
  assert.ok(st.some((s) => /^PREPARE stmt FROM @sql$/i.test(s)));
  assert.ok(st.some((s) => /^EXECUTE stmt$/i.test(s)));
  assert.ok(st.some((s) => /^DEALLOCATE PREPARE stmt$/i.test(s)));
  // el ALTER va dentro de un texto: no debe partirse por sus comas ni por nada
  assert.equal(st.filter((s) => s.includes('ADD CONSTRAINT fk_books_category')).length, 1);
});

// ---------- runMigrations con una conexión simulada ----------
function fakePool({ booksExist }) {
  const executed = [];
  const recorded = [];
  const conn = {
    async query(sql, params) {
      const s = String(sql).trim();
      executed.push(s);
      if (/GET_LOCK/.test(s)) return [[{ got: 1 }]];
      if (/information_schema\.tables/.test(s)) return [[{ n: booksExist ? 1 : 0 }]];
      if (/INSERT INTO schema_migrations/.test(s)) recorded.push(params[0]);
      if (/SELECT name, checksum FROM schema_migrations/.test(s)) return [[]];
      return [[]];
    },
    release() {},
  };
  return { pool: { getConnection: async () => conn }, executed, recorded };
}
const migrationsDir = path.join(dbDir, 'migrations');

test('base nueva: arma el esquema completo ANTES de las migraciones nuevas, en el orden de la lista', async () => {
  const { pool, executed, recorded } = fakePool({ booksExist: false });
  await runMigrations(pool, { dir: migrationsDir, baselineDir: dbDir, logger: silent });

  assert.deepEqual(recorded.filter((n) => n.startsWith('baseline/')), BASELINE_FILES.map((f) => `baseline/${f}`));
  const primeraTabla = executed.find((s) => /^CREATE TABLE/i.test(s) && !/schema_migrations/.test(s)); // schema_migrations se crea antes
  assert.match(primeraTabla, /^CREATE TABLE IF NOT EXISTS categories/i, 'schema.sql debe ejecutarse primero');
  assert.ok(!executed.some((s) => /^\s*(USE\b|CREATE DATABASE)/i.test(s)));
  assert.ok(!executed.some((s) => /INSERT\s+INTO\s+books/i.test(s)), 'sin libros de ejemplo por defecto');

  // las migraciones nuevas se aplican después de las bases
  const idxUltimaBase = recorded.lastIndexOf('baseline/migrate_modules.sql');
  const idxPrimeraNueva = recorded.indexOf('001_activity_log_actor.sql');
  assert.ok(idxUltimaBase !== -1 && idxPrimeraNueva !== -1 && idxUltimaBase < idxPrimeraNueva);
});

test('base nueva con includeSamples: también carga los libros de ejemplo', async () => {
  const { pool, executed } = fakePool({ booksExist: false });
  await runMigrations(pool, { dir: migrationsDir, baselineDir: dbDir, includeSamples: true, logger: silent });
  assert.ok(executed.some((s) => /INSERT\s+INTO\s+books/i.test(s)));
});

test('base EXISTENTE (ya tiene books): no se vuelve a ejecutar nada del esquema base', async () => {
  const { pool, executed, recorded } = fakePool({ booksExist: true });
  await runMigrations(pool, { dir: migrationsDir, baselineDir: dbDir, logger: silent });
  assert.ok(!executed.some((s) => /CREATE TABLE IF NOT EXISTS categories/i.test(s)));
  assert.ok(!executed.some((s) => /^PREPARE/i.test(s)));
  assert.deepEqual(recorded.filter((n) => n.startsWith('baseline/')), []);
  assert.ok(recorded.includes('001_activity_log_actor.sql'), 'las migraciones nuevas sí se aplican');
});

test('sin baselineDir (como antes) ni siquiera consulta si existe la tabla books', async () => {
  const { pool, executed } = fakePool({ booksExist: false });
  await runMigrations(pool, { dir: migrationsDir, logger: silent });
  assert.ok(!executed.some((s) => /information_schema\.tables/.test(s)));
});

test('app.js le pasa la carpeta de la base nueva al ejecutor', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  assert.match(app, /baselineDir: path\.join\(__dirname, 'database'\)/);
  assert.match(app, /includeSamples: process\.env\.SEED_SAMPLE_DATA === 'true'/);
});

test('splitStatements sigue entendiendo todas las sentencias de schema.sql (ninguna queda vacía)', () => {
  const st = splitStatements(read('schema.sql'));
  assert.ok(st.length >= 8);
  assert.ok(st.every((s) => s.trim().length > 0));
});
