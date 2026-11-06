import cron from "node-cron";
import { pool } from "./db.js";
import { clients } from "./clients/index.js";
import { notifyOwner } from "./channels/wacloud.js";

export async function dailyReport(client) {
  const q = (sql, p = []) => pool.query(sql, p).then(r => r.rows);
  const [msgs] = await q(`SELECT count(*)::int AS n FROM events WHERE client_slug=$1 AND kind='respuesta' AND created_at::date = (now() AT TIME ZONE $2)::date`, [client.slug, client.timezone]);
  const citas = await q(`SELECT data FROM events WHERE client_slug=$1 AND kind='cita' AND created_at::date = (now() AT TIME ZONE $2)::date`, [client.slug, client.timezone]);
  const pedidos = await q(`SELECT id, data FROM events WHERE client_slug=$1 AND kind='pedido' AND created_at::date = (now() AT TIME ZONE $2)::date`, [client.slug, client.timezone]);
  const pend = await q(`SELECT id, kind, summary FROM pending_actions WHERE client_slug=$1 AND status='open' ORDER BY id`, [client.slug]);
  const [streak] = await q(`SELECT count(DISTINCT created_at::date)::int AS d FROM events WHERE client_slug=$1 AND kind='respuesta' AND created_at > now() - interval '30 days'`, [client.slug]);

  const fecha = new Date().toLocaleDateString("es-MX", { timeZone: client.timezone, weekday: "long", day: "numeric", month: "long" });
  const L = [`🏍️ *Reporte del día · ${fecha}*`, `💬 Mensajes respondidos: ${msgs.n}`];
  L.push(citas.length ? `📅 Citas nuevas: ${citas.length} → ${citas.map(c => `${c.data.nombre} (${c.data.moto}) ${c.data.fecha_hora}`).join(" · ")}` : `📅 Citas nuevas: 0`);
  L.push(pedidos.length ? `🛒 Pedidos: ${pedidos.length} → ${pedidos.map(p => `#${String(p.id).padStart(4, "0")} ${p.data.nombre} $${Number(p.data.total).toLocaleString("es-MX")}`).join(" · ")}` : `🛒 Pedidos: 0`);
  if (pend.length) L.push(`⚠️ Pendientes tuyos: ${pend.length}\n` + pend.map(p => `  #${p.id} (${p.kind}): ${p.summary.slice(0, 80)}`).join("\n") + `\nResponde con el número para ver el caso.`);
  else L.push(`✅ Sin pendientes para ti.`);
  L.push(`🔥 Días activos este mes: ${streak.d}`);
  await notifyOwner(client, L.join("\n"));
}

export function scheduleReports() {
  for (const client of Object.values(clients)) {
    cron.schedule("0 20 * * *", () => dailyReport(client).catch(e => console.error("[report]", e)), { timezone: client.timezone });
  }
}
