'use strict';
const { AGENTE_CHATWOOT_ID } = require('../zoomAgentes');

const texto = (v,n) => typeof v === 'string' && v.trim() ? v.trim().slice(0,n) : null;
const vacio = v => !v || /^(sin nombre|sin especificar|otro|desconocido|conversación #\d+)$/i.test(v);
function telefonoClave(v) {
  let d=String(v||'').replace(/\D/g,'');
  if (/^549\d{10}$/.test(d)) d='54'+d.slice(3);
  return d.length>=7 ? d : null;
}
function fechaValida(v) {
  if (!v) return null;
  const n=typeof v==='number'||/^\d+$/.test(String(v))?Number(v):NaN;
  const d=new Date(Number.isFinite(n)?(n<1e12?n*1000:n):v);
  return Number.isFinite(d.getTime()) && d.getTime()<=Date.now()+3600000 ? d : null;
}
const origenes=['meta','google','web','estados','otro','prospecto-interno'];

// Un único escritor de altas de Chatwoot. Las aperturas simultáneas de la
// misma ficha (webhook de ingreso, derivación, histórico) se serializan por
// conversación y teléfono; se conserva el vínculo de cada conversación.
async function registrarProspectoChatwoot(dbPool, datos) {
  const id=Number(datos.chatwoot_conversation_id);
  if(!Number.isSafeInteger(id)||id<=0) throw Object.assign(new Error('Falta una conversación válida'),{status:400});
  const tel=texto(datos.telefono,50), clave=telefonoClave(tel);
  const nombre=texto(datos.nombre_contacto,150);
  const rubro=texto(datos.rubro,100);
  const origen=origenes.includes(datos.origen)?datos.origen:'otro';
  const agente=AGENTE_CHATWOOT_ID[Number(datos.chatwoot_agent_id)]||null;
  const fecha=fechaValida(datos.fecha_ingreso);
  const provisional=datos.provisional===true, historico=datos.historico===true;
  const db=await dbPool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('cw-prospecto:'||$1::text,0))",[id]);
    if(clave) await db.query("SELECT pg_advisory_xact_lock(hashtextextended('cw-telefono:'||$1::text,0))",[clave]);
    const {rows:[control]}=await db.query('SELECT * FROM control_ventas WHERE chatwoot_conversation_id=$1',[id]);
    const {rows:exclusiones}=await db.query('SELECT 1 FROM crm_chatwoot_exclusiones WHERE chatwoot_conversation_id=$1',[id]);
    if(exclusiones.length||control?.clasificacion==='consulta_erronea'){
      await db.query('COMMIT');return {ok:true,excluido:true};
    }
    let {rows:[p]}=await db.query(`SELECT p.* FROM prospectos p
      WHERE p.chatwoot_conversation_id=$1 OR EXISTS(
        SELECT 1 FROM prospectos_chatwoot_conversaciones v WHERE v.chatwoot_conversation_id=$1 AND v.prospecto_id=p.id)
      ORDER BY (p.chatwoot_conversation_id=$1) DESC NULLS LAST,p.id LIMIT 1 FOR UPDATE`,[id]);
    if(p?.eliminado_en){await db.query('COMMIT');return {ok:true,excluido:true};}
    if(!p && clave){
      // Normalización sin distinguir el 9 de los celulares argentinos.
      ({rows:[p]}=await db.query(`SELECT p.* FROM crm_prospectos_comerciales p
        WHERE CASE WHEN regexp_replace(COALESCE(p.telefono,''),'[^0-9]','','g') ~ '^549[0-9]{10}$'
          THEN '54'||substring(regexp_replace(p.telefono,'[^0-9]','','g') from 4)
          ELSE regexp_replace(COALESCE(p.telefono,''),'[^0-9]','','g') END=$1
        ORDER BY (p.chatwoot_conversation_id IS NOT NULL) DESC,p.id LIMIT 1`,[clave]));
      if(p) ({rows:[p]}=await db.query('SELECT * FROM prospectos WHERE id=$1 AND eliminado_en IS NULL FOR UPDATE',[p.id]));
    }
    // Control conserva el origen y vendedor conocidos. La importación no
    // inventa una fecha de derivación ni abre nuevos SLA ni envía mensajes.
    const responsable=agente||control?.vendedor_id||null;
    const origenFicha=control?.origen&&control.origen!=='otro'?control.origen:origen;
    await db.query(`INSERT INTO control_ventas(chatwoot_conversation_id,origen,fecha_ingreso,derivado,vendedor_id)
      VALUES($1,$2,COALESCE($3::timestamptz,NOW()),$4::int IS NOT NULL,$4)
      ON CONFLICT(chatwoot_conversation_id) DO UPDATE SET
        origen=CASE WHEN control_ventas.origen IS NULL OR control_ventas.origen='otro' THEN EXCLUDED.origen ELSE control_ventas.origen END,
        fecha_ingreso=LEAST(control_ventas.fecha_ingreso,EXCLUDED.fecha_ingreso),
        derivado=control_ventas.derivado OR EXCLUDED.derivado,
        vendedor_id=COALESCE(control_ventas.vendedor_id,EXCLUDED.vendedor_id),
        actualizado_en=NOW()`,[id,origenFicha==='prospecto-interno'?'otro':origenFicha,fecha,responsable]);
    let creado=false;
    if(!p){
      const r=await db.query(`INSERT INTO prospectos(nombre_negocio,contacto,telefono,rubro,creado_por,origen,chatwoot_conversation_id,creado_en,nombre_provisional)
        VALUES('',$1,$2,$3,$4,$5,$6,COALESCE($7::timestamptz AT TIME ZONE 'America/Argentina/Buenos_Aires',NOW()),$8)
        RETURNING *`,[nombre&&!vacio(nombre)?nombre:`Conversación #${id}`,tel,rubro&&!vacio(rubro)?rubro:null,responsable,origenFicha,id,fecha,provisional||vacio(nombre)]);
      p=r.rows[0];creado=true;
      await db.query(`INSERT INTO historial_estados(prospecto_id,estado_anterior,estado_nuevo,usuario_id,nota)
        VALUES($1,NULL,'prospecto',$2,$3)`,[p.id,responsable,historico?'Alta histórica desde Chatwoot':'Alta automática desde Chatwoot']);
    }else{
      // Los datos provisionales de WhatsApp jamás pisan nombre confirmado,
      // ni el histórico pisa datos de una ficha ya trabajada.
      const nombreNuevo=nombre&&!vacio(nombre)&&((!provisional&&(!historico||p.nombre_provisional))||vacio(p.contacto))?nombre:null;
      const rubroNuevo=rubro&&!vacio(rubro)&&(!historico||vacio(p.rubro))?rubro:null;
      await db.query(`UPDATE prospectos SET contacto=COALESCE($2,contacto),nombre_provisional=CASE WHEN $2 IS NOT NULL THEN $8::boolean ELSE nombre_provisional END,telefono=COALESCE(NULLIF(telefono,''),$3),
        rubro=COALESCE($4,rubro),creado_por=COALESCE(creado_por,$5),
        origen=CASE WHEN (origen IS NULL OR origen='' OR origen='otro') AND $6<>'otro' THEN $6 ELSE COALESCE(origen,$6) END,
        chatwoot_conversation_id=CASE WHEN chatwoot_conversation_id IS NULL THEN $7
          WHEN creado_por IS NULL AND demo_responsable IS NULL AND $5 IS NOT NULL
            AND NOT EXISTS(SELECT 1 FROM control_ventas cv WHERE cv.chatwoot_conversation_id=prospectos.chatwoot_conversation_id AND cv.vendedor_id IS NOT NULL)
          THEN $7 ELSE chatwoot_conversation_id END,
        actualizado_en=CASE WHEN $2 IS NOT NULL OR $4 IS NOT NULL OR (creado_por IS NULL AND $5 IS NOT NULL) OR chatwoot_conversation_id IS NULL THEN NOW() ELSE actualizado_en END
        WHERE id=$1 AND eliminado_en IS NULL`,[p.id,nombreNuevo,tel,rubroNuevo,responsable,origenFicha,id,provisional]);
    }
    await db.query(`INSERT INTO prospectos_chatwoot_conversaciones(chatwoot_conversation_id,prospecto_id)
      VALUES($1,$2) ON CONFLICT(chatwoot_conversation_id) DO NOTHING`,[id,p.id]);
    await db.query('COMMIT');
    return {ok:true,id:p.id,duplicado:!creado,actualizado:!creado};
  }catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;}finally{db.release();}
}

// Una consulta errónea conserva su auditoría en Control. Si el mismo teléfono
// tiene otra conversación comercial válida, no se elimina su ficha legítima.
async function archivarConsultaErronea(db,id,motivo='Consulta errónea'){
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('cw-prospecto:'||$1::text,0))",[id]);
  const {rows}=await db.query(`SELECT p.id,p.chatwoot_conversation_id FROM prospectos p
    WHERE p.eliminado_en IS NULL AND (p.chatwoot_conversation_id=$1 OR EXISTS(
      SELECT 1 FROM prospectos_chatwoot_conversaciones v WHERE v.chatwoot_conversation_id=$1 AND v.prospecto_id=p.id))
    FOR UPDATE`,[id]);
  for(const p of rows){
    const {rows:[otro]}=await db.query(`SELECT v.chatwoot_conversation_id FROM prospectos_chatwoot_conversaciones v
      LEFT JOIN control_ventas cv ON cv.chatwoot_conversation_id=v.chatwoot_conversation_id
      WHERE v.prospecto_id=$1 AND v.chatwoot_conversation_id<>$2
      AND COALESCE(cv.clasificacion,'')<>'consulta_erronea'
      AND NOT EXISTS(SELECT 1 FROM crm_chatwoot_exclusiones x WHERE x.chatwoot_conversation_id=v.chatwoot_conversation_id)
      ORDER BY (cv.vendedor_id IS NOT NULL) DESC,v.chatwoot_conversation_id DESC LIMIT 1`,[p.id,id]);
    if(otro){
      await db.query(`UPDATE prospectos SET chatwoot_conversation_id=$3,actualizado_en=NOW()
        WHERE id=$1 AND chatwoot_conversation_id=$2`,[p.id,id,otro.chatwoot_conversation_id]);
      await db.query('DELETE FROM prospectos_chatwoot_conversaciones WHERE chatwoot_conversation_id=$1 AND prospecto_id=$2',[id,p.id]);
    }else{
      await db.query('UPDATE prospectos SET eliminado_en=COALESCE(eliminado_en,NOW()),actualizado_en=NOW() WHERE id=$1',[p.id]);
      await db.query("UPDATE crm_tareas SET estado='cancelada',actualizada_en=NOW() WHERE prospecto_id=$1 AND estado='pendiente'",[p.id]);
    }
  }
  await db.query("UPDATE crm_chatwoot_estado SET requiere_respuesta=FALSE,responsable_id=NULL WHERE chatwoot_conversation_id=$1",[id]);
  await db.query("UPDATE crm_tareas SET estado='cancelada',actualizada_en=NOW() WHERE chatwoot_conversation_id=$1 AND estado='pendiente'",[id]);
  await db.query("UPDATE campania_destinatarios SET estado='omitido',detalle=$2 WHERE chatwoot_conversation_id=$1 AND estado IN ('pendiente','error')",[id,motivo]);
}
module.exports={registrarProspectoChatwoot,archivarConsultaErronea,telefonoClave,fechaValida};
