// Mini-motor EJS para las pruebas: soporta <% %>, <%= %> (escapa), <%- %>,
// <%# %> (comentario) e include('ruta', datos) relativo al archivo. Así se
// puede renderizar de verdad un parcial sin instalar EJS.
const fs = require('fs');
const path = require('path');

const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function compile(tpl) {
  let code = 'let __o = "";\n';
  const re = /<%([=#-]?)([\s\S]*?)%>/g;
  let last = 0;
  let m;
  while ((m = re.exec(tpl))) {
    code += `__o += ${JSON.stringify(tpl.slice(last, m.index))};\n`;
    if (m[1] === '=') code += `__o += __esc(${m[2]});\n`;
    else if (m[1] === '-') code += `__o += (${m[2]});\n`;
    else if (m[1] === '#') { /* comentario */ } else code += `${m[2]}\n`;
    last = re.lastIndex;
  }
  code += `__o += ${JSON.stringify(tpl.slice(last))};\nreturn __o;`;
  return new Function('__esc', 'ctx', `with (ctx) { ${code} }`); // lanza si hay un error de sintaxis
}

// opts.stubIncludes: los include("...") devuelven '' (para probar una página
// completa sin renderizar su menú, su pie de página, etc.).
function renderFile(file, ctx = {}, opts = {}) {
  const full = file.endsWith('.ejs') ? file : `${file}.ejs`;
  const fn = compile(fs.readFileSync(full, 'utf8'));
  const include = opts.stubIncludes
    ? () => ''
    : (rel, data = {}) => renderFile(path.resolve(path.dirname(full), rel), { ...ctx, ...data }, opts);
  return fn(esc, { ...ctx, include });
}

function renderString(tpl, ctx = {}) {
  return compile(tpl)(esc, ctx);
}

module.exports = { renderFile, renderString, compile, esc };
