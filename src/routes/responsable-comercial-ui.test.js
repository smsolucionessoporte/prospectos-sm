'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const rutas = fs.readFileSync(path.join(__dirname,'prospectos.js'),'utf8');
const panel = fs.readFileSync(path.join(__dirname,'panel.js'),'utf8');

test('la edición ofrece reasignación explícita y separada del guardado de datos', () => {
  assert.match(rutas, /<select name="responsable_id" form="reasignar-comercial-\$\{Number\(p\.id\)\}"/);
  assert.match(rutas, /<button type="submit" form="reasignar-comercial-\$\{Number\(p\.id\)\}"/);
  assert.match(rutas, /method="POST" action="\/prospectos\/\$\{Number\(p\.id\)\}\/responsable"/);
  assert.match(rutas, /Los demás cambios de esta pantalla no se guardarán/);
});

test('la acción se limita a Rafael o Santiago y utiliza reasignación notificada del bot', () => {
  assert.match(rutas, /const responsablesVentas = responsablesAdmin\.filter\(r => \[8, 13\]\.includes\(Number\(r\.id\)\)\)/);
  assert.match(rutas, /if \(!\[8, 13\]\.includes\(responsableId\)\)/);
  assert.match(rutas, /return reasignarConversacionVentas\(req, res\)/);
  assert.match(rutas, /\/api\/internal\/sales\/manual-reassign/);
});

test('ficha, edición y listado muestran el vendedor vigente sin sobrescribir creado_por', () => {
  assert.equal((rutas.match(/LEFT JOIN control_ventas cv ON cv\.chatwoot_conversation_id = p\.chatwoot_conversation_id/g) || []).length, 2);
  assert.match(rutas, /p\.vendedor_actual_nombre\) \|\|\s*p\.demo_resp_nombre/);
  assert.match(panel, /COALESCE\(cv\.vendedor_id, p\.demo_responsable, p\.creado_por\)/);
  assert.match(panel, /ucv\.nombre as vendedor_actual_nombre/);
});
