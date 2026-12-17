const express = require("express");
const axios = require("axios");
const router = express.Router();
const { pool } = require("../db");
const { requireAuth, requireRol, layout } = require("../middleware/auth");
const { businessMinutesBetween } = require("../salesBusinessTime");

const ESTADOS = {
  prospecto: { label: "Prospecto", color: "gray" },
  demo_coordinada: { label: "Demo coordinada", color: "blue" },
  demo_realizada: { label: "Demo realizada", color: "purple" },
  prueba: { label: "Prueba", color: "blue" },
  confirmado: { label: "Confirmado ✓", color: "green" },
  perdido: { label: "Perdido", color: "red" },
};

// Estados tildados por defecto la primera vez que se entra al panel
// (todos menos perdido y sin_respuesta)
const ESTADOS_DEFAULT = Object.keys(ESTADOS).filter(
  (k) => k !== "perdido" && k !== "sin_respuesta" && k !== "confirmado",
);

const PROXIMA_ACCION = {
  prospecto: "Coordinar demo",
  sin_respuesta: "Reintentar contacto",
  demo_coordinada: "Realizar demo",
  demo_realizada: "Activar prueba o cerrar cliente",
  prueba: "Definir contratación al vencer la prueba",
  confirmado: "Implementación",
  perdido: "Sin acción",
};

// Usuario que representa a "SM" (el jefe) para el cierre de prospectos
// cargados por soporte. Configurable por env var, default id 1 (Administrador).
const JEFE_USUARIO_ID = Number(process.env.JEFE_USUARIO_ID) || 1;

// Determina si el usuario logueado puede ejecutar acciones de cierre
// (confirmar / marcar perdido) sobre un prospecto puntual.
function puedeCerrar(usuarioSesion, prospecto) {
  return true;
}

// Origen: valores nuevos + históricos
const ORIGEN_LABEL = {
  meta: "📱 Meta",
  google: "🔎 Google",
  web: "🌐 Web",
  otro: "❔ Sin identificar",
  "prospecto-interno": "🤝 Referido / Interno",
  manual: "Manual",
};

  router.get(
    "/panel",
    requireAuth,
    requireRol("admin", "vendedor", "soporte"),
    async (req, res) => {
      try {
    const { buscar, desde, hasta, filtrado, origen } = req.query;

    const pagina = Math.max(1, parseInt(req.query.pagina) || 1);
    const porPagina = 20;
    const offset = (pagina - 1) * porPagina;
    // Filtrar por responsable comercial vigente; la autoría histórica no cambia
    // al reasignar una conversación vinculada a Chatwoot.
    const usuarioSesion = req.session.usuario;
    const vistaRestringida =
      usuarioSesion.rol === "soporte" || usuarioSesion.rol === "vendedor";
    const responsable = vistaRestringida
      ? String(usuarioSesion.id)
      : req.query.responsable;

    // Si el form ya fue enviado (filtrado=1), respeto lo que vino, aunque sea vacío
    // (ej: el usuario destildó todos los estados a propósito).
    // Si es la primera carga del panel, aplico los defaults.
    const estadosSeleccionados = filtrado
      ? req.query.estados
        ? Array.isArray(req.query.estados)
          ? req.query.estados
          : [req.query.estados]
        : []
      : ESTADOS_DEFAULT;

    const hoy = new Date();
    const hoyStr = hoy.toISOString().slice(0, 10);

    // Por defecto: SIEMPRE
    // Sin fecha "desde" = desde el primer registro existente.
    const desdeFiltro = desde || null;
    const hastaFiltro = hasta || hoyStr;

    // Lista de responsables para el filtro (soporte + admin activos).
    // No hace falta si el usuario tiene vista restringida (no puede elegir otro responsable).
    const responsables = vistaRestringida
      ? { rows: [] }
      : await pool.query(
          `SELECT id, nombre FROM usuarios WHERE activo = true AND rol IN ('soporte','admin','vendedor') ORDER BY nombre`,
        );

    // Filtros
    let where = [];
    let params = [];
    let i = 1;

    // «No derivados» es un grupo adicional, oculto por defecto y disponible
    // para la vista administrativa. No altera el estado real de la ficha.
    const incluirNoDerivados = !vistaRestringida && req.query.no_derivados === "1";
    const sinDerivar = "(p.chatwoot_conversation_id IS NOT NULL AND COALESCE(cv.vendedor_id,p.demo_responsable,p.creado_por) IS NULL)";
    const grupos = [];
    if (estadosSeleccionados.length) {
      grupos.push(`(NOT ${sinDerivar} AND p.estado = ANY($${i++}))`);
      params.push(estadosSeleccionados);
    }
    if (incluirNoDerivados) grupos.push(sinDerivar);
    where.push(grupos.length ? "(" + grupos.join(" OR ") + ")" : "1=0");
    if (responsable) {
      // Para conversaciones vinculadas, usar el vendedor actual en control_ventas.
      where.push(`COALESCE(cv.vendedor_id, p.demo_responsable, p.creado_por) = $${i++}`);
      params.push(responsable);
    }
    if (origen) {
      if (origen === "otro") {
        where.push(`COALESCE(NULLIF(p.origen, ''), 'otro') = 'otro'`);
      } else if (Object.prototype.hasOwnProperty.call(ORIGEN_LABEL, origen)) {
        where.push(`p.origen = $${i++}`);
        params.push(origen);
      }
    }
    if (desdeFiltro) {
      where.push(`p.creado_en >= $${i++}`);
      params.push(desdeFiltro);
    }
    if (hastaFiltro) {
      where.push(`p.creado_en < $${i++}::date + interval '1 day'`);
      params.push(hastaFiltro);
    }
    if (buscar) {
      where.push(
        `(p.nombre_negocio ILIKE $${i} OR p.contacto ILIKE $${i} OR p.telefono ILIKE $${i})`,
      );
      params.push("%" + buscar + "%");
      i++;
    }
    const whereClause = where.length ? "WHERE " + where.join(" AND ") : "";

    // Traigo todos los prospectos que matchean el filtro (sin paginado, ya que
    // el filtro por período acota el volumen). Ordeno por fecha de actualización
    // y después agrupo por estado en JS respetando el orden de ESTADOS.
    const totalResult = await pool.query(
      `SELECT COUNT(*) AS total
      FROM crm_prospectos_comerciales p
      LEFT JOIN control_ventas cv ON cv.chatwoot_conversation_id = p.chatwoot_conversation_id
      ${whereClause}`,
      params,
    );

    const totalFiltrado = parseInt(totalResult.rows[0].total);
    const totalPaginas = Math.max(1, Math.ceil(totalFiltrado / porPagina));

    function crearUrlPagina(nuevaPagina) {
      const qs = new URLSearchParams();

      qs.set("filtrado", "1");
      qs.set("pagina", String(nuevaPagina));
      if (incluirNoDerivados) qs.set("no_derivados", "1");

      if (buscar) qs.set("buscar", buscar);
      if (origen) qs.set("origen", origen);
      if (responsable && !vistaRestringida) {
        qs.set("responsable", responsable);
      }

      if (desdeFiltro) qs.set("desde", desdeFiltro);
      if (hastaFiltro) qs.set("hasta", hastaFiltro);

      estadosSeleccionados.forEach((estado) => {
        qs.append("estados", estado);
      });

      return "/panel?" + qs.toString();
    }

    const prospectos = await pool.query(
      `
        SELECT p.*, ${sinDerivar} AS no_derivado,
          uc.nombre as creado_por_nombre,
          uc.rol as creado_por_rol,
          ud.nombre as demo_responsable_nombre,
          ucv.nombre as vendedor_actual_nombre
        FROM crm_prospectos_comerciales p
        LEFT JOIN usuarios uc ON p.creado_por = uc.id
        LEFT JOIN usuarios ud ON p.demo_responsable = ud.id
        LEFT JOIN control_ventas cv ON cv.chatwoot_conversation_id = p.chatwoot_conversation_id
        LEFT JOIN usuarios ucv ON ucv.id = cv.vendedor_id
        ${whereClause}
        ORDER BY p.actualizado_en DESC
        LIMIT $${i} OFFSET $${i + 1}
      `,
      [...params, porPagina, offset],
    );

    const rows = prospectos.rows;

    // Agrupo las filas por estado, respetando el orden definido en ESTADOS
    const gruposPorEstado = {};
    rows.forEach((p) => {
      if (!gruposPorEstado[p.estado]) gruposPorEstado[p.estado] = [];
      gruposPorEstado[p.estado].push(p);
    });

    // Cantidad de filtros "no default" activos, para el badge del botón Filtros
    let filtrosActivosCount = 0;
    if (responsable && !vistaRestringida) filtrosActivosCount++;
    if (incluirNoDerivados) filtrosActivosCount++;
    if (
      estadosSeleccionados.length !== ESTADOS_DEFAULT.length ||
      !ESTADOS_DEFAULT.every((e) => estadosSeleccionados.includes(e))
    ) {
      filtrosActivosCount++;
    }

    // Filas de una fila individual (misma estructura que antes)
    function filaHtml(p) {
      const est = ESTADOS[p.estado] || {};
      const fecha = new Date(p.creado_en).toLocaleDateString("es-AR", {
        day: "2-digit",
        month: "2-digit",
        year: "2-digit",
      });
      return `
        <tr>
          <td>
                      <div class="prospect-contact">${esc(p.contacto || "—")}</div>
                      ${p.propuesta_texto ? `<div class="prospect-next"><i class="ti ti-message-check"></i> Propuesta cargada</div>` : ""}
          ${p.estado === 'prueba' && p.prueba_vence ? `<div class="prospect-next">🧪 ${new Date(p.prueba_vence).getTime() <= Date.now() ? 'Prueba vencida' : 'Prueba vigente'} · Vence ${esc(new Intl.DateTimeFormat('es-AR',{timeZone:'America/Argentina/Buenos_Aires',day:'2-digit',month:'2-digit',year:'numeric'}).format(new Date(p.prueba_vence)))}</div>` : ''}
                    </td>
                    <td>${esc(p.telefono || "—")}</td>
                    <td>${esc(p.rubro || "—")}</td>
                    <td>${esc(p.plan_ofrecido || "—")}</td>
                    <td><span class="badge-estado ${est.color}">${p.no_derivado ? "No derivado" : est.label}</span></td>
                    <td class="text-muted">${p.no_derivado ? "Asignar / recontactar" : PROXIMA_ACCION[p.estado] || "—"}</td>          
                    <td class="text-muted">${ORIGEN_LABEL[p.origen] || "—"}</td>
                    <td class="text-muted">${esc((p.chatwoot_conversation_id && p.vendedor_actual_nombre) || p.demo_responsable_nombre || p.creado_por_nombre || "—")}</td>
                    <td class="text-muted">${fecha}</td>
                    <td>
            <div class="row-actions" onclick="event.stopPropagation()">

              <!-- VER DETALLE: siempre -->
              <a
                href="/prospectos/${p.id}"
                class="btn-icon"
                title="Ver detalle"
              >
                <i class="ti ti-eye"></i>
              </a>

              <!-- PROSPECTO: coordinar demo -->
              ${
                p.estado === "prospecto"
                  ? `
                    <a
                      href="/prospectos/${p.id}/demo"
                      class="btn-icon"
                      title="Coordinar demo"
                    >
                      <i class="ti ti-calendar-event"></i>
                    </a>
                  `
                  : ""
              }

              <!-- DEMO COORDINADA: ver/entrar a la demo -->
              ${
                p.estado === "demo_coordinada"
                  ? p.zoom_join_url
                    ? `
                      <a
                        href="${esc(p.zoom_join_url)}"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="btn-icon"
                        title="Ver demo"
                      >
                        <i class="ti ti-video"></i>
                      </a>
                    `
                    : `
                      <a
                        href="/prospectos/${p.id}"
                        class="btn-icon"
                        title="Ver demo"
                      >
                        <i class="ti ti-video"></i>
                      </a>
                    `
                  : ""
              }

              <!-- DEMO REALIZADA: confirmar cliente -->
              ${
                p.estado === "demo_realizada"
                  ? `
                    <button
                      type="button"
                      class="btn-icon"
                      title="Confirmar cliente"
                      onclick="abrirModalConfirmar(${p.id})"
                    >
                      <i class="ti ti-check"></i>
                    </button>
                  `
                  : ""
              }

              <!-- MARCAR PERDIDO: todos excepto los que ya están perdidos -->
              ${
                p.estado !== "perdido"
                  ? `
                    <button
                      type="button"
                      class="btn-icon"
                      title="Marcar como perdido"
                      onclick="abrirModalPerdido(${p.id})"
                    >
                      <i class="ti ti-x"></i>
                    </button>
                  `
                  : ""
              }

                            <!-- ELIMINAR: solo administradores -->
              ${
                req.session.usuario.rol === "admin"
                  ? `
                    <form
                      method="POST"
                      action="/prospectos/${p.id}/eliminar"
                      style="display:inline"
                      onsubmit="return confirm('¿Eliminar este prospecto?\\n\\nSe eliminará de SM Prospectos junto con su historial.\\nNo se eliminará el contacto ni la conversación de Chatwoot.\\n\\nEsta acción no se puede deshacer.')"
                    >
                      <button
                        type="submit"
                        class="btn-icon"
                        title="Eliminar prospecto"
                      >
                        <i class="ti ti-trash"></i>
                      </button>
                    </form>
                  `
                  : ""
              }
            </div>
          </td>
        </tr>
      `;
    }

    // Tabla de prospectos, agrupada por estado (respetando el orden de ESTADOS)
    // y mostrando solo los grupos que tienen filas.
    const filasHtml =
      rows.length === 0
        ? `
        <tr><td colspan="10" class="empty-row">
        <i class="ti ti-users-group"></i>
        <span>No hay prospectos${buscar ? " con esa búsqueda" : ""}</span>
      </td></tr>
    `
        : Object.keys(ESTADOS)
            .filter(
              (estadoKey) =>
                gruposPorEstado[estadoKey] && gruposPorEstado[estadoKey].length,
            )
            .map((estadoKey) => {
              const meta = ESTADOS[estadoKey];
              const grupo = gruposPorEstado[estadoKey];
              const headerRow = `
        <tr class="group-header-row">
          <td colspan="9">
            <div class="group-header">
              <span class="badge-estado ${meta.color}">${meta.label}</span>
              <span class="group-count">${grupo.length}</span>
            </div>
          </td>
        </tr>
      `;
              return headerRow + grupo.map(filaHtml).join("");
            })
            .join("");

    res.send(
      layout(
        "Panel de control",
        `
      <div class="page-header">
        <div>
          <h1 class="page-title">Panel de prospectos</h1>
        </div>
      </div>

      <div class="filter-bar">
        <form method="GET" action="/panel" class="filter-form">
          <input type="hidden" name="filtrado" value="1">

          <div class="filter-periodo-row">
            <span class="periodo-title">
              <i class="ti ti-calendar"></i> Período
            </span>

            <button
              type="button"
              class="periodo-siempre ${!desdeFiltro ? "active" : ""}"
              onclick="this.form.desde.value=''; this.form.hasta.value='${hoyStr}'; this.form.submit();">
              Siempre
            </button>

            <label class="periodo-field">
              <span>Desde</span>
              <input type="date" name="desde"
                class="${desdeFiltro ? "periodo-activo" : ""}"
                value="${esc(desdeFiltro || "")}">
            </label>

            <label class="periodo-field">
              <span>Hasta</span>
              <input type="date" name="hasta"
                class="${desdeFiltro ? "periodo-activo" : ""}"
                value="${esc(hastaFiltro || "")}">            
            </label>
          </div>

          <div class="filter-inline">
            <div class="filter-inline-top">
              <label class="filter-inline-field filter-inline-search">
                <span><i class="ti ti-search"></i> Buscar prospecto</span>
                <input type="search" name="buscar" class="search-input"
                  placeholder="Nombre, contacto o teléfono"
                  value="${esc(buscar || "")}">
              </label>
              ${vistaRestringida ? "" : `
                <label class="filter-inline-field">
                  <span><i class="ti ti-user"></i> Responsable</span>
                  <select name="responsable" class="filter-select">
                    <option value="">Todos los responsables</option>
                    ${responsables.rows.map((u) => `<option value="${u.id}" ${String(responsable) === String(u.id) ? "selected" : ""}>${esc(u.nombre)}</option>`).join("")}
                  </select>
                </label>`}
              <label class="filter-inline-field">
                <span><i class="ti ti-world"></i> Origen</span>
                <select name="origen" class="filter-select">
                  <option value="">Todos los orígenes</option>
                  ${Object.entries(ORIGEN_LABEL).map(([key, label]) => `<option value="${key}" ${origen === key ? "selected" : ""}>${esc(label)}</option>`).join("")}
                </select>
              </label>
            </div>
            <fieldset class="filter-states-fieldset">
              <legend><i class="ti ti-adjustments-horizontal"></i> Estados de los prospectos</legend>
              <div class="filter-row-estados">
                ${!vistaRestringida ? `<label class="estado-check"><input type="checkbox" name="no_derivados" value="1" ${incluirNoDerivados ? "checked" : ""}> No derivados</label>` : ""}
                ${Object.entries(ESTADOS).map(([key, meta]) => `
                  <label class="estado-check">
                    <input type="checkbox" name="estados" value="${key}" ${estadosSeleccionados.includes(key) ? "checked" : ""}>
                    ${meta.label}
                  </label>`).join("")}
              </div>
            </fieldset>
            <div class="filter-inline-actions">
              <a href="/panel" class="btn btn-secondary"><i class="ti ti-refresh"></i> Restablecer</a>
              <button type="submit" class="btn btn-primary"><i class="ti ti-search"></i> Aplicar filtros</button>
            </div>
          </div>
        </form>
      </div>

      <div class="table-wrap">
        <table class="prospects-table">
          <thead>
            <tr>
              <th>Nombre</th>
              <th>Teléfono</th>
              <th>Rubro</th>
              <th>Plan ofrecido</th>
              <th>Estado</th>
              <th>Próxima acción</th>
              <th>Origen</th>
              <th>Responsable</th>
              <th>Fecha</th>
              <th></th>
            </tr>
          </thead>
          <tbody>${filasHtml}</tbody>
        </table>
      </div>
      <p class="results-count">${totalFiltrado} resultado${totalFiltrado === 1 ? "" : "s"}</p>

        ${
          totalPaginas > 1
            ? `
          <div class="pagination">

            ${
              pagina > 1
                ? `
              <a class="btn btn-secondary" href="${crearUrlPagina(pagina - 1)}">
                <i class="ti ti-chevron-left"></i> Anterior
              </a>
            `
                : ""
            }

            <div class="pagination-pages">
              ${Array.from({ length: totalPaginas }, (_, idx) => idx + 1)
                .filter(
                  (n) =>
                    n === 1 || n === totalPaginas || Math.abs(n - pagina) <= 2,
                )
                .map((n, idx, arr) => {
                  const anterior = arr[idx - 1];
                  const puntos =
                    anterior && n - anterior > 1
                      ? `<span class="pagination-dots">…</span>`
                      : "";

                  return (
                    puntos +
                    `
                    <a href="${crearUrlPagina(n)}"
                      class="pagination-page ${n === pagina ? "active" : ""}">
                      ${n}
                    </a>
                  `
                  );
                })
                .join("")}
            </div>

            ${
              pagina < totalPaginas
                ? `
              <a class="btn btn-secondary" href="${crearUrlPagina(pagina + 1)}">
                Siguiente <i class="ti ti-chevron-right"></i>
              </a>
            `
                : ""
            }

          </div>
        `
            : ""
        }

      <div id="modal-confirmar" class="modal-overlay">
        <div class="modal-box">
          <h3><i class="ti ti-check-circle"></i> Confirmar cliente</h3>
          <form method="POST" id="form-confirmar">
            <input type="hidden" name="estado" value="confirmado">
            <div class="field">
              <label>Módulos contratados <span class="opc">(opcional)</span></label>
              <input type="text" name="modulos_contratados" placeholder="Ej: POS, Facturación electrónica, Cuentas corrientes">
            </div>
            <div class="field">
              <label>Condiciones comerciales <span class="opc">(opcional)</span></label>
              <textarea name="condiciones_comerciales" placeholder="Plan, forma de pago, descuentos acordados..."></textarea>
            </div>
            <div class="modal-actions">
              <button type="button" class="btn btn-ghost" onclick="cerrarModal('modal-confirmar')">Cancelar</button>
              <button type="submit" class="btn btn-success"><i class="ti ti-check"></i> Confirmar cliente</button>
            </div>
          </form>
        </div>
      </div>

      <div id="modal-perdido" class="modal-overlay">
        <div class="modal-box">
          <h3><i class="ti ti-x-circle"></i> Marcar como perdido</h3>
          <form method="POST" id="form-perdido">
            <input type="hidden" name="estado" value="perdido">
            <div class="field">
              <label>Motivo</label>
              <select name="motivo_perdida" id="motivo-perdida" required onchange="toggleOtroPerdida()">
                <option value="">Seleccionar motivo...</option>
                <option value="Sin respuesta">Sin respuesta</option>
                <option value="Económico">Económico</option>
                <option value="Eligió otro sistema">Eligió otro sistema</option>
                <option value="Falta de tiempo">Falta de tiempo</option>
                <option value="Otro">Otro</option>
              </select>
            </div>
            <div class="field" id="otro-perdida-wrap" style="display:none">
              <label>Aclarar motivo</label>
              <input type="text" name="motivo_perdida_otro" id="motivo-perdida-otro" placeholder="Aclarar el motivo...">
            </div>
            <div class="modal-actions">
              <button type="button" class="btn btn-ghost" onclick="cerrarModal('modal-perdido')">Cancelar</button>
              <button type="submit" class="btn btn-danger"><i class="ti ti-x"></i> Marcar como perdido</button>
            </div>
          </form>
        </div>
      </div>

      <style>
        .modal-overlay { display:none; position:fixed; inset:0; background:rgba(0,0,0,0.5); align-items:center; justify-content:center; z-index:1000; }
        .modal-overlay.open { display:flex; }
        .modal-box { background:#fff; border-radius:10px; padding:24px; width:100%; max-width:440px; box-shadow:0 10px 40px rgba(0,0,0,0.2); }
        .modal-box h3 { margin-top:0; margin-bottom:16px; display:flex; align-items:center; gap:8px; }
        .modal-box .field { margin-bottom:14px; }
        .modal-box .req { color:#dc2626; }
        .modal-box .opc { color:#6b7280; font-weight:normal; font-size:0.85em; }
        .modal-actions { display:flex; justify-content:flex-end; gap:8px; margin-top:8px; }
        .badge-estado.yellow { background:#fef9c3; color:#854d0e; }
        .stat-num.yellow { color:#854d0e; }
        .stats-row { flex-wrap: wrap; gap: 10px; }
        .stat-card { min-width: 110px; }

        .filter-bar {
          background: #fff;
          border: 1px solid #e5e7eb;
          border-radius: 10px;
          padding: 14px 16px;
          margin-bottom: 16px;
        }
        .filter-form { display: flex; flex-direction: column; gap: 12px; }
        .filter-inline { display: grid; gap: 14px; }
        .filter-inline-top {
          display: grid;
          grid-template-columns: minmax(200px, 2fr) repeat(2, minmax(160px, 1fr));
          gap: 12px;
          align-items: end;
        }
        .filter-inline-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
        .filter-inline-field > span { font-size: 0.83rem; font-weight: 600; color: #475569; }
        .filter-inline-field .filter-select,
        .filter-inline-field .search-input {
          width: 100%; min-width: 0; height: 39px; padding: 8px 11px;
          border: 1px solid #cbd5e1; border-radius: 8px;
        }
        .filter-states-fieldset {
          border: 1px solid #e2e8f0; border-radius: 9px; padding: 10px 12px 12px;
          min-width: 0; margin: 0;
        }
        .filter-states-fieldset legend { padding: 0 5px; font-size: 0.83rem; color: #475569; font-weight: 600; }
        .filter-inline-actions { display: flex; gap: 10px; justify-content: flex-end; flex-wrap: wrap; }
        .filter-inline-actions .btn { min-height: 38px; }
        @media (max-width: 900px) {
          .filter-inline-top { grid-template-columns: repeat(2, minmax(0,1fr)); }
          .filter-inline-search { grid-column: 1 / -1; }
        }
        @media (max-width: 600px) {
          .filter-inline-top { grid-template-columns: minmax(0,1fr); }
          .filter-inline-search { grid-column: auto; }
          .filter-inline-actions { display: grid; grid-template-columns: 1fr 1fr; }
          .filter-inline-actions .btn { justify-content: center; padding: 9px 6px; }
          .filter-row-estados { flex-direction: row !important; flex-wrap: wrap; }
          .estado-check { width: auto !important; }
          .filter-inline-field .filter-select, .filter-inline-field .search-input { font-size: 16px; }
        }


        .filter-row-search { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
        .filter-row-search .search-wrap { flex: 1 1 240px; }


        .filtros-badge {
          background: #4338ca; color: #fff; border-radius: 999px;
          font-size: 0.72em; padding: 1px 7px; margin-left: 4px;
        }

        .modal-box .field { text-align: left; }
        .modal-box .field label { display: block; font-size: 0.82em; color: #64748b; font-weight: 600; margin-bottom: 6px; }
        .modal-box .filter-select { width: 100%; }

        .filter-row-estados { display: flex; flex-wrap: wrap; gap: 8px; }
        .estado-check {
          display: flex; align-items: center; gap: 5px;
          font-size: 0.82em; white-space: nowrap;
          background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 999px;
          padding: 5px 10px; cursor: pointer;
        }

        .estado-check:has(input:checked) {
          background: #eef2ff; border-color: #c7d2fe; color: #4338ca; font-weight: 600;
        }

        .group-header-row td {
          background: #f8fafc;
          border-top: 1px solid #e2e8f0;
          border-bottom: 1px solid #e2e8f0;
          padding: 8px 12px;
          cursor: default;
        }
        .group-header-row:hover td { background: #f8fafc; }
        .group-header {
          display: flex; align-items: center; gap: 8px;
        }
        .group-count {
          color: #64748b; font-size: 0.82em; font-weight: 600;
        }
        .results-count {
          color: #64748b; font-size: 0.85em; margin-top: 8px;
        }

        .pagination {
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 10px;
          margin: 18px 0 8px;
        }

        .pagination-pages {
          display: flex;
          align-items: center;
          gap: 5px;
        }

        .pagination-page {
          min-width: 34px;
          height: 34px;
          padding: 0 8px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          border: 1px solid #e2e8f0;
          border-radius: 7px;
          background: #fff;
          color: #475569;
          text-decoration: none;
          font-size: 0.85em;
        }

        .pagination-page:hover {
          background: #f8fafc;
        }

        .pagination-page.active {
          background: #4338ca;
          border-color: #4338ca;
          color: #fff;
          font-weight: 600;
        }

        .pagination-dots {
          color: #94a3b8;
          padding: 0 3px;
        }

        .filter-periodo-row {
          display: flex;
          align-items: center;
          gap: 10px;
          padding-bottom: 12px;
          border-bottom: 1px solid #eef2f7;
        }

        .periodo-title {
          display: flex;
          align-items: center;
          gap: 5px;
          font-size: 0.82em;
          font-weight: 600;
          color: #475569;
          margin-right: 2px;
        }

        .periodo-siempre {
          height: 34px;
          padding: 0 14px;
          border: 1px solid #d1d5db;
          border-radius: 7px;
          background: #fff;
          color: #475569;
          cursor: pointer;
          font-size: 0.82em;
        }

        .periodo-siempre.active {
          background: #eef2ff;
          border-color: #6366f1;
          color: #4338ca;
          font-weight: 600;
        }

        .periodo-field {
          display: flex;
          align-items: center;
          gap: 6px;
          font-size: 0.8em;
          color: #64748b;
        }

        .periodo-field input[type="date"] {
          height: 34px;
          padding: 0 8px;
          border: 1px solid #d1d5db;
          border-radius: 7px;
          background: #fff;
          font-size: 0.9em;
        }

        .periodo-field input.periodo-activo {
        border-color: #8b5cf6;
        background: #f5f3ff;
        color: #6d28d9;
        font-weight: 600;
        }

        .filter-row-search {
          display: flex;
          align-items: center;
          gap: 10px;
        }

        .filter-row-search .search-wrap {
          flex: 1;
        }

        .search-input {
          width: 100%;
        }
        .pagination {
          display: flex;
          justify-content: center;
          align-items: center;
          gap: 14px;
          margin: 18px 0;
        }

        .pagination-info {
          font-size: 0.85em;
          color: #64748b;
        }

        @media (max-width: 900px) {
        .filter-periodo-row {
          flex-wrap: wrap;
          align-items: stretch;
        }

        .periodo-title {
          width: 100%;
        }

        .periodo-field {
          flex: 1 1 220px;
          flex-direction: column;
          align-items: stretch;
        }

        .periodo-field input[type="date"] {
          width: 100%;
        }

        .periodo-siempre {
          flex: 1 1 140px;
        }

        .filter-row-search {
          flex-wrap: wrap;
        }

        .filter-row-search .search-wrap {
          flex: 1 1 100%;
        }

        .filter-row-search .btn {
          flex: 1 1 160px;
        }
      }

      @media (max-width: 600px) {
        .filter-bar {
          padding: 12px;
        }

        .filter-periodo-row {
          flex-direction: column;
          gap: 8px;
        }

        .periodo-title,
        .periodo-field,
        .periodo-siempre {
          width: 100%;
        }

        .periodo-field {
          display: flex;
          flex-direction: column;
          align-items: stretch;
        }

        .periodo-field input[type="date"] {
          width: 100%;
        }

        .filter-row-search {
          flex-direction: column;
          align-items: stretch;
        }

        .filter-row-search .search-wrap,
        .filter-row-search .btn {
          width: 100%;
          flex: 1 1 auto;
        }

        .modal-box {
          width: calc(100% - 24px);
          max-width: none;
          padding: 18px;
        }

        .filter-row-estados {
          flex-direction: column;
          align-items: stretch;
        }

        .estado-check {
          width: 100%;
        }
      }


      
      </style>

      <script>
        function abrirModalConfirmar(id) {
          document.getElementById('form-confirmar').action = '/prospectos/' + id + '/estado';
          document.getElementById('modal-confirmar').classList.add('open');
        }
        function abrirModalPerdido(id) {
          document.getElementById('form-perdido').action = '/prospectos/' + id + '/estado';
          document.getElementById('motivo-perdida').value = '';
          document.getElementById('motivo-perdida-otro').value = '';
          toggleOtroPerdida();
          document.getElementById('modal-perdido').classList.add('open');
        }
        function toggleOtroPerdida() {
          const motivo = document.getElementById('motivo-perdida');
          const wrap = document.getElementById('otro-perdida-wrap');
          const otro = document.getElementById('motivo-perdida-otro');
          const esOtro = motivo && motivo.value === 'Otro';
          if (wrap) wrap.style.display = esOtro ? 'block' : 'none';
          if (otro) otro.required = esOtro;
        }
        function cerrarModal(id) {
          document.getElementById(id).classList.remove('open');
        }
        document.querySelectorAll('.modal-overlay').forEach(overlay => {
          overlay.addEventListener('click', (e) => {
            if (e.target === overlay) cerrarModal(overlay.id);
          });
        });
      </script>
    `,
        req,
      ),
    );
  } catch (err) {
    console.error(err);
    res.status(500).send("Error interno");
  }
});

function crearUrlPagina(nuevaPagina) {
  const qs = new URLSearchParams();

  qs.set("filtrado", "1");
  qs.set("pagina", String(nuevaPagina));

  if (buscar) qs.set("buscar", buscar);
  if (desdeFiltro) qs.set("desde", desdeFiltro);
  if (hastaFiltro) qs.set("hasta", hastaFiltro);
  if (responsable && !vistaRestringida) qs.set("responsable", responsable);

  estadosSeleccionados.forEach((estado) => {
    qs.append("estados", estado);
  });

  return "/panel?" + qs.toString();
}

function esc(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatearMinutos(minutos) {
  if (minutos === null || minutos === undefined) return "—";

  const total = Number(minutos);

  if (!Number.isFinite(total) || total < 0) return "—";

  const horas = Math.floor(total / 60);
  const mins = Math.round(total % 60);

  if (horas === 0) return `${mins} min`;
  if (mins === 0) return `${horas} h`;

  return `${horas} h ${mins} min`;
}

// HELPERS DE LAS CARDS DE CONTROL
// Estas funciones solamente generan HTML.
// No consultan la base de datos ni modifican información.

function controlBreakdownTooltip(label, breakdown) {
  // Armamos las líneas que se mostrarán al dejar
  // el mouse sobre una card.

  const lines = [];

  // Solo agregamos una categoría si tiene registros.
  if ((breakdown.meta || 0) > 0) {
    lines.push(`Meta: ${breakdown.meta}`);
  }

  const googleWeb = (Number(breakdown.google) || 0) + (Number(breakdown.web) || 0);
  if (googleWeb > 0) {
    lines.push(`Google / Web: ${googleWeb}`);
  }

  if ((breakdown.otro || 0) > 0) {
    lines.push(`Sin identificar: ${breakdown.otro}`);
  }

  // Si no hay nada para mostrar, no ponemos tooltip.
  if (!lines.length) {
    return "";
  }

  return `${label}\n${lines.join("\n")}`;
}

function formatConversionRate(cantidad, total) {
  const n = Number(cantidad || 0);
  const d = Number(total || 0);
  if (!d) return "0,0%";
  return `${((n / d) * 100).toFixed(1).replace(".", ",")}%`;
}

function renderFlipResultCard({
  title,
  value,
  description,
  cardClass,
  breakdown,
  denominators = null,
  prefix = "",
}) {
  return `
    <div
      class="control-stat-card control-flip-card ${cardClass}"
      onclick="this.classList.toggle('flipped')"
      role="button"
      tabindex="0"
      onkeydown="if(event.key === 'Enter' || event.key === ' '){ event.preventDefault(); this.classList.toggle('flipped'); }"
    >
      <div class="control-flip-inner">

        <div class="control-flip-front">
          ${prefix ? `<div class="control-stat-prefix">${prefix}</div>` : ""}

          <div class="control-stat-value">${value}</div>
          <div class="control-stat-title">${title}</div>
          <div class="control-stat-desc">${description}</div>

          <div class="control-flip-hint">
            <i class="ti ti-touch"></i>
            Ver origen
          </div>
        </div>

        <div class="control-flip-back">
          <div class="control-flip-back-title">${title}</div>

          <div class="control-origin-row">
            <span>📱 Meta</span>
            <strong>${denominators ? `${breakdown.meta || 0} · ${formatConversionRate(breakdown.meta, denominators.meta)}` : (breakdown.meta || 0)}</strong>
          </div>

          <div class="control-origin-row">
            <span>🔎🌐 Google / Web</span>
            <strong>${denominators
              ? `${(Number(breakdown.google) || 0) + (Number(breakdown.web) || 0)} · ${formatConversionRate(
                  (Number(breakdown.google) || 0) + (Number(breakdown.web) || 0),
                  (Number(denominators.google) || 0) + (Number(denominators.web) || 0),
                )}`
              : ((Number(breakdown.google) || 0) + (Number(breakdown.web) || 0))}</strong>
          </div>

          <div class="control-origin-row">
            <span>❔ Sin identificar</span>
            <strong>${denominators ? `${breakdown.otro || 0} · ${formatConversionRate(breakdown.otro, denominators.otro)}` : (breakdown.otro || 0)}</strong>
          </div>

          <div class="control-flip-hint">
            <i class="ti ti-arrow-back-up"></i>
            Volver
          </div>
        </div>

      </div>
    </div>
  `;
}

// Resultado del bot: el desglose por origen permanece visible, sin girar tarjetas.
function renderResultCard({ title, value, description, cardClass, breakdown, denominators }) {
  const origins = [
    ["📱 Meta", Number(breakdown.meta || 0), Number(denominators.meta || 0)],
    ["📲 Anuncio en estados", Number(breakdown.estados || 0), Number(denominators.estados || 0)],
    ["🔎🌐 Google / Web", Number(breakdown.google || 0) + Number(breakdown.web || 0), Number(denominators.google || 0) + Number(denominators.web || 0)],
    ["❔ Sin identificar", Number(breakdown.otro || 0), Number(denominators.otro || 0)],
  ];
  return `
    <div class="control-stat-card control-breakdown-card ${cardClass}">
      <div class="control-stat-value">${value}</div>
      <div class="control-stat-title">${title}</div>
      <div class="control-stat-desc">${description}</div>
      <div class="control-breakdown-divider">Por origen · tasa dentro de cada canal</div>
      ${origins.map(([nombre, cantidad, total]) => `
        <div class="control-origin-row">
          <span>${nombre}</span>
          <strong>${cantidad} · ${formatConversionRate(cantidad, total)}</strong>
        </div>
      `).join("")}
    </div>
  `;
}

function renderControlStatCard({
  title,
  value,
  description = "",
  cardClass = "",
  eyebrow = "",
  percentText = "",
  tooltip = "",
}) {
  // Esta función recibe los datos de una card
  // y devuelve el HTML correspondiente.

  return `
    <div
      class="control-stat-card ${cardClass}"
      ${tooltip ? `title="${tooltip.replace(/"/g, "&quot;")}"` : ""}
    >
      ${
        eyebrow
          ? `<div class="control-stat-eyebrow">${eyebrow}</div>`
          : ""
      }

      <div class="control-stat-value">${value}</div>

      <div class="control-stat-title">
        ${title}
      </div>

      ${
        percentText
          ? `<div class="control-stat-percent">${percentText}</div>`
          : ""
      }

      ${
        description
          ? `<div class="control-stat-desc">${description}</div>`
          : ""
      }
    </div>
  `;
}



// Control: admin + vendedores
router.get("/control", requireAuth, requireRol("admin", "control"), async (req, res) => {
    try {
    // Usuario actual
    const usuarioControl = req.session.usuario;
    const esAdminControl =
      usuarioControl.rol === "admin" ||
      usuarioControl.rol === "control";

    const esVendedorControl =
      usuarioControl.rol === "vendedor";
    const periodo = req.query.periodo || "30";

    // Los períodos de Control son días calendario de Argentina.
    // No usamos new Date()/setHours() porque Railway corre en UTC y, desde las
    // 21:00 de Argentina, eso hacía que "Hoy" empezara a contar el día siguiente.
    const fechaIngresoArgentina =
      `(cv.fecha_ingreso AT TIME ZONE 'America/Argentina/Buenos_Aires')::date`;
    const hoyArgentina =
      `(CURRENT_TIMESTAMP AT TIME ZONE 'America/Argentina/Buenos_Aires')::date`;

    const condiciones = [];
    const params = [];

    if (periodo === "hoy") {
      condiciones.push(`${fechaIngresoArgentina} = ${hoyArgentina}`);
    } else if (periodo === "7") {
      condiciones.push(
        `${fechaIngresoArgentina} BETWEEN (${hoyArgentina} - 6) AND ${hoyArgentina}`,
      );
    } else if (periodo === "30") {
      condiciones.push(
        `${fechaIngresoArgentina} BETWEEN (${hoyArgentina} - 29) AND ${hoyArgentina}`,
      );
    } else if (periodo === "personalizado") {
      if (req.query.desde) {
        params.push(req.query.desde);
        condiciones.push(`${fechaIngresoArgentina} >= $${params.length}::date`);
      }
      if (req.query.hasta) {
        params.push(req.query.hasta);
        condiciones.push(`${fechaIngresoArgentina} <= $${params.length}::date`);
      }
    }

    const filtro = condiciones.length ? condiciones.join(" AND ") : "TRUE";

    // Filtro del usuario en Control
const paramsControl = [...params];

const filtroUsuarioControl = esAdminControl
  ? "TRUE"
  : (() => {
      paramsControl.push(usuarioControl.id);
      return `v.id = $${paramsControl.length}`;
    })();

    const resumen = await pool.query(
      `
      WITH base_pre AS (
        SELECT
          cv.*,
          EXISTS (
            SELECT 1
            FROM crm_prospectos_comerciales p
            WHERE p.chatwoot_conversation_id = cv.chatwoot_conversation_id
              AND (
                p.demo_fecha IS NOT NULL
                OR p.estado IN ('demo_coordinada', 'demo_realizada')
                OR EXISTS (
                  SELECT 1
                  FROM historial_estados h
                  WHERE h.prospecto_id = p.id
                    AND h.estado_nuevo IN ('demo_coordinada', 'demo_realizada')
                )
              )
          ) AS llego_demo,
          EXISTS (
            SELECT 1
            FROM crm_prospectos_comerciales p
            WHERE p.chatwoot_conversation_id = cv.chatwoot_conversation_id
              AND (
                p.estado = 'confirmado'
                OR EXISTS (
                  SELECT 1
                  FROM historial_estados h
                  WHERE h.prospecto_id = p.id
                    AND h.estado_nuevo = 'confirmado'
                )
              )
          ) AS confirmado
        FROM crm_control_ventas_comercial cv
        WHERE ${filtro}
      ),
      base AS (
        SELECT
          base_pre.*,
          (
            COALESCE(base_pre.derivado, false) = true
            OR base_pre.llego_demo = true
            OR base_pre.confirmado = true
          ) AS derivado_efectivo
        FROM base_pre
      )
      SELECT
        COUNT(*)::int AS entraron,
        COUNT(*) FILTER (WHERE cv.origen = 'meta')::int AS meta,
        COUNT(*) FILTER (WHERE cv.origen = 'estados')::int AS estados,
        COUNT(*) FILTER (WHERE cv.origen = 'google')::int AS google,
        COUNT(*) FILTER (WHERE cv.origen = 'web')::int AS web,
        COUNT(*) FILTER (WHERE COALESCE(cv.origen, 'otro') = 'otro')::int AS sin_identificar,
        COUNT(*) FILTER (WHERE cv.respondio_cliente = false)::int AS no_respondieron,
        COUNT(*) FILTER (WHERE cv.clasificacion = 'consulta_erronea')::int AS consultas_erroneas,
        COUNT(*) FILTER (
          WHERE cv.respondio_cliente = true
            AND cv.derivado_efectivo = false
            AND COALESCE(cv.clasificacion, '') <> 'consulta_erronea'
        )::int AS no_avanzaron,        
        COUNT(*) FILTER (WHERE cv.derivado_efectivo = true)::int AS derivados,
        COUNT(*) FILTER (WHERE cv.llego_demo = true)::int AS llegaron_demo,
        COUNT(*) FILTER (WHERE cv.llego_demo = true AND cv.origen = 'meta')::int AS llegaron_demo_meta,
        COUNT(*) FILTER (WHERE cv.llego_demo = true AND cv.origen = 'google')::int AS llegaron_demo_google,
        COUNT(*) FILTER (WHERE cv.llego_demo = true AND cv.origen = 'web')::int AS llegaron_demo_web,
        COUNT(*) FILTER (WHERE cv.llego_demo = true AND COALESCE(cv.origen, 'otro') = 'otro')::int AS llegaron_demo_otro,
        COUNT(*) FILTER (WHERE cv.confirmado = true)::int AS confirmados,
        COUNT(*) FILTER (WHERE cv.confirmado = true AND cv.origen = 'meta')::int AS confirmados_meta,
        COUNT(*) FILTER (WHERE cv.confirmado = true AND cv.origen = 'google')::int AS confirmados_google,
        COUNT(*) FILTER (WHERE cv.confirmado = true AND cv.origen = 'web')::int AS confirmados_web,
        COUNT(*) FILTER (WHERE cv.confirmado = true AND COALESCE(cv.origen, 'otro') = 'otro')::int AS confirmados_otro,
        -- Desglose por origen: no respondieron
        COUNT(*) FILTER (
          WHERE cv.respondio_cliente = false
            AND cv.origen = 'meta'
        )::int AS no_respondieron_meta,
        COUNT(*) FILTER (
          WHERE cv.respondio_cliente = false
            AND cv.origen = 'estados'
        )::int AS no_respondieron_estados,

        COUNT(*) FILTER (
          WHERE cv.respondio_cliente = false
            AND cv.origen = 'google'
        )::int AS no_respondieron_google,

        COUNT(*) FILTER (
          WHERE cv.respondio_cliente = false
            AND cv.origen = 'web'
        )::int AS no_respondieron_web,

        COUNT(*) FILTER (
          WHERE cv.respondio_cliente = false
            AND COALESCE(cv.origen, 'otro') = 'otro'
        )::int AS no_respondieron_otro,

        -- Desglose por origen: consultas erróneas
        COUNT(*) FILTER (
          WHERE cv.clasificacion = 'consulta_erronea'
            AND cv.origen = 'meta'
        )::int AS consultas_erroneas_meta,
        COUNT(*) FILTER (
          WHERE cv.clasificacion = 'consulta_erronea'
            AND cv.origen = 'estados'
        )::int AS consultas_erroneas_estados,

        COUNT(*) FILTER (
          WHERE cv.clasificacion = 'consulta_erronea'
            AND cv.origen = 'google'
        )::int AS consultas_erroneas_google,

        COUNT(*) FILTER (
          WHERE cv.clasificacion = 'consulta_erronea'
            AND cv.origen = 'web'
        )::int AS consultas_erroneas_web,

        COUNT(*) FILTER (
          WHERE cv.clasificacion = 'consulta_erronea'
            AND COALESCE(cv.origen, 'otro') = 'otro'
        )::int AS consultas_erroneas_otro,

        -- Desglose por origen: no avanzaron
        COUNT(*) FILTER (
          WHERE cv.respondio_cliente = true
            AND cv.derivado_efectivo = false
            AND COALESCE(cv.clasificacion, '') <> 'consulta_erronea'
            AND cv.origen = 'meta'
        )::int AS no_avanzaron_meta,
        COUNT(*) FILTER (
          WHERE cv.respondio_cliente = true
            AND cv.derivado_efectivo = false
            AND COALESCE(cv.clasificacion, '') <> 'consulta_erronea'
            AND cv.origen = 'estados'
        )::int AS no_avanzaron_estados,

        COUNT(*) FILTER (
          WHERE cv.respondio_cliente = true
            AND cv.derivado_efectivo = false
            AND COALESCE(cv.clasificacion, '') <> 'consulta_erronea'
            AND cv.origen = 'google'
        )::int AS no_avanzaron_google,

        COUNT(*) FILTER (
          WHERE cv.respondio_cliente = true
            AND cv.derivado_efectivo = false
            AND COALESCE(cv.clasificacion, '') <> 'consulta_erronea'
            AND cv.origen = 'web'
        )::int AS no_avanzaron_web,

        COUNT(*) FILTER (
          WHERE cv.respondio_cliente = true
            AND cv.derivado_efectivo = false
            AND COALESCE(cv.clasificacion, '') <> 'consulta_erronea'
            AND COALESCE(cv.origen, 'otro') = 'otro'
        )::int AS no_avanzaron_otro,

        -- Desglose por origen: derivados
        COUNT(*) FILTER (
          WHERE cv.derivado_efectivo = true
            AND cv.origen = 'meta'
        )::int AS derivados_meta,
        COUNT(*) FILTER (
          WHERE cv.derivado_efectivo = true
            AND cv.origen = 'estados'
        )::int AS derivados_estados,

        COUNT(*) FILTER (
          WHERE cv.derivado_efectivo = true
            AND cv.origen = 'google'
        )::int AS derivados_google,

        COUNT(*) FILTER (
          WHERE cv.derivado_efectivo = true
            AND cv.origen = 'web'
        )::int AS derivados_web,

        COUNT(*) FILTER (
          WHERE cv.derivado_efectivo = true
            AND COALESCE(cv.origen, 'otro') = 'otro'
        )::int AS derivados_otro
      FROM base cv
      `,
      params,
    );

    // Pérdidas actuales, clasificadas por motivo y origen de ingreso.
    // Una conversación aporta como máximo un prospecto, para no duplicar recuentos.
    // No se filtra por fecha de cierre: se respeta el período de ingreso del control.
    const perdidasQuery = await pool.query(`
      SELECT
        CASE
          WHEN NULLIF(BTRIM(p.motivo_perdida), '') IS NULL THEN 'Sin motivo registrado'
          WHEN LOWER(BTRIM(p.motivo_perdida)) LIKE 'otro:%' THEN 'Otro'
          ELSE BTRIM(p.motivo_perdida)
        END AS motivo,
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE cv.origen = 'meta')::int AS meta,
        COUNT(*) FILTER (WHERE cv.origen = 'estados')::int AS estados,
        COUNT(*) FILTER (WHERE cv.origen = 'google')::int AS google,
        COUNT(*) FILTER (WHERE cv.origen = 'web')::int AS web,
        COUNT(*) FILTER (WHERE cv.origen IS NULL OR cv.origen NOT IN ('meta', 'google', 'web', 'estados'))::int AS otro
      FROM crm_control_ventas_comercial cv
      JOIN LATERAL (
        SELECT p.id, p.estado, p.motivo_perdida, p.demo_fecha
        FROM crm_prospectos_comerciales p
        WHERE p.chatwoot_conversation_id = cv.chatwoot_conversation_id
        ORDER BY p.actualizado_en DESC NULLS LAST, p.id DESC
        LIMIT 1
      ) p ON TRUE
      WHERE ${filtro} AND p.estado = 'perdido'
        AND (
          cv.derivado = TRUE OR p.demo_fecha IS NOT NULL
          OR EXISTS (
            SELECT 1 FROM historial_estados h
            WHERE h.prospecto_id = p.id
              AND h.estado_nuevo IN ('demo_coordinada','demo_realizada','prueba','confirmado')
          )
        )
      GROUP BY 1
      ORDER BY COUNT(*) DESC, motivo ASC
    `, params);
    const perdidasPorMotivo = perdidasQuery.rows;
    const perdidasTotales = perdidasPorMotivo.reduce((a, r) => a + r.total, 0);
    const perdidasPorOrigen = {
      meta: perdidasPorMotivo.reduce((a, r) => a + r.meta, 0),
      estados: perdidasPorMotivo.reduce((a, r) => a + r.estados, 0),
      google: perdidasPorMotivo.reduce((a, r) => a + r.google, 0),
      web: perdidasPorMotivo.reduce((a, r) => a + r.web, 0),
      otro: perdidasPorMotivo.reduce((a, r) => a + r.otro, 0),
    };

    const stats = resumen.rows[0] || {
      entraron: 0, meta: 0, google: 0, web: 0, estados: 0, sin_identificar: 0, no_respondieron: 0,
      consultas_erroneas: 0, no_avanzaron: 0, derivados: 0, llegaron_demo: 0, confirmados: 0,
      llegaron_demo_meta: 0, llegaron_demo_google: 0, llegaron_demo_web: 0, llegaron_demo_otro: 0,
      confirmados_meta: 0, confirmados_google: 0, confirmados_web: 0, confirmados_otro: 0,
    };

// Gestión comercial: cada derivación se ubica en una ÚNICA etapa ACTUAL.
// La respuesta del prospecto posterior a la atención humana se registra desde
// esta versión. Los historiales sin ese dato quedan en "En seguimiento", nunca
// se clasifican automáticamente como personas que no respondieron.
const gestionQuery = await pool.query(`
  WITH base AS (
    SELECT cv.*,
      p.estado AS estado_prospecto,
      p.demo_fecha AS fecha_demo,
      (
        cv.derivado = true
        OR p.demo_fecha IS NOT NULL
        OR p.estado IN ('demo_coordinada','demo_realizada','prueba','confirmado')
        OR EXISTS (
          SELECT 1 FROM historial_estados h WHERE h.prospecto_id = p.id
          AND h.estado_nuevo IN ('demo_coordinada','demo_realizada','prueba','confirmado')
        )
      ) AS efectivamente_derivado
    FROM crm_control_ventas_comercial cv
    LEFT JOIN LATERAL (
      SELECT p.id, p.estado, p.demo_fecha
      FROM crm_prospectos_comerciales p
      WHERE p.chatwoot_conversation_id = cv.chatwoot_conversation_id
      ORDER BY p.actualizado_en DESC NULLS LAST, p.id DESC
      LIMIT 1
    ) p ON TRUE
    WHERE ${filtro}
  ), clasificados AS (
    SELECT CASE
      WHEN estado_prospecto = 'confirmado' THEN 'confirmados'
      WHEN estado_prospecto = 'perdido' THEN 'perdidos'
      WHEN estado_prospecto = 'prueba' THEN 'prueba'
      WHEN estado_prospecto = 'demo_realizada' THEN 'demo_realizada'
      WHEN estado_prospecto = 'demo_coordinada' OR fecha_demo IS NOT NULL THEN 'demo_coordinada'
      WHEN fecha_primera_respuesta_vendedor IS NULL THEN 'sin_atender'
      ELSE 'en_seguimiento'
    END AS etapa
    FROM base
    WHERE efectivamente_derivado
  )
  SELECT etapa, COUNT(*)::int AS cantidad
  FROM clasificados
  GROUP BY etapa
`, params);
const gestion = Object.fromEntries([
  'sin_atender', 'en_seguimiento',
  'demo_coordinada', 'demo_realizada', 'prueba', 'confirmados', 'perdidos'
].map(etapa => [etapa, 0]));
for (const fila of gestionQuery.rows) gestion[fila.etapa] = Number(fila.cantidad);
const totalGestion = Object.values(gestion).reduce((a, b) => a + b, 0);

const paramsEmbudo = [...params];
if (esVendedorControl) paramsEmbudo.push(usuarioControl.id);
const filtroVendedorEmbudo = esVendedorControl
  ? `v.id = $${paramsEmbudo.length}` : 'TRUE';
const embudoVendedores = await pool.query(`
  WITH vendedores AS (
    SELECT id, nombre FROM usuarios
    WHERE activo = TRUE AND id <> 12 AND rol IN ('vendedor','admin')
  ), datos AS (
    SELECT v.id AS vendedor_id, v.nombre AS vendedor, cv.id,
      (
        COALESCE(cv.derivado, FALSE) = TRUE
        OR p.demo_fecha IS NOT NULL
        OR p.estado IN ('demo_coordinada','demo_realizada','prueba','confirmado')
        OR EXISTS (
          SELECT 1 FROM historial_estados h WHERE h.prospecto_id = p.id
          AND h.estado_nuevo IN ('demo_coordinada','demo_realizada','prueba','confirmado')
        )
      ) AS derivado_efectivo,
      (
        p.demo_fecha IS NOT NULL OR p.estado IN ('demo_coordinada','demo_realizada')
        OR EXISTS (
          SELECT 1 FROM historial_estados h
          WHERE h.prospecto_id = p.id AND h.estado_nuevo IN ('demo_coordinada','demo_realizada')
        )
      ) AS paso_demo_coordinada,
      (
        p.estado = 'demo_realizada' OR EXISTS (
          SELECT 1 FROM historial_estados h
          WHERE h.prospecto_id = p.id AND h.estado_nuevo = 'demo_realizada'
        )
      ) AS paso_demo_realizada,
      p.estado = 'confirmado' AS confirmado_actual,
      p.estado = 'perdido' AS perdido_actual
    FROM crm_control_ventas_comercial cv
    LEFT JOIN LATERAL (
      SELECT p.* FROM crm_prospectos_comerciales p
      WHERE p.chatwoot_conversation_id = cv.chatwoot_conversation_id
      ORDER BY p.actualizado_en DESC NULLS LAST, p.id DESC LIMIT 1
    ) p ON TRUE
    JOIN vendedores v ON v.id = COALESCE(p.demo_responsable, p.creado_por, cv.vendedor_id)
    WHERE ${filtro} AND ${filtroVendedorEmbudo}
  )
  SELECT vendedor_id, vendedor,
    COUNT(*) FILTER (WHERE derivado_efectivo)::int AS derivados,
    COUNT(*) FILTER (WHERE derivado_efectivo AND paso_demo_coordinada)::int AS demos_coordinadas,
    COUNT(*) FILTER (WHERE derivado_efectivo AND paso_demo_realizada)::int AS demos_realizadas,
    COUNT(*) FILTER (WHERE derivado_efectivo AND confirmado_actual)::int AS confirmados,
    COUNT(*) FILTER (WHERE derivado_efectivo AND perdido_actual)::int AS perdidos
  FROM datos
  GROUP BY vendedor_id, vendedor ORDER BY vendedor
`, paramsEmbudo);

const paramsResumenVendedores = [...params];
if (!esAdminControl) paramsResumenVendedores.push(usuarioControl.id);
const filtroUsuarioResumen = esAdminControl
  ? 'TRUE' : `v.id = $${paramsResumenVendedores.length}`;

const rendimiento = await pool.query(`
  WITH vendedores AS (
    SELECT u.id, u.nombre FROM usuarios u
    WHERE u.activo = TRUE AND u.rol = 'vendedor' AND u.id <> 12
  )
  SELECT v.nombre AS vendedor,
    COUNT(cv.id) FILTER (
      WHERE cv.derivado = TRUE AND cv.fecha_derivacion IS NOT NULL
    )::int AS derivados,
    COUNT(cv.id) FILTER (
      WHERE cv.derivado = TRUE AND cv.fecha_derivacion IS NOT NULL
        AND cv.fecha_primera_respuesta_vendedor IS NOT NULL
    )::int AS respondidos,
    COUNT(cv.id) FILTER (
      WHERE cv.derivado = TRUE AND cv.fecha_inicio_espera_vendedor IS NOT NULL
    )::int AS pendientes,
    ROUND(AVG(EXTRACT(EPOCH FROM (
      cv.fecha_primera_respuesta_vendedor - cv.fecha_derivacion
    )) / 60) FILTER (
      WHERE cv.derivado = TRUE AND cv.fecha_derivacion IS NOT NULL
        AND cv.fecha_primera_respuesta_vendedor IS NOT NULL
        AND cv.fecha_primera_respuesta_vendedor >= cv.fecha_derivacion
    ))::int AS promedio_minutos
  FROM vendedores v
  LEFT JOIN crm_control_ventas_comercial cv ON cv.vendedor_id = v.id AND ${filtro}
  WHERE ${filtroUsuarioResumen}
  GROUP BY v.id, v.nombre ORDER BY v.nombre
`, paramsResumenVendedores);

// Necesitan atención: solamente derivados SIN ninguna respuesta humana.
// No reabrir alertas por agradecimientos o mensajes posteriores a la atención.
const alertasCandidatas = await pool.query(`
  SELECT cv.chatwoot_conversation_id,
    v.nombre AS vendedor, cv.fecha_derivacion,
    cv.fecha_inicio_espera_vendedor, cv.fecha_primera_respuesta_vendedor,
    p.contacto, p.telefono
  FROM crm_control_ventas_comercial cv
  JOIN usuarios v ON v.id = cv.vendedor_id
    AND v.activo = TRUE AND v.rol = 'vendedor' AND v.id <> 12
  LEFT JOIN LATERAL (
    SELECT p.contacto, p.telefono, p.estado FROM crm_prospectos_comerciales p
    WHERE p.chatwoot_conversation_id = cv.chatwoot_conversation_id
    ORDER BY p.actualizado_en DESC NULLS LAST, p.id DESC LIMIT 1
  ) p ON TRUE
  WHERE ${filtro} AND ${filtroUsuarioResumen}
    AND cv.derivado = TRUE
    AND cv.fecha_inicio_espera_vendedor IS NOT NULL
    AND (cv.fecha_primera_respuesta_vendedor IS NULL
         OR cv.fecha_inicio_espera_vendedor > cv.fecha_primera_respuesta_vendedor)
    AND COALESCE(p.estado, 'prospecto') NOT IN ('confirmado', 'perdido', 'demo_coordinada', 'demo_realizada')
  ORDER BY cv.fecha_inicio_espera_vendedor ASC
  LIMIT 100
`, paramsResumenVendedores);

    // "Necesitan atención" usa el mismo horario laboral que el bot (9-17, lun-vie).
    const alertasActuales = alertasCandidatas.rows.map((alerta) => ({
      ...alerta,
      minutos_espera: businessMinutesBetween(alerta.fecha_inicio_espera_vendedor),
    }));

    const pendientesPorVendedor = new Map();
    for (const a of alertasActuales) {
      pendientesPorVendedor.set(
        a.vendedor,
        (pendientesPorVendedor.get(a.vendedor) || 0) + 1,
      );
    }

    const porcentaje = (cantidad, total) =>
      total ? Math.round((Number(cantidad) / Number(total)) * 100) : 0;

    const filasPerdidas = perdidasPorMotivo.length
      ? perdidasPorMotivo.map((r) => `
          <tr>
            <td class="control-seller-name" data-label="Motivo">${esc(r.motivo)}</td>
            <td class="control-number" data-label="Meta">${r.meta}</td>
            <td class="control-number" data-label="Estados">${r.estados}</td>
            <td class="control-number" data-label="Google">${r.google}</td>
            <td class="control-number" data-label="Web">${r.web}</td>
            <td class="control-number" data-label="Sin identificar / otro">${r.otro}</td>
            <td class="control-number" data-label="Total"><strong>${r.total}</strong>
              <span class="control-table-percent">(${porcentaje(r.total, perdidasTotales)}%)</span></td>
          </tr>`).join("")
      : `<tr><td colspan="7" class="control-empty">No hay prospectos marcados como perdidos para este período.</td></tr>`;

    const tiempo = (minutos) => {
      const n = Math.max(0, Number(minutos || 0));
      if (n < 60) return `${n} min`;
      const horas = Math.floor(n / 60);
      const resto = n % 60;
      return resto ? `${horas} h ${resto} min` : `${horas} h`;
    };

    const porcentajeEmbudo = (cantidad, total) =>
      total > 0
        ? Math.round((Number(cantidad) / Number(total)) * 100)
        : 0;

    const filasEmbudo = embudoVendedores.rows
      .map((r) => `
        <tr>
          <td class="control-seller-name" data-label="Vendedor">
            ${esc(r.vendedor)}
          </td>

          <td class="control-number" data-label="Derivados">
            ${r.derivados}
          </td>

          <td class="control-number" data-label="Demo coordinada">
          <strong>${r.demos_coordinadas}</strong>
          <span class="control-table-percent">
            (${porcentajeEmbudo(r.demos_coordinadas, r.derivados)}%)
          </span>
          </td>

          <td class="control-number" data-label="Demo realizada">
            <strong>${r.demos_realizadas}</strong>
            <span class="control-table-percent">
            (${porcentajeEmbudo(r.demos_realizadas, r.derivados)}%)           
            </span>
          </td>

          <td class="control-number" data-label="Confirmados">
            <strong>${r.confirmados}</strong>
            <span class="control-table-percent">
              (${porcentajeEmbudo(r.confirmados, r.derivados)}%)
            </span>
          </td>

          <td class="control-number" data-label="Perdidos">
            <strong>${r.perdidos}</strong>
            <span class="control-table-percent">
              (${porcentajeEmbudo(r.perdidos, r.derivados)}%)
            </span>
          </td>
        </tr>
      `)
      .join("");

      const filasRendimiento = rendimiento.rows.map((r) => `
        <tr>
          <td class="control-seller-name" data-label="Vendedor">
            ${esc(r.vendedor)}
          </td>

          <td class="control-number" data-label="Derivados">
            ${r.derivados}
          </td>

          <td class="control-number" data-label="Respondidos">
            ${r.respondidos}
          </td>

          <td class="control-number" data-label="Pendientes">
            ${r.pendientes}
          </td>

          <td data-label="Promedio respuesta">
            <strong>${formatearMinutos(r.promedio_minutos)}</strong>
          </td>
        </tr>
      `).join("");

    const filasAlertas = alertasActuales.length
      ? alertasActuales.map((a) => `
          <div class="control-alert-item">
            <div>
            <strong>${esc(a.contacto || `Conversación #${a.chatwoot_conversation_id}`)}</strong>

            <div class="control-alert-sub">
              ${a.telefono ? `📞 ${esc(a.telefono)} · ` : ""}
              Conversación #${a.chatwoot_conversation_id}
            </div>

            <div class="control-alert-sub">
              Responsable: ${esc(a.vendedor)}
            </div>
            </div>
            <div class="control-alert-time">${tiempo(a.minutos_espera)} laborales sin respuesta</div>
          </div>
        `).join("")
      : `
          <div class="control-empty">
            <i class="ti ti-circle-check"></i>
            No hay derivaciones pendientes de respuesta.
          </div>
        `;

    res.send(layout("Control de ventas", `
      <div class="page-header">
        <div>
          <h1 class="page-title">Control de ventas</h1>
          <p class="page-sub">Seguimiento del canal comercial y atención de prospectos.</p>
        </div>
      </div>

      <form method="GET" action="/control" class="control-period-form">
        <div class="control-period-buttons" role="group" aria-label="Período rápido">
          <button name="periodo" value="hoy" class="btn ${periodo === "hoy" ? "btn-primary" : "btn-secondary"}">Hoy</button>
          <button name="periodo" value="7" class="btn ${periodo === "7" ? "btn-primary" : "btn-secondary"}">7 días</button>
          <button name="periodo" value="30" class="btn ${periodo === "30" ? "btn-primary" : "btn-secondary"}">30 días</button>
        </div>
        <div class="control-period-dates">
          <label>Desde<input type="date" name="desde" value="${req.query.desde || ""}"></label>
          <label>Hasta<input type="date" name="hasta" value="${req.query.hasta || ""}"></label>
          <button type="submit" name="periodo" value="personalizado" class="btn btn-secondary">Aplicar fechas</button>
        </div>
      </form>

${esAdminControl ? `
  <section class="control-flow-section" aria-labelledby="origen-titulo">
    <div class="control-phase-header">
      <div class="control-phase-number">01</div>
      <div><h2 id="origen-titulo">Origen de los contactos</h2>
        <p>Contactos ingresados durante el período seleccionado.</p></div>
    </div>
    <div class="control-stats-grid control-stats-grid-four">
      ${renderControlStatCard({title:'Entraron', value:stats.entraron, description:'Total de contactos recibidos',cardClass:'stat-total'})}
      ${renderControlStatCard({title:'Meta',value:stats.meta, description:`${porcentaje(stats.meta,stats.entraron)}% del total · Facebook e Instagram`,cardClass:'stat-meta'})}
      ${renderControlStatCard({title:'Anuncio en estados',value:stats.estados, description:`${porcentaje(stats.estados,stats.entraron)}% del total · WhatsApp Estados`,cardClass:'stat-meta'})}
      ${renderControlStatCard({title:'Google / Web', value:Number(stats.google||0)+Number(stats.web||0), description:`${porcentaje(Number(stats.google||0)+Number(stats.web||0),stats.entraron)}% del total`,cardClass:'stat-google'})}
      ${renderControlStatCard({title:'Sin identificar',value:stats.sin_identificar||0,description:`${porcentaje(stats.sin_identificar||0,stats.entraron)}% del total`,cardClass:'stat-other'})}
    </div>
  </section>

  <section class="control-flow-section" aria-labelledby="bot-titulo">
    <div class="control-phase-header">
      <div class="control-phase-number">02</div>
      <div><h2 id="bot-titulo">Resultado del bot</h2>
        <p>Desde el primer mensaje hasta la derivación. Acá termina la etapa automática.</p></div>
    </div>
    <div class="control-stats-grid control-results-grid">
      ${renderResultCard({
        title:'No respondieron',value:stats.no_respondieron,
        description:`${porcentaje(stats.no_respondieron,stats.entraron)}% del total · Sin respuesta al primer mensaje`,
        cardClass:'stat-no-response',
        breakdown:{meta:stats.no_respondieron_meta,estados:stats.no_respondieron_estados,google:stats.no_respondieron_google,web:stats.no_respondieron_web,otro:stats.no_respondieron_otro},
        denominators:{meta:stats.meta,estados:stats.estados,google:stats.google,web:stats.web,otro:stats.sin_identificar},
      })}
      ${renderResultCard({
        title:'Consultas erróneas',value:stats.consultas_erroneas,
        description:`${porcentaje(stats.consultas_erroneas,stats.entraron)}% del total · Consultas ajenas a ventas`,
        cardClass:'stat-error',
        breakdown:{meta:stats.consultas_erroneas_meta,estados:stats.consultas_erroneas_estados,google:stats.consultas_erroneas_google,web:stats.consultas_erroneas_web,otro:stats.consultas_erroneas_otro},
        denominators:{meta:stats.meta,estados:stats.estados,google:stats.google,web:stats.web,otro:stats.sin_identificar},
      })}
      ${renderResultCard({
        title:'No avanzaron',value:stats.no_avanzaron,
        description:`${porcentaje(stats.no_avanzaron,stats.entraron)}% del total · Respondieron, sin derivación`,
        cardClass:'stat-no-advance',
        breakdown:{meta:stats.no_avanzaron_meta,estados:stats.no_avanzaron_estados,google:stats.no_avanzaron_google,web:stats.no_avanzaron_web,otro:stats.no_avanzaron_otro},
        denominators:{meta:stats.meta,estados:stats.estados,google:stats.google,web:stats.web,otro:stats.sin_identificar},
      })}
      ${renderResultCard({
        title:'Derivados',value:stats.derivados,
        description:`${porcentaje(stats.derivados,stats.entraron)}% del total · Pasaron a atención humana`,
        cardClass:'stat-derived control-stat-highlight',
        breakdown:{meta:stats.derivados_meta,estados:stats.derivados_estados,google:stats.derivados_google,web:stats.derivados_web,otro:stats.derivados_otro},
        denominators:{meta:stats.meta,estados:stats.estados,google:stats.google,web:stats.web,otro:stats.sin_identificar},
      })}
    </div>
  </section>

  <section class="control-flow-section" aria-labelledby="gestion-titulo">
    <div class="control-phase-header">
      <div class="control-phase-number">03</div>
      <div><h2 id="gestion-titulo">Gestiones comerciales</h2>
        <p>Situación actual de los derivados del período. Cada prospecto se cuenta una sola vez.</p></div>
      <div class="control-phase-total">${totalGestion} derivados evaluados</div>
    </div>
    <div class="control-stats-grid control-management-grid">
      ${renderControlStatCard({title:'Sin atender', value:gestion.sin_atender,description:`${formatConversionRate(gestion.sin_atender,totalGestion)} de derivados · Sin primera respuesta humana`,cardClass:'stat-no-response'})}
      ${renderControlStatCard({title:'En conversación', value:gestion.en_seguimiento,description:`${formatConversionRate(gestion.en_seguimiento,totalGestion)} · Atendidos por un vendedor, sin otro estado comercial registrado`,cardClass:'stat-other'})}
      ${renderControlStatCard({title:'Demo coordinada', value:gestion.demo_coordinada,description:`${formatConversionRate(gestion.demo_coordinada,totalGestion)} · Pendiente de realizar`,cardClass:'stat-google'})}
      ${renderControlStatCard({title:'Demo realizada', value:gestion.demo_realizada,description:`${formatConversionRate(gestion.demo_realizada,totalGestion)} · Pendiente de próximo paso`,cardClass:'stat-meta'})}
      ${renderControlStatCard({title:'Prueba', value:gestion.prueba,description:`${formatConversionRate(gestion.prueba,totalGestion)} · Pruebas activadas (7 días)`,cardClass:'stat-google'})}
      ${renderControlStatCard({title:'Confirmados', value:gestion.confirmados,description:`${formatConversionRate(gestion.confirmados,totalGestion)} · Contratación confirmada`,cardClass:'stat-confirmed'})}
      ${renderControlStatCard({title:'Perdidos', value:gestion.perdidos,description:`${formatConversionRate(gestion.perdidos,totalGestion)} · Cierre negativo`,cardClass:'stat-error'})}
    </div>

    <div class="control-alert-inline">
      <div class="control-section-header">
        <div><h3><i class="ti ti-bell"></i> Necesitan atención</h3>
          <p>Mensajes pendientes de respuesta humana dentro del período. También puede haber conversaciones previamente atendidas.</p>
        </div>
        <span class="control-alert-count">${alertasActuales.length}</span>
      </div>
      <div class="control-alert-list">${filasAlertas}</div>
    </div>
  </section>

  <section class="control-section">
    <div class="control-section-header">
      <div>
        <h2><i class="ti ti-chart-bar"></i> Prospectos perdidos por motivo y origen</h2>
        <p>Estado actual perdido entre los contactos que ingresaron durante el período; no incluye los que solo dejaron de responder al bot.</p>
      </div>
      <strong>${perdidasTotales} perdidos</strong>
    </div>
    <div class="control-performance-wrap">
      <table class="control-performance-table">
        <thead><tr><th>Motivo de pérdida</th><th>Meta</th><th>Estados</th><th>Google</th><th>Web</th><th>Sin identificar / otro</th><th>Total</th></tr></thead>
        <tbody>${filasPerdidas}
          ${perdidasPorMotivo.length ? `<tr class="control-totals-row">
            <td data-label="Motivo"><strong>Total</strong></td>
            <td data-label="Meta">${perdidasPorOrigen.meta}</td>
            <td data-label="Estados">${perdidasPorOrigen.estados}</td>
            <td data-label="Google">${perdidasPorOrigen.google}</td>
            <td data-label="Web">${perdidasPorOrigen.web}</td>
            <td data-label="Sin identificar / otro">${perdidasPorOrigen.otro}</td>
            <td data-label="Total"><strong>${perdidasTotales}</strong></td>
          </tr>` : ""}
        </tbody>
      </table>
    </div>
  </section>
` : `
  <!-- VENDEDOR: solo promedio propio -->
  <div class="control-mini-title">Mi atención comercial</div>

  <div class="control-stats-grid control-stats-grid-four">
    <div class="control-stat-card stat-total">
      <div class="control-stat-value">
        ${formatearMinutos(rendimiento.rows[0]?.promedio_minutos)}
      </div>
      <div class="control-stat-title">Promedio de respuesta</div>
      <div class="control-stat-desc">Tiempo promedio hasta tu primera respuesta</div>
    </div>
  </div>
`}

${!esAdminControl ? `<div class="control-section">
  <div class="control-section-header"><div><h2>Necesitan atención</h2><p>Solo prospectos derivados sin primera atención humana.</p></div>
  <span class="control-alert-count">${alertasActuales.length}</span></div>
  <div class="control-alert-list">${filasAlertas}</div>
</div>` : ""}

<div class="control-section">
  <div class="control-section-header">
    <div>
      <h2>
        ${esAdminControl
          ? "Seguimiento comercial por vendedor"
          : "Mi seguimiento comercial"}
      </h2>

      <p>
      Contactos que ingresaron en el período elegido. Las demos son etapas alcanzadas; Confirmados y Perdidos son estados actuales. Los porcentajes se calculan sobre los derivados de cada vendedor.
      </p>
    </div>
  </div>

  <div class="control-performance-wrap">
    <table class="control-performance-table">
      <thead>
        <tr>
          <th>${esAdminControl ? "Vendedor" : "Responsable"}</th>
          <th>Derivados</th>
          <th>Demo coordinada</th>
          <th>Demo realizada</th>
          <th>Confirmados</th>
          <th>Perdidos</th>
        </tr>
      </thead>

      <tbody>
        ${
          filasEmbudo ||
          `
            <tr>
              <td colspan="6" class="control-empty">
                No hay actividad comercial para este período.
              </td>
            </tr>
          `
        }
      </tbody>
    </table>
  </div>
</div>

${esAdminControl ? `
  <div class="control-section">
    <div class="control-section-header">
      <div>
        <h2>Respuesta de vendedores</h2>
        <p>
          Derivaciones del período seleccionado. La media de la primera respuesta se muestra en horas corridas; «Pendientes» son conversaciones con mensajes sin contestar y pueden haber sido respondidas anteriormente.
        </p>
      </div>
    </div>

    <div class="control-performance-wrap">
      <table class="control-performance-table">
        <thead>
          <tr>
            <th>Vendedor</th>
            <th>Derivados</th>
            <th>Respondidos</th>
            <th>Pendientes</th>
            <th>Promedio respuesta</th>
          </tr>
        </thead>
        <tbody>
          ${filasRendimiento}
        </tbody>
      </table>
    </div>
  </div>
` : ""}

    `, req));
  } catch (err) {
    console.error("Error cargando control de ventas:", err);
    res.status(500).send(layout("Error", `<div class="alert alert-error">No se pudo cargar el panel de control.</div>`, req));
  }
});

module.exports = router;
