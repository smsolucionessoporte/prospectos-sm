'use strict';

/**
 * Segunda vía para conciliar Control de Ventas con Chatwoot.
 * Si el webhook de respuesta o de reasignación falló, la sincronización
 * periódica corrige la espera sin borrar el historial ni reabrir casos.
 * Una respuesta del bot no se considera humana: el llamador ya utiliza
 * evaluarConversacion, que comprueba sender.type e IDs comerciales.
 */
async function repararControlDesdeChatwoot(db, chatId, vendedorId, ultimaRespuestaHumana) {
  const id = Number(chatId);
  if (!Number.isSafeInteger(id) || id <= 0) return;

  const humano = ultimaRespuestaHumana instanceof Date
    ? ultimaRespuestaHumana : ultimaRespuestaHumana ? new Date(ultimaRespuestaHumana) : null;
  if (humano && Number.isFinite(humano.getTime())) {
    await db.query(`UPDATE control_ventas SET
        fecha_primera_respuesta_vendedor=COALESCE(fecha_primera_respuesta_vendedor,$2),
        fecha_inicio_espera_vendedor=NULL, actualizado_en=NOW()
      WHERE chatwoot_conversation_id=$1
        AND fecha_inicio_espera_vendedor IS NOT NULL
        AND fecha_primera_respuesta_vendedor IS NULL
        AND fecha_inicio_espera_vendedor <= $2`, [id,humano]);
  }

  // Solo actualizar responsable mientras sigue pendiente de primera atención.
  // Nunca cambiar propietario histórico de una venta ya atendida.
  const usuario = Number(vendedorId);
  if ([8,13].includes(usuario)) {
    await db.query(`UPDATE control_ventas cv SET
        vendedor_id=u.id, vendedor_nombre=u.nombre, actualizado_en=NOW()
      FROM usuarios u
      WHERE cv.chatwoot_conversation_id=$1
        AND u.id=$2 AND u.activo=TRUE AND u.rol='vendedor'
        AND cv.fecha_inicio_espera_vendedor IS NOT NULL
        AND cv.fecha_primera_respuesta_vendedor IS NULL
        AND cv.vendedor_id IS DISTINCT FROM u.id`, [id,usuario]);
  }
}

module.exports={repararControlDesdeChatwoot};
