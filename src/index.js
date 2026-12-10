import express from "express";
import { initDb, pool, upsertClient } from "./db.js";
import { connect } from "./routes/connect.js";
import { webhooks } from "./routes/webhooks.js";
import { scheduleReports, dailyReport, buildReport } from "./report.js";
import { clients } from "./clients/index.js";
import { reply } from "./brain.js";
import { getConversation } from "./db.js";
import { stats } from "./stats.js";

const app = express();
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: false }));

app.get("/", (_req, res) => res.send("navegante-conecta ok"));
app.get("/health", async (_req, res) => { try { await pool.query("select 1"); res.json({ ok: true }); } catch (e) { res.status(500).json({ ok: false, error: e.message }); } });

app.use(connect);
app.use(webhooks);

// --- Admin (protegido con ADMIN_TOKEN) ---
const admin = (req, res, next) => (req.get("authorization") === `Bearer ${process.env.ADMIN_TOKEN}` ? next() : res.sendStatus(401));
// POST envía el reporte ya; GET (?dry=1) solo regresa el texto para revisarlo, nunca envía.
app.post("/admin/report/:slug", admin, async (req, res) => {
  const client = clients[req.params.slug]; if (!client) return res.sendStatus(404);
  try { res.json({ ok: true, ...(await dailyReport(client)) }); } catch (e) { console.error("[report]", e); res.status(500).json({ error: e.message }); }
});
app.get("/admin/report/:slug", admin, async (req, res) => {
  const client = clients[req.params.slug]; if (!client) return res.sendStatus(404);
  try { const text = await buildReport(client); req.query.format === "text" ? res.type("text/plain").send(text) : res.json({ dry: true, text }); }
  catch (e) { console.error("[report]", e); res.status(500).json({ error: e.message }); }
});
// Probar el cerebro sin canal: POST /admin/chat/midgard {"user":"luis-test","text":"tienen llanta 90/90-18?"}
app.post("/admin/chat/:slug", admin, async (req, res) => {
  const client = clients[req.params.slug]; if (!client) return res.sendStatus(404);
  try {
    const conv = await getConversation({ client_slug: client.slug, channel_kind: "test", channel_id: "admin", user_id: req.body.user || "admin", user_name: "Prueba" });
    res.json({ reply: await reply(client, conv, req.body.text) });
  } catch (e) { console.error("admin chat", e); res.status(500).json({ error: e.message }); }
});
// GET /admin/stats/midgard?dias=7&pruebas=0 → métricas por canal + total (ver src/stats.js). pruebas=0 excluye /admin/chat.
app.get("/admin/stats/:slug", admin, async (req, res) => {
  const client = clients[req.params.slug]; if (!client) return res.sendStatus(404);
  const dias = Math.min(Math.max(parseInt(req.query.dias, 10) || 7, 1), 90);
  try { res.json(await stats(client.slug, { dias, pruebas: req.query.pruebas !== "0" })); }
  catch (e) { console.error("[stats]", e); res.status(500).json({ error: e.message }); }
});

const port = process.env.PORT || 8080;
// Las conversaciones apuntan a clients(slug): registrar cada cliente al arrancar (antes solo se hacía en el login de Facebook).
initDb().then(async () => {
  for (const c of Object.values(clients)) await upsertClient({ slug: c.slug, name: c.name, owner_phone: c.owner_phone });
  scheduleReports();
  app.listen(port, () => console.log(`navegante-conecta en :${port}`));
}).catch(e => { console.error("DB init failed", e); process.exit(1); });
