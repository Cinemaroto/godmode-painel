/* Serviço do Godmode (Cloudflare Worker).
   Guarda áudios e capas no R2 e gera o feed RSS que as plataformas leem.
   Só episódios marcados como "aberto" no painel saem no feed ou tocam aqui. */

const JWKS = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const CACHE_SEG = 120;
const PARTE_MAX = 90 * 1024 * 1024;
const CAPA_MAX = 10 * 1024 * 1024;
const TIPOS = { mp3: "audio/mpeg", m4a: "audio/mp4" };
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,HEAD,POST,PUT,OPTIONS",
  "access-control-allow-headers": "authorization,content-type,range",
  "access-control-expose-headers": "content-length,content-range",
};

class Erro extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}
const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { ...CORS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});

/* ---------- login do administrador (token do Firebase) ---------- */
const b64 = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const parte = s => JSON.parse(new TextDecoder().decode(b64(s)));

export async function exigeAdmin(req, env) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
  const p = token.split(".");
  if (p.length !== 3) throw new Erro(401, "Entre no painel de novo.");
  let cab, dados;
  try { cab = parte(p[0]); dados = parte(p[1]); } catch { throw new Erro(401, "Login inválido."); }
  if (cab.alg !== "RS256") throw new Erro(401, "Login inválido.");
  const r = await fetch(JWKS, { cf: { cacheTtl: 3600, cacheEverything: true } });
  if (!r.ok) throw new Erro(503, "Não consegui conferir o login agora.");
  const jwk = (await r.json()).keys.find(k => k.kid === cab.kid);
  if (!jwk) throw new Erro(401, "Login inválido.");
  const alg = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const chave = await crypto.subtle.importKey("jwk", jwk, alg, false, ["verify"]);
  const ok = await crypto.subtle.verify(alg, chave, b64(p[2]), new TextEncoder().encode(p[0] + "." + p[1]));
  const agora = Date.now() / 1000;
  if (!ok || dados.aud !== env.FIREBASE_PROJECT || !dados.sub ||
      dados.iss !== "https://securetoken.google.com/" + env.FIREBASE_PROJECT ||
      !(dados.exp > agora) || !(dados.iat <= agora + 60)) throw new Erro(401, "Login vencido ou inválido.");
  if (dados.email !== env.ADMIN_EMAIL || dados.email_verified !== true) throw new Erro(403, "Esta conta não é a de administrador.");
}

/* ---------- leitura do Firestore ---------- */
function valor(v) {
  if (!v || "nullValue" in v) return null;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("mapValue" in v) return campos(v.mapValue.fields);
  return Object.values(v)[0];
}
const campos = f => Object.fromEntries(Object.entries(f || {}).map(([k, v]) => [k, valor(v)]));
const base = env => `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT}/databases/(default)/documents`;

async function leBanco(env) {
  const sel = ["num", "nome", "data", "assuntos", "participantes", "publicar", "oculto", "aberto", "guid", "r2", "capaR2"];
  const [q, c] = await Promise.all([
    fetch(`${base(env)}:runQuery?key=${env.FIREBASE_API_KEY}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ structuredQuery: {
        from: [{ collectionId: "episodes" }],
        select: { fields: sel.map(fieldPath => ({ fieldPath })) },
        where: { fieldFilter: { field: { fieldPath: "aberto" }, op: "EQUAL", value: { booleanValue: true } } },
      } }),
    }),
    fetch(`${base(env)}/config/feed?key=${env.FIREBASE_API_KEY}`),
  ]);
  // Nunca devolve feed vazio por causa de uma falha: as plataformas apagariam os episódios.
  if (!q.ok || (!c.ok && c.status !== 404)) throw new Erro(503, "Banco de dados indisponível.");
  return {
    eps: (await q.json()).filter(x => x.document).map(x => campos(x.document.fields)),
    cfg: c.ok ? campos((await c.json()).fields) : {},
  };
}
async function banco(env) {
  const cache = globalThis.caches?.default, chave = "https://cache.godmode.internal/banco";
  const salvo = await cache?.match(chave);
  if (salvo) return salvo.json();
  const d = await leBanco(env);
  await cache?.put(chave, new Response(JSON.stringify(d), { headers: { "cache-control": "max-age=" + CACHE_SEG } }));
  return d;
}

/* ---------- regras de publicação ---------- */
// O painel grava a hora local, sem fuso: vale o horário de Brasília.
export function quando(e) {
  if (e.publicar) return new Date(e.publicar + (e.publicar.length === 16 ? ":00" : "") + "-03:00");
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(e.data || "");
  return m ? new Date(`${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}T12:00:00-03:00`) : new Date(NaN);
}
export function noAr(e, agora = Date.now()) {
  if (e.aberto !== true || e.oculto) return false;
  return !e.publicar || quando(e).getTime() <= agora;
}

/* ---------- feed RSS ---------- */
const x = s => String(s ?? "").replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
  .replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));

export function montaFeed(cfg, eps, origem, agora = Date.now()) {
  const itens = eps.filter(e => noAr(e, agora) && e.r2?.key && e.r2.bytes && !isNaN(quando(e)))
    .sort((a, b) => quando(b) - quando(a) || b.num - a.num);
  const desc = e => [e.assuntos, e.participantes && "Participantes: " + e.participantes].filter(Boolean).join("\n\n") || e.nome;
  const cat = String(cfg.categoria || "Leisure > Video Games").split(">").map(s => s.trim());
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
<title>${x(cfg.titulo)}</title>
<link>${x(cfg.link)}</link>
<atom:link href="${x(origem)}/feed.xml" rel="self" type="application/rss+xml"/>
<description>${x(cfg.descricao)}</description>
<language>pt-br</language>
<itunes:author>${x(cfg.autor)}</itunes:author>
<itunes:owner><itunes:name>${x(cfg.autor)}</itunes:name><itunes:email>${x(cfg.email)}</itunes:email></itunes:owner>
<itunes:image href="${x(cfg.capa)}"/>
<itunes:category text="${x(cat[0])}">${cat[1] ? `<itunes:category text="${x(cat[1])}"/>` : ""}</itunes:category>
<itunes:explicit>${cfg.explicito ? "true" : "false"}</itunes:explicit>
${itens.map(e => `<item>
<title>${x(e.nome)}</title>
<description>${x(desc(e))}</description>
<guid isPermaLink="false">${x(e.guid || "godmode-" + e.num)}</guid>
<pubDate>${quando(e).toUTCString()}</pubDate>
<enclosure url="${x(origem + "/" + e.r2.key)}" length="${Number(e.r2.bytes)}" type="${x(e.r2.tipo || "audio/mpeg")}"/>
<itunes:episode>${Number(e.num)}</itunes:episode>
${e.r2.seg ? `<itunes:duration>${Math.round(e.r2.seg)}</itunes:duration>\n` : ""}${e.capaR2 ? `<itunes:image href="${x(origem + "/" + e.capaR2)}"/>\n` : ""}</item>`).join("\n")}
</channel>
</rss>
`;
}

async function feed(req, env, origem) {
  const { eps, cfg } = await banco(env);
  const falta = ["titulo", "descricao", "autor", "email", "link", "capa"].filter(k => !cfg[k]);
  if (falta.length) throw new Erro(503, "Preencha os dados do programa no painel: " + falta.join(", "));
  return new Response(req.method === "HEAD" ? null : montaFeed(cfg, eps, origem), {
    headers: { ...CORS, "content-type": "application/rss+xml; charset=utf-8", "cache-control": "public, max-age=" + CACHE_SEG },
  });
}

/* ---------- entrega de arquivos ---------- */
async function arquivo(req, env, key) {
  const audio = key.startsWith("audio/");
  if (audio) {
    const { eps } = await banco(env);
    const num = Number(/^audio\/(\d+)-/.exec(key)?.[1]);
    const e = eps.find(e => e.num === num);
    if (!e || !noAr(e)) throw new Erro(403, "Episódio só para assinantes.");
  }
  const cab = o => {
    const h = new Headers(CORS);
    o.writeHttpMetadata(h);
    h.set("etag", o.httpEtag); h.set("accept-ranges", "bytes");
    // O áudio pode deixar de ser aberto, então não fica guardado por muito tempo em caches públicos.
    h.set("cache-control", audio ? "private, max-age=3600" : "public, max-age=86400");
    return h;
  };
  if (req.method === "HEAD") {
    const o = await env.AUDIOS.head(key);
    if (!o) throw new Erro(404, "Arquivo não encontrado.");
    const h = cab(o); h.set("content-length", o.size);
    return new Response(null, { headers: h });
  }
  const pedeParte = /^bytes=(\d+-\d*|-\d+)$/.test(req.headers.get("range") || "");
  let o;
  try { o = await env.AUDIOS.get(key, pedeParte ? { range: req.headers } : {}); }
  catch (e) { if (pedeParte) throw new Erro(416, "Trecho inválido."); throw e; }
  if (!o) throw new Erro(404, "Arquivo não encontrado.");
  const h = cab(o);
  if (!pedeParte || !o.range) { h.set("content-length", o.size); return new Response(o.body, { headers: h }); }
  const ini = o.range.offset ?? o.size - o.range.suffix;
  const tam = o.range.length ?? o.size - ini;
  h.set("content-range", `bytes ${ini}-${ini + tam - 1}/${o.size}`); h.set("content-length", tam);
  return new Response(o.body, { status: 206, headers: h });
}

/* ---------- administração ---------- */
function novaChave(pasta, num, ext) {
  if (!/^\d{1,5}$/.test(String(num))) throw new Erro(400, "Número do episódio inválido.");
  return `${pasta}/${num}-${crypto.randomUUID().slice(0, 8)}.${ext}`;
}
const chaveAudio = k => { if (!/^audio\/\d+-[0-9a-f]{8}\.(mp3|m4a)$/.test(k || "")) throw new Erro(400, "Arquivo inválido."); return k; };
const extDe = nome => { const e = /\.(mp3|m4a)$/i.exec(nome || "")?.[1].toLowerCase(); if (!e) throw new Erro(400, "Use um arquivo .mp3 ou .m4a."); return e; };

export function linkDropbox(s) {
  let u; try { u = new URL(s); } catch { throw new Erro(400, "Link inválido."); }
  if (u.protocol !== "https:" || !["www.dropbox.com", "dropbox.com", "dl.dropboxusercontent.com"].includes(u.hostname))
    throw new Erro(400, "O link precisa ser do Dropbox.");
  u.hostname = "dl.dropboxusercontent.com"; u.searchParams.set("dl", "1");
  return u;
}

async function admin(req, env, url) {
  await exigeAdmin(req, env);
  const rota = req.method + " " + url.pathname, q = url.searchParams;
  if (rota === "POST /admin/envio") {
    const { num, nome } = await req.json(), ext = extDe(nome), key = novaChave("audio", num, ext);
    const m = await env.AUDIOS.createMultipartUpload(key, { httpMetadata: { contentType: TIPOS[ext] } });
    return json({ key, id: m.uploadId });
  }
  if (rota === "PUT /admin/envio") {
    const tam = Number(req.headers.get("content-length"));
    if (!tam || tam > PARTE_MAX) throw new Erro(413, "Pedaço do arquivo com tamanho inválido.");
    const m = env.AUDIOS.resumeMultipartUpload(chaveAudio(q.get("key")), q.get("id"));
    return json(await m.uploadPart(Number(q.get("parte")), req.body));
  }
  if (rota === "POST /admin/envio/fim") {
    const { key, id, partes } = await req.json();
    const o = await env.AUDIOS.resumeMultipartUpload(chaveAudio(key), id).complete(partes);
    return json({ key, bytes: o.size, tipo: TIPOS[extDe(key)] });
  }
  if (rota === "POST /admin/importar") {
    const { num, link } = await req.json(), u = linkDropbox(link), ext = extDe(decodeURIComponent(u.pathname));
    const r = await fetch(u);
    if (!r.ok || /text\/html/.test(r.headers.get("content-type") || "")) throw new Erro(502, "O Dropbox não entregou o arquivo. Confira o link.");
    if (!r.headers.get("content-length")) throw new Erro(502, "O Dropbox não informou o tamanho do arquivo.");
    const key = novaChave("audio", num, ext);
    const o = await env.AUDIOS.put(key, r.body, { httpMetadata: { contentType: TIPOS[ext] } });
    return json({ key, bytes: o.size, tipo: TIPOS[ext] });
  }
  if (rota === "PUT /admin/capa") {
    const b = await req.arrayBuffer(), v = new Uint8Array(b);
    if (b.byteLength > CAPA_MAX || v[0] !== 0xff || v[1] !== 0xd8) throw new Erro(400, "A capa precisa ser JPEG de até 10 MB.");
    const key = novaChave("capa", q.get("num"), "jpg");
    await env.AUDIOS.put(key, b, { httpMetadata: { contentType: "image/jpeg" } });
    return json({ key });
  }
  if (rota === "GET /admin/feed-antigo") {
    let u; try { u = new URL(q.get("url")); } catch { throw new Erro(400, "Link inválido."); }
    if (u.protocol !== "https:" || u.hostname !== "anchor.fm") throw new Erro(400, "Use o endereço do feed que começa com https://anchor.fm/");
    const r = await fetch(u);
    if (!r.ok) throw new Erro(502, "O feed atual não respondeu.");
    return new Response(r.body, { headers: { ...CORS, "content-type": "application/xml; charset=utf-8" } });
  }
  throw new Erro(404, "Não encontrado.");
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if (url.pathname.startsWith("/admin/")) return await admin(req, env, url);
      if (req.method !== "GET" && req.method !== "HEAD") throw new Erro(405, "Método não permitido.");
      if (url.pathname === "/feed.xml") return await feed(req, env, url.origin);
      if (/^\/(audio|capa)\/[\w.-]+$/.test(url.pathname)) return await arquivo(req, env, url.pathname.slice(1));
      if (url.pathname === "/") return json({ ok: true });
      throw new Erro(404, "Não encontrado.");
    } catch (e) {
      if (!(e instanceof Erro)) console.error(e);
      return json({ erro: e instanceof Erro ? e.message : "Erro interno." }, e.status || 500);
    }
  },
};
