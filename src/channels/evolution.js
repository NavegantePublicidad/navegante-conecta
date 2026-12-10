// Evolution API: WhatsApp del CLIENTE (número propio, vinculado por QR).
import crypto from "node:crypto";
const BASE = process.env.EVOLUTION_URL;
const KEY = process.env.EVOLUTION_API_KEY;

// --- Autenticación de /webhooks/evolution/:slug ---
// Evolution 2.3.x manda la apikey de la instancia en el BODY del webhook ("apikey", si AUTHENTICATION_EXPOSE_IN_FETCH_INSTANCES
// está activo); en headers solo van los que se configuren en webhook.headers. Se acepta de cualquiera de los dos lados.
// Válida si es la EVOLUTION_API_KEY global o el token de la instancia del slug. Para lo segundo se le pregunta a Evolution:
// GET /instance/fetchInstances?instanceName=<slug> con esa llave responde 200 solo si la llave es la global o el token de
// esa instancia (401 si no). Las llaves aceptadas se recuerdan 10 min por su hash (nunca en claro).
const sha = v => crypto.createHash("sha256").update(String(v)).digest();
const accepted = new Map(); // slug -> { h: Buffer(sha256), until: ms }
const TTL = 10 * 60 * 1000;

export async function validInstanceKey(slug, key) {
  if (!key || typeof key !== "string") return false;
  const h = sha(key);
  if (KEY && crypto.timingSafeEqual(h, sha(KEY))) return true;
  const c = accepted.get(slug);
  if (c && c.until > Date.now() && crypto.timingSafeEqual(h, c.h)) return true;
  try {
    const res = await fetch(`${BASE}/instance/fetchInstances?instanceName=${encodeURIComponent(slug)}`, { headers: { apikey: key }, signal: AbortSignal.timeout(5000) });
    const list = res.ok ? await res.json().catch(() => []) : [];
    const ok = res.ok && Array.isArray(list) && list.some(i => (i.name ?? i.instance?.instanceName) === slug);
    if (ok) accepted.set(slug, { h, until: Date.now() + TTL });
    return ok;
  } catch (e) { console.error("[evolution auth]", e.message); return false; }
}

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
