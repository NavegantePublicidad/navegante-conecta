// Catálogo desde Google Sheet publicado como CSV con columnas estilo Shopify:
// Handle, Title, Body (HTML), Vendor, Type, Tags, Variant SKU, Variant Price, Variant Compare At Price, Variant Inventory Qty, Image Src
const cache = new Map(); // url -> {at, rows}
const TTL = 5 * 60 * 1000;

function parseCsv(text) {
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows.filter(r => r.some(x => x.trim()));
  return body.map(r => Object.fromEntries(head.map((h, i) => [h.trim(), (r[i] || "").trim()])));
}

export async function loadCatalog(url) {
  if (!url) return [];
  const c = cache.get(url);
  if (c && Date.now() - c.at < TTL) return c.rows;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`catalog fetch ${res.status}`);
  const rows = parseCsv(await res.text()).map(r => ({
    sku: r["Variant SKU"], nombre: r["Title"], tipo: r["Type"], tags: r["Tags"],
    precio: Number(r["Variant Price"] || 0), antes: Number(r["Variant Compare At Price"] || 0),
    existencia: Number(r["Variant Inventory Qty"] || 0), foto: r["Image Src"], desc: (r["Body (HTML)"] || "").replace(/<[^>]+>/g, " ").slice(0, 200),
  })).filter(r => r.nombre);
  cache.set(url, { at: Date.now(), rows });
  return rows;
}

const norm = s => (s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

export async function searchCatalog(url, query, limit = 5) {
  const rows = await loadCatalog(url);
  const terms = norm(query).split(/[^a-z0-9/.-]+/).filter(t => t.length > 1);
  const scored = rows.map(r => {
    const hay = norm([r.nombre, r.tipo, r.tags, r.sku, r.desc].join(" "));
    const score = terms.reduce((a, t) => a + (hay.includes(t) ? 1 : 0), 0);
    return { r, score };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
  return scored.map(x => x.r);
}
