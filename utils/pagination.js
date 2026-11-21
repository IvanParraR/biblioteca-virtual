// ============================================================
// Paginador compacto. Con cientos de libros hay decenas de páginas y
// dibujarlas todas en una fila las saca de la pantalla. Esto devuelve
// como máximo 7 elementos (números y "…"):
//
//   1 2 3 4 5 … 55        (cerca del inicio)
//   1 … 4 5 6 … 55        (en el medio)
//   1 … 51 52 53 54 55    (cerca del final)
//
// siempre con la primera y la última página, la actual y sus vecinas.
// ============================================================

const GAP = '…';

function range(from, to) {
  const out = [];
  for (let n = from; n <= to; n += 1) out.push(n);
  return out;
}

function pageWindow(current, total, siblings = 1) {
  total = Math.max(1, parseInt(total, 10) || 1);
  current = Math.min(Math.max(1, parseInt(current, 10) || 1), total);

  const slots = siblings * 2 + 5; // primera, última, actual, vecinas y dos "…"
  if (total <= slots) return range(1, total);

  const left = Math.max(current - siblings, 1);
  const right = Math.min(current + siblings, total);
  const showLeftGap = left > 3;
  const showRightGap = right < total - 2;
  const edge = 3 + 2 * siblings; // cuántas páginas se muestran pegadas a un extremo

  if (!showLeftGap && showRightGap) return [...range(1, edge), GAP, total];
  if (showLeftGap && !showRightGap) return [1, GAP, ...range(total - edge + 1, total)];
  return [1, GAP, ...range(left, right), GAP, total];
}

module.exports = { pageWindow, GAP };
