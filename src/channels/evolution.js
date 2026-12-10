// Evolution API: WhatsApp del CLIENTE (número propio, vinculado por QR).
const BASE = process.env.EVOLUTION_URL;
const KEY = process.env.EVOLUTION_API_KEY;

async function evo(path, body, method = "POST") {
  const res = await fetch(`${BASE}${path}`, { method, headers: { apikey: KEY, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`evolution ${path}: ${JSON.stringify(json)}`);
  return json;
}

// Crea la instancia del cliente y apunta su webhook a este servicio. Regresa el QR (base64) para que el dueño lo escanee.
export async function createInstance(slug) {
  return evo("/instance/create", {
    instanceName: slug, integration: "WHATSAPP-BAILEYS", qrcode: true,
    webhook: { url: `${process.env.PUBLIC_URL}/webhooks/evolution/${slug}`, byEvents: false, base64: false, events: ["MESSAGES_UPSERT", "CONNECTION_UPDATE"] },
  });
}
export async function connectQr(slug) { return evo(`/instance/connect/${slug}`, null, "GET"); }
export async function instanceState(slug) { return evo(`/instance/connectionState/${slug}`, null, "GET"); }
// Evolution 2.3.x (Baileys con LID): si WhatsApp no da el número real, remoteJid llega como "xxxx@lid".
// Ese id no es un teléfono: se manda el jid completo (Evolution lo respeta). Los jid normales se mandan como número.
export async function sendWa(slug, jid, text) {
  const number = jid.endsWith("@lid") ? jid : jid.replace(/@.*$/, "");
  return evo(`/message/sendText/${slug}`, { number, text });
}
