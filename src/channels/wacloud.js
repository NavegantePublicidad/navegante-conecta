// WhatsApp Cloud API (app Navegante Bot): mensajes al DUEÑO del negocio (reportes, escalados).
const V = process.env.META_GRAPH_VERSION || "v21.0";

// Errores de "ventana de 24 h cerrada": texto libre solo se puede mandar si el destinatario escribió en las últimas 24 h.
// 131047 = re-engagement message (actual); 470 = código viejo equivalente. Puede llegar en la respuesta o, más común,
// después como status "failed" en /webhooks/wa.
export const WINDOW_ERRORS = new Set([131047, 470]);

// POST a /{phone-id}/messages con detalle: { status, wamid, error: { code, message } | null }. Nunca lanza.
async function postMessage(to, payload) {
  if (!process.env.WA_CLOUD_TOKEN || !process.env.WA_CLOUD_PHONE_ID) { console.log("[wacloud] sin credenciales, mensaje:", to, JSON.stringify(payload).slice(0, 300)); return { status: "sin_credenciales", wamid: null, error: null }; }
  let res;
  try { res = await fetch(`https://graph.facebook.com/${V}/${process.env.WA_CLOUD_PHONE_ID}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.WA_CLOUD_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to, ...payload }),
  }); } catch (e) { console.error("[wacloud] red:", e.message); return { status: "error_red", wamid: null, error: { code: null, message: e.message } }; }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error("[wacloud]", res.status, JSON.stringify(json.error || json));
    return { status: res.status, wamid: null, error: { code: json.error?.code ?? null, message: json.error?.message || "" } };
  }
  return { status: res.status, wamid: json.messages?.[0]?.id || null, error: null };
}

// Texto libre: solo llega si el destinatario escribió en las últimas 24 h.
export async function sendWaCloudDetailed(to, text) {
  return postMessage(to, { type: "text", text: { body: text } });
}

// Plantilla aprobada (llega aunque la ventana de 24 h esté cerrada). params = textos de {{1}}..{{n}} en orden.
export async function sendWaCloudTemplate(to, name, language, params) {
  return postMessage(to, { type: "template", template: { name, language: { code: language },
    components: [{ type: "body", parameters: params.map(text => ({ type: "text", text: String(text) })) }] } });
}

// Estado de una plantilla en la WABA de Navegante: "APPROVED" | "PENDING" | "REJECTED" | ... | null (no existe o error).
const WABA = process.env.WA_CLOUD_WABA_ID || "2252665918965921";
export async function templateStatus(name, language) {
  if (!process.env.WA_CLOUD_TOKEN) return null;
  try {
    const res = await fetch(`https://graph.facebook.com/${V}/${WABA}/message_templates?name=${encodeURIComponent(name)}&fields=name,status,language`, {
      headers: { authorization: `Bearer ${process.env.WA_CLOUD_TOKEN}` }, signal: AbortSignal.timeout(8000) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) { console.error("[wacloud] estado de plantilla:", res.status, json.error?.message || ""); return null; }
    return (json.data || []).find(t => t.name === name && t.language === language)?.status || null;
  } catch (e) { console.error("[wacloud] estado de plantilla:", e.message); return null; }
}

export async function sendWaCloud(to, text) {
  return (await sendWaCloudDetailed(to, text)).status; // se guarda en events para saber si el aviso llegó
}

export async function notifyOwner(client, text) {
  if (!client.owner_phone) return;
  return sendWaCloud(client.owner_phone, text);
}
