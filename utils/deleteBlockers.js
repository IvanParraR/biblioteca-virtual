// ============================================================
// Libros que NO se pueden eliminar: los que tienen préstamos (aunque
// ya estén devueltos) o lista de espera. La base de datos lo impide con
// llaves foráneas (loans.book_id y loan_waitlist.book_id → books.id) para
// no perder el historial. Antes, un solo libro bloqueado hacía fallar el
// borrado de TODOS los seleccionados y el panel solo decía "No se pudo
// eliminar". Ahora se borran los que se pueden y se explica por qué los
// demás no.
// ============================================================

// rows: [{ id, title, loans_count, waitlist_count }] → Map(id → { title, loans, waitlist })
// con solo los libros que tienen algo que los bloquee.
function toBlockerMap(rows) {
  const map = new Map();
  for (const r of rows || []) {
    const loans = Number(r.loans_count) || 0;
    const waitlist = Number(r.waitlist_count) || 0;
    if (loans > 0 || waitlist > 0) map.set(Number(r.id), { title: r.title, loans, waitlist });
  }
  return map;
}

function splitDeletable(ids, blockerMap) {
  const deletable = [];
  const blocked = [];
  for (const raw of ids || []) {
    const id = Number(raw);
    if (blockerMap.has(id)) blocked.push({ id, ...blockerMap.get(id) });
    else deletable.push(id);
  }
  return { deletable, blocked };
}

function reasonText({ loans, waitlist }) {
  const parts = [];
  if (loans > 0) parts.push(`${loans} préstamo${loans === 1 ? '' : 's'} en el historial`);
  if (waitlist > 0) parts.push(`${waitlist} registro${waitlist === 1 ? '' : 's'} en lista de espera`);
  return parts.join(' y ');
}

function singleBlockedMessage(title, info) {
  return `No se puede eliminar "${title}": tiene ${reasonText(info)} (aunque estén devueltos). Se conserva para no perder esos registros.`;
}

function bulkMessage(deletedCount, blocked) {
  const done = deletedCount > 0 ? `Se eliminaron ${deletedCount} libro(s) del catálogo.` : '';
  if (blocked.length === 0) return { type: 'success', text: done };
  const shown = blocked.slice(0, 5).map((b) => `"${b.title}"`).join(', ');
  const extra = blocked.length > 5 ? ` y ${blocked.length - 5} más` : '';
  const why = `No se eliminaron ${blocked.length} porque tienen préstamos o lista de espera registrados: ${shown}${extra}.`;
  return { type: deletedCount > 0 ? 'success' : 'error', text: [done, why].filter(Boolean).join(' ') };
}

module.exports = { toBlockerMap, splitDeletable, reasonText, singleBlockedMessage, bulkMessage };
