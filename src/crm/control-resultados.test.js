'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {calcularResultados,renderEmbudo,renderResultadosGestiones,renderExploracion,consultaResultados}=require('./control-resultados');
const {analizarMensajes}=require('./control-mensajes');
const base={origen:'meta',respondio_cliente:true,derivado:false,clasificacion:null};
const now=Date.parse('2026-12-18T18:00:00Z');
const at=hours=>new Date(now-hours*3600000);
test('embudo, no respuesta y exclusión de consultas erróneas',()=>{
 const r=calcularResultados([
 {...base,chatwoot_conversation_id:1,respondio_cliente:false},
 {...base,chatwoot_conversation_id:2,clasificacion:'consulta_erronea',derivado:true},
 {...base,chatwoot_conversation_id:3},
 {...base,chatwoot_conversation_id:4,derivado:true,respondio_cliente:false},
 {...base,chatwoot_conversation_id:5,derivado:true,fecha_primera_respuesta_vendedor:at(40),ultima_entrada:at(42),ultima_salida_humana:at(40),ultima_revision:at(1)},
 {...base,chatwoot_conversation_id:6,derivado:true,fecha_primera_respuesta_vendedor:at(10),ultima_entrada:at(9),ultima_salida_humana:at(10),ultima_revision:at(1)},
 {...base,chatwoot_conversation_id:7,demo_coordinada:true,demo_realizada:true,confirmado:true},
 {...base,chatwoot_conversation_id:8,confirmado:true},
 {...base,chatwoot_conversation_id:9,demo_coordinada:true},
 ],now);
 const l=r.listas;
 assert.equal(r.stats.entraron,9);
 assert.equal(l.errores.length,1);assert.equal(l.silencioInicial.length,1);assert.equal(l.respuesta.length,7);
 assert.equal(l.derivados.length,6);assert.equal(l.derivadasSinRespuestaRegistrada.length,1);assert.equal(l.noAvanzaron.length,1);
 assert.equal(l.sinAtender.length,1);assert.equal(l.silencioComercial.length,1);assert.equal(l.seguimientoIncierto.length,1);
 assert.equal(l.coordinadas.length,2);assert.equal(l.realizadas.length,1);assert.equal(l.confirmadas.length,2);assert.equal(l.confirmadasDemo.length,1);
 assert.equal(l.confirmadasSinDemo.length,1);
 assert.match(renderEmbudo(r),/Respondieron, sin derivación/);
 assert.match(renderEmbudo(r),/55|66,7%/);
 assert.match(renderExploracion(r,[{motivo:'<script>',total:1}]),/&lt;script&gt;/);
});
test('sin respuestas históricas no equivale a silencio tras vendedor',()=>{
 const r=calcularResultados([{...base,derivado:true,fecha_primera_respuesta_vendedor:at(100),ultima_entrada:at(120),ultima_salida_humana:at(100),ultima_revision:at(40)}],now);
 assert.equal(r.listas.silencioComercial.length,0);assert.equal(r.listas.seguimientoIncierto.length,1);
 assert.match(renderEmbudo(calcularResultados([])),/0,0%/);
 assert.match(consultaResultados('cv.fecha_ingreso >= $1::date'),/cliente_activo/);
});
test('revisión de mensajes distingue preguntas de precio de objeciones y detecta repetición',()=>{
 const m=(id,type,content,sender)=>({id,message_type:type,content,created_at:100+id,sender});
 const msgs=[m(1,0,'Hola, cuánto cuesta?',{type:'contact'}),m(2,1,'¿De qué rubro es tu negocio?',{type:'agent_bot'}),m(3,0,'Dietética',{type:'contact'}),m(4,1,'¿De qué rubro?',{type:'agent_bot'}),m(5,0,'Es muy caro',{type:'contact'})];
 assert.deepEqual(analizarMensajes(msgs,now).sort(),['precio','rubro_repetido']);
 assert.ok(!analizarMensajes(msgs.slice(0,2),now).includes('precio'));
 assert.ok(analizarMensajes(msgs.slice(0,2),now).includes('bienvenida'));
});

test('las métricas del embudo y las recomendaciones están visibles sin abrir un detalle',()=>{
 const r=calcularResultados([{...base,chatwoot_conversation_id:1,clasificacion:'consulta_erronea'}]);
 const funnel=renderEmbudo(r), exploration=renderExploracion(r);
 assert.doesNotMatch(funnel,/<details class="funnel-stage-details"/);
 assert.match(funnel,/Consultas erróneas<\/strong><span><b>1<\/b> <small>\(100,0%\)/);
 assert.doesNotMatch(exploration,/<details class="funnel-stage-details"/);
 assert.match(exploration,/Ajustar segmentación/);
 assert.match(funnel,/<details class="funnel-detail"/); // IDs siguen desplegables
});
test('Resumen contiene la exploración; Gestiones comerciales conserva seguimiento',()=>{
 const panel=require('node:fs').readFileSync(require('node:path').join(__dirname,'../routes/panel.js'),'utf8');
 assert.match(panel,/aria-controls="result-analisis">Gestiones comerciales/);
 assert.ok(panel.indexOf('id="result-resumen"')<panel.indexOf('aria-labelledby="exploracion-titulo"'));
 assert.ok(panel.indexOf('aria-labelledby="exploracion-titulo"')<panel.indexOf('id="result-analisis" class="result-panel" hidden'));
 assert.ok(panel.indexOf('id="result-analisis" class="result-panel" hidden')<panel.indexOf('aria-labelledby="gestion-titulo"'));
});

test('las categorías de ingresos no se duplican y las gestiones usan base derivados',()=>{
 const r=calcularResultados([
  {...base,chatwoot_conversation_id:1803,asignado_manual:true,derivado:true,respondio_cliente:false,demo_coordinada:true},
  {...base,chatwoot_conversation_id:3743,derivado:true,demo_coordinada:true,demo_realizada:true,estado_prospecto:'perdido'},
  {...base,chatwoot_conversation_id:3,clasificacion:'consulta_erronea',derivado:true},
  {...base,chatwoot_conversation_id:4,respondio_cliente:true},
  {...base,chatwoot_conversation_id:5,derivado:true,confirmado:true},
 ]);
 const l=r.listas;
 assert.equal(l.errores.length+l.silencioInicial.length+l.noAvanzaron.length+l.derivados.length,l.ingresos.length);
 assert.equal(l.derivados.length,2);assert.equal(l.coordinadas.length,1);assert.equal(l.perdidas.length,1);
 const ingreso=renderEmbudo(r),gestion=renderResultadosGestiones(r);
 assert.doesNotMatch(ingreso,/Demos realizadas|Confirmados|Perdidos/);
 assert.match(gestion,/Demos realizadas<\/strong><span><b>1<\/b> <small>\(50,0%\)/);
 assert.match(gestion,/Perdidos/);
 assert.match(consultaResultados('TRUE'),/cv.asignado_manual/);
});
