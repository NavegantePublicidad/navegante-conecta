// WhatsApp Cloud API (app Navegante Bot): mensajes al DUEÑO del negocio (reportes, escalados).
const V = process.env.META_GRAPH_VERSION || "v21.0";

export async function sendWaCloud(to, text) {
  if (!process.env.WA_CLOUD_TOKEN || !process.env.WA_CLOUD_PHONE_ID) { console.log("[wacloud] sin credenciales, mensaje:", to, text); return "sin_credenciales"; }
  let res;
  try { res = await fetch(`https://graph.facebook.com/${V}/${process.env.WA_CLOUD_PHONE_ID}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.WA_CLOUD_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to, type: "text", text: { body: text } }),
  }); } catch (e) { console.error("[wacloud] red:", e.message); return "error_red"; }
  if (!res.ok) console.error("[wacloud]", res.status, await res.text());
  return res.status; // se guarda en events para saber si el aviso llegó
}

export async function notifyOwner(client, text) {
  if (!client.owner_phone) return;
  return sendWaCloud(client.owner_phone, text);
}
