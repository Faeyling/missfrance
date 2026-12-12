// Salon en direct : stockage Redis
const { createClient } = require("redis");
// REDIS_URL, avec ou sans préfixe ajouté par Vercel
const URL_ = process.env.REDIS_URL || Object.entries(process.env).find(([k]) => k.endsWith("REDIS_URL"))?.[1];
const SIZE = { t12: 12, t5: 5, pod: 3 };

let connexion;
async function redis(...cmd) {
  if (!URL_) throw new Error("REDIS_URL absente");
  connexion ||= (async () => {
    const c = createClient({ url: URL_ });
    c.on("error", e => console.error(e));
    await c.connect();
    return c;
  })().catch(e => { connexion = null; throw e; });
  return (await connexion).sendCommand(cmd.map(String));
}
const pid = x => require("crypto").createHash("sha256").update(x).digest("hex").slice(0, 10);
const list = (a, n) => Array.isArray(a) && a.length <= n && a.every(x => Number.isInteger(x) && x >= -1 && x < 31);

module.exports = async (req, res) => {
  try {
    if (req.method !== "POST") return res.status(405).json({ error: "POST uniquement" });
    const b = req.body || {};
    const code = String(b.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
    const id = String(b.id || "");
    const nick = String(b.nick || "").trim().slice(0, 20);
    if (!code || !/^[a-z0-9]{8,40}$/.test(id) || !nick) return res.status(400).json({ error: "Prénom et code requis" });
    const key = `salon:${code}`, offKey = `${key}:off`;

    if (b.officiel) {
      if (!process.env.ADMIN_PASSWORD || b.mdp !== process.env.ADMIN_PASSWORD) return res.status(403).json({ error: "Mot de passe incorrect" });
      const o = b.officiel;
      if (!Object.keys(SIZE).every(k => list(o[k], SIZE[k]))) return res.status(400).json({ error: "Résultats invalides" });
      await redis("SET", offKey, JSON.stringify({ t12: o.t12, t5: o.t5, pod: o.pod }), "EX", 604800);
    }
    const banKey = `${key}:ban`;
    if (b.virer) {
      if (!process.env.ADMIN_PASSWORD || b.mdp !== process.env.ADMIN_PASSWORD) return res.status(403).json({ error: "Mot de passe incorrect" });
      const champs = await redis("HGETALL", key);
      const cible = champs.filter((_, i) => i % 2 === 0).map(f => f.split("|")[0]).find(w => pid(w) === b.virer);
      if (cible && cible !== id) {
        await redis("SADD", banKey, cible);
        await redis("EXPIRE", banKey, 604800);
        await redis("HDEL", key, ...["nick", ...Object.keys(SIZE)].map(k => `${cible}|${k}`));
      }
    }
    if (await redis("SISMEMBER", banKey, id)) return res.status(403).json({ error: "L’animateur t’a retiré de ce salon." });
    const off = JSON.parse((await redis("GET", offKey)) || "null");

    if ((await redis("HLEN", key)) < 200) {
      await redis("HSET", key, `${id}|nick`, nick);
      for (const k in SIZE) {
        const p = b.picks && b.picks[k];
        const closed = off && off[k].some(x => x >= 0);
        // modifiable tant que les résultats ne sont pas publiés
        if (!closed && p && list(p, SIZE[k]) && p.length === SIZE[k] && new Set(p).size === p.length && p.every(x => x >= 0))
          await redis("HSET", key, `${id}|${k}`, JSON.stringify(p));
      }
      await redis("EXPIRE", key, 604800);
    }

    const flat = await redis("HGETALL", key);
    const all = {};
    for (let i = 0; i < flat.length; i += 2) {
      const [who, k] = flat[i].split("|");
      (all[who] ||= {})[k] = k === "nick" ? flat[i + 1] : JSON.parse(flat[i + 1]);
    }
    const me = all[id] || {};
    const players = Object.entries(all).map(([who, p]) => {
      const out = { pid: pid(who), nick: p.nick, me: who === id, ok: {}, picks: {}, r: p };
      for (const k in SIZE) {
        out.ok[k] = !!p[k];
        // les choix des autres ne sont visibles qu'une fois la catégorie close (anti-copie)
        if (p[k] && (who === id || (off && off[k].some(x => x >= 0)))) out.picks[k] = p[k];
      }
      // score calculé ici, sans révéler les choix
      const r = off || { t12: [], t5: [], pod: [] };
      const hit = k => (p[k] || []).filter(x => r[k].includes(x)).length;
      out.score = hit("t12") + 2 * hit("t5") + (p.pod || []).reduce((s, x, i) => s + (r.pod[i] === x ? (i ? 3 : 5) : r.pod.includes(x) ? 1 : 0), 0);
      delete out.r;
      return out;
    }).sort((a, b) => b.score - a.score || a.nick.localeCompare(b.nick));

    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ players, officiel: off, mine: { t12: me.t12, t5: me.t5, pod: me.pod } });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Serveur indisponible, vérifie la base Redis" });
  }
};
