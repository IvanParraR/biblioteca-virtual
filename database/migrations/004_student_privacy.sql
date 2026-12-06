-- ============================================================
-- Privacidad de estudiantes:
--  - privacy_accepted_at / privacy_version: cuándo y qué versión del aviso
--    de privacidad aceptó la persona al crear su cuenta.
--  - deleted_at: marca las cuentas que el propio estudiante eliminó. Se
--    anonimizan (sin datos personales) en vez de borrarse, porque sus
--    préstamos pasados deben conservarse en el historial de la biblioteca.
-- ============================================================

ALTER TABLE students ADD COLUMN privacy_accepted_at DATETIME NULL;

ALTER TABLE students ADD COLUMN privacy_version VARCHAR(20) NULL;

ALTER TABLE students ADD COLUMN deleted_at DATETIME NULL;
