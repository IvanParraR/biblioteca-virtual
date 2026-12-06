// Flujos reales sobre la aplicación en marcha y un MySQL REAL: arranque sobre
// una base vacía, login, cambio forzado de contraseña, préstamo y devolución,
// bloqueo por intentos, y alta/baja de cuenta de estudiante.
// Solo corre con INTEGRATION_DB=1.
const test = require('node:test');

if (process.env.INTEGRATION_DB !== '1') {
  test('integración con MySQL omitida (define INTEGRATION_DB=1 y las variables DB_*)', { skip: true }, () => {});
  return;
}

const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { pool } = require('../../config/db');
const { resetDatabase, Client, startApp } = require('./helpers');

const PORT = 3099;
const ADMIN = { username: 'gestor', password: 'Clave#Inicial1', newPassword: 'Clave#Nueva2026' };
const STUDENT = { email: 'estudiante.dos@example.com', password: 'Clave#Estudiante1' };
const q = async (sql, params) => (await pool.query(sql, params))[0];

let app;
const admin = new Client(`http://127.0.0.1:${PORT}`);
const student = new Client(`http://127.0.0.1:${PORT}`);
const state = {};

test.before(async () => {
  await resetDatabase(pool); // base vacía: el propio arranque de la app la arma
  app = await startApp({
    port: PORT,
    env: {
      SESSION_SECRET: 'a'.repeat(48),
      SCHOOL_NAME: 'Colegio de Prueba',
      INITIAL_ADMIN_USERNAME: ADMIN.username,
      INITIAL_ADMIN_PASSWORD: ADMIN.password,
    },
  });
});

test.after(async () => {
  if (app) {
    // Para diagnosticar un fallo en el CI: lo último que escribió la aplicación.
    const lineas = app.getLog().split('\n');
    console.log(`\n--- registro de la aplicación (últimas 80 líneas) ---\n${lineas.slice(-80).join('\n')}`);
    app.child.kill();
  }
  await pool.end();
});

test('la app arranca sobre una base VACÍA: arma el esquema, crea el primer administrador y responde /health', async () => {
  const res = await fetch(`${app.base}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok' });
  assert.equal((await q('SELECT COUNT(*) AS n FROM admins WHERE username = ?', [ADMIN.username]))[0].n, 1);
  assert.equal((await q('SELECT COUNT(*) AS n FROM books'))[0].n, 0, 'sin libros de ejemplo');
});

test('las páginas públicas cargan, y el registro trae la casilla de privacidad', async () => {
  const anon = new Client(app.base);
  assert.equal((await anon.get('/')).status, 200);
  assert.equal((await anon.get('/catalogo')).status, 200);
  const reg = await anon.get('/registro');
  assert.equal(reg.status, 200);
  assert.match(await reg.text(), /name="accept_privacy"/);
  const priv = await anon.get('/privacidad');
  assert.equal(priv.status, 200);
  assert.match(await priv.text(), /Aviso de privacidad/);
});

test('anti-CSRF: un POST sin Origin se rechaza con 403', async () => {
  const res = await admin.request('POST', '/admin/login', { form: { username: 'x', password: 'y' }, origin: false });
  assert.equal(res.status, 403);
});

test('el registro de estudiantes sin aceptar el aviso de privacidad no crea la cuenta', async () => {
  const anon = new Client(app.base);
  const res = await anon.post('/registro', { full_name: 'Sin Consentimiento', email: 'sin.consentimiento@example.com', password: 'Clave#Segura1', grade: '10°', student_code: '' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/registro');
  assert.equal((await q('SELECT COUNT(*) AS n FROM students WHERE email = ?', ['sin.consentimiento@example.com']))[0].n, 0);
});

test('5 contraseñas malas bloquean ese usuario+IP; todo queda en el historial con su IP', async () => {
  for (let i = 0; i < 6; i += 1) {
    const res = await admin.post('/admin/login', { username: 'intruso', password: 'mala' });
    assert.equal(res.status, 302);
  }
  const eventos = await q("SELECT action_type, actor_type, ip_address FROM activity_log WHERE action_type IN ('admin_login_failed', 'admin_login_blocked')");
  assert.ok(eventos.filter((e) => e.action_type === 'admin_login_failed').length >= 5, 'faltan los intentos fallidos');
  assert.ok(eventos.some((e) => e.action_type === 'admin_login_blocked'), 'falta el intento bloqueado');
  for (const e of eventos) {
    assert.equal(e.actor_type, 'anonymous');
    assert.match(String(e.ip_address), /^(127\.0\.0\.1|::1)$/, 'cada evento debe guardar la IP');
  }
  assert.ok((await q("SELECT COUNT(*) AS n FROM login_lockouts WHERE identifier LIKE 'login:intruso%'"))[0].n >= 1);
});

test('el administrador inicial entra, y al entrar se RENUEVA la identificación de la sesión', async () => {
  const antes = admin.sid;
  assert.ok(antes, 'tras los intentos fallidos ya existía una sesión');
  const res = await admin.post('/admin/login', { username: ADMIN.username, password: ADMIN.password });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/admin/dashboard');
  assert.notEqual(admin.sid, antes, 'la sesión debe cambiar de identificador al iniciar sesión (fijación de sesión)');
  const [fila] = await q('SELECT must_change_password FROM admins WHERE username = ?', [ADMIN.username]);
  assert.equal(fila.must_change_password, 1);
  assert.equal((await q("SELECT COUNT(*) AS n FROM activity_log WHERE action_type = 'admin_login' AND ip_address IS NOT NULL"))[0].n, 1);
  assert.ok((await q('SELECT COUNT(*) AS n FROM sessions'))[0].n >= 1, 'las sesiones deben guardarse en MySQL');
});

test('con contraseña temporal el panel obliga a cambiarla; luego deja pasar', async () => {
  let res = await admin.get('/admin/dashboard');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/admin/account');
  res = await admin.post('/admin/account/password', { current_password: ADMIN.password, new_password: ADMIN.newPassword, confirm_password: ADMIN.newPassword });
  assert.equal(res.status, 302);
  assert.equal((await q('SELECT must_change_password AS m FROM admins WHERE username = ?', [ADMIN.username]))[0].m, 0);
  assert.equal((await admin.get('/admin/dashboard')).status, 200);
  assert.equal((await admin.get('/admin/books')).status, 200);
});

test('FLUJO DE PRÉSTAMO: se presta un libro, baja la disponibilidad, queda en el historial, y al devolverlo se restituye', async () => {
  await q("INSERT INTO categories (name) VALUES ('Prueba')");
  const [{ id: categoryId }] = await q("SELECT id FROM categories WHERE name = 'Prueba'");
  const [insert] = await pool.query(
    "INSERT INTO books (title, author, isbn, category_id, total_copies, available_copies) VALUES ('Libro de prueba', 'Autora Prueba', '9780306406157', ?, 2, 2)",
    [categoryId]
  );
  state.bookId = insert.insertId;

  let res = await admin.post('/admin/loans', { book_id: String(state.bookId), is_new_student: '1', new_student_name: 'Estudiante Uno', new_student_code: 'T-001', new_student_grade: '10°' });
  assert.equal(res.status, 302);
  const loans = await q('SELECT id, returned_at FROM loans WHERE book_id = ?', [state.bookId]);
  assert.equal(loans.length, 1);
  assert.equal(loans[0].returned_at, null);
  assert.equal((await q('SELECT available_copies AS a FROM books WHERE id = ?', [state.bookId]))[0].a, 1);
  const [log] = await q("SELECT admin_username, ip_address FROM activity_log WHERE action_type = 'loan_created'");
  assert.equal(log.admin_username, ADMIN.username);
  assert.ok(log.ip_address, 'la acción de administrador también guarda la IP');

  res = await admin.post(`/admin/loans/${loans[0].id}/return`, {});
  assert.equal(res.status, 302);
  assert.notEqual((await q('SELECT returned_at FROM loans WHERE id = ?', [loans[0].id]))[0].returned_at, null);
  assert.equal((await q('SELECT available_copies AS a FROM books WHERE id = ?', [state.bookId]))[0].a, 2);
});

test('un libro con préstamos no se puede eliminar, pero uno sin historial sí', async () => {
  const conHistorial = await admin.post(`/admin/books/${state.bookId}/delete`, {});
  assert.equal(conHistorial.status, 302);
  assert.equal((await q('SELECT COUNT(*) AS n FROM books WHERE id = ?', [state.bookId]))[0].n, 1, 'el libro con historial debe seguir existiendo');

  const [insert] = await pool.query("INSERT INTO books (title, author, isbn, category_id, total_copies, available_copies) VALUES ('Sin historial', 'Autor', '9780306406158', (SELECT id FROM categories WHERE name = 'Prueba'), 1, 1)");
  const libre = await admin.post(`/admin/books/${insert.insertId}/delete`, {});
  assert.equal(libre.status, 302);
  assert.equal((await q('SELECT COUNT(*) AS n FROM books WHERE id = ?', [insert.insertId]))[0].n, 0);
});

test('CUENTA DE ESTUDIANTE: entra, no puede eliminarla con préstamos sin devolver, y luego se anonimiza sin perder el historial', async () => {
  const hash = await bcrypt.hash(STUDENT.password, 10);
  const [insert] = await pool.query(
    `INSERT INTO students (full_name, student_code, grade, email, password_hash, email_confirmed_at, privacy_accepted_at, privacy_version)
     VALUES ('Estudiante Dos', 'T-002', '9°', ?, ?, NOW(), NOW(), '2026-11')`,
    [STUDENT.email, hash]
  );
  const studentId = insert.insertId;

  const antes = student.sid;
  let res = await student.post('/iniciar-sesion', { email: STUDENT.email, password: STUDENT.password });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/mi-cuenta');
  assert.notEqual(student.sid, antes);

  // el administrador le presta un libro
  res = await admin.post('/admin/loans', { book_id: String(state.bookId), student_id: String(studentId) });
  assert.equal(res.status, 302);
  const [loan] = await q('SELECT id FROM loans WHERE student_id = ?', [studentId]);
  assert.ok(loan, 'el préstamo se debió registrar');

  // con un préstamo sin devolver, no puede eliminar su cuenta
  res = await student.post('/mi-cuenta/eliminar', { password: STUDENT.password, confirm: 'on' });
  assert.equal(res.headers.get('location'), '/mi-cuenta/eliminar');
  assert.equal((await q('SELECT email FROM students WHERE id = ?', [studentId]))[0].email, STUDENT.email);

  // devuelto el libro, una contraseña incorrecta tampoco la elimina
  await admin.post(`/admin/loans/${loan.id}/return`, {});
  res = await student.post('/mi-cuenta/eliminar', { password: 'incorrecta', confirm: 'on' });
  assert.equal(res.headers.get('location'), '/mi-cuenta/eliminar');
  assert.equal((await q('SELECT email FROM students WHERE id = ?', [studentId]))[0].email, STUDENT.email);

  // con la contraseña correcta, se elimina
  res = await student.post('/mi-cuenta/eliminar', { password: STUDENT.password, confirm: 'on' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/');

  const [fila] = await q('SELECT full_name, email, password_hash, student_code, deleted_at FROM students WHERE id = ?', [studentId]);
  assert.equal(fila.full_name, 'Cuenta eliminada');
  assert.equal(fila.email, null);
  assert.equal(fila.password_hash, null);
  assert.equal(fila.student_code, null);
  assert.notEqual(fila.deleted_at, null);
  assert.equal((await q('SELECT COUNT(*) AS n FROM loans WHERE student_id = ?', [studentId]))[0].n, 1, 'el historial de préstamos se conserva');

  // ni el nombre ni el correo quedan en el historial de actividad
  const fugas = await q(
    'SELECT COUNT(*) AS n FROM activity_log WHERE admin_username = ? OR entity_label LIKE ? OR entity_label LIKE ? OR details LIKE ?',
    [STUDENT.email, '%Estudiante Dos%', `%${STUDENT.email}%`, `%${STUDENT.email}%`]
  );
  assert.equal(fugas[0].n, 0, 'quedó el nombre o el correo del estudiante en el historial');

  // y ya no puede volver a entrar
  const otro = new Client(app.base);
  res = await otro.post('/iniciar-sesion', { email: STUDENT.email, password: STUDENT.password });
  assert.equal(res.headers.get('location'), '/iniciar-sesion');
});
