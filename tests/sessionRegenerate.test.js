const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { regenerateSession } = require('../utils/sessionRegenerate');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
function assertOrder(src, a, b, msg) {
  const ia = src.indexOf(a), ib = src.indexOf(b);
  assert.ok(ia !== -1, `no se encontró: ${a}`);
  assert.ok(ib !== -1, `no se encontró: ${b}`);
  assert.ok(ia < ib, msg);
}

test('regenerateSession descarta la sesión anterior y deja una nueva', async () => {
  const antes = { id: 'vieja', admin: { id: 1 } };
  const req = { session: { ...antes, regenerate(cb) { req.session = { id: 'nueva', regenerate: this.regenerate }; cb(); } } };
  await regenerateSession(req);
  assert.equal(req.session.id, 'nueva');
  assert.equal(req.session.admin, undefined, 'no debe conservar los datos de la sesión anterior');
});

test('si el almacén de sesiones falla, el error se propaga (no se inicia sesión a medias)', async () => {
  const req = { session: { regenerate(cb) { cb(new Error('MySQL caído')); } } };
  await assert.rejects(() => regenerateSession(req), /MySQL caído/);
});

test('el login de administrador regenera la sesión ANTES de guardar al administrador en ella', () => {
  const src = read('controllers/authController.js');
  assertOrder(src, 'await regenerateSession(req)', 'req.session.admin = {', 'regenerar antes de asignar');
  assertOrder(src, 'LoginLockout.recordSuccessAll', 'await regenerateSession(req)', 'regenerar solo tras validar la contraseña');
});

test('el login de estudiante regenera la sesión ANTES de guardar al estudiante en ella', () => {
  const src = read('controllers/studentAuthController.js');
  assertOrder(src, 'await regenerateSession(req)', 'req.session.student = {', 'regenerar antes de asignar');
  assertOrder(src, 'LoginLockout.recordSuccessAll', 'await regenerateSession(req)', 'regenerar solo tras validar la contraseña');
});
