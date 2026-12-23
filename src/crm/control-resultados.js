'use strict';

const ORIGENES = [['meta','Meta'],['estados','Anuncio en estados'],['google_web','Google / Web'],['otro','Sin identificar']];
const HORA = 3600000;
const pct = (n,d) => d ? 100*n/d : 0;
const tasa = (n,d) => pct(n,d).toLocaleString('es-AR',{minimumFractionDigits:1,maximumFractionDigits:1})+'%';
const fecha = v => v ? new Date(v).getTime() : NaN;
const origen = v => v === 'meta' || v === 'estados' ? v : ['google','web'].includes(v) ? 'google_web' : 'otro';
const esc = s => String(s ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// Se recuperan también las ventas confirmadas archivadas al aplicar cliente-activo;
// los clientes preexistentes sin confirmación comercial siguen excluidos.
function consultaResultados(filtro) {
  return `
    WITH control AS (
      SELECT cv.* FROM crm_control_ventas_comercial cv WHERE ${filtro}
      UNION ALL
      SELECT cv.* FROM control_ventas cv
      WHERE ${filtro} AND cv.clasificacion IS DISTINCT FROM 'consulta_erronea'
        AND EXISTS (SELECT 1 FROM crm_chatwoot_exclusiones x
          WHERE x.chatwoot_conversation_id=cv.chatwoot_conversation_id AND x.motivo='cliente_activo')
        AND EXISTS (SELECT 1 FROM prospectos p
          WHERE p.chatwoot_conversation_id=cv.chatwoot_conversation_id
            AND p.estado='confirmado' AND p.fecha_confirmacion>=cv.fecha_ingreso)
        AND NOT EXISTS (SELECT 1 FROM crm_control_ventas_comercial c WHERE c.id=cv.id)
    ), fichas AS (
      SELECT p.* FROM crm_prospectos_comerciales p
      UNION ALL
      SELECT p.* FROM prospectos p
      WHERE p.estado='confirmado'
        AND EXISTS(SELECT 1 FROM crm_chatwoot_exclusiones x
          WHERE x.chatwoot_conversation_id=p.chatwoot_conversation_id AND x.motivo='cliente_activo')
        AND NOT EXISTS(SELECT 1 FROM crm_prospectos_comerciales a WHERE a.id=p.id)
    )
    SELECT cv.chatwoot_conversation_id,cv.origen,cv.respondio_cliente,cv.clasificacion,
      cv.derivado,cv.asignado_manual,cv.fecha_ingreso,cv.fecha_derivacion,cv.fecha_primera_respuesta_vendedor,
      cv.fecha_inicio_seguimiento_post_atencion,cv.fecha_respuesta_cliente_post_atencion,
      p.estado AS estado_prospecto,p.motivo_perdida,
      COALESCE(h.demo_coordinada,FALSE) AS demo_coordinada,
      COALESCE(h.demo_realizada,FALSE) AS demo_realizada,
      COALESCE(h.confirmado,FALSE) AS confirmado,
      COALESCE(h.prueba,FALSE) AS prueba,
      s.ultima_entrada,s.ultima_salida_humana,s.ultima_revision
    FROM control cv
    LEFT JOIN LATERAL (
      SELECT p.estado,p.motivo_perdida FROM fichas p
      WHERE p.chatwoot_conversation_id=cv.chatwoot_conversation_id
      ORDER BY p.actualizado_en DESC NULLS LAST,p.id DESC LIMIT 1
    ) p ON TRUE
    LEFT JOIN LATERAL (
      SELECT
        BOOL_OR(p.demo_fecha IS NOT NULL OR p.estado IN ('demo_coordinada','demo_realizada')
          OR h.estado_nuevo IN ('demo_coordinada','demo_realizada')) AS demo_coordinada,
        BOOL_OR(p.estado='demo_realizada' OR h.estado_nuevo='demo_realizada') AS demo_realizada,
        BOOL_OR(p.estado='confirmado' OR h.estado_nuevo='confirmado') AS confirmado,
        BOOL_OR(p.estado='prueba' OR h.estado_nuevo='prueba') AS prueba
      FROM fichas p LEFT JOIN historial_estados h ON h.prospecto_id=p.id
      WHERE p.chatwoot_conversation_id=cv.chatwoot_conversation_id
    ) h ON TRUE
    LEFT JOIN crm_chatwoot_estado s ON s.chatwoot_conversation_id=cv.chatwoot_conversation_id
    ORDER BY cv.fecha_ingreso DESC,cv.chatwoot_conversation_id DESC
  `;
}

function calcularResultados(rows, ahora = Date.now()) {
  const listas = Object.fromEntries(['ingresos','errores','respuesta','silencioInicial','noAvanzaron','derivados','sinAtender','silencioComercial','seguimientoIncierto','coordinadas','realizadas','confirmadas','confirmadasDemo','confirmadasSinDemo','derivadasSinRespuestaRegistrada','perdidas'].map(k=>[k,[]]));
  const stats = {entraron:0,meta:0,estados:0,google:0,web:0,sin_identificar:0};
  for (const r of rows) {
    const add = k => listas[k].push(r);
    add('ingresos'); stats.entraron++;
    stats[['meta','estados','google','web'].includes(r.origen)?r.origen:'sin_identificar']++;
    const err = r.clasificacion === 'consulta_erronea';
    const respondio = r.respondio_cliente === true;
    const derivado = !err && !r.asignado_manual && (r.derivado || r.demo_coordinada || r.demo_realizada || r.confirmado || r.prueba);
    if (respondio) add('respuesta');
    if (err) {add('errores'); continue;}
    if (!respondio && !derivado) add('silencioInicial');
    if (respondio && !derivado) add('noAvanzaron');
    if (!derivado) continue;
    add('derivados');
    if (!respondio) add('derivadasSinRespuestaRegistrada');
    if (r.demo_coordinada || r.demo_realizada) add('coordinadas');
    if (r.demo_realizada) add('realizadas');
    if (r.confirmado) {add('confirmadas');add(r.demo_realizada?'confirmadasDemo':'confirmadasSinDemo');}
    if (r.estado_prospecto==='perdido') add('perdidas');
    if (r.confirmado || r.demo_coordinada || r.demo_realizada || r.prueba) continue;
    const humano = r.fecha_primera_respuesta_vendedor || r.ultima_salida_humana;
    const sinRespuestaRegistrada = r.estado_prospecto==='sin_respuesta' || (r.estado_prospecto==='perdido' && /^sin respuesta$/i.test(String(r.motivo_perdida||'').trim()));
    const entrada = fecha(r.ultima_entrada), salida = fecha(r.ultima_salida_humana);
    const revision = fecha(r.ultima_revision);
    const evidenciaReciente = Number.isFinite(entrada) && salida > entrada && ahora-salida>=24*HORA && ahora-revision>=0 && ahora-revision<=24*HORA;
    if (sinRespuestaRegistrada && humano || evidenciaReciente) add('silencioComercial');
    else if (r.estado_prospecto==='perdido') continue;
    else if (!humano) add('sinAtender');
    else add('seguimientoIncierto');
  }
  return {stats,listas};
}
function linkChat(r) {
  const id = Number(r.chatwoot_conversation_id);
  if (!Number.isSafeInteger(id)||id<=0) return '';
  try {
    const u=new URL(String(process.env.CHATWOOT_URL||''));
    if (!['https:','http:'].includes(u.protocol)) throw Error();
    const account=Number(process.env.CHATWOOT_ACCOUNT_ID||1);
    return `<a target="_blank" rel="noopener noreferrer" href="${esc(u.href.replace(/\/$/,'')+'/app/accounts/'+account+'/conversations/'+id)}">#${id}</a>`;
  } catch {return '#'+id;}
}
function detalle(label, rows, base, all = null) {
  return `<details class="funnel-detail"><summary>${esc(label)} <b>${rows.length} · ${tasa(rows.length,base)}</b></summary><div class="funnel-ids">${rows.length ? rows.map(linkChat).join(' ') : 'Sin registros'}</div>${all ? desglose(rows,all) : ''}</details>`;
}
function desglose(rows, all) {
  const lines=ORIGENES.map(([key,label])=>{
    const n=rows.filter(r=>origen(r.origen)===key).length,d=all.filter(r=>origen(r.origen)===key).length;
    return `${label}: ${n} · ${tasa(n,d)}`;
  });
  return `<button type="button" class="funnel-origin-tip" title="${esc(lines.join('&#10;')).replace(/&amp;#10;/g,'&#10;')}" aria-label="${esc('Porcentaje sobre ingresos de cada canal. '+lines.join('; '))}">ⓘ<span class="funnel-tooltip" aria-hidden="true"><strong>Por origen</strong>${lines.map(x=>`<span>${esc(x)}</span>`).join('')}<small>Sobre ingresos de cada canal</small></span></button>`;
}
function renderMetricas(l, etapas, base, nota, mostrarOrigen = false) {
  return `<div class="funnel-card result-metrics">${etapas.map(([label,key,description,color])=>{
    const rows=l[key], n=rows.length;
    return `<div class="funnel-row result-metric"><div class="funnel-heading"><strong>${esc(label)}</strong><span><b>${n}</b> <small>(${tasa(n,base)})</small>${mostrarOrigen?desglose(rows,l.ingresos):''}</span></div><div class="funnel-track" role="img" aria-label="${tasa(n,base)}"><div class="funnel-fill ${color}" style="width:${pct(n,base)}%"></div></div>${description?'<p class="result-metric-description">'+esc(description)+'</p>':''}<details class="funnel-detail"><summary>Ver conversaciones</summary><div class="funnel-ids">${n?rows.map(linkChat).join(' '):'Sin registros'}</div></details></div>`;
  }).join('')}<p class="funnel-note">${esc(nota)}</p></div>`;
}
function renderEmbudo({listas:l}) {
  return renderMetricas(l,[
    ['Ingresaron','ingresos','Total de conversaciones del período.','funnel-fill-0'],
    ['Consultas erróneas','errores','','funnel-error'],
    ['No respondieron','silencioInicial','Sin nuevo mensaje del contacto después de su ingreso.','funnel-warning'],
    ['Respondieron, sin derivación','noAvanzaron','Enviaron al menos un mensaje más, pero no completaron la calificación o no fueron derivados válidamente.','funnel-fill-1'],
    ['Derivaciones (consultas comerciales válidas)','derivados','','funnel-fill-2']
  ],l.ingresos.length,'Las cuatro categorías debajo de Ingresaron son excluyentes y suman el total. Los porcentajes se calculan sobre todos los ingresos. Las asignaciones manuales fuera de circuito no cuentan como derivaciones válidas.',true);
}
function renderResultadosGestiones({listas:l}) {
  return renderMetricas(l,[
    ['Se llegó a coordinar demo','coordinadas','','funnel-fill-3'],
    ['Demos realizadas','realizadas','','funnel-fill-4'],
    ['Confirmados','confirmadas','','funnel-fill-5'],
    ['Perdidos','perdidas','Cierre comercial negativo registrado.','funnel-error']
  ],l.derivados.length,'Porcentajes sobre las '+l.derivados.length+' derivaciones válidas. Los resultados reflejan hitos registrados y pueden solaparse: una misma oportunidad puede haber coordinado demo, realizado demo y confirmado o perdido. Un pendiente no es una pérdida.');
}
function renderExploracion({listas:l}, perdidas=[]) {
  const n=l.ingresos.length, d=l.derivados.length;
  const items=[
    ['Sin respuesta al inicio',l.silencioInicial,n,'Revisar anuncios, mensaje inicial y si la consulta tenía intención comercial.'],
    ['Consultas ajenas a ventas',l.errores,n,'Ajustar segmentación y diferenciar canales de soporte y ventas.'],
    ['Respondieron sin derivación',l.noAvanzaron,l.respuesta.length,'Revisar preguntas del bot, fricción y derivaciones que quedaron sin registrar.'],
    ['Sin primera atención registrada, sin demo',l.sinAtender,d,'Revisar las asignaciones y los tiempos de respuesta. No implica pérdida definitiva.'],
    ['Silencio tras atención humana, sin demo',l.silencioComercial,d,'Revisar seguimiento, próximos pasos y recontacto.'],
    ['Seguimiento sin conclusión, sin demo',l.seguimientoIncierto,d,'Completar registro y revisar conversaciones; no asumir que el contacto se perdió.'],
    ['Demo coordinada sin realización registrada',l.coordinadas.filter(r=>!r.demo_realizada),l.coordinadas.length,'Revisar asistencia, reprogramación y registro de demos.'],
    ['Demo realizada sin confirmación registrada',l.realizadas.filter(r=>!r.confirmado),l.realizadas.length,'Revisar objeciones y seguimiento posdemo.'],
  ];
  const mayor=items.filter(x=>x[0]!=='Consultas ajenas a ventas' && x[0]!=='Seguimiento sin conclusión, sin demo').sort((a,b)=>b[1].length-a[1].length)[0];
  const top=perdidas[0];
  return `<div class="funnel-card"><p class="funnel-insight">${n ? (mayor[1].length ? 'El mayor grupo pendiente o de interrupción observado es <strong>'+esc(mayor[0])+'</strong> ('+mayor[1].length+' contactos). '+esc(mayor[3]) : 'No se observan interrupciones registradas en estas etapas.') : 'No hay ingresos en este período.'} ${top ? 'Entre los cierres negativos registrados, el motivo más frecuente es <strong>'+esc(top.motivo)+'</strong> ('+Number(top.total)+').' : ''}</p><div class="funnel-analysis-grid">${items.map(([label,rows,base,action])=>`<div class="funnel-analysis-item"><div class="funnel-heading"><strong>${label}</strong><b>${rows.length} · ${tasa(rows.length,base)}</b></div><div class="funnel-track"><div class="funnel-fill funnel-warning" style="width:${pct(rows.length,base)}%"></div></div><div class="funnel-stage-details"><p>${action}</p>${detalle('Ver conversaciones',rows,base,l.ingresos)}</div></div>`).join('')}</div><p class="funnel-note">Señales de posible no conversión, no causas demostradas. Pueden solaparse. Silencio comercial: cierre explícito por falta de respuesta con atención registrada, o último mensaje humano posterior al del contacto, sin contestación durante al menos 24 h corridas y sincronización de las últimas 24 h. Pendientes y ausencia de datos no son pérdidas definitivas.</p></div>`;
}
module.exports={consultaResultados,calcularResultados,renderEmbudo,renderResultadosGestiones,renderExploracion};
