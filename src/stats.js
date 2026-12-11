import { pool } from "./db.js";

// Métricas de los últimos N días por canal (page, instagram, whatsapp, test…) + total. Alimenta el tablero del perrito.
// - mensajes_recibidos: mensajes del cliente final. mensajes_atendidos: respuestas (bot o dueño vía "<id> texto").
// - primera_respuesta: por conversación, primer mensaje del cliente dentro del periodo → primera respuesta posterior.
//   Conversaciones sin respuesta (p. ej. en manos del dueño) cuentan en sin_respuesta, no en el promedio.
// - escaladas: creadas en el periodo, abiertas (open) / cerradas (answered). escaladas_abiertas_total: todas las abiertas, de cualquier fecha.
// - pedidos / citas: eventos del periodo; el canal sale de la conversación.
export async function stats(slug, { dias = 7, pruebas = true } = {}) {
  const P = [slug, dias];
  const desde = `now() - ($2::int * interval '1 day')`;
  const sinPruebas = pruebas ? "" : `AND c.channel_kind <> 'test'`;
  const q = (sql) => pool.query(sql, P).then(r => r.rows);

  const [mensajes, primera, escaladas, ventas, [abiertas]] = await Promise.all([
    q(`SELECT c.channel_kind AS canal,
         count(*) FILTER (WHERE m.role='user')::int AS mensajes_recibidos,
         count(*) FILTER (WHERE m.role='assistant')::int AS mensajes_atendidos,
         count(DISTINCT m.conversation_id)::int AS conversaciones
       FROM messages m JOIN conversations c ON c.id=m.conversation_id
       WHERE c.client_slug=$1 AND m.created_at > ${desde} ${sinPruebas}
       GROUP BY 1`),
    q(`WITH primeros AS (
         SELECT m.conversation_id, min(m.created_at) AS t0
         FROM messages m JOIN conversations c ON c.id=m.conversation_id
         WHERE c.client_slug=$1 AND m.role='user' AND m.created_at > ${desde} ${sinPruebas}
         GROUP BY 1),
       resp AS (
         SELECT p.conversation_id, extract(epoch FROM (
           SELECT min(a.created_at) FROM messages a WHERE a.conversation_id=p.conversation_id AND a.role='assistant' AND a.created_at >= p.t0) - p.t0) AS seg
         FROM primeros p)
       SELECT CASE WHEN grouping(c.channel_kind)=1 THEN '_total' ELSE c.channel_kind END AS canal,
         round(avg(seg))::int AS primera_respuesta_seg_promedio,
         round((percentile_cont(0.5) WITHIN GROUP (ORDER BY seg))::numeric)::int AS primera_respuesta_seg_mediana,
         count(seg)::int AS conversaciones_respondidas,
         (count(*) - count(seg))::int AS conversaciones_sin_respuesta
       FROM resp JOIN conversations c ON c.id=resp.conversation_id
       GROUP BY ROLLUP (c.channel_kind)`),
    q(`SELECT coalesce(c.channel_kind,'desconocido') AS canal,
         count(*) FILTER (WHERE p.status='open')::int AS escaladas_abiertas,
         count(*) FILTER (WHERE p.status<>'open')::int AS escaladas_cerradas
       FROM pending_actions p LEFT JOIN conversations c ON c.id=p.conversation_id
       WHERE p.client_slug=$1 AND p.created_at > ${desde} ${pruebas ? "" : "AND c.channel_kind IS DISTINCT FROM 'test'"}
       GROUP BY 1`),
    q(`SELECT coalesce(c.channel_kind, e.data->>'canal', 'desconocido') AS canal,
         count(*) FILTER (WHERE e.kind='pedido')::int AS pedidos,
         coalesce(sum((e.data->>'total')::numeric) FILTER (WHERE e.kind='pedido'), 0)::float AS pedidos_monto,
         count(*) FILTER (WHERE e.kind='cita')::int AS citas
       FROM events e LEFT JOIN conversations c ON c.id = (e.data->>'conversation_id')::int
       WHERE e.client_slug=$1 AND e.kind IN ('pedido','cita') AND e.created_at > ${desde}
         ${pruebas ? "" : "AND coalesce(c.channel_kind, e.data->>'canal', '') <> 'test'"}
       GROUP BY 1`),
    pool.query(`SELECT count(*)::int AS n FROM pending_actions p LEFT JOIN conversations c ON c.id=p.conversation_id
       WHERE p.client_slug=$1 AND p.status='open' ${pruebas ? "" : "AND c.channel_kind IS DISTINCT FROM 'test'"}`, [slug]).then(r => r.rows),
  ]);

  const vacio = () => ({ conversaciones: 0, mensajes_recibidos: 0, mensajes_atendidos: 0,
    primera_respuesta_seg_promedio: null, primera_respuesta_seg_mediana: null, conversaciones_respondidas: 0, conversaciones_sin_respuesta: 0,
    escaladas_abiertas: 0, escaladas_cerradas: 0, pedidos: 0, pedidos_monto: 0, citas: 0 });
  const por_canal = {};
  const fila = (canal) => (por_canal[canal] ??= vacio());
  for (const set of [mensajes, escaladas, ventas]) for (const { canal, ...v } of set) Object.assign(fila(canal), v);
  let totalPrimera = {};
  for (const { canal, ...v } of primera) canal === "_total" ? (totalPrimera = v) : Object.assign(fila(canal), v);

  const total = vacio();
  for (const c of Object.values(por_canal)) for (const k of ["conversaciones", "mensajes_recibidos", "mensajes_atendidos", "escaladas_abiertas", "escaladas_cerradas", "pedidos", "pedidos_monto", "citas"]) total[k] += c[k];
  Object.assign(total, totalPrimera); // promedio/mediana global calculados sobre todas las conversaciones, no promedio de promedios

  const { rows: [{ desde: d, hasta }] } = await pool.query(`SELECT now() - ($1::int * interval '1 day') AS desde, now() AS hasta`, [dias]);
  return { slug, dias, incluye_pruebas: pruebas, desde: d, hasta, total, por_canal, escaladas_abiertas_total: abiertas.n };
}

// Datos del tablero del dueño (/tablero/:slug): stats de 7 días sin pruebas + últimas conversaciones + racha.
// - conversaciones_recientes: las 7 con actividad más reciente en el periodo; resumen = último mensaje del cliente (recortado).
//   estado: 'escalada' (pendiente abierto) | 'sin_respuesta' (lo último es del cliente) | 'atendida'.
// - racha_dias: días con mensajes, seguidos hacia atrás desde el más reciente, en que todo mensaje del cliente tuvo respuesta
//   posterior. Los días sin mensajes no rompen ni suman. Un mensaje sin respuesta de hace menos de 10 min no cuenta todavía (el bot puede estar contestando).
export async function tablero(client, { dias = 7 } = {}) {
  const base = await stats(client.slug, { dias, pruebas: false });
  const [recientes, dias_r] = await Promise.all([
    pool.query(`
      SELECT c.channel_kind AS canal, c.user_name AS nombre, u.created_at AS hora,
        left(regexp_replace(u.content, '\\s+', ' ', 'g'), 90) AS resumen,
        CASE WHEN EXISTS (SELECT 1 FROM pending_actions p WHERE p.conversation_id=c.id AND p.status='open') THEN 'escalada'
             WHEN (SELECT m.role FROM messages m WHERE m.conversation_id=c.id AND m.role IN ('user','assistant') ORDER BY m.id DESC LIMIT 1)='user' THEN 'sin_respuesta'
             ELSE 'atendida' END AS estado
      FROM conversations c
      JOIN LATERAL (SELECT m.content, m.created_at FROM messages m WHERE m.conversation_id=c.id AND m.role='user' ORDER BY m.id DESC LIMIT 1) u ON true
      WHERE c.client_slug=$1 AND c.channel_kind<>'test' AND u.created_at > now() - ($2::int * interval '1 day')
      ORDER BY u.created_at DESC LIMIT 7`, [client.slug, dias]).then(r => r.rows),
    pool.query(`
      WITH u AS (
        SELECT (m.created_at AT TIME ZONE $2)::date AS d, m.created_at,
          EXISTS (SELECT 1 FROM messages a WHERE a.conversation_id=m.conversation_id AND a.role='assistant' AND a.created_at >= m.created_at) AS ok
        FROM messages m JOIN conversations c ON c.id=m.conversation_id
        WHERE c.client_slug=$1 AND c.channel_kind<>'test' AND m.role='user' AND m.created_at > now() - interval '60 days')
      SELECT d, bool_and(ok) AS ok FROM u
      WHERE ok OR created_at < now() - interval '10 minutes'
      GROUP BY 1 ORDER BY 1 DESC`, [client.slug, client.timezone || "America/Monterrey"]).then(r => r.rows),
  ]);
  let racha_dias = 0;
  for (const r of dias_r) { if (!r.ok) break; racha_dias++; }
  return { ...base, cliente: { slug: client.slug, nombre: client.name }, conversaciones_recientes: recientes, racha_dias };
}
