const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { PRIVACY_VERSION, consentGiven } = require('../utils/privacy');
const { renderFile } = require('./helpers/ejsLite');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// Comprueba que `a` y `b` EXISTAN en el texto y que `a` aparezca antes que `b`.
// (Una comparación suelta indexOf(a) < indexOf(b) da "verdadero" si `a` falta,
// porque indexOf devuelve -1.)
function assertOrder(src, a, b, msg) {
  const ia = src.indexOf(a);
  const ib = src.indexOf(b);
  assert.ok(ia !== -1, `no se encontró: ${a}`);
  assert.ok(ib !== -1, `no se encontró: ${b}`);
  assert.ok(ia < ib, msg || `"${a}" debe ir antes que "${b}"`);
}

// ---------- consentimiento ----------
test('la casilla marcada llega como "on"; desmarcada, no llega', () => {
  assert.equal(consentGiven({ accept_privacy: 'on' }), true);
  assert.equal(consentGiven({ accept_privacy: '1' }), true);
  assert.equal(consentGiven({}), false);
  assert.equal(consentGiven({ accept_privacy: '' }), false);
  assert.equal(consentGiven({ accept_privacy: 'no' }), false);
  assert.equal(consentGiven(undefined), false);
});

test('la versión del aviso tiene formato año-mes', () => {
  assert.match(PRIVACY_VERSION, /^\d{4}-\d{2}$/);
});

test('el formulario de registro trae la casilla obligatoria con enlace al aviso', () => {
  const html = renderFile(path.join(root, 'views/student/register.ejs'), { errorMsg: [], successMsg: [], grades: ['1°'] }, { stubIncludes: true });
  assert.match(html, /<input type="checkbox" id="accept_privacy" name="accept_privacy" required>/);
  assert.match(html, /<a href="\/privacidad"/);
});

test('el servidor rechaza el registro sin consentimiento, ANTES de crear nada', () => {
  const ctrl = read('controllers/studentAuthController.js');
  const reg = ctrl.slice(ctrl.indexOf('exports.register'));
  assertOrder(reg, 'consentGiven(req.body)', 'Student.claimOrRegister', 'el consentimiento debe validarse ANTES de crear la cuenta');
  assert.match(reg, /privacyVersion: PRIVACY_VERSION/);
});

test('el consentimiento (fecha y versión) se guarda tanto al crear como al reclamar una cuenta', () => {
  const model = read('models/Student.js');
  assert.equal((model.match(/privacy_accepted_at/g) || []).length >= 2, true);
  assert.match(model, /privacy_accepted_at = NOW\(\), privacy_version = \?/);                       // reclamar
  assert.match(model, /confirmation_expires_at, privacy_accepted_at, privacy_version\)/);           // crear
});

test('la migración 004 agrega las columnas que usa el modelo', () => {
  const sql = read('database/migrations/004_student_privacy.sql');
  for (const col of ['privacy_accepted_at', 'privacy_version', 'deleted_at']) assert.match(sql, new RegExp(`ADD COLUMN ${col}`));
});

// ---------- aviso de privacidad ----------
const privacyView = path.join(root, 'views/student/privacy.ejs');
const contact = (extra) => ({ library_name: 'Biblioteca Virtual', school_name: 'Colegio Prueba', email: '', phone: '', ...extra });

test('el aviso se muestra con el nombre del colegio y la versión', () => {
  const html = renderFile(privacyView, { contact: contact({}), privacyVersion: PRIVACY_VERSION }, { stubIncludes: true });
  assert.match(html, /Colegio Prueba/);
  assert.match(html, new RegExp(`Versión ${PRIVACY_VERSION}`));
  assert.match(html, /Mi cuenta → Eliminar mi cuenta/);
});

test('el contacto se redacta bien con correo, con teléfono, con ambos o con ninguno', () => {
  const txt = (c) => renderFile(privacyView, { contact: contact(c), privacyVersion: '2026-11' }, { stubIncludes: true }).replace(/\s+/g, ' ');
  assert.match(txt({ email: 'bib@colegio.edu' }), /contactarnos: <a href="mailto:bib@colegio\.edu">bib@colegio\.edu<\/a>\./);
  assert.match(txt({ phone: '3001234567' }), /contactarnos: 3001234567\./);
  assert.match(txt({ email: 'bib@colegio.edu', phone: '3001234567' }), /<\/a> · 3001234567\./);
  assert.match(txt({}), /acércate a la biblioteca/);
});

test('un correo de contacto con HTML no se ejecuta', () => {
  const html = renderFile(privacyView, { contact: contact({ email: '"><script>alert(1)</script>' }), privacyVersion: '2026-11' }, { stubIncludes: true });
  assert.doesNotMatch(html, /<script>alert/);
});

test('el aviso es público y está enlazado desde el pie de página y el registro', () => {
  assert.match(read('routes/student.js'), /router\.get\('\/privacidad', studentController\.privacy\)/);
  assert.match(read('views/partials/footer.ejs'), /href="\/privacidad"/);
});

// ---------- eliminar cuenta ----------
test('las rutas de eliminar cuenta existen y están protegidas por el inicio de sesión', () => {
  const routes = read('routes/studentAccount.js');
  assertOrder(routes, 'router.use(requireStudent)', "'/eliminar'", 'las rutas de eliminar deben ir después de requireStudent');
  assert.match(routes, /router\.get\('\/eliminar', studentAccountController\.showDelete\)/);
  assert.match(routes, /router\.post\('\/eliminar', studentAccountController\.deleteAccount\)/);
});

test('la pantalla de eliminar pide contraseña y una casilla de confirmación', () => {
  const html = renderFile(path.join(root, 'views/student/account/delete.ejs'), { errorMsg: [], successMsg: [] }, { stubIncludes: true });
  assert.match(html, /name="password" required/);
  assert.match(html, /name="confirm" required/);
  assert.match(html, /action="\/mi-cuenta\/eliminar" method="POST"/);
});

test('el controlador verifica la contraseña ANTES de eliminar, y renueva la sesión después', () => {
  const ctrl = read('controllers/studentAccountController.js');
  const del = ctrl.slice(ctrl.indexOf('exports.deleteAccount'), ctrl.indexOf('exports.showChangePassword'));
  assertOrder(del, 'Student.verifyPassword', 'Student.deleteAccount(', 'la contraseña debe verificarse ANTES de eliminar');
  assert.match(del, /req\.session\.regenerate/);
  assert.match(del, /ACTIVE_LOANS/);
});

test('eliminar la cuenta es una transacción que comprueba los préstamos antes de borrar nada', () => {
  const model = read('models/Student.js');
  const fn = model.slice(model.indexOf('async deleteAccount'), model.indexOf('async verifyPassword'));
  assertOrder(fn, 'beginTransaction', "err.code = 'ACTIVE_LOANS'");
  assertOrder(fn, "err.code = 'ACTIVE_LOANS'", 'DELETE FROM saved_references', 'los préstamos sin devolver se comprueban ANTES de borrar nada');
  assertOrder(fn, 'DELETE FROM saved_references', 'conn.commit()');
  assert.match(fn, /conn\.rollback\(\)/);
  assert.match(fn, /conn\.release\(\)/);
});

test('la anonimización borra todos los datos personales de la fila y conserva los préstamos', () => {
  const model = read('models/Student.js');
  const fn = model.slice(model.indexOf('async deleteAccount'), model.indexOf('async verifyPassword'));
  for (const campo of ['full_name = \'Cuenta eliminada\'', 'student_code = NULL', 'grade = NULL', 'email = NULL', 'password_hash = NULL', 'phone = NULL', 'photo_url = NULL', 'confirmation_token = NULL', 'deleted_at = NOW()']) {
    assert.ok(fn.includes(campo), `no limpia: ${campo}`);
  }
  assert.doesNotMatch(fn, /DELETE FROM loans/);   // el historial de préstamos NO se borra
  assert.match(fn, /UPDATE activity_log/);        // pero sí se limpia el nombre/IP del historial de actividad
});

test('los listados y la búsqueda de estudiantes ocultan las cuentas eliminadas', () => {
  const model = read('models/Student.js');
  assert.match(model, /FROM students WHERE deleted_at IS NULL ORDER BY full_name/);
  assert.match(model, /WHERE deleted_at IS NULL AND \(full_name LIKE \? OR student_code LIKE \?\)/);
});
