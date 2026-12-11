import pg from "pg";
import crypto from "node:crypto";
import { normalizePhone } from "./phone.js";

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

export async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS clients (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      owner_phone TEXT,            -- WhatsApp del dueño (E.164 sin +) para reportes
      created_at TIMESTAMPTZ DEFAULT now()
    );
    -- Clave del tablero del dueño (/tablero/:slug?k=...). Se genera al registrar el cliente si no existe.
    ALTER TABLE clients ADD COLUMN IF NOT EXISTS dashboard_key TEXT;
    CREATE TABLE IF NOT EXISTS channels (
      id SERIAL PRIMARY KEY,
      client_slug TEXT REFERENCES clients(slug),
      kind TEXT NOT NULL,          -- 'page' | 'instagram' | 'whatsapp'
      external_id TEXT NOT NULL,   -- page id / ig account id / evolution instance
      name TEXT,
      token TEXT,                  -- page access token (page/ig)
      meta JSONB DEFAULT '{}',
      created_at TIMESTAMPTZ DEFAULT now(),
      UNIQUE (kind, external_id)
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id SERIAL PRIMARY KEY,
      client_slug TEXT REFERENCES clients(slug),
      channel_kind TEXT NOT NULL,
      channel_id TEXT NOT NULL,    -- page id / ig id / instance
      user_id TEXT NOT NULL,       -- PSID / IGSID / jid
      user_name TEXT,
      status TEXT DEFAULT 'bot',   -- 'bot' | 'human'
      last_at TIMESTAMPTZ DEFAULT now(),
      UNIQUE (channel_kind, channel_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id SERIAL PRIMARY KEY,
      conversation_id INT REFERENCES conversations(id),
      role TEXT NOT NULL,          -- 'user' | 'assistant' | 'tool'
      content TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS events (
      id SERIAL PRIMARY KEY,
      client_slug TEXT,
      kind TEXT NOT NULL,          -- 'cita' | 'pedido' | 'escalado' | 'respuesta' | 'resena'
      data JSONB DEFAULT '{}',
      resolved BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS pending_actions (
      id SERIAL PRIMARY KEY,
      client_slug TEXT,
      owner_phone TEXT,
      kind TEXT NOT NULL,          -- 'precio' | 'queja' | 'cotizacion'
      summary TEXT NOT NULL,
      conversation_id INT,
      status TEXT DEFAULT 'open',  -- open | answered
      answer TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
}

// 24 caracteres base64url (18 bytes aleatorios).
const newDashboardKey = () => crypto.randomBytes(18).toString("base64url");

export async function upsertClient({ slug, name, owner_phone }) {
  await pool.query(
    `INSERT INTO clients (slug,name,owner_phone,dashboard_key) VALUES ($1,$2,$3,$4)
     ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name, owner_phone=COALESCE(EXCLUDED.owner_phone, clients.owner_phone),
       dashboard_key=COALESCE(clients.dashboard_key, EXCLUDED.dashboard_key)`,
    [slug, name, owner_phone ? normalizePhone(owner_phone) : null, newDashboardKey()]
  );
}

export async function getDashboardKey(slug) {
  const { rows } = await pool.query(`SELECT dashboard_key FROM clients WHERE slug=$1`, [slug]);
  return rows[0]?.dashboard_key || null;
}

// Compara en tiempo constante; false si falta cualquiera de las dos.
export async function validDashboardKey(slug, key) {
  const real = await getDashboardKey(slug);
  if (!real || typeof key !== "string" || !key) return false;
  const h = (v) => crypto.createHash("sha256").update(v).digest();
  return crypto.timingSafeEqual(h(real), h(key));
}

export async function upsertChannel({ client_slug, kind, external_id, name, token, meta = {} }) {
  await pool.query(
    `INSERT INTO channels (client_slug,kind,external_id,name,token,meta) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (kind,external_id) DO UPDATE SET client_slug=EXCLUDED.client_slug, name=EXCLUDED.name, token=EXCLUDED.token, meta=EXCLUDED.meta`,
    [client_slug, kind, external_id, name, token, meta]
  );
}

export async function getChannel(kind, external_id) {
  const { rows } = await pool.query(`SELECT * FROM channels WHERE kind=$1 AND external_id=$2`, [kind, external_id]);
  return rows[0];
}

export async function getConversation({ client_slug, channel_kind, channel_id, user_id, user_name }) {
  const { rows } = await pool.query(
    `INSERT INTO conversations (client_slug,channel_kind,channel_id,user_id,user_name) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (channel_kind,channel_id,user_id) DO UPDATE SET last_at=now(), user_name=COALESCE(EXCLUDED.user_name, conversations.user_name)
     RETURNING *`,
    [client_slug, channel_kind, channel_id, user_id, user_name || null]
  );
  return rows[0];
}

export async function addMessage(conversation_id, role, content) {
  await pool.query(`INSERT INTO messages (conversation_id,role,content) VALUES ($1,$2,$3)`, [conversation_id, role, content]);
}

export async function history(conversation_id, limit = 20) {
  const { rows } = await pool.query(
    `SELECT role, content FROM messages WHERE conversation_id=$1 AND role IN ('user','assistant') ORDER BY id DESC LIMIT $2`,
    [conversation_id, limit]
  );
  return rows.reverse();
}

export async function logEvent(client_slug, kind, data = {}) {
  await pool.query(`INSERT INTO events (client_slug,kind,data) VALUES ($1,$2,$3)`, [client_slug, kind, data]);
}

export async function setStatus(conversation_id, status) {
  await pool.query(`UPDATE conversations SET status=$2 WHERE id=$1`, [conversation_id, status]);
}
