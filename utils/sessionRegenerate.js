// ============================================================
// Regenerar la sesión al iniciar sesión (contra la "fijación de sesión").
//
// Sin esto, el identificador de sesión que tenía la persona ANTES de entrar
// es el mismo que queda ya autenticado. Si alguien logró plantarle ese
// identificador (por ejemplo, en un computador compartido del colegio),
// al iniciar sesión la víctima le estaría abriendo la sesión al atacante.
// Con regenerate() se descarta la sesión anterior y se crea una con un
// identificador nuevo e imprevisible.
// ============================================================
function regenerateSession(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });
}

module.exports = { regenerateSession };
