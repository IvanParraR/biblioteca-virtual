const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { pageWindow, GAP } = require('../utils/pagination');

test('pocas páginas: se muestran todas', () => {
  assert.deepEqual(pageWindow(1, 1), [1]);
  assert.deepEqual(pageWindow(2, 5), [1, 2, 3, 4, 5]);
  assert.deepEqual(pageWindow(4, 7), [1, 2, 3, 4, 5, 6, 7]);
});

test('con 55 páginas (543 libros de 10 en 10): inicio, medio y final', () => {
  assert.deepEqual(pageWindow(1, 55), [1, 2, 3, 4, 5, GAP, 55]);
  assert.deepEqual(pageWindow(4, 55), [1, 2, 3, 4, 5, GAP, 55]);
  assert.deepEqual(pageWindow(5, 55), [1, GAP, 4, 5, 6, GAP, 55]);
  assert.deepEqual(pageWindow(30, 55), [1, GAP, 29, 30, 31, GAP, 55]);
  assert.deepEqual(pageWindow(52, 55), [1, GAP, 51, 52, 53, 54, 55]);
  assert.deepEqual(pageWindow(55, 55), [1, GAP, 51, 52, 53, 54, 55]);
});

test('para TODA combinación de páginas: nunca más de 7 elementos y siempre coherente', () => {
  for (let total = 1; total <= 120; total++) {
    for (let current = 1; current <= total; current++) {
      const w = pageWindow(current, total);
      const nums = w.filter((x) => x !== GAP);
      assert.ok(w.length <= 7, `${current}/${total} → ${w.length} elementos`);
      assert.ok(nums.includes(1) && nums.includes(total) && nums.includes(current), `${current}/${total} le falta primera, última o actual`);
      assert.deepEqual(nums, [...nums].sort((a, b) => a - b), 'fuera de orden');
      assert.equal(new Set(nums).size, nums.length, 'números repetidos');
      // un "…" solo aparece donde de verdad se saltan páginas (nunca entre 4 y 5, por ejemplo)
      w.forEach((x, i) => { if (x === GAP) assert.ok(w[i + 1] - w[i - 1] > 2, `"…" innecesario en ${current}/${total}`); });
      if (total > 7) assert.equal(w.length, 7, 'el ancho debe ser constante para que no salte de tamaño');
    }
  }
});

test('valores raros no rompen nada', () => {
  assert.deepEqual(pageWindow(99, 3), [1, 2, 3]);          // actual mayor que el total
  assert.deepEqual(pageWindow(0, 3), [1, 2, 3]);           // actual menor que 1
  assert.deepEqual(pageWindow(undefined, undefined), [1]);
  assert.deepEqual(pageWindow('5', '55'), [1, GAP, 4, 5, 6, GAP, 55]); // llegan como texto desde la URL
});

// ---------- las vistas ----------
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const views = ['views/admin/books.ejs', 'views/admin/activity-log.ejs', 'views/admin/loans.ejs', 'views/student/catalog.ejs'];

test('ninguna vista dibuja todas las páginas de golpe', () => {
  for (const v of views) {
    assert.doesNotMatch(read(v), /for \(let p = 1; p <= totalPages; p\+\+\)/, `${v} sigue dibujando todas las páginas`);
    assert.match(read(v), /for \(const p of pageWindow\(currentPage, totalPages\)\)/, `${v} no usa pageWindow`);
  }
});

test('cada paginador trae "…", anterior y siguiente', () => {
  for (const v of views) {
    const src = read(v);
    assert.match(src, /class="page-gap"/, v);
    assert.match(src, /aria-label="Página anterior"/, v);
    assert.match(src, /aria-label="Página siguiente"/, v);
  }
});

test('los enlaces anterior/siguiente conservan los filtros de cada pantalla', () => {
  assert.match(read('views/admin/books.ejs'), /\.\.\.filters, page: currentPage - 1/);
  assert.match(read('views/admin/books.ejs'), /\.\.\.filters, page: currentPage \+ 1/);
  assert.match(read('views/admin/loans.ejs'), /view: 'history', q, page: currentPage \+ 1/);
  assert.match(read('views/student/catalog.ejs'), /\.\.\.filters, page: currentPage \+ 1/);
});

test('app.js expone pageWindow a las vistas', () => {
  const app = read('app.js');
  assert.match(app, /require\('\.\/utils\/pagination'\)/);
  assert.match(app, /app\.locals\.pageWindow = pageWindow/);
});

test('el paginador puede pasar a otra línea en vez de salirse de la pantalla', () => {
  assert.match(read('public/css/responsive.css'), /\.pagination \{ flex-wrap: wrap; max-width: 100%; \}/);
});

test('en celulares angostos los botones del paginador se encogen para caber en una fila', () => {
  const css = read('public/css/responsive.css');
  const block = css.match(/@media \(max-width: 420px\) \{\s*\.pagination \{[\s\S]*?\n\}/);
  assert.ok(block, 'falta el bloque del paginador para 420 px');
  assert.match(block[0], /\.pagination a, \.pagination span \{ min-width: 30px;/);
  assert.match(block[0], /\.pagination \.page-gap \{ min-width: 16px; \}/);
});
