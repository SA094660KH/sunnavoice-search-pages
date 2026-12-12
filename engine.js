// Moteur de recherche côté navigateur. Aucune donnée n'est envoyée à un serveur.
// normalize / stem / tokenize / fnv1a DOIVENT rester identiques à arabic_text.py et build_index.py.
// v2 : retrait du mélange « sémantique » par hachage (il favorisait artificiellement 30 vidéos) ;
//      complétude (niveau 1 Gemini) dans le classement ; indicateur de confiance.

const MAXTOK = 24;
const PREF = ["وال", "فال", "بال", "كال", "ولل", "فلل", "بلل", "ال", "لل"];
const SUF = ["هما", "ات", "ان", "ون", "ين", "ها", "هم", "هن", "كم", "نا", "ه", "ي"];

export function normalize(s) {
  s = s.replace(/[\u064b-\u065f\u0670\u0640]/g, "");
  s = s.replace(/[أإآٱ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي").replace(/ؤ/g, "و").replace(/ئ/g, "ي").replace(/ء/g, "");
  return s.replace(/[^\u0621-\u064a ]/g, " ");
}

export function stem(w) {
  const n = w.length;
  if (n < 3) return w;
  let done = false;
  for (const p of PREF) {
    if (w.startsWith(p) && n - p.length >= 2) { w = w.slice(p.length); done = true; break; }
  }
  if (!done) {
    if (w[0] === "و" && n >= 4) w = w.slice(1);
    else if ("فبكل".includes(w[0]) && n >= 5) w = w.slice(1);
  }
  for (const s of SUF) {
    if (w.endsWith(s) && w.length - s.length >= 3) { w = w.slice(0, -s.length); break; }
  }
  return w;
}

export function tokenize(text) {
  const out = [];
  for (const w of normalize(text).split(/\s+/)) {
    if (!w || w.length > MAXTOK) continue;
    const s = stem(w);
    if (s.length >= 2) out.push(s);
  }
  return out;
}

export function fnv1a(s) {
  const b = new TextEncoder().encode(s);
  let h = 0x811c9dc5;
  for (const x of b) { h ^= x; h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

function parseShard(buf) {
  const dv = new DataView(buf), u8 = new Uint8Array(buf), dec = new TextDecoder();
  const n = dv.getUint32(0, true);
  let o = 4;
  const entries = [];
  for (let i = 0; i < n; i++) {
    const tl = u8[o++];
    const term = dec.decode(u8.subarray(o, o + tl)); o += tl;
    const df = dv.getUint32(o, true), len = dv.getUint32(o + 4, true); o += 8;
    entries.push([term, df, len]);
  }
  const map = new Map();
  for (const [term, df, len] of entries) { map.set(term, { df, off: o, len }); o += len; }
  return { buf: u8, map };
}

function decodePostings(shard, e) {
  const ids = new Int32Array(e.df), tfs = new Uint8Array(e.df);
  const u8 = shard.buf;
  let p = e.off, prev = 0;
  const readVar = () => {
    let v = 0, s = 0, b;
    do { b = u8[p++]; v += (b & 0x7f) * Math.pow(2, s); s += 7; } while (b & 0x80);
    return v;
  };
  for (let i = 0; i < e.df; i++) { prev += readVar(); ids[i] = prev; tfs[i] = readVar(); }
  return { ids, tfs };
}

export class SearchEngine {
  constructor(base = "data/", fetchFn = (u, o) => fetch(u, o)) {
    this.base = base; this.fetch = fetchFn; this.cache = new Map(); this.ready = null;
  }

  load() {
    if (!this.ready) this.ready = this._load();
    return this.ready;
  }

  async _load() {
    const mt = await (await this.fetch(this.base + "manifest.json", { cache: "no-cache" })).text();
    this.ver = fnv1a(mt).toString(36);
    const m = this.manifest = JSON.parse(mt);
    this.params = m.params; this.stop = new Set(m.stop || []);
    this.parts = await Promise.all(m.parts.map(async (p) => {
      const [vj, pb, mb] = await Promise.all([
        this.fetch(this.base + p.dir + "/videos.json?v=" + this.ver).then((r) => r.json()),
        this.fetch(this.base + p.dir + "/passages.bin?v=" + this.ver).then((r) => r.arrayBuffer()),
        // meta.bin (niveau puis complétude de chaque passage) : facultatif, absent des anciens index
        Promise.resolve().then(() => this.fetch(this.base + p.dir + "/meta.bin?v=" + this.ver))
          .then((r) => (r && r.ok ? r.arrayBuffer() : null)).catch(() => null),
      ]);
      const N = p.passages;
      const day = (d) => Date.parse(d + "T00:00:00Z") / 864e5;
      const hasMeta = mb && mb.byteLength === 2 * N;
      return {
        meta: p, videos: vj, N,
        vid: new Uint16Array(pb, 0, N), len: new Uint16Array(pb, 2 * N, N),
        start: new Uint32Array(pb, 4 * N, N), end: new Uint32Array(pb, 8 * N, N),
        lvl: hasMeta ? new Uint8Array(mb, 0, N) : null,
        comp: hasMeta ? new Uint8Array(mb, N, N) : null,
        shardSet: p.shardList ? new Set(p.shardList) : null,
        days: vj.map((v) => day(v[2])),
      };
    }));
    let lo = Infinity, hi = -Infinity;
    for (const p of this.parts) for (const d of p.days) { if (d < lo) lo = d; if (d > hi) hi = d; }
    this.dayLo = lo; this.dayHi = hi;
    this.years = [...new Set(this.parts.flatMap((p) => p.videos.map((v) => v[2].slice(0, 4))))].sort().reverse();
    this.N = this.parts.reduce((a, p) => a + p.N, 0);
    this.avgdl = this.parts.reduce((a, p) => a + p.meta.avgdl * p.N, 0) / this.N;
    // part des passages analysés par Gemini (0 à 1) : sert au message « index en cours d'amélioration »
    this.level1Share = this.parts.reduce((a, p) => a + (p.meta.level1_passages || 0), 0) / this.N;
    return m;
  }

  async _shard(pi, s) {
    const part = this.parts[pi];
    if (part.shardSet && !part.shardSet.has(s)) return null;
    const key = pi + ":" + s;
    if (!this.cache.has(key)) {
      this.cache.set(key, (async () => {
        const r = await this.fetch(this.base + part.meta.dir + "/shards/" + String(s).padStart(4, "0") + ".bin?v=" + this.ver);
        if (!r.ok) return null;
        return parseShard(await r.arrayBuffer());
      })());
    }
    return this.cache.get(key);
  }

  async search(query, flt = {}) {
    await this.load();
    const P = this.params, S = this.manifest.shards;
    const wc = P.completeness_weight || 0;
    const raw = [...new Set(tokenize(query))];
    if (!raw.length) return { status: "empty", results: [] };
    const terms = raw.filter((t) => !this.stop.has(t));
    if (!terms.length) return { status: "too_common", results: [], ignored: raw };
    const fetched = await Promise.all(this.parts.map((_, pi) => Promise.all(terms.map((t) => this._shard(pi, fnv1a(t) % S)))));
    // df global par terme
    const entries = terms.map((t, qi) => this.parts.map((_, pi) => {
      const sh = fetched[pi][qi]; const e = sh && sh.map.get(t);
      return e ? { sh, e } : null;
    }));
    const dfTot = entries.map((row) => row.reduce((a, x) => a + (x ? x.e.df : 0), 0));
    const present = terms.map((_, i) => dfTot[i] > 0);
    const used = terms.filter((_, i) => present[i]);
    if (!used.length) return { status: "none", results: [], terms };
    const cand = [];
    this.parts.forEach((part, pi) => {
      const score = new Float32Array(part.N), hits = new Uint8Array(part.N), touched = [];
      terms.forEach((t, qi) => {
        const x = entries[qi][pi]; if (!x) return;
        const idf = Math.log(1 + (this.N - dfTot[qi] + 0.5) / (dfTot[qi] + 0.5));
        const { ids, tfs } = decodePostings(x.sh, x.e);
        for (let i = 0; i < ids.length; i++) {
          const pid = ids[i], tf = tfs[i];
          const s = idf * tf * (P.k1 + 1) / (tf + P.k1 * (1 - P.b + P.b * part.len[pid] / this.avgdl));
          if (hits[pid] === 0) touched.push(pid);
          score[pid] += s; hits[pid]++;
        }
      });
      for (const pid of touched) {
        const vd0 = part.videos[part.vid[pid]];
        if (flt.channel != null && vd0[4] !== flt.channel) continue;
        if (flt.year && vd0[2].slice(0, 4) !== flt.year) continue;
        const frac = hits[pid] / used.length;
        const rec = (part.days[part.vid[pid]] - this.dayLo) / Math.max(1, this.dayHi - this.dayLo);
        // complétude (niveau 1) : 2 = traite le sujet à fond, 1 = partiel, 0 = simple mention, 255 = non évaluée (neutre)
        const cm = part.comp ? part.comp[pid] : 255;
        const cf = cm === 2 ? 1 + wc : cm === 1 ? 1 + 0.4 * wc : cm === 0 ? 1 - 0.5 * wc : 1;
        cand.push({ pi, pid, frac, score: score[pid] * Math.pow(frac, P.coord_power) * (1 + P.recency_weight * rec) * cf });
      }
    });
    if (!cand.length) return { status: "none", terms: used, results: [], tooBroad: false };
    cand.sort((a, b) => b.score - a.score);
    const best = cand[0].score, groups = new Map(), order = [];
    const mg = P.margin_sec;
    for (const c of cand) {
      const part = this.parts[c.pi], v = part.vid[c.pid], key = c.pi + ":" + v;
      const pas = {
        start: part.start[c.pid], end: part.end[c.pid], score: c.score, frac: c.frac,
        lvl: part.lvl ? part.lvl[c.pid] : 0, comp: part.comp ? part.comp[c.pid] : 255,
      };
      let g = groups.get(key);
      if (!g) {
        if (order.length >= P.max_videos) continue;
        const vd = part.videos[v];
        g = { id: vd[0], title: vd[1], date: vd[2], dur: vd[3], channel: this.manifest.channels[vd[4]], best: pas, others: [] };
        groups.set(key, g); order.push(g);
      } else if (g.others.length < P.max_others &&
                 ![g.best, ...g.others].some((o) => pas.start < o.end + 30 && pas.end > o.start - 30)) {
        g.others.push(pas);
      }
    }
    let close = 0;
    for (const g of order) if (g.best.score >= P.broad_ratio * best) close++;
    const tooBroad = close >= P.broad_videos && used.length <= 2;
    // confiance : jamais de premier résultat présenté avec certitude s'il ne contient pas tous les mots,
    // ou si trop de vidéos sont à égalité
    const weak = tooBroad || (used.length >= 2 && order[0].best.frac < 1);
    // niveau de pertinence : strong (tous les mots, score proche du meilleur), medium, all
    const lvl = flt.rel || "high";
    let shownOrder = order;
    if (lvl !== "all") {
      const hi = P.rel_high_ratio || 0.6, md = P.rel_med_ratio || 0.35;
      shownOrder = order.filter((g) => lvl === "high"
        ? g.best.frac >= 1 && g.best.score >= hi * best
        : g.best.frac >= 0.5 && g.best.score >= md * best);
      if (!shownOrder.length) return { status: "filtered", terms: used, ignored: [], results: [], weak, margin: mg, hiddenCount: order.length };
    }
    return {
      status: "ok", terms: used, ignored: raw.filter((t) => this.stop.has(t)), results: shownOrder,
      tooBroad: tooBroad && shownOrder.length >= P.broad_videos, weak, margin: mg, hiddenCount: order.length - shownOrder.length,
    };
  }
}
