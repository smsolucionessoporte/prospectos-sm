'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const route = fs.readFileSync(path.resolve(__dirname, '../routes/prospectos.js'),'utf8');
const panel = fs.readFileSync(path.resolve(__dirname, '../routes/panel.js'),'utf8');

test('reasignación desde SM Comercial usa el endpoint de avisos del Bot de Ventas',()=>{
  assert.match(route,/\/api\/internal\/sales\/manual-reassign/);
  assert.match(route,/data\.groupNotified \? "Aviso enviado al grupo de Ventas"/);
  assert.match(route,/data\.individualNotified \? "Aviso individual enviado al nuevo vendedor"/);
});
test('SM Comercial conserva la espera de recontacto sin borrar la primera respuesta histórica',()=>{
  assert.match(route,/esperando_respuesta = false/);
  assert.match(route,/AND NOT \$5::boolean THEN NULL ELSE NOW\(\) END/);
  assert.match(panel,/cv\.fecha_inicio_espera_vendedor > cv\.fecha_primera_respuesta_vendedor/);
});

test('reasignación y consulta de etapa reconocen conversaciones vinculadas a la misma ficha',()=>{
  const reassign=route.slice(route.indexOf('router.post("/api/prospectos/reasignar"'),route.indexOf('router.get("/api/prospectos/etapa-chatwoot'));
  const stage=route.slice(route.indexOf('router.get("/api/prospectos/etapa-chatwoot'),route.indexOf('// ─── CONTROL COMERCIAL DESDE CHATWOOT'));
  for(const fragment of [reassign,stage])assert.match(fragment,/FROM prospectos_chatwoot_conversaciones v\s+WHERE v.chatwoot_conversation_id=\$1 AND v.prospecto_id=p.id/);
  assert.match(reassign,/chatwoot_conversation_id = \$3/);
  assert.match(reassign,/derivado = NOT asignado_manual,\s*fecha_derivacion = CASE WHEN asignado_manual THEN fecha_derivacion ELSE COALESCE\(fecha_derivacion,NOW\(\)\) END/);
});
