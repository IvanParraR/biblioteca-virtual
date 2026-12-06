// Ayudantes de las pruebas de integración (necesitan MySQL real).
// Se ejecutan solo con INTEGRATION_DB=1 (GitHub Actions lo define; en local no).
const { spawn } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// PROTECCIÓN: estas pruebas BORRAN todas las tablas de la base. Solo corren si
// el nombre de la base contiene "test" (la de GitHub Actions es biblioteca_test),
// para que nunca se puedan apuntar por error a la base real.
function assertSafeDatabase() {
  const name = process.env.DB_NAME || '';
  if (!/test/i.test(name)) {
    throw new Error(
      `Por seguridad, las pruebas de integración solo vacían bases cuyo nombre contenga "test" (DB_NAME actual: "${name}"). ` +
      'Crea una base aparte, por ejemplo biblioteca_test, y apúntala con DB_NAME.'
    );
  }
}

// Deja la base completamente vacía (sin tablas), como una base recién creada.
async function resetDatabase(pool) {
  assertSafeDatabase();
  const conn = await pool.getConnection();
  try {
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    const [tables] = await conn.query('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()');
    for (const { t } of tables) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
  } finally {
    conn.release();
  }
}

// Cliente HTTP mínimo con "frasco de cookies" (una sesión de navegador).
class Client {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
  }

  get sid() { return this.cookies.get('connect.sid') || null; }

  async request(method, urlPath, { form, origin = true } = {}) {
    const headers = {};
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (form) {
      body = new URLSearchParams(form).toString();
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    // Un navegador siempre manda Origin en un POST; la app lo exige (anti-CSRF).
    if (method !== 'GET' && origin) headers.Origin = this.base;
    const res = await fetch(this.base + urlPath, { method, headers, body, redirect: 'manual' });
    for (const cookie of res.headers.getSetCookie()) {
      const pair = cookie.split(';')[0];
      const i = pair.indexOf('=');
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return res;
  }

  get(urlPath) { return this.request('GET', urlPath); }
  post(urlPath, form, opts = {}) { return this.request('POST', urlPath, { form, ...opts }); }
}

// Arranca la aplicación real (node app.js) y espera a que /health responda.
async function startApp({ port, env }) {
  const base = `http://127.0.0.1:${port}`;
  let log = '';
  const child = spawn(process.execPath, ['app.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), APP_URL: base, NODE_ENV: 'test', ...env },
  });
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });

  const limit = Date.now() + 90_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`La app terminó al arrancar:\n${log}`);
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) break;
    } catch (err) { /* aún no escucha */ }
    if (Date.now() > limit) { child.kill(); throw new Error(`La app no arrancó en 90 s:\n${log}`); }
    await sleep(500);
  }
  return { base, child, getLog: () => log };
}

module.exports = { resetDatabase, assertSafeDatabase, Client, startApp, ROOT };
