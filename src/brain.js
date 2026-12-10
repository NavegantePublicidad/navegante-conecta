import Anthropic from "@anthropic-ai/sdk";
import { searchCatalog } from "./catalog.js";
import { addMessage, history, logEvent, setStatus, pool } from "./db.js";
import { notifyOwner } from "./channels/wacloud.js";
import { normalizePhone } from "./phone.js";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";

const PROMESA_DUENO = /dueño|encargado|te lo confirmo|se lo pido|confirmarlo con el taller/i;

const TOOLS = [
  { name: "buscar_producto", description: "Busca refacciones, accesorios o motos en el catálogo del negocio. Úsala antes de dar cualquier precio o existencia.",
    input_schema: { type: "object", properties: { consulta: { type: "string", description: "medida, modelo, nombre o tipo de producto" } }, required: ["consulta"] } },
  { name: "agendar_cita", description: "Registra una cita de taller cuando ya tienes nombre, moto, motivo y día/hora.",
    input_schema: { type: "object", properties: { nombre: { type: "string" }, moto: { type: "string" }, motivo: { type: "string" }, fecha_hora: { type: "string", description: "texto natural, ej. 'jueves 10:00'" } }, required: ["nombre", "moto", "motivo", "fecha_hora"] } },
  { name: "crear_pedido", description: "Registra un pedido confirmado de productos del catálogo.",
    input_schema: { type: "object", properties: { nombre: { type: "string" }, items: { type: "array", items: { type: "object", properties: { nombre: { type: "string" }, cantidad: { type: "integer" }, precio: { type: "number" } }, required: ["nombre", "cantidad", "precio"] } }, entrega: { type: "string", description: "'recoge' o dirección de envío" } }, required: ["nombre", "items", "entrega"] } },
  { name: "escalar", description: "Pasa la conversación al dueño: precio no listado, cotización compleja, garantía o queja. Úsala siempre que prometas consultar al dueño o cuando falte precio. Después de usarla, dile al cliente que le escribes hoy mismo.",
    input_schema: { type: "object", properties: { motivo: { type: "string", enum: ["precio", "cotizacion", "garantia", "queja", "otro"] }, resumen: { type: "string", description: "2 líneas: quién, qué pide, qué moto" } }, required: ["motivo", "resumen"] } },
];

async function runTool(name, input, ctx) {
  const { client, conversation } = ctx;
  if (name === "buscar_producto") {
    const r = await searchCatalog(client.catalog_csv_url, input.consulta);
    return r.length ? JSON.stringify(r) : "SIN_RESULTADOS";
  }
  if (name === "agendar_cita") {
    await logEvent(client.slug, "cita", { ...input, conversation_id: conversation.id, canal: conversation.channel_kind });
    await notifyOwner(client, `📅 Cita nueva: ${input.nombre} · ${input.moto} · ${input.motivo} · ${input.fecha_hora} (vía ${conversation.channel_kind})`);
    return "OK: cita registrada";
  }
  if (name === "crear_pedido") {
    const total = input.items.reduce((a, i) => a + i.cantidad * i.precio, 0);
    const { rows } = await pool.query(`INSERT INTO events (client_slug,kind,data) VALUES ($1,'pedido',$2) RETURNING id`, [client.slug, { ...input, total, conversation_id: conversation.id }]);
    const folio = String(rows[0].id).padStart(4, "0");
    await notifyOwner(client, `🛒 Pedido #${folio}: ${input.nombre} · ${input.items.map(i => `${i.cantidad}x ${i.nombre}`).join(", ")} · $${total.toLocaleString("es-MX")} · ${input.entrega}`);
    return `OK: pedido #${folio}, total $${total}`;
  }
  if (name === "escalar") {
    const { rows } = await pool.query(
      `INSERT INTO pending_actions (client_slug,owner_phone,kind,summary,conversation_id) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [client.slug, normalizePhone(client.owner_phone), input.motivo, input.resumen, conversation.id]);
    await setStatus(conversation.id, "human");
    const wa_status = await notifyOwner(client, `⚠️ Para ti (#${rows[0].id}, ${input.motivo}): ${input.resumen}\nResponde "${rows[0].id} tu respuesta" y se la mando al cliente.`);
    await logEvent(client.slug, "escalado", { ...input, conversation_id: conversation.id, pending_id: rows[0].id, wa_status: wa_status ?? null });
    return "OK: escalado al dueño";
  }
  return "herramienta desconocida";
}

export async function reply(client, conversation, userText) {
  await addMessage(conversation.id, "user", userText);
  if (conversation.status === "human") return null; // el dueño tomó la conversación
  const past = await history(conversation.id, 20);
  const messages = past.map(m => ({ role: m.role, content: m.content }));
  if (messages[messages.length - 1]?.content !== userText) messages.push({ role: "user", content: userText });

  const now = new Date().toLocaleString("es-MX", { timeZone: client.timezone, weekday: "long", hour: "2-digit", minute: "2-digit", day: "numeric", month: "long" });
  const system = `${client.system_prompt}\n\nCanal: ${conversation.channel_kind}. Fecha/hora actual: ${now}.`;

  let out = "";
  let escalado = false;
  for (let step = 0; step < 4; step++) {
    const res = await anthropic.messages.create({ model: MODEL, max_tokens: 500, system, tools: TOOLS, messages });
    const toolUses = res.content.filter(b => b.type === "tool_use");
    const text = res.content.filter(b => b.type === "text").map(b => b.text).join("").trim();
    if (!toolUses.length) { out = text; break; }
    messages.push({ role: "assistant", content: res.content });
    const results = [];
    for (const tu of toolUses) {
      if (tu.name === "escalar") escalado = true;
      const r = await runTool(tu.name, tu.input, { client, conversation });
      results.push({ type: "tool_result", tool_use_id: tu.id, content: r });
    }
    messages.push({ role: "user", content: results });
    if (res.stop_reason === "end_turn") { out = text; break; }
  }
  if (!out) out = "Déjame confirmarlo con el taller y te escribo hoy mismo 🔧";
  // Red de seguridad: si la respuesta promete consultar al dueño y el modelo no llamó escalar, se escala igual.
  if (!escalado && PROMESA_DUENO.test(out)) {
    await runTool("escalar", { motivo: "otro", resumen: `Red de seguridad (el bot prometió consultar sin escalar). Último mensaje del cliente: "${userText}"` }, { client, conversation });
    await logEvent(client.slug, "escalado_red", { conversation_id: conversation.id });
  }
  await addMessage(conversation.id, "assistant", out);
  await logEvent(client.slug, "respuesta", { conversation_id: conversation.id, canal: conversation.channel_kind });
  return out;
}
