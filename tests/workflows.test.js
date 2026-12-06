// Revisa que los flujos de GitHub Actions y el script de package.json encajen
// entre sí (si no, el CI falla en GitHub sin una explicación clara).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const pkg = JSON.parse(read('package.json'));

test('package.json tiene "test:integration" y corre los archivos de uno en uno', () => {
  const script = pkg.scripts && pkg.scripts['test:integration'];
  assert.ok(script, 'Falta el script "test:integration" en package.json. Agrégalo: ' +
    '"test:integration": "node --test --test-concurrency=1 tests/integration/migrations.test.js tests/integration/flows.test.js"');
  assert.match(script, /--test-concurrency=1/, 'ambos archivos vacían la misma base: no pueden correr a la vez');
  assert.match(script, /tests\/integration\/migrations\.test\.js/);
  assert.match(script, /tests\/integration\/flows\.test\.js/);
});

test('"npm test" sigue sin necesitar base de datos (las pruebas de integración se omiten solas)', () => {
  assert.equal(pkg.scripts.test, 'node --test');
  for (const f of ['migrations', 'flows']) {
    const src = read(`tests/integration/${f}.test.js`);
    assert.match(src, /process\.env\.INTEGRATION_DB !== '1'/);
    assert.ok(src.indexOf("INTEGRATION_DB !== '1'") < src.indexOf("require('../../config/db')"), `${f}: no debe cargar la base de datos antes de decidir si se omite`);
  }
});

test('el CI tiene un trabajo con MySQL real que corre las pruebas de integración', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /image: mysql:8\.0/);
  assert.match(ci, /INTEGRATION_DB: "1"/);
  assert.match(ci, /DB_NAME: biblioteca_test/);
  assert.match(ci, /npm run test:integration/);
  assert.match(ci, /--health-cmd=/, 'debe esperar a que MySQL esté listo');
});

test('el respaldo cifra el archivo, lo verifica y no imprime secretos', () => {
  const wf = read('.github/workflows/backup.yml');
  assert.match(wf, /secrets\.BACKUP_MYSQL_URL/);
  assert.match(wf, /secrets\.BACKUP_PASSPHRASE/);
  assert.match(wf, /gpg --batch --yes --symmetric --cipher-algo AES256/);
  assert.match(wf, /grep -q "Dump completed"/, 'debe comprobar que el respaldo terminó');
  assert.match(wf, /MYSQL_PWD/, 'la clave de MySQL va por variable de entorno, no en la línea de comandos');
  assert.doesNotMatch(wf, /echo ["']?\$\{?(PASSPHRASE|MYSQL_PWD|MYSQL_URL)/, 'no debe imprimir secretos');
  assert.doesNotMatch(wf, /mysqldump[^\n]*(-p\S|--password)/, 'la clave no puede ir en la línea de comandos');
});

test('Dependabot vigila npm y las acciones de GitHub', () => {
  const dep = read('.github/dependabot.yml');
  assert.match(dep, /package-ecosystem: npm/);
  assert.match(dep, /package-ecosystem: github-actions/);
});

test('las pruebas de integración se niegan a vaciar una base cuyo nombre no contenga "test"', () => {
  const { assertSafeDatabase } = require('./integration/helpers');
  const antes = process.env.DB_NAME;
  try {
    for (const peligrosa of ['biblioteca_virtual', 'railway', 'produccion', '']) {
      process.env.DB_NAME = peligrosa;
      assert.throws(() => assertSafeDatabase(), /solo vacían bases cuyo nombre contenga "test"/, `debió rechazar "${peligrosa}"`);
    }
    for (const segura of ['biblioteca_test', 'TEST_DB', 'mi_test_2']) {
      process.env.DB_NAME = segura;
      assert.doesNotThrow(() => assertSafeDatabase(), `debió aceptar "${segura}"`);
    }
  } finally {
    if (antes === undefined) delete process.env.DB_NAME; else process.env.DB_NAME = antes;
  }
});

test('resetDatabase comprueba la protección ANTES de tocar la base', () => {
  const src = read('tests/integration/helpers.js');
  const fn = src.slice(src.indexOf('async function resetDatabase'));
  assert.ok(fn.indexOf('assertSafeDatabase()') !== -1);
  assert.ok(fn.indexOf('assertSafeDatabase()') < fn.indexOf('DROP TABLE'));
});
