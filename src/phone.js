// Números de WhatsApp en un solo formato: solo dígitos, E.164 sin «+».
// México: Meta manda los celulares como 521 + 10 dígitos (13), pero el número del dueño se guarda como 52 + 10 (12).
// Se quita el «1» después del 52 para que los dos lados comparen igual. Cualquier otro número queda solo con dígitos.
export function normalizePhone(v) {
  const d = String(v ?? "").replace(/\D/g, "");
  return d.length === 13 && d.startsWith("521") ? "52" + d.slice(3) : d;
}
