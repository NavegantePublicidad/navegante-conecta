// Messenger e Instagram DM vía Graph API con el token de página del cliente.
const V = process.env.META_GRAPH_VERSION || "v21.0";
const G = `https://graph.facebook.com/${V}`;

export async function graph(path, { method = "GET", token, params = {}, body } = {}) {
  const url = new URL(`${G}/${path}`);
  if (token) url.searchParams.set("access_token", token);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`graph ${path}: ${JSON.stringify(json.error || json)}`);
  return json;
}

// Intercambia el code del login por token de usuario largo y lista páginas con token + IG.
export async function exchangeCode(code, redirect_uri) {
  const t = await graph("oauth/access_token", { params: { client_id: process.env.META_APP_ID, client_secret: process.env.META_APP_SECRET, redirect_uri, code } });
  const pages = await graph("me/accounts", { token: t.access_token, params: { fields: "id,name,access_token,instagram_business_account{id,username}" } });
  return pages.data || [];
}

export async function subscribePage(pageId, pageToken) {
  return graph(`${pageId}/subscribed_apps`, { method: "POST", token: pageToken, params: { subscribed_fields: "messages,messaging_postbacks" } });
}

// Enviar texto a Messenger (page) o Instagram (ig). Para IG se usa el id de la página con el token de página.
export async function sendText({ kind, pageId, token, recipientId, text }) {
  const body = { recipient: { id: recipientId }, message: { text }, messaging_type: "RESPONSE" };
  const path = kind === "instagram" ? `${pageId}/messages` : `me/messages`;
  return graph(path, { method: "POST", token, body });
}

export async function userName({ kind, token, userId }) {
  try {
    if (kind === "instagram") { const r = await graph(userId, { token, params: { fields: "username,name" } }); return r.name || r.username; }
    const r = await graph(userId, { token, params: { fields: "first_name,last_name" } }); return [r.first_name, r.last_name].filter(Boolean).join(" ");
  } catch { return null; }
}
