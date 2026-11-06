import { Router } from "express";
import crypto from "node:crypto";
import { clients } from "../clients/index.js";
import { exchangeCode, subscribePage } from "../channels/meta.js";
import { upsertClient, upsertChannel } from "../db.js";
import { createInstance, connectQr, instanceState } from "../channels/evolution.js";

export const connect = Router();
const states = new Map(); // state -> slug (anti-CSRF)

function page(title, body, client) {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wght@400;600;700&display=swap">
<style>body{margin:0;background:#0a0a0b;color:#fff;font-family:Archivo,system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;padding:24px;box-sizing:border-box}
.card{max-width:420px;width:100%;text-align:center;display:flex;flex-direction:column;gap:14px}
.lg{font-size:12px;letter-spacing:.3em;color:#c8c8c8}.lg b{display:block;font-size:10px;letter-spacing:.2em;color:#c9a263;margin-top:4px}
h1{font-size:26px;margin:8px 0 0;font-weight:700}p{color:#aaa;margin:0;line-height:1.5}ul{text-align:left;color:#ccc;padding-left:18px;margin:0;line-height:1.6}
.btn{display:block;background:#1877f2;color:#fff;text-decoration:none;border-radius:8px;padding:14px;font-weight:600;margin-top:8px}.btn.wa{background:#25d366;color:#063}
.ok{display:flex;gap:8px;align-items:center;background:#141416;border:1px solid #2a2a2a;border-radius:8px;padding:10px;text-align:left}.ok i{width:18px;height:18px;border-radius:50%;background:#4fc47f;color:#000;font-style:normal;font-size:12px;display:grid;place-items:center;font-weight:800}
img.qr{width:240px;margin:0 auto;background:#fff;padding:8px;border-radius:8px}small{color:#777}</style></head><body><div class="card"><div class="lg">NAVEGANTE<b>para ${client?.name || ""}</b></div>${body}</div></body></html>`;
}

// Paso 2: página con el botón azul
connect.get("/conectar/:slug", (req, res) => {
  const client = clients[req.params.slug];
  if (!client) return res.status(404).send("Cliente no encontrado");
  const state = crypto.randomBytes(12).toString("hex");
  states.set(state, client.slug);
  const redirect = `${process.env.PUBLIC_URL}/oauth/callback`;
  const url = new URL(`https://www.facebook.com/${process.env.META_GRAPH_VERSION || "v21.0"}/dialog/oauth`);
  url.searchParams.set("client_id", process.env.META_APP_ID);
  url.searchParams.set("redirect_uri", redirect);
  url.searchParams.set("config_id", process.env.META_LOGIN_CONFIG_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("override_default_response_type", "true");
  url.searchParams.set("state", state);
  res.send(page("Conecta tus mensajes", `<h1>Conecta tus mensajes</h1><p>El asistente contestará por ti en minutos, 24/7, y te avisa de todo por WhatsApp.</p>
<ul><li>Lee y responde Messenger e Instagram</li><li>Nunca publica por ti</li><li>Lo desconectas cuando quieras</li></ul>
<a class="btn" href="${url}">f &nbsp;Continuar con Facebook</a><small>Después conectamos WhatsApp</small>`, client));
});

// Paso 3→4: Meta regresa con ?code=&state=
connect.get("/oauth/callback", async (req, res) => {
  const { code, state, error_description } = req.query;
  const slug = states.get(state); states.delete(state);
  const client = clients[slug];
  if (!client || !code) return res.status(400).send(page("Error", `<h1>No se pudo conectar</h1><p>${error_description || "Vuelve a abrir el link que te mandamos."}</p>`, client));
  try {
    const pages = await exchangeCode(code, `${process.env.PUBLIC_URL}/oauth/callback`);
    if (!pages.length) throw new Error("No se encontró ninguna página en tu cuenta.");
    await upsertClient({ slug: client.slug, name: client.name, owner_phone: client.owner_phone });
    const done = [];
    for (const p of pages) {
      await upsertChannel({ client_slug: client.slug, kind: "page", external_id: p.id, name: p.name, token: p.access_token });
      await subscribePage(p.id, p.access_token);
      done.push(`<div class="ok"><i>✓</i>Messenger · ${p.name}</div>`);
      if (p.instagram_business_account) {
        const ig = p.instagram_business_account;
        await upsertChannel({ client_slug: client.slug, kind: "instagram", external_id: ig.id, name: ig.username, token: p.access_token, meta: { page_id: p.id } });
        done.push(`<div class="ok"><i>✓</i>Instagram · @${ig.username}</div>`);
      }
    }
    res.send(page("Listo", `<h1>Listo ✅</h1><p>El asistente ya está escuchando.</p>${done.join("")}<div class="ok" style="opacity:.6"><i style="background:#555">·</i>WhatsApp · pendiente</div>
<p>Mándate un mensaje a tu página para probarlo. Te llega el reporte hoy a las 8 pm.</p><a class="btn wa" href="/conectar/${client.slug}/whatsapp">Conectar WhatsApp →</a>`, client));
  } catch (e) {
    console.error("[oauth]", e);
    res.status(500).send(page("Error", `<h1>Algo falló</h1><p>${e.message}</p><a class="btn" href="/conectar/${client.slug}">Intentar de nuevo</a>`, client));
  }
});

// Paso 5: QR de WhatsApp (Evolution)
connect.get("/conectar/:slug/whatsapp", async (req, res) => {
  const client = clients[req.params.slug];
  if (!client) return res.status(404).send("Cliente no encontrado");
  try {
    let st = await instanceState(client.slug).catch(() => null);
    if (!st) await createInstance(client.slug);
    st = await instanceState(client.slug).catch(() => ({ instance: { state: "close" } }));
    if (st?.instance?.state === "open") {
      await upsertChannel({ client_slug: client.slug, kind: "whatsapp", external_id: client.slug, name: "WhatsApp" });
      return res.send(page("WhatsApp conectado", `<h1>WhatsApp conectado ✅</h1><p>Ya contestamos también en tu WhatsApp. Tú sigues viendo todo en tu celular.</p>`, client));
    }
    const qr = await connectQr(client.slug);
    const b64 = qr.base64 || qr.qrcode?.base64;
    res.send(page("Conecta tu WhatsApp", `<h1>Conecta tu WhatsApp</h1><p>Igual que WhatsApp Web</p>${b64 ? `<img class="qr" src="${b64}" alt="QR">` : "<p>Generando QR… recarga en 5 s.</p>"}
<ol style="text-align:left;color:#ccc;line-height:1.6"><li>Abre WhatsApp Business</li><li>Menú ⋮ → Dispositivos vinculados</li><li>Vincular un dispositivo → escanea</li></ol><small>Usa tu número de siempre. Esta página se actualiza sola.</small><script>setTimeout(()=>location.reload(),15000)</script>`, client));
  } catch (e) {
    console.error("[evolution]", e);
    res.status(500).send(page("Error", `<h1>WhatsApp no disponible</h1><p>${e.message}</p>`, client));
  }
});
