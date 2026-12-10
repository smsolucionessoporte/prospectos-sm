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
