import midgard from "./midgard.js";
export const clients = { [midgard.slug]: midgard };
export function clientBySlug(slug) { return clients[slug]; }
