const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { toBlockerMap, splitDeletable, reasonText, singleBlockedMessage, bulkMessage } = require('../utils/deleteBlockers');

const rows = [
  { id: 1, title: 'Libre', loans_count: 0, waitlist_count: 0 },
  { id: 2, title: 'Con préstamos', loans_count: 3, waitlist_count: 0 },
  { id: 3, title: 'Con espera', loans_count: 0, waitlist_count: 1 },
  { id: 4, title: 'Con ambos', loans_count: 1, waitlist_count: 2 },
];

test('solo quedan en el mapa los libros que tienen algo que los bloquee', () => {
  const map = toBlockerMap(rows);
  assert.deepEqual([...map.keys()], [2, 3, 4]);
  assert.deepEqual(map.get(2), { title: 'Con préstamos', loans: 3, waitlist: 0 });
});

test('los conteos que llegan como texto (MySQL) se interpretan como números', () => {
  const map = toBlockerMap([{ id: '7', title: 'X', loans_count: '2', waitlist_count: '0' }]);
  assert.equal(map.get(7).loans, 2);
});

test('separa los libros que se pueden borrar de los bloqueados, sin perder ninguno', () => {
  const { deletable, blocked } = splitDeletable([1, 2, 3, 4, 5], toBlockerMap(rows));
  assert.deepEqual(deletable, [1, 5]);              // el 5 no aparece en el mapa: nada lo bloquea
  assert.deepEqual(blocked.map((b) => b.id), [2, 3, 4]);
  assert.equal(deletable.length + blocked.length, 5);
});

test('acepta ids como texto y listas vacías', () => {
  assert.deepEqual(splitDeletable(['1', '2'], toBlockerMap(rows)).deletable, [1]);
  assert.deepEqual(splitDeletable([], new Map()), { deletable: [], blocked: [] });
  assert.deepEqual(splitDeletable(undefined, new Map()), { deletable: [], blocked: [] });
});

test('explica el motivo en singular y plural', () => {
  assert.equal(reasonText({ loans: 1, waitlist: 0 }), '1 préstamo en el historial');
  assert.equal(reasonText({ loans: 3, waitlist: 0 }), '3 préstamos en el historial');
  assert.equal(reasonText({ loans: 0, waitlist: 1 }), '1 registro en lista de espera');
  assert.equal(reasonText({ loans: 2, waitlist: 2 }), '2 préstamos en el historial y 2 registros en lista de espera');
});

test('mensaje de un solo libro bloqueado', () => {
  const m = singleBlockedMessage('Clean Code', { loans: 1, waitlist: 0 });
  assert.match(m, /No se puede eliminar "Clean Code"/);
  assert.match(m, /1 préstamo en el historial \(aunque estén devueltos\)/);
});

test('borrado múltiple: todo borrado → éxito simple', () => {
  assert.deepEqual(bulkMessage(5, []), { type: 'success', text: 'Se eliminaron 5 libro(s) del catálogo.' });
});

test('borrado múltiple: algunos borrados y otros bloqueados → un solo mensaje que dice ambas cosas', () => {
  const blocked = [{ title: 'A' }, { title: 'B' }];
  const m = bulkMessage(11, blocked);
  assert.equal(m.type, 'success');
  assert.match(m.text, /Se eliminaron 11 libro\(s\)/);
  assert.match(m.text, /No se eliminaron 2 porque tienen préstamos o lista de espera registrados: "A", "B"\./);
});

test('borrado múltiple: ninguno se pudo borrar → error', () => {
  const m = bulkMessage(0, [{ title: 'A' }]);
  assert.equal(m.type, 'error');
  assert.doesNotMatch(m.text, /Se eliminaron/);
});

test('la lista de bloqueados se acorta a 5 títulos', () => {
  const blocked = Array.from({ length: 8 }, (_, i) => ({ title: `L${i + 1}` }));
  const m = bulkMessage(0, blocked);
  assert.match(m.text, /"L5"/);
  assert.doesNotMatch(m.text, /"L6"/);
  assert.match(m.text, /y 3 más/);
});

// ---------- coherencia con el esquema y el controlador ----------
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('las tablas que consulta Book.blockers() existen y apuntan a books en las migraciones', () => {
  const model = read('models/Book.js');
  assert.match(model, /count\('loans'\)/);
  assert.match(model, /count\('loan_waitlist'\)/);
  assert.match(read('database/migrate_loans.sql'), /CREATE TABLE IF NOT EXISTS loans[\s\S]*?REFERENCES books\(id\)/);
  assert.match(read('database/migrate_student_accounts.sql'), /CREATE TABLE IF NOT EXISTS loan_waitlist[\s\S]*?REFERENCES books\(id\)/);
});

test('el borrado (individual y múltiple) consulta los bloqueos antes de borrar', () => {
  const ctrl = read('controllers/adminController.js');
  assert.match(ctrl, /const \{ splitDeletable, singleBlockedMessage, bulkMessage \} = require\('\.\.\/utils\/deleteBlockers'\)/);
  const single = ctrl.slice(ctrl.indexOf('exports.deleteBook'), ctrl.indexOf('exports.addCopies'));
  assert.ok(single.indexOf('Book.blockers') !== -1 && single.indexOf('Book.blockers') < single.indexOf('Book.delete('));
  const bulk = ctrl.slice(ctrl.indexOf('exports.bulkDelete'), ctrl.indexOf('exports.bulkChangeCategory'));
  assert.ok(bulk.indexOf('Book.blockers') !== -1 && bulk.indexOf('Book.blockers') < bulk.indexOf('Book.deleteMany('));
  assert.match(bulk, /Book\.deleteMany\(deletable\)/);   // nunca se le pasan los bloqueados
});
