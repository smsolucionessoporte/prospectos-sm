'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {marcarAsignadoManual}=require('./asignado-manual');
test('exclusión manual cancela automatizaciones sin borrar responsable ni historial',async()=>{
 const calls=[];await marcarAsignadoManual({query:async(sql,args)=>{calls.push({sql,args});return {rowCount:1};}},1803);
 assert.equal(calls.length,4);
 assert.match(calls[0].sql,/asignado_manual=TRUE, derivado=FALSE/);
 assert.match(calls[0].sql,/fecha_inicio_espera_vendedor=NULL/);
 assert.doesNotMatch(calls[0].sql,/vendedor_id\s*=|fecha_derivacion\s*=/);
 assert.match(calls[2].sql,/estado='cancelada'/);
 assert.match(calls[3].sql,/estado='omitido'/);
 assert.ok(calls.every(x=>x.args[0]===1803&&!/DELETE\s+FROM/i.test(x.sql)));
});
