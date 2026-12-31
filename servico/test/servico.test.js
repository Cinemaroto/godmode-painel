import test from "node:test";
import assert from "node:assert/strict";
import servico, { montaFeed, noAr, quando, linkAudio } from "../src/index.js";

const env = { FIREBASE_PROJECT: "p", FIREBASE_API_KEY: "k", ADMIN_EMAIL: "a@b.c" };
const cfg = { titulo: "G & M", descricao: "d", autor: "a", email: "e", link: "https://l", capa: "https://c" };
const ep = (num, o = {}) => ({ num, nome: "Ep <" + num + ">", data: "02/08/2026", aberto: true, r2: { key: `audio/${num}-0123abcd.mp3`, bytes: 10, tipo: "audio/mpeg", seg: 61 }, ...o });
const fv = v => v === null ? { nullValue: null } : typeof v === "boolean" ? { booleanValue: v } : typeof v === "number" ? { integerValue: String(v) }
  : typeof v === "object" ? { mapValue: { fields: ff(v) } } : { stringValue: v };
const ff = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fv(v)]));

const par = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const jwk = { ...await crypto.subtle.exportKey("jwk", par.publicKey), kid: "1" };
async function token(o = {}) {
  const e = v => Buffer.from(JSON.stringify(v)).toString("base64url"), t = Date.now() / 1000 | 0;
  const s = e({ alg: "RS256", kid: "1" }) + "." + e({ aud: "p", iss: "https://securetoken.google.com/p", sub: "u", iat: t, exp: t + 60, email: "a@b.c", email_verified: true, ...o });
  return s + "." + Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", par.privateKey, Buffer.from(s))).toString("base64url");
}
let eps = [], bancoOk = true;
globalThis.fetch = async u => {
  u = String(u);
  if (u.includes("jwk")) return Response.json({ keys: [jwk] });
  if (!bancoOk) return new Response("", { status: 500 });
  if (u.includes(":runQuery")) return Response.json(eps.map(e => ({ document: { fields: ff(e) } })));
  if (u.includes("/config/feed")) return Response.json({ fields: ff(cfg) });
  if (u.includes("dropbox")) return new Response("abc", { headers: { "content-length": "3", "content-type": "audio/mpeg" } });
  throw new Error("fetch inesperado " + u);
};
const guardados = {};
env.AUDIOS = {
  async get(key, o) {
    const range = o.range ? { offset: 2, length: 3 } : undefined;
    return { size: 10, range, body: "x".repeat(range ? 3 : 10), httpEtag: '"1"', writeHttpMetadata: h => h.set("content-type", "audio/mpeg") };
  },
  async put(key, corpo) { guardados[key] = await new Response(corpo).text(); return { size: guardados[key].length }; },
};
const pede = (p, o) => servico.fetch(new Request("https://s.dev" + p, o), env);

test("agendamento usa o horário de Brasília", () => {
  const e = ep(1, { publicar: "2026-08-10T10:00" });
  assert.equal(quando(e).toISOString(), "2026-08-10T13:00:00.000Z");
  assert.equal(noAr(e, Date.parse("2026-08-10T12:59:00Z")), false);
  assert.equal(noAr(e, Date.parse("2026-08-10T13:00:00Z")), true);
});
test("feed só leva aberto, no ar e com áudio copiado", () => {
  const f = montaFeed(cfg, [ep(1), ep(2, { aberto: false }), ep(3, { oculto: true }), ep(4, { publicar: "2999-01-01T10:00" }), ep(5, { r2: null }), ep(6, { guid: "antigo" })], "https://s.dev");
  assert.equal(f.match(/<item>/g).length, 2);
  assert.match(f, /G &amp; M/); assert.match(f, /Ep &lt;1&gt;/);
  assert.match(f, />antigo<\/guid>/); assert.match(f, />godmode-1<\/guid>/);
});
test("falha do banco não vira feed vazio", async () => {
  bancoOk = false; assert.equal((await pede("/feed.xml")).status, 503);
  bancoOk = true; assert.equal((await pede("/feed.xml")).status, 200);
});
test("áudio restrito é bloqueado e o aberto aceita trechos", async () => {
  eps = [ep(1)];
  assert.equal((await pede("/audio/2-0123abcd.mp3")).status, 403);
  const r = await pede("/audio/1-0123abcd.mp3", { headers: { range: "bytes=2-4" } });
  assert.equal(r.status, 206); assert.equal(r.headers.get("content-range"), "bytes 2-4/10");
  assert.equal((await pede("/audio/1-0123abcd.mp3")).status, 200);
});
test("administração exige a conta certa e login válido", async () => {
  const manda = async t => (await pede("/admin/importar", { method: "POST", headers: { authorization: "Bearer " + t }, body: JSON.stringify({ num: 7, link: "https://www.dropbox.com/s/a/x.mp3?dl=0" }) })).status;
  assert.equal(await manda(""), 401);
  assert.equal(await manda(await token({ email: "x@y.z" })), 403);
  assert.equal(await manda(await token({ email_verified: false })), 403);
  assert.equal(await manda(await token({ exp: 1 })), 401);
  assert.equal(await manda(await token({ aud: "outro" })), 401);
  assert.equal(await manda((await token()).slice(0, -8) + "AAAAAAAA"), 401);
  assert.equal(Object.keys(guardados).length, 0);
  assert.equal(await manda(await token()), 200);
  assert.deepEqual(Object.values(guardados), ["abc"]);
});
test("importação só aceita Dropbox e Anchor", () => {
  assert.throws(() => linkAudio("https://dropbox.com.mal.com/x.mp3"));
  assert.equal(linkAudio("https://www.dropbox.com/scl/fi/a/x.mp3?rlkey=z&dl=0").href, "https://dl.dropboxusercontent.com/scl/fi/a/x.mp3?rlkey=z&dl=1");
});
