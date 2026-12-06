const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runMigrations, baselineStatements, BASELINE_FILES, BASELINE_MARKER, splitStatements } = require('../utils/migrationRunner');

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

test('el orden respeta las dependencias de COLUMNAS: una columna se crea antes de usarla en AFTER / MODIFY / DROP', () => {
  // Definiciones: columnas de CREATE TABLE y de "ADD COLUMN" (también las de SQL dinámico, entre comillas).
  // Usos: AFTER / MODIFY / CHANGE / DROP COLUMN en sentencias NORMALES. El SQL dinámico (texto entre
  // comillas, como el DROP COLUMN de migrate_categories) lleva su propia comprobación de information_schema.
  //
  // Cada ADD COLUMN / AFTER / MODIFY se asigna al "ALTER TABLE" más cercano que lo precede, sin depender de
  // dónde termine la sentencia (una comilla dentro de ENUM('a','b') no debe cortar el análisis).
  const sinComentarios = (sql) => sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const sinTextos = (sql) => sql.replace(/'(?:[^'\\]|\\.|'')*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""');
  const TIPOS = 'INT|BIGINT|TINYINT|SMALLINT|VARCHAR|CHAR|TEXT|MEDIUMTEXT|LONGTEXT|DATETIME|TIMESTAMP|DATE|DECIMAL|ENUM|JSON|BOOLEAN|FLOAT|DOUBLE';

  function porAlter(code, patron) {
    const alters = [...code.matchAll(/ALTER TABLE\s+`?(\w+)`?/gi)].map((m) => ({ pos: m.index, tabla: m[1].toLowerCase() }));
    const out = [];
    for (const m of code.matchAll(patron)) {
      const previos = alters.filter((a) => a.pos < m.index);
      if (previos.length) out.push([previos[previos.length - 1].tabla, m[1].toLowerCase()]);
    }
    return out;
  }

  const definidas = new Map(); // tabla → Set(columnas)
  const agregar = (t, c) => { if (!definidas.has(t)) definidas.set(t, new Set()); definidas.get(t).add(c); };
  const problemas = [];

  for (const f of BASELINE_FILES) {
    const code = sinComentarios(read(f));
    for (const m of code.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+`?(\w+)`?\s*\(([\s\S]*?)\)\s*(?:ENGINE|DEFAULT|;)/gi)) {
      for (const linea of m[2].split('\n')) {
        const c = linea.match(new RegExp('^\\s*`?(\\w+)`?\\s+(?:' + TIPOS + ')\\b', 'i'));
        if (c && !/^(PRIMARY|KEY|UNIQUE|CONSTRAINT|FOREIGN|INDEX)$/i.test(c[1])) agregar(m[1].toLowerCase(), c[1].toLowerCase());
      }
    }
    for (const [t, c] of porAlter(code, /ADD COLUMN\s+(?:IF NOT EXISTS\s+)?`?(\w+)`?/gi)) agregar(t, c);

    const top = sinTextos(code);
    const usos = [
      ...porAlter(top, /\bAFTER\s+`?(\w+)`?/gi).map(([t, c]) => [t, c, 'AFTER']),
      ...porAlter(top, /(?:MODIFY(?: COLUMN)?|CHANGE(?: COLUMN)?|DROP COLUMN)\s+`?(\w+)`?/gi).map(([t, c]) => [t, c, 'MODIFY/DROP']),
    ];
    for (const [t, c, tipo] of usos) {
      if (!(definidas.get(t) && definidas.get(t).has(c))) problemas.push(`${f}: ${t} ... ${tipo} ${c}`);
    }
  }
  assert.deepEqual(problemas, [], `columnas usadas antes de que algún archivo anterior las cree:\n  ${problemas.join('\n  ')}`);
});

test('las dos dependencias de columnas que rompieron el CI están en el orden correcto', () => {
  const pos = (f) => BASELINE_FILES.indexOf(f);
  assert.ok(pos('migrate_loan_extras.sql') < pos('migrate_max_active_loans.sql'), 'max_active_loans usa AFTER loan_days_default (de loan_extras)');
  assert.ok(pos('migrate_loan_extras.sql') < pos('migrate_student_accounts.sql'), 'student_accounts usa AFTER renewal_count (de loan_extras)');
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
// failOn(sql) devuelve { errno, message } para simular un error de MySQL en esa sentencia.
function fakePool({ booksExist, interrupted = false, failOn = null }) {
  const executed = [];
  const recorded = [];
  const conn = {
    async query(sql, params) {
      const s = String(sql).trim();
      executed.push(s);
      if (/GET_LOCK/.test(s)) return [[{ got: 1 }]];
      if (/information_schema\.tables/.test(s)) return [[{ n: booksExist ? 1 : 0 }]];
      if (/FROM schema_migrations WHERE name = \?/.test(s)) return [[{ n: interrupted ? 1 : 0 }]];
      if (/INSERT INTO schema_migrations/.test(s)) recorded.push(params[0]);
      if (/SELECT name, checksum FROM schema_migrations/.test(s)) return [[]];
      const fallo = failOn && failOn(s);
      if (fallo) throw Object.assign(new Error(fallo.message || 'fallo simulado'), { errno: fallo.errno, code: fallo.code || 'ER_SIMULADO' });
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

  assert.deepEqual(recorded.filter((n) => n.startsWith('baseline/') && n !== BASELINE_MARKER), BASELINE_FILES.map((f) => `baseline/${f}`));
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

test('mientras se arma el esquema base hay una marca "en curso", y se quita al terminar con éxito', async () => {
  const { pool, executed } = fakePool({ booksExist: false });
  await runMigrations(pool, { dir: migrationsDir, baselineDir: dbDir, logger: silent });
  const marcaInsertada = executed.findIndex((q) => /INSERT INTO schema_migrations/.test(q));
  const primeraTabla = executed.findIndex((q) => /^CREATE TABLE IF NOT EXISTS categories/i.test(q));
  const marcaBorrada = executed.findIndex((q) => /^DELETE FROM schema_migrations WHERE name = \?/.test(q));
  const primeraNueva = executed.findIndex((q) => /^ALTER TABLE activity_log\s+ADD COLUMN actor_type/i.test(q));
  assert.ok(marcaInsertada !== -1, 'no se registró la marca');
  assert.ok(marcaInsertada < primeraTabla, 'la marca debe ponerse ANTES de crear las tablas');
  assert.ok(marcaBorrada > primeraTabla && marcaBorrada < primeraNueva, 'la marca se quita al terminar el esquema base, antes de las migraciones nuevas');
});

test('si el armado falla a la mitad, la marca NO se quita y el error se propaga', async () => {
  const { pool, executed } = fakePool({
    booksExist: false,
    failOn: (q) => (/^ALTER TABLE site_settings\s+ADD COLUMN max_active_loans/i.test(q) ? { errno: 1054, message: "Unknown column 'loan_days_default'" } : null),
  });
  await assert.rejects(() => runMigrations(pool, { dir: migrationsDir, baselineDir: dbDir, logger: silent }), /Falló la migración migrate_max_active_loans\.sql/);
  assert.ok(!executed.some((q) => /^DELETE FROM schema_migrations WHERE name = \?/.test(q)), 'la marca debe quedar para que el siguiente arranque repita el esquema');
});

test('con la marca presente (arranque anterior interrumpido) se REPITE el esquema base aunque books ya exista', async () => {
  const { pool, executed } = fakePool({ booksExist: true, interrupted: true });
  const logs = [];
  await runMigrations(pool, { dir: migrationsDir, baselineDir: dbDir, logger: { log: (m) => logs.push(m), warn() {} } });
  assert.ok(executed.some((q) => /^CREATE TABLE IF NOT EXISTS categories/i.test(q)), 'debe repetir el esquema base');
  assert.ok(executed.some((q) => /^DELETE FROM schema_migrations WHERE name = \?/.test(q)), 'y quitar la marca al terminar');
  assert.ok(logs.some((m) => /quedó a medias/.test(m)), 'debe avisar por qué se repite');
});

test('el nombre de la marca no coincide con ningún archivo del esquema base', () => {
  assert.ok(!BASELINE_FILES.some((f) => `baseline/${f}` === BASELINE_MARKER));
});

test('base nueva: una fila repetida (1062) en los datos iniciales se tolera, pero una llave repetida (1826) no', async () => {
  const dup = fakePool({ booksExist: false, failOn: (q) => (/^INSERT\s+INTO\s+site_settings/i.test(q) ? { errno: 1062 } : null) });
  await runMigrations(dup.pool, { dir: migrationsDir, baselineDir: dbDir, logger: silent }); // no debe lanzar

  const fk = fakePool({ booksExist: false, failOn: (q) => (/ADD CONSTRAINT/i.test(q) ? { errno: 1826 } : null) });
  await assert.rejects(() => runMigrations(fk.pool, { dir: migrationsDir, baselineDir: dbDir, logger: silent }), /Falló la migración/);
});

test('al repetir sobre una base a medias también se tolera la llave repetida (1826)', async () => {
  const { pool } = fakePool({ booksExist: true, interrupted: true, failOn: (q) => (/ADD CONSTRAINT/i.test(q) ? { errno: 1826 } : null) });
  await runMigrations(pool, { dir: migrationsDir, baselineDir: dbDir, logger: silent }); // no debe lanzar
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
