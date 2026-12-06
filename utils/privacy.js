// ============================================================
// Aviso de privacidad: versión vigente y lectura del consentimiento.
// Si cambia el texto de views/student/privacy.ejs, se sube PRIVACY_VERSION:
// así queda registrado con qué versión se registró cada persona.
// ============================================================
const PRIVACY_VERSION = '2026-11';

// La casilla de un formulario llega como "on" (o "1"/"true" si se envía a
// mano); desmarcada, no llega.
function consentGiven(body) {
  const v = body && body.accept_privacy;
  return v === 'on' || v === '1' || v === 'true' || v === true;
}

module.exports = { PRIVACY_VERSION, consentGiven };
