// ============================================================
// Modelo Student — directorio de estudiantes Y sus cuentas de
// acceso (auto-registro, login, ficha, preferencias).
//
// Una fila de `students` puede existir SIN cuenta (el bibliotecario
// la creó al registrar un préstamo en persona — email/password_hash
// en NULL) o CON cuenta (email + password_hash + confirmación).
// Registrarse con un código que ya existe "reclama" esa fila en vez
// de crear una persona duplicada — así el historial de préstamos
// hecho antes de tener cuenta no se pierde (ver claimOrRegister()).
//
// Login: con correo + contraseña (no usuario aparte, a diferencia
// de Admin — el correo ya es su identificador único).
// ============================================================
const bcrypt = require('bcryptjs');
const { pool } = require('../config/db');
const { escapeLike } = require('../utils/loanableSearch');
const EmailConfirmation = require('./EmailConfirmation');
const { generateSecurePassword } = require('../utils/passwordPolicy');
// La generación de contraseñas temporales vive en utils/passwordPolicy.js
// (garantiza mayúscula+número+especial) — ver generateSecurePassword.

// Columnas seguras para mostrar en pantalla (nunca incluye
// password_hash ni confirmation_token).
const PUBLIC_FIELDS = `id, full_name, student_code, email, grade, phone, photo_url, status,
  ${EmailConfirmation.PENDING_CONFIRMATION_SQL} AS pending_confirmation,
  notify_due_reminder, created_at`;

const Student = {
  async findById(id) {
    const [rows] = await pool.query('SELECT * FROM students WHERE id = ?', [id]);
    return rows[0];
  },

  // Versión seguro-para-mostrar de findById — la ficha del admin y
  // la propia cuenta del estudiante deberían usar esta, no la de
  // arriba.
  async findPublicById(id) {
    const [rows] = await pool.query(`SELECT ${PUBLIC_FIELDS} FROM students WHERE id = ?`, [id]);
    return rows[0];
  },

  async findByCode(code) {
    const [rows] = await pool.query('SELECT * FROM students WHERE student_code = ?', [code]);
    return rows[0];
  },

  async findByEmail(email) {
    const [rows] = await pool.query('SELECT * FROM students WHERE email = ?', [email]);
    return rows[0];
  },

  // Lista completa para el <select> del formulario de nuevo
  // préstamo (lado admin). Nunca incluye password_hash.
  async all() {
    const [rows] = await pool.query(`SELECT ${PUBLIC_FIELDS} FROM students WHERE deleted_at IS NULL ORDER BY full_name ASC`);
    return rows;
  },

  async search(q, limit = 20) {
    const like = `%${q}%`;
    const codeStartsWith = `${q}%`;
    // Prioriza los estudiantes cuyo código EMPIEZA con lo escrito
    // (lo más probable cuando alguien está tecleando un código),
    // y deja el resto de coincidencias (nombre, o código en
    // cualquier posición) después, ordenadas por nombre.
    const [rows] = await pool.query(
      `SELECT ${PUBLIC_FIELDS}, (student_code LIKE ?) AS code_starts_match
       FROM students
       WHERE deleted_at IS NULL AND (full_name LIKE ? OR student_code LIKE ?)
       ORDER BY code_starts_match DESC, full_name ASC
       LIMIT ?`,
      [codeStartsWith, like, like, limit]
    );
    return rows;
  },

  // Creación "en el aire" desde el lado del bibliotecario (formulario
  // de nuevo préstamo) — sin correo ni contraseña, solo directorio.
  async create({ fullName, studentCode, grade }) {
    const [result] = await pool.query(
      'INSERT INTO students (full_name, student_code, grade) VALUES (?, ?, ?)',
      [fullName, studentCode || null, grade || null]
    );
    return this.findById(result.insertId);
  },

  // --- Auto-registro de cuenta ---
  //
  // Si `studentCode` coincide con una fila existente SIN cuenta
  // (email IS NULL), la "reclama": le agrega correo/contraseña sin
  // tocar su historial de préstamos previo. Si coincide con una que
  // YA tiene cuenta, se rechaza (debe iniciar sesión o recuperar su
  // contraseña, no registrarse de nuevo). Si no hay código o no
  // coincide con nadie, crea una fila nueva.
  async claimOrRegister({ fullName, studentCode, grade, email, password, privacyVersion }) {
    const password_hash = await bcrypt.hash(password, 10);
    const confirmationToken = EmailConfirmation.generateToken();

    let existing = null;
    if (studentCode) {
      existing = await Student.findByCode(studentCode);
    }

    if (existing && existing.email) {
      const err = new Error('Ya existe una cuenta con ese código de estudiante. Inicia sesión o recupera tu contraseña en su lugar.');
      err.code = 'ALREADY_CLAIMED';
      throw err;
    }

    if (existing) {
      // Reclama la fila existente — conserva su nombre/grado si el
      // formulario los dejó vacíos, pero permite actualizarlos si
      // los volvió a escribir.
      await pool.query(
        `UPDATE students SET
           full_name = ?, grade = COALESCE(?, grade), email = ?, password_hash = ?,
           confirmation_token = ?, confirmation_expires_at = DATE_ADD(NOW(), INTERVAL ? HOUR),
           email_confirmed_at = NULL, privacy_accepted_at = NOW(), privacy_version = ?
         WHERE id = ?`,
        [fullName || existing.full_name, grade || null, email, password_hash, confirmationToken, EmailConfirmation.TOKEN_TTL_HOURS, privacyVersion || null, existing.id]
      );
      return { id: existing.id, confirmationToken, claimed: true };
    }

    const [result] = await pool.query(
      `INSERT INTO students
        (full_name, student_code, grade, email, password_hash, confirmation_token, confirmation_expires_at, privacy_accepted_at, privacy_version)
       VALUES (?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? HOUR), NOW(), ?)`,
      [fullName, studentCode || null, grade || null, email, password_hash, confirmationToken, EmailConfirmation.TOKEN_TTL_HOURS, privacyVersion || null]
    );
    return { id: result.insertId, confirmationToken, claimed: false };
  },

  async confirmEmail(token) {
    return EmailConfirmation.confirmByToken('students', token);
  },

  async deleteExpiredPending() {
    return EmailConfirmation.deleteExpiredPending('students');
  },

  // Eliminación de la cuenta por el propio estudiante.
  //  - Si tiene préstamos SIN devolver, no se puede (ACTIVE_LOANS).
  //  - Se borran sus referencias guardadas, su lista de espera y sus bloqueos
  //    de login, y se limpian su nombre y correo del historial de actividad.
  //  - Si nunca tuvo préstamos, la fila se borra. Si los tuvo, se ANONIMIZA
  //    (nombre "Cuenta eliminada", sin correo, código, teléfono ni
  //    contraseña): las llaves foráneas impiden borrarla y los préstamos
  //    pasados deben quedar en el historial de la biblioteca.
  // Todo en una transacción: o se hace completo, o no se hace nada.
  async deleteAccount(id) {
    const conn = await pool.getConnection();
    const ignoreMissingTable = async (promise) => {
      try { await promise; } catch (err) { if (!(err && err.errno === 1146)) throw err; }
    };
    try {
      await conn.beginTransaction();
      const [[student]] = await conn.query('SELECT id, full_name, email FROM students WHERE id = ? FOR UPDATE', [id]);
      if (!student) {
        const err = new Error('La cuenta no existe.');
        err.code = 'NOT_FOUND';
        throw err;
      }
      const [[{ active }]] = await conn.query('SELECT COUNT(*) AS active FROM loans WHERE student_id = ? AND returned_at IS NULL', [id]);
      if (active > 0) {
        const err = new Error('Tiene préstamos sin devolver.');
        err.code = 'ACTIVE_LOANS';
        err.count = active;
        throw err;
      }

      await ignoreMissingTable(conn.query('DELETE FROM saved_references WHERE student_id = ?', [id]));
      await ignoreMissingTable(conn.query('DELETE FROM loan_waitlist WHERE student_id = ?', [id]));
      if (student.email) {
        await ignoreMissingTable(conn.query(
          'DELETE FROM login_lockouts WHERE identifier = ? OR identifier LIKE ?',
          [`studentlogin:${student.email}`, `studentlogin:${escapeLike(student.email)}|%`]
        ));
      }

      // Historial de actividad: se conservan los eventos (qué pasó y cuándo),
      // pero sin nombre, correo, IP ni navegador de la persona.
      await conn.query(
        `UPDATE activity_log
            SET admin_username = '(cuenta eliminada)', entity_label = NULL, details = NULL,
                ip_address = NULL, user_agent = NULL
          WHERE actor_type = 'student' AND student_id = ?`,
        [id]
      );
      await conn.query("UPDATE activity_log SET entity_label = NULL WHERE entity_type = 'student' AND entity_id = ?", [id]);
      // Los registros de préstamos llevan el nombre en el texto: "libro" → nombre.
      if (student.full_name && student.full_name.trim().length >= 3) {
        await conn.query(
          `UPDATE activity_log SET entity_label = REPLACE(entity_label, ?, '(cuenta eliminada)')
            WHERE entity_type = 'loan' AND entity_label LIKE ?`,
          [student.full_name, `%${escapeLike(student.full_name)}%`]
        );
      }

      const [[{ loans }]] = await conn.query('SELECT COUNT(*) AS loans FROM loans WHERE student_id = ?', [id]);
      let mode;
      if (loans === 0) {
        await conn.query('DELETE FROM students WHERE id = ?', [id]);
        mode = 'deleted';
      } else {
        await conn.query(
          `UPDATE students SET
             full_name = 'Cuenta eliminada', student_code = NULL, grade = NULL, email = NULL,
             password_hash = NULL, must_change_password = 0, phone = NULL, photo_url = NULL,
             status = 'inactive', notify_due_reminder = 0, email_confirmed_at = NULL,
             confirmation_token = NULL, confirmation_expires_at = NULL, deleted_at = NOW()
           WHERE id = ?`,
          [id]
        );
        mode = 'anonymized';
      }
      await conn.commit();
      return { mode };
    } catch (err) {
      try { await conn.rollback(); } catch (rollbackErr) { /* la conexión ya estaba cerrada */ }
      throw err;
    } finally {
      conn.release();
    }
  },

  async verifyPassword(student, plainPassword) {
    if (!student.password_hash) return false;
    return bcrypt.compare(plainPassword, student.password_hash);
  },

  async setPassword(id, newPassword) {
    const password_hash = await bcrypt.hash(newPassword, 10);
    await pool.query(
      'UPDATE students SET password_hash = ?, must_change_password = 0 WHERE id = ?',
      [password_hash, id]
    );
  },

  async assignTemporaryPassword(id) {
    const tempPassword = generateSecurePassword();
    const password_hash = await bcrypt.hash(tempPassword, 10);
    await pool.query(
      'UPDATE students SET password_hash = ?, must_change_password = 1 WHERE id = ?',
      [password_hash, id]
    );
    return tempPassword;
  },

  async updateProfile(id, { full_name, grade, phone, photo_url }) {
    await pool.query(
      'UPDATE students SET full_name = ?, grade = ?, phone = ?, photo_url = ? WHERE id = ?',
      [full_name, grade || null, phone || null, photo_url || null, id]
    );
  },

  async setNotifyDueReminder(id, enabled) {
    await pool.query('UPDATE students SET notify_due_reminder = ? WHERE id = ?', [enabled ? 1 : 0, id]);
  },

  // Activa/desactiva la cuenta (no borra la fila — así se conserva
  // el historial de préstamos). Una cuenta inactiva no puede
  // iniciar sesión ni prestar.
  async setStatus(id, status) {
    await pool.query('UPDATE students SET status = ? WHERE id = ?', [status === 'inactive' ? 'inactive' : 'active', id]);
  },

  // Estadísticas para la ficha (resumen que ve el admin, y "mi
  // cuenta" del propio estudiante).
  async stats(id) {
    const [[row]] = await pool.query(
      `SELECT
         COUNT(*) AS total_loans,
         SUM(CASE WHEN loaned_at >= DATE_SUB(NOW(), INTERVAL 30 DAY) THEN 1 ELSE 0 END) AS loans_last_month,
         SUM(CASE WHEN returned_at IS NULL AND due_date < CURDATE() THEN 1 ELSE 0 END) AS currently_overdue,
         SUM(CASE WHEN returned_at IS NOT NULL AND returned_at > due_date THEN 1 ELSE 0 END) AS times_overdue_historically,
         SUM(CASE WHEN returned_at IS NULL THEN 1 ELSE 0 END) AS active_loans
       FROM loans WHERE student_id = ?`,
      [id]
    );
    return {
      total_loans: Number(row.total_loans) || 0,
      loans_last_month: Number(row.loans_last_month) || 0,
      currently_overdue: Number(row.currently_overdue) || 0,
      times_overdue_historically: Number(row.times_overdue_historically) || 0,
      active_loans: Number(row.active_loans) || 0,
    };
  },
};

module.exports = Student;

