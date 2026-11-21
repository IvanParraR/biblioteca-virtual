// ============================================================
// Portada por defecto para los libros que no tienen imagen.
// En vez de una imagen igual para todos, se dibuja una portada con el
// título y el autor, sobre un color que depende de la categoría: los
// libros de una misma categoría comparten color y el catálogo se ve
// ordenado. Si no hay categoría, el color sale del título.
// ============================================================

// Cada color tiene un tono principal y otro más oscuro (degradado). Con
// texto blanco, todos superan 5,8:1 de contraste (el mínimo exigido es 4,5).
const COVER_COLORS = [
  ['#2F5D50', '#1F3F36'], // verde bosque
  ['#7A3E2B', '#55291C'], // ladrillo
  ['#3B4A6B', '#28334B'], // azul pizarra
  ['#6B4C7A', '#48324F'], // ciruela
  ['#8A5A1F', '#5F3D12'], // ocre
  ['#2D6A6A', '#1D4848'], // turquesa
  ['#7A2E3A', '#511E27'], // vino
  ['#4F5B3A', '#353E26'], // oliva
];

// Sin tildes, en minúsculas y sin espacios de sobra: "Fantasía" y "fantasia "
// dan el mismo color.
function normalize(text) {
  return String(text == null ? '' : text)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

// Hash simple y estable (djb2): el mismo texto siempre da el mismo número.
function hash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h;
}

// Índice 0..7 del color para un libro.
function coverColor(book) {
  const seed = normalize(book && book.category) || normalize(book && book.title) || 'libro';
  return hash(seed) % COVER_COLORS.length;
}

module.exports = { coverColor, COVER_COLORS, normalize, hash };
