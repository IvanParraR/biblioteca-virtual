const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { coverColor, COVER_COLORS, normalize } = require('../utils/defaultCover');
const { renderFile } = require('./helpers/ejsLite');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// ---------- el color ----------
test('el color es siempre un índice válido y es estable', () => {
  for (const b of [{ category: 'Literatura' }, { title: 'Don Quijote' }, {}, null, undefined, { category: 'x'.repeat(500) }]) {
    const c = coverColor(b);
    assert.ok(Number.isInteger(c) && c >= 0 && c < COVER_COLORS.length, `índice fuera de rango: ${c}`);
    assert.equal(coverColor(b), coverColor(b));
  }
});

test('los libros de una misma categoría comparten color (tildes, mayúsculas y espacios no cuentan)', () => {
  const a = coverColor({ category: 'Fantasía', title: 'A' });
  assert.equal(coverColor({ category: 'fantasia ', title: 'B' }), a);
  assert.equal(coverColor({ category: ' FANTASÍA', title: 'C' }), a);
  assert.equal(normalize(' Cómic  Ilustrado '), 'comic ilustrado');
});

test('sin categoría, el color sale del título', () => {
  assert.equal(coverColor({ title: 'Cien años de soledad' }), coverColor({ category: '', title: 'cien años de soledad' }));
});

test('las 22 categorías reales del catálogo usan varios colores distintos (no todo del mismo color)', () => {
  const cats = ['Literatura', 'Consulta', 'Ciencia', 'Infantil', 'Libros en italiano', 'Historia', 'Fantasía', 'Teatro', 'Geografía', 'Poesía',
    'Historia del arte', 'Cuentos', 'Contemporánea', 'Cuentos juveniles', 'Ciencia Ficción', 'Terror', 'Cómic', 'Filosofía', 'Biografía',
    'Religión', 'Autoayuda', 'Cuentos infantiles'];
  const usados = new Set(cats.map((c) => coverColor({ category: c })));
  assert.ok(usados.size >= 5, `solo ${usados.size} colores distintos`);
});

// ---------- accesibilidad: contraste del texto blanco ----------
function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrastWithWhite = (hex) => 1.05 / (luminance(hex) + 0.05);

test('el texto blanco se lee sobre todos los colores (contraste ≥ 4,5:1, el mínimo WCAG AA)', () => {
  for (const [light, dark] of COVER_COLORS) {
    assert.ok(contrastWithWhite(light) >= 4.5, `${light}: ${contrastWithWhite(light).toFixed(2)}`);
    assert.ok(contrastWithWhite(dark) >= 4.5, `${dark}: ${contrastWithWhite(dark).toFixed(2)}`);
  }
});

test('el CSS define cada color de la paleta con los mismos valores que el código', () => {
  const css = read('public/css/covers.css');
  COVER_COLORS.forEach(([a, b], i) => {
    assert.match(css, new RegExp(`\\.cover-c${i} \\{ --c1: ${a}; --c2: ${b}; \\}`, 'i'), `cover-c${i} no coincide`);
  });
});

// ---------- el parcial, renderizado de verdad ----------
const partial = path.join(root, 'views', 'partials', 'book-cover.ejs');
const card = path.join(root, 'views', 'partials', 'book-card.ejs');

test('sin imagen: dibuja la portada por defecto con título y autor', () => {
  const html = renderFile(partial, { b: { title: 'El innombrable', author: 'Samuel Beckett', category: 'Teatro' }, coverColor, variant: 'card' });
  assert.match(html, /class="cover-default cover-c\d cover-card"/);
  assert.match(html, /role="img" aria-label="Portada de El innombrable"/);
  assert.match(html, /<span class="cover-title">El innombrable<\/span>/);
  assert.match(html, /<span class="cover-author">Samuel Beckett<\/span>/);
  assert.doesNotMatch(html, /<img/);
});

test('con imagen: muestra la imagen y no la portada por defecto', () => {
  const html = renderFile(partial, { b: { title: 'X', author: 'Y', cover_url: '/uploads/covers/1.webp' }, coverColor, variant: 'card' });
  assert.match(html, /<img src="\/uploads\/covers\/1\.webp" alt="Portada de X" loading="lazy">/);
  assert.doesNotMatch(html, /cover-default/);
});

test('el texto del libro se escapa: un título con HTML no se ejecuta', () => {
  const evil = { title: '<img src=x onerror=alert(1)>', author: '"><script>alert(2)</script>', category: 'Ciencia' };
  for (const variant of ['card', 'detail']) {
    const html = renderFile(partial, { b: evil, coverColor, variant });
    assert.doesNotMatch(html, /<img src=x/);
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  }
});

test('miniatura: solo color e icono, oculta a lectores de pantalla y sin texto', () => {
  const html = renderFile(partial, { b: { title: 'T', author: 'A', category: 'Ciencia' }, coverColor, variant: 'thumb' });
  assert.match(html, /cover-thumb" aria-hidden="true"/);
  assert.doesNotMatch(html, /cover-title|cover-author|role="img"/);
});

test('la variante "detail" y la miniatura usan el mismo color que la tarjeta para el mismo libro', () => {
  const b = { title: 'T', author: 'A', category: 'Poesía' };
  const col = (variant) => renderFile(partial, { b, coverColor, variant }).match(/cover-c(\d)/)[1];
  assert.equal(col('card'), col('detail'));
  assert.equal(col('card'), col('thumb'));
});

test('la tarjeta del catálogo usa el parcial (con y sin imagen)', () => {
  const base = { id: 7, title: 'Libro', author: 'Autor', category: 'Teatro', status: 'disponible', status_label: 'Disponible', available_copies: 1, total_copies: 1 };
  const ctx = { modules: { categorias: true }, coverColor };
  const sin = renderFile(card, { ...ctx, b: base });
  assert.match(sin, /<div class="book-cover">\s*<div class="cover-default/);
  assert.doesNotMatch(sin, /skeleton/);
  const con = renderFile(card, { ...ctx, b: { ...base, cover_url: '/x.webp' } });
  assert.match(con, /<img src="\/x\.webp"/);
});

// ---------- que nada quede sin migrar ----------
test('ninguna vista conserva el "skeleton" (la animación de "cargando") como portada', () => {
  const offenders = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.name.endsWith('.ejs') && fs.readFileSync(f, 'utf8').includes('skeleton')) offenders.push(path.relative(root, f));
    }
  };
  walk(path.join(root, 'views'));
  assert.deepEqual(offenders, []);
});

test('las 5 pantallas con portada usan el parcial', () => {
  const uses = {
    'views/partials/book-card.ejs': "include('book-cover', { b: b, variant: 'card' })",
    'views/student/book-detail.ejs': "include('../partials/book-cover', { b: book, variant: 'detail' })",
    'views/admin/books.ejs': "include('../partials/book-cover', { b: b, variant: 'thumb' })",
    'views/admin/dashboard.ejs': "include('../partials/book-cover', { b: b, variant: 'thumb' })",
    'views/admin/edit-book.ejs': "include('../partials/book-cover', { b: book, variant: 'thumb' })",
  };
  for (const [file, snippet] of Object.entries(uses)) assert.ok(read(file).includes(snippet), `${file} no usa el parcial`);
});

test('covers.css se carga y app.js expone coverColor a las vistas', () => {
  assert.match(read('views/partials/head.ejs'), /href="\/css\/covers\.css"/);
  assert.match(read('app.js'), /app\.locals\.coverColor = coverColor/);
});
