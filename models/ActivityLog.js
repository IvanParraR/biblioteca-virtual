// ============================================================
// Modelo ActivityLog — registra y consulta el historial de
// acciones de los administradores, y da soporte a "deshacer"
// para el subconjunto de acciones consideradas seguras.
//
// Reglas de "deshacer" (decididas junto con el usuario):
//   - Solo se puede deshacer la ÚLTIMA acción registrada sobre
//     una entidad (libro/categoría/admin). Si hubo algo después,
//     queda bloqueado — evita pisar cambios posteriores.
//   - Autodeshacer: el mismo admin que hizo la acción, dentro de
//     SELF_UNDO_WINDOW_MS desde que ocurrió.
//   - Deshacer asistido: cualquier admin (o solo gestores, si la
//     acción es sobre una cuenta de administrador), dentro de
//     ASSISTED_UNDO_WINDOW_MS.
//   - Deshacer una acción también queda registrado como una
//     nueva entrada en el historial (nunca se borra la original).
// ============================================================
const { pool } = require('../config/db');
const requestContext = require('../utils/requestContext');

const SELF_UNDO_WINDOW_MS = 15 * 60 * 1000; // 15 minutos
const ASSISTED_UNDO_WINDOW_MS = 48 * 60 * 60 * 1000; // 48 horas

// Catálogo de tipos de acción → etiqueta legible y a qué tipo de
// entidad pertenece por defecto.
const ACTION_TYPES = {
  book_created: { label: 'Agregó el libro', entity_type: 'book' },
  book_updated: { label: 'Editó el libro', entity_type: 'book' },
  book_deleted: { label: 'Eliminó el libro', entity_type: 'book' },
  book_copies_added: { label: 'Marcó copia(s) disponible(s) de', entity_type: 'book' },
  book_copies_removed: { label: 'Marcó copia(s) no disponible(s) de', entity_type: 'book' },
  book_csv_import: { label: 'Importó libros por CSV', entity_type: 'book' },
  category_created: { label: 'Creó la categoría', entity_type: 'category' },
  category_renamed: { label: 'Renombró la categoría', entity_type: 'category' },
  category_merged: { label: 'Fusionó la categoría', entity_type: 'category' },
  category_deleted: { label: 'Eliminó la categoría', entity_type: 'category' },
  admin_created: { label: 'Creó la cuenta de administrador', entity_type: 'admin' },
  email_domain_added: { label: 'Agregó el dominio de correo permitido', entity_type: 'settings' },
  email_domain_removed: { label: 'Eliminó el dominio de correo permitido', entity_type: 'settings' },
  student_status_changed: { label: 'Cambió el estado de la cuenta de', entity_type: 'student' },
  admin_permission_granted: { label: 'Otorgó permiso de gestión a', entity_type: 'admin' },
  admin_permission_revoked: { label: 'Quitó permiso de gestión a', entity_type: 'admin' },
  admin_deleted: { label: 'Eliminó la cuenta de administrador', entity_type: 'admin' },
  admin_temp_password_assigned: { label: 'Asignó contraseña temporal a', entity_type: 'admin' },
  account_password_changed: { label: 'Cambió su propia contraseña', entity_type: 'admin' },
  account_security_question_updated: { label: 'Actualizó su pregunta de seguridad', entity_type: 'admin' },
  catalog_exported: { label: 'Exportó el catálogo', entity_type: 'book' },
  book_bulk_deleted: { label: 'Eliminó en lote', entity_type: 'book' },
  book_bulk_category_changed: { label: 'Cambió la categoría en lote de', entity_type: 'book' },
  site_settings_updated: { label: 'Actualizó la configuración del sitio', entity_type: 'settings' },
  modules_updated: { label: 'Cambió los módulos del sitio', entity_type: 'settings' },
  loan_created: { label: 'Registró el préstamo de', entity_type: 'loan' },
  loan_returned: { label: 'Registró la devolución de', entity_type: 'loan' },
  loan_renewed: { label: 'Renovó el préstamo de', entity_type: 'loan' },
  loans_exported: { label: 'Exportó el historial de préstamos', entity_type: 'loan' },

  // --- Sesiones y acceso (administradores) ---
  admin_login: { label: 'Inició sesión', entity_type: 'session' },
  admin_logout: { label: 'Cerró sesión', entity_type: 'session' },
  admin_login_failed: { label: 'Intento de acceso fallido (administrador)', entity_type: 'session' },
  admin_login_blocked: { label: 'Intento de acceso bloqueado por demasiados fallos (administrador)', entity_type: 'session' },
  admin_password_recovered: { label: 'Restableció su contraseña con la pregunta de seguridad', entity_type: 'session' },

  // --- Estudiantes ---
  student_registered: { label: 'Se registró como estudiante', entity_type: 'student' },
  student_login: { label: 'Inició sesión (estudiante)', entity_type: 'session' },
  student_logout: { label: 'Cerró sesión (estudiante)', entity_type: 'session' },
  student_login_failed: { label: 'Intento de acceso fallido (estudiante)', entity_type: 'session' },
  student_login_blocked: { label: 'Intento de acceso bloqueado por demasiados fallos (estudiante)', entity_type: 'session' },
  student_password_changed: { label: 'Cambió su contraseña (estudiante)', entity_type: 'student' },
  student_waitlist_joined: { label: 'Se anotó en la lista de espera de', entity_type: 'waitlist' },
  student_waitlist_left: { label: 'Salió de la lista de espera', entity_type: 'waitlist' },
  student_reference_deleted: { label: 'Eliminó una referencia guardada', entity_type: 'reference' },
  student_account_deleted: { label: 'Eliminó su cuenta (estudiante)', entity_type: 'student' },
};

// Quién hizo la acción (columna actor_type).
const ACTOR_LABELS = {
  admin: 'Administrador',
  student: 'Estudiante',
  anonymous: 'Sin sesión',
};

const ENTITY_LABELS = {
  book: 'Libro',
  category: 'Categoría',
  admin: 'Administrador',
  settings: 'Configuración',
  loan: 'Préstamo',
  student: 'Estudiante',
  session: 'Sesión',
  waitlist: 'Lista de espera',
  reference: 'Referencia',
};

// Únicamente estas acciones son "seguras" de deshacer: cambian un
// solo valor o revierten con un snapshot simple, sin efectos en
// cascada. Fusiones, contraseñas temporales y cambios de la propia
// contraseña quedan fuera a propósito (ver conversación de diseño).
// Los préstamos también quedan fuera a propósito: deshacer un
// préstamo borraría el registro (no solo restauraría un valor) y
// deshacer una devolución podría chocar con las copias disponibles
// si el libro ya se volvió a prestar mientras tanto — más riesgo que
// beneficio para una acción que ya tiene su propio flujo de reversa
// natural (marcar como devuelto).
const UNDOABLE_ACTIONS = new Set([
  'book_created', 'book_updated', 'book_deleted',
  'category_created', 'category_renamed', 'category_deleted',
  'admin_permission_granted', 'admin_permission_revoked',
  'book_copies_added', 'book_copies_removed',
  'site_settings_updated',
]);

// Al deshacer una acción, el nuevo registro que se crea debe
// describir lo que REALMENTE ocurrió (ej. deshacer una creación
// es, en efecto, una eliminación), no repetir el tipo original.
const REVERT_ACTION_MAP = {
  book_created: 'book_deleted',
  book_updated: 'book_updated',
  book_deleted: 'book_created',
  category_created: 'category_deleted',
  category_renamed: 'category_renamed',
  category_deleted: 'category_created',
  admin_permission_granted: 'admin_permission_revoked',
  admin_permission_revoked: 'admin_permission_granted',
  book_copies_added: 'book_copies_removed',
  book_copies_removed: 'book_copies_added',
  site_settings_updated: 'site_settings_updated',
};

const ActivityLog = {
  ACTION_TYPES,
  ENTITY_LABELS,
  ACTOR_LABELS,
  UNDOABLE_ACTIONS,
  REVERT_ACTION_MAP,
  SELF_UNDO_WINDOW_MS,
  ASSISTED_UNDO_WINDOW_MS,

  // Registra una acción. No lanza error hacia arriba si falla — un
  // problema en el registro de auditoría nunca debe tumbar la
  // acción real que el admin ya completó.
  // beforeState: objeto plano con el estado anterior (o null si la
  // acción fue una creación). entityId: id numérico de la fila
  // afectada en su tabla real (books/categories/admins).
  //
  // Nuevos campos (todos opcionales, los llamados existentes siguen igual):
  //  - actorType: 'admin' (por defecto), 'student' o 'anonymous'.
  //  - studentId: id del estudiante cuando actorType = 'student'.
  //  - ip / userAgent: si no se pasan, se toman de la petición en curso
  //    (utils/requestContext.js), así TODA acción queda con su IP.
  async log({ adminId, adminUsername, actionType, entityId, entityLabel, details, beforeState, isRevert, actorType, studentId, ip, userAgent }) {
    try {
      const meta = ACTION_TYPES[actionType];
      const entityType = meta ? meta.entity_type : 'other';
      const undoable = UNDOABLE_ACTIONS.has(actionType) && entityId != null;
      const ctx = requestContext.current();
      const [result] = await pool.query(
        `INSERT INTO activity_log
          (admin_id, actor_type, student_id, admin_username, action_type, entity_type, entity_id, entity_label, details, ip_address, user_agent, before_state, is_undoable, is_revert)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          adminId || null,
          actorType || 'admin',
          studentId || null,
          String(adminUsername || '(desconocido)').slice(0, 100),
          actionType,
          entityType,
          entityId != null ? entityId : null,
          entityLabel ? String(entityLabel).slice(0, 255) : null,
          details ? String(details).slice(0, 500) : null,
          (ip !== undefined ? ip : ctx.ip) || null,
          (userAgent !== undefined ? userAgent : ctx.userAgent) || null,
          beforeState !== undefined && beforeState !== null ? JSON.stringify(beforeState) : null,
          undoable ? 1 : 0,
          isRevert ? 1 : 0,
        ]
      );
      return result.insertId;
    } catch (err) {
      console.error('No se pudo registrar actividad:', err.message);
      return null;
    }
  },

  async findById(id) {
    const [rows] = await pool.query('SELECT * FROM activity_log WHERE id = ?', [id]);
    return rows[0];
  },

  async markUndone(id, undoneByUsername) {
    await pool.query(
      'UPDATE activity_log SET undone_at = NOW(), undone_by = ? WHERE id = ?',
      [undoneByUsername, id]
    );
  },

  // ¿Es esta la entrada MÁS RECIENTE registrada para esta entidad?
  // Si algo pasó después (incluso otra reversión), deshacer queda
  // bloqueado para evitar pisar cambios posteriores.
  async isLatestForEntity(entityType, entityId, logId) {
    const [rows] = await pool.query(
      `SELECT id FROM activity_log
       WHERE entity_type = ? AND entity_id = ?
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [entityType, entityId]
    );
    return rows.length > 0 && rows[0].id === Number(logId);
  },

  // Determina si `actorAdmin` puede deshacer `entry` en este momento.
  // Devuelve { ok, reason, mode }.
  evaluateUndo(entry, actorAdmin) {
    if (!entry.is_undoable) return { ok: false, reason: 'Esta acción no se puede deshacer.' };
    if (entry.undone_at) return { ok: false, reason: 'Esta acción ya fue deshecha.' };

    const ageMs = Date.now() - new Date(entry.created_at).getTime();
    const isSelf = actorAdmin.username === entry.admin_username;
    const isAdminEntity = entry.entity_type === 'admin';
    const hasManagerPerm = !!actorAdmin.can_manage_admins;

    if (isSelf && ageMs <= SELF_UNDO_WINDOW_MS) {
      return { ok: true, mode: 'self' };
    }
    if (isAdminEntity && !hasManagerPerm) {
      return { ok: false, reason: 'Solo un administrador con permiso de gestión puede deshacer esto.' };
    }
    if (ageMs <= ASSISTED_UNDO_WINDOW_MS) {
      return { ok: true, mode: 'assisted' };
    }
    return { ok: false, reason: 'Pasó demasiado tiempo para deshacer esta acción.' };
  },

  // Retención de datos personales: los eventos de sesión (login, logout,
  // fallos) se borran pasados `days` días, y la IP y el navegador de TODO
  // el historial se anonimizan (se dejan en NULL) — el registro de qué se
  // hizo y quién lo hizo se conserva. Mínimo 30 días.
  async purgeOldEvents(days = 180) {
    const keepDays = Math.max(30, Number(days) || 180);
    const [deleted] = await pool.query(
      "DELETE FROM activity_log WHERE entity_type = 'session' AND created_at < DATE_SUB(NOW(), INTERVAL ? DAY)",
      [keepDays]
    );
    const [anonymized] = await pool.query(
      `UPDATE activity_log SET ip_address = NULL, user_agent = NULL
       WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY)
         AND (ip_address IS NOT NULL OR user_agent IS NOT NULL)`,
      [keepDays]
    );
    return { deleted: deleted.affectedRows, anonymized: anonymized.affectedRows, keepDays };
  },

  async distinctAdmins() {
    const [rows] = await pool.query(
      "SELECT DISTINCT admin_username FROM activity_log WHERE actor_type = 'admin' ORDER BY admin_username ASC"
    );
    return rows.map((r) => r.admin_username);
  },

  _dateRangeClause(params, values) {
    const { timeRange, dateFrom, dateTo, specificDate } = params;

    if (timeRange === 'today') return 'DATE(created_at) = CURDATE()';
    if (timeRange === 'week') return 'created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)';
    if (timeRange === 'month') return 'created_at >= DATE_SUB(NOW(), INTERVAL 1 MONTH)';
    if (timeRange === 'specific' && specificDate) {
      values.push(specificDate);
      return 'DATE(created_at) = ?';
    }
    if (timeRange === 'custom' && (dateFrom || dateTo)) {
      const clauses = [];
      if (dateFrom) { values.push(`${dateFrom} 00:00:00`); clauses.push('created_at >= ?'); }
      if (dateTo) { values.push(`${dateTo} 23:59:59`); clauses.push('created_at <= ?'); }
      return clauses.join(' AND ');
    }
    return null;
  },

  async search({
    timeRange, dateFrom, dateTo, specificDate,
    actionType, adminUsername, entityType, actorType, ip,
    sort = 'created_at', order = 'desc',
    page = 1, perPage = 20,
  } = {}) {
    const where = [];
    const values = [];

    const dateClause = ActivityLog._dateRangeClause({ timeRange, dateFrom, dateTo, specificDate }, values);
    if (dateClause) where.push(dateClause);

    if (actionType) { where.push('action_type = ?'); values.push(actionType); }
    if (adminUsername) { where.push('admin_username = ?'); values.push(adminUsername); }
    if (entityType) { where.push('entity_type = ?'); values.push(entityType); }
    if (actorType && ACTOR_LABELS[actorType]) { where.push('actor_type = ?'); values.push(actorType); }
    if (ip) { where.push('ip_address = ?'); values.push(ip); }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const sortCol = sort === 'admin_username' ? 'admin_username' : 'created_at';
    const sortOrder = order === 'asc' ? 'ASC' : 'DESC';

    const [[{ total }]] = await pool.query(`SELECT COUNT(*) as total FROM activity_log ${whereSql}`, values);

    const totalPages = Math.max(1, Math.ceil(total / perPage));
    const currentPage = Math.min(Math.max(1, page), totalPages);
    const offset = (currentPage - 1) * perPage;

    const [rows] = await pool.query(
      `SELECT * FROM activity_log ${whereSql} ORDER BY ${sortCol} ${sortOrder}, id ${sortOrder} LIMIT ? OFFSET ?`,
      [...values, perPage, offset]
    );

    const entries = rows.map((r) => ({
      ...r,
      action_label: (ACTION_TYPES[r.action_type] || {}).label || r.action_type,
      entity_type_label: ENTITY_LABELS[r.entity_type] || r.entity_type,
      actor_type_label: ACTOR_LABELS[r.actor_type] || r.actor_type,
    }));

    return { entries, total, totalPages, currentPage, perPage };
  },
};

module.exports = ActivityLog;
