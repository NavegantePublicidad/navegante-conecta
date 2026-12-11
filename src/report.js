import cron from "node-cron";
import { pool, logEvent, getDashboardKey } from "./db.js";
import { clients } from "./clients/index.js";
import { sendWaCloudDetailed, sendWaCloudTemplate, templateStatus, WINDOW_ERRORS } from "./channels/wacloud.js";

// Plantilla de utilidad en la WABA de Navegante (id 1184953277383672). Cuerpo:
// "🏍️ Reporte de hoy, {{1}} / 💬 Mensajes: {{2}} · 📅 Citas: {{3}} · 🛒 Pedidos: {{4}} / ⚠️ Pendientes tuyos: {{5}} /
//  Responde con el número del pendiente y tu respuesta, o abre tu tablero: {{6}} / — Navegante"
export const TEMPLATE = { name: "reporte_diario", language: "es_MX" };

// Datos del reporte del día (hora local del cliente). No envía nada.
async function reportData(client) {
  const q = (sql, p = []) => pool.query(sql, p).then(r => r.rows);
  // "Hoy" se compara en la zona del cliente (antes se usaba la fecha UTC y a las 20:00 de Monterrey ya era mañana en UTC).
  const hoy = `(created_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date`;
  const [[msgs], citas, pedidos, pend, [streak]] = await Promise.all([
    q(`SELECT count(*)::int AS n FROM events WHERE client_slug=$1 AND kind='respuesta' AND ${hoy}`, [client.slug, client.timezone]),
    q(`SELECT data FROM events WHERE client_slug=$1 AND kind='cita' AND ${hoy}`, [client.slug, client.timezone]),
    q(`SELECT id, data FROM events WHERE client_slug=$1 AND kind='pedido' AND ${hoy}`, [client.slug, client.timezone]),
    q(`SELECT id, kind, summary FROM pending_actions WHERE client_slug=$1 AND status='open' ORDER BY id`, [client.slug]),
    q(`SELECT count(DISTINCT (created_at AT TIME ZONE $2)::date)::int AS d FROM events WHERE client_slug=$1 AND kind='respuesta' AND created_at > now() - interval '30 days'`, [client.slug, client.timezone]),
  ]);
  return { msgs: msgs.n, citas, pedidos, pend, streak: streak.d };
}

// Texto libre del reporte (fallback cuando la plantilla no está aprobada). Lo usa también GET /admin/report/:slug.
export async function buildReport(client, d) {
  d ??= await reportData(client);
  const fecha = new Date().toLocaleDateString("es-MX", { timeZone: client.timezone, weekday: "long", day: "numeric", month: "long" });
  const L = [`🏍️ *Reporte del día · ${fecha}*`, `💬 Mensajes respondidos: ${d.msgs}`];
  L.push(d.citas.length ? `📅 Citas nuevas: ${d.citas.length} → ${d.citas.map(c => `${c.data.nombre} (${c.data.moto}) ${c.data.fecha_hora}`).join(" · ")}` : `📅 Citas nuevas: 0`);
  L.push(d.pedidos.length ? `🛒 Pedidos: ${d.pedidos.length} → ${d.pedidos.map(p => `#${String(p.id).padStart(4, "0")} ${p.data.nombre} $${Number(p.data.total).toLocaleString("es-MX")}`).join(" · ")}` : `🛒 Pedidos: 0`);
  if (d.pend.length) L.push(`⚠️ Pendientes tuyos: ${d.pend.length}\n` + d.pend.map(p => `  #${p.id} (${p.kind}): ${p.summary.slice(0, 80)}`).join("\n") + `\nResponde con el número para ver el caso.`);
  else L.push(`✅ Sin pendientes para ti.`);
  L.push(`🔥 Días activos este mes: ${d.streak}`);
  return L.join("\n");
}

// Meta no acepta saltos de línea, tabs ni más de 4 espacios seguidos en un parámetro, ni parámetros vacíos.
const param = (v, max = 200) => { const t = String(v ?? "").replace(/[\n\r\t]+/g, " ").replace(/ {2,}/g, " ").trim(); return (t.length > max ? t.slice(0, max - 1) + "…" : t) || "-"; };

// Parámetros {{1}}..{{6}} de la plantilla, en orden. {{6}} = tablero del cliente con su dashboard_key.
export async function templateParams(client, d) {
  d ??= await reportData(client);
  const now = new Date(), tz = { timeZone: client.timezone };
  const fecha = `${now.toLocaleDateString("es-MX", { ...tz, weekday: "long" })} ${now.toLocaleDateString("es-MX", { ...tz, day: "numeric" })} ${now.toLocaleDateString("es-MX", { ...tz, month: "short" }).replace(".", "")}`;
  const pend = d.pend.length ? `${d.pend.length} (${d.pend.map(p => `#${p.id} ${p.kind}: ${p.summary.slice(0, 50).trim()}`).join("; ")})` : "0";
  const key = await getDashboardKey(client.slug);
  const url = `${process.env.PUBLIC_URL}/tablero/${client.slug}?k=${encodeURIComponent(key || "")}`;
  return [fecha, d.msgs, d.citas.length, d.pedidos.length, pend, url].map((v, i) => param(v, i === 5 ? 500 : 200));
}

// Envía el reporte. Con la plantilla APPROVED se manda por plantilla (llega aunque la ventana de 24 h esté cerrada);
// si no está aprobada (o el envío por plantilla falla) cae al texto libre. Si el texto libre falla por ventana se
// registra reporte_fallido y NO se reintenta.
export async function dailyReport(client) {
  if (!client.owner_phone) { await logEvent(client.slug, "reporte_omitido", { motivo: "sin owner_phone" }); return { enviado: false, motivo: "sin owner_phone" }; }
  const d = await reportData(client);
  const plantilla = await templateStatus(TEMPLATE.name, TEMPLATE.language);
  if (plantilla === "APPROVED") {
    const r = await sendWaCloudTemplate(client.owner_phone, TEMPLATE.name, TEMPLATE.language, await templateParams(client, d));
    if (r.wamid) {
      // El wamid permite ligar un status "failed" posterior (/webhooks/wa) a este reporte.
      await logEvent(client.slug, "reporte_enviado", { wamid: r.wamid, via: "plantilla" });
      return { enviado: true, via: "plantilla", wamid: r.wamid };
    }
    await logEvent(client.slug, "reporte_fallido", { motivo: "error_plantilla", status: r.status, code: r.error?.code ?? null, origen: "respuesta" });
    console.warn(`[report] ${client.slug}: falló la plantilla (${r.status} #${r.error?.code ?? "-"}); se intenta texto libre`);
  }
  const r = await sendWaCloudDetailed(client.owner_phone, await buildReport(client, d));
  if (r.error && WINDOW_ERRORS.has(r.error.code)) {
    await logEvent(client.slug, "reporte_fallido", { motivo: "ventana_24h", code: r.error.code, origen: "respuesta", plantilla });
    console.warn(`[report] ${client.slug}: ventana de 24 h cerrada (#${r.error.code}) y plantilla ${plantilla || "no disponible"}; no se reintenta`);
    return { enviado: false, via: "texto", plantilla, motivo: "ventana_24h", code: r.error.code };
  }
  if (r.error || !r.wamid) {
    await logEvent(client.slug, "reporte_fallido", { motivo: "error_envio", status: r.status, code: r.error?.code ?? null, plantilla });
    return { enviado: false, via: "texto", plantilla, motivo: "error_envio", status: r.status, code: r.error?.code ?? null };
  }
  await logEvent(client.slug, "reporte_enviado", { wamid: r.wamid, via: "texto", plantilla });
  return { enviado: true, via: "texto", plantilla, wamid: r.wamid };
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
