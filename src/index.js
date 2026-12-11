import express from "express";
import { readFile } from "node:fs/promises";
import { initDb, pool, upsertClient, getDashboardKey, validDashboardKey } from "./db.js";
import { connect } from "./routes/connect.js";
import { webhooks } from "./routes/webhooks.js";
import { scheduleReports, dailyReport, buildReport, templateParams, TEMPLATE } from "./report.js";
import { templateStatus } from "./channels/wacloud.js";
import { clients } from "./clients/index.js";
import { reply } from "./brain.js";
import { getConversation } from "./db.js";
import { stats, tablero } from "./stats.js";

const app = express();
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: false }));

app.get("/", (_req, res) => res.send("navegante-conecta ok"));
app.get("/health", async (_req, res) => { try { await pool.query("select 1"); res.json({ ok: true }); } catch (e) { res.status(500).json({ ok: false, error: e.message }); } });

app.use(connect);
app.use(webhooks);

// --- Admin (protegido con ADMIN_TOKEN) ---
const admin = (req, res, next) => (req.get("authorization") === `Bearer ${process.env.ADMIN_TOKEN}` ? next() : res.sendStatus(401));
// POST o GET ?send=1 envían el reporte ya (una vez por llamada). GET sin send solo muestra qué se mandaría:
// estado de la plantilla, sus parámetros (con la clave del tablero oculta) y el texto libre de respaldo.
app.post("/admin/report/:slug", admin, async (req, res) => {
  const client = clients[req.params.slug]; if (!client) return res.sendStatus(404);
  try { res.json({ ok: true, ...(await dailyReport(client)) }); } catch (e) { console.error("[report]", e); res.status(500).json({ error: e.message }); }
});
app.get("/admin/report/:slug", admin, async (req, res) => {
  const client = clients[req.params.slug]; if (!client) return res.sendStatus(404);
  try {
    if (req.query.send === "1") { const r = await dailyReport(client); console.log(`[report] envío manual ${client.slug}: ${r.enviado ? "enviado" : "no enviado"} vía ${r.via || "-"}`); return res.json({ ok: true, ...r }); }
    const text = await buildReport(client);
    if (req.query.format === "text") return res.type("text/plain").send(text);
    const params = (await templateParams(client)).map(p => p.replace(/([?&]k=)[^&]+/, "$1***"));
    res.json({ dry: true, plantilla: { ...TEMPLATE, estado: await templateStatus(TEMPLATE.name, TEMPLATE.language), params }, text });
  }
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

// Clave del tablero del dueño. Solo con ADMIN_TOKEN; no se escribe en logs.
app.get("/admin/clients/:slug/key", admin, async (req, res) => {
  const client = clients[req.params.slug]; if (!client) return res.sendStatus(404);
  res.set("Cache-Control", "no-store").json({ slug: client.slug, dashboard_key: await getDashboardKey(client.slug) });
});

// --- Tablero del dueño: GET /tablero/:slug?k=<dashboard_key> ---
// Sirve public/tablero.html con <script>window.STATS=...</script> antes de </head>. Clave inválida o slug desconocido → 404 idéntico.
const TABLERO = new URL("../public/tablero.html", import.meta.url);
const noEncontrado = (res) => res.status(404).type("text/plain").send("Not Found");
// JSON seguro dentro de <script>: los resúmenes vienen de mensajes de clientes y podrían traer "</script>".
const jsonEnScript = (v) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
app.get("/tablero/:slug", async (req, res) => {
  const client = clients[req.params.slug];
  try {
    if (!client || !(await validDashboardKey(client.slug, req.query.k))) return noEncontrado(res);
    const [html, data] = await Promise.all([readFile(TABLERO, "utf8"), tablero(client, { dias: 7 })]);
    const tag = `<script>window.STATS=${jsonEnScript(data)}</script>`;
    const out = html.includes("</head>") ? html.replace("</head>", () => `${tag}\n</head>`) : tag + html;
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow" }).type("html").send(out);
  } catch (e) { console.error("[tablero]", e.message); res.status(500).type("text/plain").send("Error"); }
});

const port = process.env.PORT || 8080;
// Las conversaciones apuntan a clients(slug): registrar cada cliente al arrancar (antes solo se hacía en el login de Facebook).
initDb().then(async () => {
  for (const c of Object.values(clients)) await upsertClient({ slug: c.slug, name: c.name, owner_phone: c.owner_phone });
  scheduleReports();
  app.listen(port, () => console.log(`navegante-conecta en :${port}`));
}).catch(e => { console.error("DB init failed", e); process.exit(1); });
