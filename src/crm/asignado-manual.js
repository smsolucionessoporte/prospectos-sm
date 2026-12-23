'use strict';
async function marcarAsignadoManual(db,id) {
  await db.query(`UPDATE control_ventas SET asignado_manual=TRUE, derivado=FALSE,
    fecha_inicio_espera_vendedor=NULL, actualizado_en=NOW()
    WHERE chatwoot_conversation_id=$1`,[id]);
  await db.query(`UPDATE crm_chatwoot_estado SET requiere_respuesta=FALSE,ultima_revision=NOW()
    WHERE chatwoot_conversation_id=$1`,[id]);
  await db.query(`UPDATE crm_tareas SET estado='cancelada',actualizada_en=NOW()
    WHERE chatwoot_conversation_id=$1 AND estado='pendiente' AND origen='chatwoot'`,[id]);
  await db.query(`UPDATE campania_destinatarios SET estado='omitido',detalle='Asignado manualmente: fuera del circuito automático'
    WHERE chatwoot_conversation_id=$1 AND estado IN ('pendiente','error')`,[id]);
}
module.exports={marcarAsignadoManual};
