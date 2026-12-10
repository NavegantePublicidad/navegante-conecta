import cron from "node-cron";
import { pool, logEvent } from "./db.js";
import { clients } from "./clients/index.js";
import { sendWaCloudDetailed, WINDOW_ERRORS } from "./channels/wacloud.js";

// Texto del reporte del día (hora local del cliente). No envía nada: lo usa el cron y GET /admin/report/:slug.
export async function buildReport(client) {
  const q = (sql, p = []) => pool.query(sql, p).then(r => r.rows);
  // "Hoy" se compara en la zona del cliente (antes se usaba la fecha UTC y a las 20:00 de Monterrey ya era mañana en UTC).
  const hoy = `(created_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date`;
  const [msgs] = await q(`SELECT count(*)::int AS n FROM events WHERE client_slug=$1 AND kind='respuesta' AND ${hoy}`, [client.slug, client.timezone]);
  const citas = await q(`SELECT data FROM events WHERE client_slug=$1 AND kind='cita' AND ${hoy}`, [client.slug, client.timezone]);
  const pedidos = await q(`SELECT id, data FROM events WHERE client_slug=$1 AND kind='pedido' AND ${hoy}`, [client.slug, client.timezone]);
  const pend = await q(`SELECT id, kind, summary FROM pending_actions WHERE client_slug=$1 AND status='open' ORDER BY id`, [client.slug]);
  const [streak] = await q(`SELECT count(DISTINCT (created_at AT TIME ZONE $2)::date)::int AS d FROM events WHERE client_slug=$1 AND kind='respuesta' AND created_at > now() - interval '30 days'`, [client.slug, client.timezone]);

  const fecha = new Date().toLocaleDateString("es-MX", { timeZone: client.timezone, weekday: "long", day: "numeric", month: "long" });
  const L = [`🏍️ *Reporte del día · ${fecha}*`, `💬 Mensajes respondidos: ${msgs.n}`];
  L.push(citas.length ? `📅 Citas nuevas: ${citas.length} → ${citas.map(c => `${c.data.nombre} (${c.data.moto}) ${c.data.fecha_hora}`).join(" · ")}` : `📅 Citas nuevas: 0`);
  L.push(pedidos.length ? `🛒 Pedidos: ${pedidos.length} → ${pedidos.map(p => `#${String(p.id).padStart(4, "0")} ${p.data.nombre} $${Number(p.data.total).toLocaleString("es-MX")}`).join(" · ")}` : `🛒 Pedidos: 0`);
  if (pend.length) L.push(`⚠️ Pendientes tuyos: ${pend.length}\n` + pend.map(p => `  #${p.id} (${p.kind}): ${p.summary.slice(0, 80)}`).join("\n") + `\nResponde con el número para ver el caso.`);
  else L.push(`✅ Sin pendientes para ti.`);
  L.push(`🔥 Días activos este mes: ${streak.d}`);
  return L.join("\n");
}

// Envía el reporte por texto libre. Si la ventana de 24 h está cerrada se registra y NO se reintenta.
// TODO(plantilla): cuando Meta apruebe una plantilla de utilidad para el reporte (p. ej. "reporte_diario" con
// variables), mandar la plantilla en lugar de texto libre; así llega aunque el dueño no haya escrito en 24 h.
export async function dailyReport(client) {
  if (!client.owner_phone) { await logEvent(client.slug, "reporte_omitido", { motivo: "sin owner_phone" }); return { enviado: false, motivo: "sin owner_phone" }; }
  const text = await buildReport(client);
  const r = await sendWaCloudDetailed(client.owner_phone, text);
  if (r.error && WINDOW_ERRORS.has(r.error.code)) {
    await logEvent(client.slug, "reporte_fallido", { motivo: "ventana_24h", code: r.error.code, origen: "respuesta" });
    console.warn(`[report] ${client.slug}: ventana de 24 h cerrada (#${r.error.code}); no se reintenta`);
    return { enviado: false, motivo: "ventana_24h", code: r.error.code };
  }
  if (r.error || !r.wamid) {
    await logEvent(client.slug, "reporte_fallido", { motivo: "error_envio", status: r.status, code: r.error?.code ?? null });
    return { enviado: false, motivo: "error_envio", status: r.status, code: r.error?.code ?? null };
  }
  // El wamid permite ligar un status "failed" posterior (/webhooks/wa) a este reporte.
  await logEvent(client.slug, "reporte_enviado", { wamid: r.wamid });
  return { enviado: true, wamid: r.wamid };
}

// Llamado desde /webhooks/wa cuando un mensaje nuestro falla de forma asíncrona.
export async function reportStatusFailed(wamid, err) {
  if (!wamid) return null;
  const { rows } = await pool.query(`SELECT client_slug FROM events WHERE kind='reporte_enviado' AND data->>'wamid'=$1 LIMIT 1`, [wamid]);
  if (!rows[0]) return null;
  const motivo = WINDOW_ERRORS.has(err?.code) ? "ventana_24h" : "error_entrega";
  await logEvent(rows[0].client_slug, "reporte_fallido", { motivo, code: err?.code ?? null, wamid, origen: "status" });
  return { client_slug: rows[0].client_slug, motivo };
}

export function scheduleReports() {
  for (const client of Object.values(clients)) {
    cron.schedule("0 20 * * *", () => dailyReport(client).catch(e => console.error("[report]", e)), { timezone: client.timezone });
  }
}
