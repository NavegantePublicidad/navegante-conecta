import { Router } from "express";
import crypto from "node:crypto";
import { getChannel, getConversation, pool } from "../db.js";
import { clients } from "../clients/index.js";
import { reply } from "../brain.js";
import { sendText, userName } from "../channels/meta.js";
import { sendWa } from "../channels/evolution.js";
import { sendWaCloud } from "../channels/wacloud.js";

export const webhooks = Router();

// --- Verificación (Page, Instagram y WhatsApp Cloud usan el mismo handshake) ---
function verify(req, res) {
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === process.env.META_VERIFY_TOKEN) return res.status(200).send(req.query["hub.challenge"]);
  res.sendStatus(403);
}
webhooks.get("/webhooks/meta", verify);
webhooks.get("/webhooks/wa", verify);

function validSignature(req) {
  const sig = req.get("x-hub-signature-256");
  if (!sig || !req.rawBody) return false;
  const h = "sha256=" + crypto.createHmac("sha256", process.env.META_APP_SECRET).update(req.rawBody).digest("hex");
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(h));
}

// --- Messenger + Instagram DM ---
webhooks.post("/webhooks/meta", async (req, res) => {
  if (!validSignature(req)) return res.sendStatus(401);
  res.sendStatus(200); // Meta exige 200 en <20 s; procesamos después
  const body = req.body;
  const kind = body.object === "instagram" ? "instagram" : "page";
  for (const entry of body.entry || []) {
    for (const ev of entry.messaging || []) {
      try {
        if (!ev.message || ev.message.is_echo) continue;
        const text = ev.message.text || (ev.message.attachments ? "[el cliente mandó una imagen o archivo]" : "");
        if (!text) continue;
        const channelId = entry.id; // page id o ig account id
        const ch = await getChannel(kind, channelId);
        if (!ch) { console.warn("[meta] canal no registrado", kind, channelId); continue; }
        const client = clients[ch.client_slug];
        const name = await userName({ kind, token: ch.token, userId: ev.sender.id });
        const conv = await getConversation({ client_slug: client.slug, channel_kind: kind, channel_id: channelId, user_id: ev.sender.id, user_name: name });
        const out = await reply(client, conv, text);
        if (out) await sendText({ kind, pageId: kind === "instagram" ? ch.meta.page_id : channelId, token: ch.token, recipientId: ev.sender.id, text: out });
      } catch (e) { console.error("[meta webhook]", e); }
    }
  }
});

// --- WhatsApp del cliente (Evolution) ---
webhooks.post("/webhooks/evolution/:slug", async (req, res) => {
  res.sendStatus(200);
  const client = clients[req.params.slug];
  if (!client) return;
  const b = req.body;
  if (b.event !== "messages.upsert" && b.event !== "MESSAGES_UPSERT") return;
  const d = b.data;
  try {
    if (!d || d.key?.fromMe) return;
    const jid = d.key.remoteJid; if (!jid || jid.endsWith("@g.us")) return; // ignora grupos
    const text = d.message?.conversation || d.message?.extendedTextMessage?.text || (d.message?.imageMessage ? "[el cliente mandó una imagen]" : "");
    if (!text) return;
    const conv = await getConversation({ client_slug: client.slug, channel_kind: "whatsapp", channel_id: client.slug, user_id: jid, user_name: d.pushName });
    const out = await reply(client, conv, text);
    if (out) await sendWa(client.slug, jid, out);
  } catch (e) { console.error("[evolution webhook]", e); }
});

// --- Respuestas del DUEÑO al reporte (WhatsApp Cloud · Navegante Bot) ---
// "1" → detalle del pendiente 1. "12 $85,000 con alforjas" → responde al cliente del pendiente 12.
webhooks.post("/webhooks/wa", async (req, res) => {
  res.sendStatus(200);
  try {
    for (const entry of req.body.entry || []) for (const ch of entry.changes || []) for (const m of ch.value?.messages || []) {
      if (m.type !== "text") continue;
      const from = m.from, text = m.text.body.trim();
      const mt = text.match(/^(\d+)\s*(.*)$/s); if (!mt) continue;
      const id = Number(mt[1]), answer = mt[2].trim();
      const { rows } = await pool.query(`SELECT p.*, c.channel_kind, c.channel_id, c.user_id FROM pending_actions p JOIN conversations c ON c.id=p.conversation_id WHERE p.id=$1 AND p.owner_phone=$2`, [id, from]);
      const p = rows[0]; if (!p) { await sendWaCloud(from, `No encuentro el pendiente #${id}.`); continue; }
      if (!answer) { await sendWaCloud(from, `#${id} (${p.kind}): ${p.summary}\n\nEscribe "${id} tu respuesta" y se la mando al cliente tal cual.`); continue; }
      const client = clients[p.client_slug];
      if (p.channel_kind === "whatsapp") await sendWa(client.slug, p.user_id, answer);
      else { const chn = await getChannel(p.channel_kind, p.channel_id); await sendText({ kind: p.channel_kind, pageId: p.channel_kind === "instagram" ? chn.meta.page_id : p.channel_id, token: chn.token, recipientId: p.user_id, text: answer }); }
      await pool.query(`UPDATE pending_actions SET status='answered', answer=$2 WHERE id=$1`, [id, answer]);
      await pool.query(`INSERT INTO messages (conversation_id,role,content) VALUES ($1,'assistant',$2)`, [p.conversation_id, answer]);
      await pool.query(`UPDATE conversations SET status='bot' WHERE id=$1`, [p.conversation_id]);
      await sendWaCloud(from, `Enviado ✅ (#${id}). +30 XP`);
    }
  } catch (e) { console.error("[wa owner webhook]", e); }
});
