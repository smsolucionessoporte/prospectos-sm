'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {repararControlDesdeChatwoot}=require('./control-reconcile');

test('respuesta humana confirmada limpia el pendiente únicamente si ocurrió después de su inicio',async()=>{
 const calls=[];
 const pool={query:async(sql,args)=>{calls.push({sql,args});return {rowCount:1}}};
 const reply=new Date('2026-12-03T14:21:53.000Z');
 await repararControlDesdeChatwoot(pool,3496,13,reply);
 assert.equal(calls.length,2);
 assert.match(calls[0].sql,/fecha_inicio_espera_vendedor <= \$2/);
 assert.doesNotMatch(calls[0].sql,/fecha_primera_respuesta_vendedor IS NULL/);
 assert.deepEqual(calls[0].args,[3496,reply]);
 assert.match(calls[1].sql,/cv.vendedor_id IS DISTINCT FROM u.id/);
 assert.deepEqual(calls[1].args,[3496,13]);
});
test('sin respuesta humana no se limpia la espera; solo se corrige responsable vigente',async()=>{
 const calls=[];
 await repararControlDesdeChatwoot({query:async(sql,args)=>{calls.push({sql,args});return {rowCount:1}}},3496,8,null);
 assert.equal(calls.length,1);
 assert.match(calls[0].sql,/UPDATE control_ventas cv/);
});
test('no cambia historial por responsables ajenos a Ventas o ID inválido',async()=>{
 const calls=[];
 const pool={query:async(sql,args)=>{calls.push({sql,args});return {rowCount:1}}};
 await repararControlDesdeChatwoot(pool,0,13,null);
 await repararControlDesdeChatwoot(pool,3496,11,null);
 assert.equal(calls.length,0);
});
