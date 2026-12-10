import { Router } from "express";
import crypto from "node:crypto";
import { getChannel, getConversation, pool, upsertChannel } from "../db.js";
import { clients } from "../clients/index.js";
import { reply } from "../brain.js";
import { sendText, userName } from "../channels/meta.js";
import { sendWa, validInstanceKey } from "../channels/evolution.js";
import { sendWaCloud } from "../channels/wacloud.js";
import { normalizePhone } from "../phone.js";
import { reportStatusFailed } from "../report.js";

export const webhooks = Router();

// Log de cada evento entrante: tipo, canal, resultado; remitente enmascarado (52811***1801).
function mask(id) {
  const v = String(id ?? "");
  if (v.length > 9) return `${v.slice(0, 5)}***${v.slice(-4)}`;
  return v.length > 4 ? `***${v.slice(-4)}` : "***";
}
function logEvento({ ruta, canal, tipo, de, resultado, detalle }) {
  console.log("[webhook]", JSON.stringify({ ruta, canal, tipo, de: de === undefined ? undefined : mask(de), resultado, detalle }));
}

// --- Verificación (Page, Instagram y WhatsApp Cloud usan el mismo handshake) ---
function verify(req, res) {
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === process.env.META_VERIFY_TOKEN) return res.status(200).send(req.query["hub.challenge"]);
  res.sendStatus(403);
}
webhooks.get("/webhooks/meta", verify);
webhooks.get("/webhooks/wa", verify);

// Firma de Meta: cada app firma con su propio secreto (Conecta → META_APP_SECRET, Navegante Bot → META_BOT_APP_SECRET).
function validSignature(req, secret = process.env.META_APP_SECRET) {
  const sig = req.get("x-hub-signature-256");
  if (!sig || !req.rawBody || !secret) return false;
  const h = "sha256=" + crypto.createHmac("sha256", secret).update(req.rawBody).digest("hex");
  const a = Buffer.from(sig), b = Buffer.from(h);
  return a.length === b.length && crypto.timingSafeEqual(a, b); // sin el chequeo de largo, timingSafeEqual truena
}

// --- Messenger + Instagram DM ---
webhooks.post("/webhooks/meta", async (req, res) => {
  if (!validSignature(req)) { logEvento({ ruta: "meta", resultado: "rechazado", detalle: "firma inválida" }); return res.sendStatus(401); }
  res.sendStatus(200); // Meta exige 200 en <20 s; procesamos después
  const body = req.body;
  const kind = body.object === "instagram" ? "instagram" : "page";
  for (const entry of body.entry || []) {
    for (const ev of entry.messaging || []) {
      const tipo = ev.message ? (ev.message.is_echo ? "eco" : ev.message.text ? "texto" : "adjunto") : ev.postback ? "postback" : ev.read ? "leido" : ev.delivery ? "entrega" : "otro";
      const base = { ruta: "meta", canal: kind, tipo, de: ev.sender?.id };
      try {
        if (!ev.message || ev.message.is_echo) { logEvento({ ...base, resultado: "ignorado", detalle: "no es mensaje del cliente" }); continue; }
        const text = ev.message.text || (ev.message.attachments ? "[el cliente mandó una imagen o archivo]" : "");
        if (!text) { logEvento({ ...base, resultado: "ignorado", detalle: "sin texto" }); continue; }
        const channelId = entry.id; // page id o ig account id
        const ch = await getChannel(kind, channelId);
        if (!ch) { logEvento({ ...base, resultado: "ignorado", detalle: `canal no registrado ${kind} ${channelId}` }); continue; }
        const client = clients[ch.client_slug];
        const name = await userName({ kind, token: ch.token, userId: ev.sender.id });
        const conv = await getConversation({ client_slug: client.slug, channel_kind: kind, channel_id: channelId, user_id: ev.sender.id, user_name: name });
        const out = await reply(client, conv, text);
        if (out) await sendText({ kind, pageId: kind === "instagram" ? ch.meta.page_id : channelId, token: ch.token, recipientId: ev.sender.id, text: out });
        logEvento({ ...base, resultado: "procesado", detalle: out ? `respondido (${client.slug})` : `sin respuesta: conversación en manos del dueño (${client.slug})` });
      } catch (e) { logEvento({ ...base, resultado: "error", detalle: e.message }); console.error("[meta webhook]", e); }
    }
  }
});

// --- WhatsApp del cliente (Evolution) ---
// Evolution 2.3.x manda event en minúsculas con punto ("messages.upsert", "connection.update"); se aceptan ambas formas.
// Autenticado: apikey (header o body) = EVOLUTION_API_KEY o token de la instancia del slug; si no, 403 (ver validInstanceKey).
webhooks.post("/webhooks/evolution/:slug", async (req, res) => {
  const b = req.body || {};
  const ev = String(b.event || "").toLowerCase().replace(/_/g, ".");
  const base = { ruta: "evolution", canal: "whatsapp", tipo: ev || "sin_evento" };
  const client = clients[req.params.slug];
  if (!client) { logEvento({ ...base, resultado: "rechazado", detalle: `cliente desconocido ${req.params.slug}` }); return res.sendStatus(404); }
  const headerKey = req.get("apikey"), bodyKey = typeof b.apikey === "string" ? b.apikey : undefined;
  const okKey = (headerKey && await validInstanceKey(client.slug, headerKey)) || (bodyKey && bodyKey !== headerKey && await validInstanceKey(client.slug, bodyKey));
  if (!okKey) {
    logEvento({ ...base, resultado: "rechazado", detalle: `apikey ${headerKey || bodyKey ? "no coincide" : "ausente"} (header: ${headerKey ? "sí" : "no"}, body: ${bodyKey ? "sí" : "no"})` });
    return res.sendStatus(403);
  }
  if (b.instance && b.instance !== client.slug) { logEvento({ ...base, resultado: "rechazado", detalle: `instancia ${b.instance} no corresponde a ${client.slug}` }); return res.sendStatus(403); }
  res.sendStatus(200);
  const d = b.data;
  try {
    if (ev === "connection.update") {
      if (d?.state === "open") await upsertChannel({ client_slug: client.slug, kind: "whatsapp", external_id: client.slug, name: "WhatsApp" });
      logEvento({ ...base, resultado: "procesado", detalle: `estado ${d?.state} (${client.slug})` });
      return;
    }
    if (ev !== "messages.upsert") return; // otros eventos no se loguean para no llenar el log
    const jid = d?.key?.remoteJid;
    const msgBase = { ...base, de: jid?.replace(/@.*$/, "") };
    if (!d || d.key?.fromMe) { logEvento({ ...msgBase, resultado: "ignorado", detalle: "mensaje propio" }); return; }
    if (!jid || jid.endsWith("@g.us") || jid.endsWith("@broadcast")) { logEvento({ ...msgBase, resultado: "ignorado", detalle: "grupo o estado" }); return; }
    const m = d.message || {};
    const text = m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption
      || (m.imageMessage ? "[el cliente mandó una imagen]" : m.audioMessage ? "[el cliente mandó un audio]" : m.videoMessage ? "[el cliente mandó un video]" : m.documentMessage ? "[el cliente mandó un archivo]" : "");
    if (!text) { logEvento({ ...msgBase, resultado: "ignorado", detalle: `sin texto (${d.messageType || "?"})` }); return; }
    const conv = await getConversation({ client_slug: client.slug, channel_kind: "whatsapp", channel_id: client.slug, user_id: jid, user_name: d.pushName });
    const out = await reply(client, conv, text);
    if (out) await sendWa(client.slug, jid, out);
    logEvento({ ...msgBase, resultado: "procesado", detalle: out ? `respondido (${client.slug}${jid.endsWith("@lid") ? ", lid" : ""})` : `sin respuesta: conversación en manos del dueño (${client.slug})` });
  } catch (e) { logEvento({ ...base, resultado: "error", detalle: e.message }); console.error("[evolution webhook]", e); }
});

// --- Respuestas del DUEÑO al reporte (WhatsApp Cloud · Navegante Bot) ---
// "1" → detalle del pendiente 1. "12 $85,000 con alforjas" → responde al cliente del pendiente 12.
webhooks.post("/webhooks/wa", async (req, res) => {
  if (!process.env.META_BOT_APP_SECRET) {
    console.warn("[webhook] META_BOT_APP_SECRET no está definida: /webhooks/wa acepta eventos SIN validar la firma");
  } else if (!validSignature(req, process.env.META_BOT_APP_SECRET)) {
    logEvento({ ruta: "wa", resultado: "rechazado", detalle: "firma inválida" });
    return res.sendStatus(401);
  }
  res.sendStatus(200);
  for (const entry of req.body.entry || []) for (const ch of entry.changes || []) {
    // Estados de entrega de lo que mandamos (sent/delivered/read/failed)
    for (const st of ch.value?.statuses || []) {
      const err = st.errors?.[0];
      logEvento({ ruta: "wa", canal: "whatsapp_cloud", tipo: `estado:${st.status}`, de: st.recipient_id, resultado: st.status === "failed" ? "error" : "procesado", detalle: err ? `(#${err.code}) ${err.title || err.message || ""}` : undefined });
      // Si lo que falló fue un reporte nocturno (p. ej. #131047 ventana de 24 h), queda en events; no se reintenta.
      if (st.status === "failed") {
        try { const r = await reportStatusFailed(st.id, err); if (r) logEvento({ ruta: "wa", canal: "whatsapp_cloud", tipo: "reporte", de: st.recipient_id, resultado: "error", detalle: `reporte de ${r.client_slug} no entregado (${r.motivo}); sin reintento` }); }
        catch (e) { console.error("[wa status]", e); }
      }
    }
    for (const m of ch.value?.messages || []) {
      const base = { ruta: "wa", canal: "whatsapp_cloud", tipo: m.type, de: m.from };
      try {
        if (m.type !== "text") { logEvento({ ...base, resultado: "ignorado", detalle: "no es texto" }); continue; }
        const from = m.from, text = m.text.body.trim();
        const mt = text.match(/^(\d+)\s*(.*)$/s); if (!mt) { logEvento({ ...base, resultado: "ignorado", detalle: "no empieza con número de pendiente" }); continue; }
        const id = Number(mt[1]), answer = mt[2].trim();
        // El remitente y el owner_phone guardado se comparan normalizados (MX: 521XXXXXXXXXX = 52XXXXXXXXXX); así
        // también sirven los pendientes que se guardaron antes de normalizar.
        const { rows } = await pool.query(`SELECT p.*, c.channel_kind, c.channel_id, c.user_id FROM pending_actions p JOIN conversations c ON c.id=p.conversation_id WHERE p.id=$1`, [id]);
        const p = rows[0] && normalizePhone(rows[0].owner_phone) === normalizePhone(from) ? rows[0] : null;
        if (!p) { await sendWaCloud(from, `No encuentro el pendiente #${id}.`); logEvento({ ...base, resultado: "ignorado", detalle: `pendiente #${id} no encontrado para este número (${rows[0] ? `existe; dígitos remitente ${String(from).length} vs dueño ${String(rows[0].owner_phone ?? "").length}` : "no existe"})` }); continue; }
        if (!answer) { await sendWaCloud(from, `#${id} (${p.kind}): ${p.summary}\n\nEscribe "${id} tu respuesta" y se la mando al cliente tal cual.`); logEvento({ ...base, resultado: "procesado", detalle: `detalle de #${id} enviado al dueño` }); continue; }
        const client = clients[p.client_slug];
        let entrega = "enviado al cliente";
        if (p.channel_kind === "whatsapp") await sendWa(client.slug, p.user_id, answer);
        else if (p.channel_kind === "test") entrega = "conversación de prueba: sin canal de entrega";
        else { const chn = await getChannel(p.channel_kind, p.channel_id); await sendText({ kind: p.channel_kind, pageId: p.channel_kind === "instagram" ? chn.meta.page_id : p.channel_id, token: chn.token, recipientId: p.user_id, text: answer }); }
        await pool.query(`UPDATE pending_actions SET status='answered', answer=$2 WHERE id=$1`, [id, answer]);
        await pool.query(`INSERT INTO messages (conversation_id,role,content) VALUES ($1,'assistant',$2)`, [p.conversation_id, answer]);
        await pool.query(`UPDATE conversations SET status='bot' WHERE id=$1`, [p.conversation_id]);
        await sendWaCloud(from, `Enviado ✅ (#${id}). +30 XP`);
        logEvento({ ...base, resultado: "procesado", detalle: `pendiente #${id} cerrado (${p.channel_kind}: ${entrega})` });
      } catch (e) { logEvento({ ...base, resultado: "error", detalle: e.message }); console.error("[wa owner webhook]", e); }
    }
  }
});
