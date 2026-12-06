// ============================================================
// Ejecutor de migraciones — aplica solo, al arrancar, los .sql de
// database/migrations/ que todavía no se hayan corrido, en orden,
// y los anota en la tabla schema_migrations.
//
// Reglas:
//  - Archivos con nombre NNN_descripcion.sql (ej. 001_activity_log_actor.sql).
//  - Una migración ya aplicada NO se vuelve a ejecutar. Si alguien edita
//    un archivo ya aplicado, se avisa en el log (checksum distinto) pero
//    no se re-ejecuta: los cambios nuevos van en una migración nueva.
//  - Un GET_LOCK evita que dos instancias (deploys que se solapan)
//    migren a la vez.
//  - Si una sentencia falla porque el cambio YA existe (columna, índice
//    o tabla duplicados), se da por aplicada y se sigue: así una
//    migración que se cortó a la mitad puede reintentarse sin romperse.
//  - Cualquier otro error detiene la migración (y el arranque): Railway
//    mantiene la versión anterior en línea mientras el nuevo deploy no
//    pase el healthcheck.
//  - BASE NUEVA: si la base no tiene la tabla `books`, antes de las
//    migraciones se arma el esquema completo con database/schema.sql y los
//    database/migrate_*.sql antiguos, en el orden de BASELINE_FILES (sin
//    sentencias USE / CREATE DATABASE, y sin los libros de ejemplo salvo que se
//    pida). En una base que YA tiene `books` esto no se ejecuta nunca: una base
//    existente se comporta exactamente como antes.
// ============================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MIGRATION_NAME = /^\d{3,}_[a-z0-9_]+\.sql$/;
const LOCK_NAME = 'biblioteca_virtual_migrations';

// Errores de MySQL que significan "esto ya estaba hecho".
const ALREADY_APPLIED_ERRNO = new Set([
  1050, // ER_TABLE_EXISTS_ERROR
  1060, // ER_DUP_FIELDNAME  (columna ya existe)
  1061, // ER_DUP_KEYNAME    (índice ya existe)
]);

// Orden de armado de una base nueva (todos en database/). Se deduce de las
// dependencias: un archivo que modifica o referencia una tabla, o que coloca
// una columna "AFTER otra", va después del que la crea (hay pruebas que lo
// comprueban). Casos que obligan a este orden:
//   - migrate_loan_extras crea loans.renewal_count y site_settings.loan_days_default
//     (esta última va AFTER maintenance_mode, que ya viene en schema.sql);
//   - migrate_max_active_loans pone una columna AFTER loan_days_default;
//   - migrate_student_accounts pone una columna AFTER renewal_count.
// Cualquier migrate_*.sql nuevo debe agregarse aquí.
const BASELINE_FILES = [
  'schema.sql',
  'migrate_activity_log.sql',
  'migrate_login_lockouts.sql',
  'migrate_site_settings.sql',
  'migrate_general_info.sql',
  'migrate_categories.sql',
  'migrate_admin_permissions.sql',
  'migrate_admin_email.sql',
  'migrate_password_recovery.sql',
  'migrate_loans.sql',
  'migrate_loan_extras.sql',
  'migrate_max_active_loans.sql',
  'migrate_student_accounts.sql',
  'migrate_saved_references.sql',
  'migrate_doaj_source.sql',
  'migrate_modules.sql',
];

// Marca en schema_migrations mientras se arma el esquema base. Si el arranque se
// interrumpe a la mitad (un error, un reinicio), la marca queda y el siguiente
// arranque REPITE el esquema base en vez de dar la base por armada.
const BASELINE_MARKER = 'baseline/__en_curso';
// Al repetir sobre una base a medias, además de lo que ya se toleraba se acepta:
// 1062 = fila repetida (datos iniciales que ya se insertaron),
// 1826 = llave foránea con nombre repetido, 1091 = quitar algo que ya no está.
const REPEAT_TOLERATED = [1062, 1826, 1091];

// El nombre de la base lo define la conexión (DB_NAME), no el archivo.
const SKIP_ALWAYS = /^\s*(USE\b|CREATE\s+DATABASE\b)/i;
// Libros y categorías de ejemplo de schema.sql.
const SAMPLE_DATA = /^\s*INSERT\s+(IGNORE\s+)?INTO\s+(books|categories)\b/i;

function listMigrationFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => MIGRATION_NAME.test(f)).sort();
}

function checksum(sql) {
  return crypto.createHash('sha256').update(sql).digest('hex');
}

// Parte un archivo SQL en sentencias separadas por ';', ignorando los
// ';' que están dentro de comentarios (-- y /* */) o de textos entre
// comillas. No soporta DELIMITER (no hace falta para migraciones simples).
function splitStatements(sql) {
  const statements = [];
  let current = '';
  let i = 0;
  let quote = null; // ' " `

  const flush = () => {
    const stmt = current.trim();
    if (stmt) statements.push(stmt);
    current = '';
  };

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (quote) {
      current += ch;
      if (ch === '\\' && quote !== '`' && next !== undefined) { current += next; i += 2; continue; }
      if (ch === quote) {
        if (next === quote) { current += next; i += 2; continue; } // comilla duplicada ''
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === '-' && next === '-') {            // comentario de línea
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '#') {                             // comentario estilo MySQL
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {             // comentario de bloque
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; current += ch; i += 1; continue; }
    if (ch === ';') { flush(); i += 1; continue; }

    current += ch;
    i += 1;
  }
  flush();
  return statements;
}

// Sentencias de un archivo de base nueva, sin USE / CREATE DATABASE y (en
// schema.sql) sin los datos de ejemplo, salvo includeSamples.
function baselineStatements(file, sql, { includeSamples = false } = {}) {
  return splitStatements(sql).filter((statement) => {
    if (SKIP_ALWAYS.test(statement)) return false;
    if (file === 'schema.sql' && !includeSamples && SAMPLE_DATA.test(statement)) return false;
    return true;
  });
}

async function execStatements(conn, statements, file, logger, alsoTolerate = []) {
  for (const statement of statements) {
    try {
      await conn.query(statement);
    } catch (err) {
      if (ALREADY_APPLIED_ERRNO.has(err.errno) || alsoTolerate.includes(err.errno)) {
        logger.log(`   (ya existía, se omite: ${err.code})`);
        continue;
      }
      throw new Error(`Falló la migración ${file}: ${err.message}\n   Sentencia: ${statement.slice(0, 200)}`);
    }
  }
}

async function tableExists(conn, name) {
  const [[row]] = await conn.query(
    'SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?',
    [name]
  );
  return Number(row.n) > 0;
}

async function runMigrations(pool, { dir, baselineDir, includeSamples = false, logger = console } = {}) {
  const files = listMigrationFiles(dir);
  const conn = await pool.getConnection();
  const applied = [];
  let locked = false;

  try {
    const [[lock]] = await conn.query('SELECT GET_LOCK(?, 60) AS got', [LOCK_NAME]);
    if (!lock.got) throw new Error('No se pudo obtener el bloqueo de migraciones (otra instancia está migrando).');
    locked = true;

    await conn.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         name        VARCHAR(190) NOT NULL PRIMARY KEY,
         checksum    CHAR(64) NOT NULL,
         applied_at  DATETIME DEFAULT CURRENT_TIMESTAMP
       ) ENGINE=InnoDB`
    );
    if (baselineDir) {
      const [[mark]] = await conn.query('SELECT COUNT(*) AS n FROM schema_migrations WHERE name = ?', [BASELINE_MARKER]);
      const interrupted = Number(mark.n) > 0;
      if (interrupted || !(await tableExists(conn, 'books'))) {
        logger.log(interrupted
          ? '🗄️  La creación anterior del esquema quedó a medias: se repite desde el principio...'
          : '🗄️  Base de datos nueva: creando el esquema completo...');
        await conn.query(
          'INSERT INTO schema_migrations (name, checksum) VALUES (?, ?) ON DUPLICATE KEY UPDATE checksum = VALUES(checksum)',
          [BASELINE_MARKER, '-']
        );
        // Una base nueva solo tolera filas repetidas de los datos iniciales; al repetir
        // sobre una a medias, también lo que ya se hubiera creado.
        const tolerated = interrupted ? REPEAT_TOLERATED : [1062];
        for (const file of BASELINE_FILES) {
          const sql = fs.readFileSync(path.join(baselineDir, file), 'utf8');
          await conn.query('SET NAMES utf8mb4');
          await execStatements(conn, baselineStatements(file, sql, { includeSamples }), file, logger, tolerated);
          await conn.query(
            'INSERT INTO schema_migrations (name, checksum) VALUES (?, ?) ON DUPLICATE KEY UPDATE checksum = VALUES(checksum)',
            [`baseline/${file}`, checksum(sql)]
          );
        }
        await conn.query('DELETE FROM schema_migrations WHERE name = ?', [BASELINE_MARKER]);
        logger.log('🗄️  Esquema base creado.');
      }
    }

    const [rows] = await conn.query('SELECT name, checksum FROM schema_migrations');
    const done = new Map(rows.map((r) => [r.name, r.checksum]));

    for (const file of files) {
      const sql = fs.readFileSync(path.join(dir, file), 'utf8');
      const sum = checksum(sql);

      if (done.has(file)) {
        if (done.get(file) !== sum) {
          logger.warn(`⚠️  La migración ${file} ya estaba aplicada pero su contenido cambió. No se vuelve a ejecutar; pon los cambios nuevos en una migración nueva.`);
        }
        continue;
      }

      logger.log(`🗄️  Aplicando migración ${file}...`);
      await conn.query('SET NAMES utf8mb4');
      await execStatements(conn, splitStatements(sql), file, logger);
      await conn.query('INSERT INTO schema_migrations (name, checksum) VALUES (?, ?)', [file, sum]);
      applied.push(file);
    }

    if (applied.length === 0) logger.log('🗄️  Base de datos al día (sin migraciones pendientes).');
    else logger.log(`🗄️  Migraciones aplicadas: ${applied.join(', ')}`);
    return applied;
  } finally {
    if (locked) {
      try { await conn.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]); } catch (e) { /* se libera sola al cerrar la conexión */ }
    }
    conn.release();
  }
}

module.exports = {
  runMigrations, listMigrationFiles, splitStatements, checksum, baselineStatements,
  BASELINE_FILES, BASELINE_MARKER, MIGRATION_NAME, ALREADY_APPLIED_ERRNO,
};
