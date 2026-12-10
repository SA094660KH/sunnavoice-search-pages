// Moteur de recherche côté navigateur (niveau 0 : mots). Aucune donnée n'est envoyée à un serveur.
// normalize / stem / tokenize / fnv1a DOIVENT rester identiques à arabic_text.py et build_index.py.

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

function cosineSim(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] || 0, vb = b[i] || 0;
    dot += va * vb; na += va * va; nb += vb * vb;
  }
  return na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

export class SearchEngine {
  constructor(base = "data/", fetchFn = (u) => fetch(u)) {
    this.base = base; this.fetch = fetchFn; this.cache = new Map(); this.ready = null;
  }

  load() {
    if (!this.ready) this.ready = this._load();
    return this.ready;
  }

  async _load() {
    const m = this.manifest = await (await this.fetch(this.base + "manifest.json")).json();
    this.params = m.params; this.stop = new Set(m.stop || []);
    this.parts = await Promise.all(m.parts.map(async (p) => {
      const [vj, pb] = await Promise.all([
        this.fetch(this.base + p.dir + "/videos.json").then((r) => r.json()),
        this.fetch(this.base + p.dir + "/passages.bin").then((r) => r.arrayBuffer()),
      ]);
      const N = p.passages;
      const day = (d) => Date.parse(d + "T00:00:00Z") / 864e5;
      return {
        meta: p, videos: vj, N,
        vid: new Uint16Array(pb, 0, N), len: new Uint16Array(pb, 2 * N, N),
        start: new Uint32Array(pb, 4 * N, N), end: new Uint32Array(pb, 8 * N, N),
        shardSet: p.shardList ? new Set(p.shardList) : null,
        days: vj.map((v) => day(v[2])),
      };
    }));
    let lo = Infinity, hi = -Infinity;
    for (const p of this.parts) for (const d of p.days) { if (d < lo) lo = d; if (d > hi) hi = d; }
    this.dayLo = lo; this.dayHi = hi;
    this.N = this.parts.reduce((a, p) => a + p.N, 0);
    this.avgdl = this.parts.reduce((a, p) => a + p.meta.avgdl * p.N, 0) / this.N;
    return m;
  }

  async _shard(pi, s) {
    const part = this.parts[pi];
    if (part.shardSet && !part.shardSet.has(s)) return null;
    const key = pi + ":" + s;
    if (!this.cache.has(key)) {
      this.cache.set(key, (async () => {
        const r = await this.fetch(this.base + part.meta.dir + "/shards/" + String(s).padStart(4, "0") + ".bin");
        if (!r.ok) return null;
        return parseShard(await r.arrayBuffer());
      })());
    }
    return this.cache.get(key);
  }

  async search(query, opts = {}) {
    await this.load();
    const P = this.params, S = this.manifest.shards;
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
        const frac = hits[pid] / used.length;
        const rec = (part.days[part.vid[pid]] - this.dayLo) / Math.max(1, this.dayHi - this.dayLo);
        cand.push({ pi, pid, frac, score: score[pid] * Math.pow(frac, P.coord_power) * (1 + P.recency_weight * rec) });
      }
    });
    if (!cand.length) {
  return { status: "none", terms: used, results: [], tooBroad: false };
}
const alpha = typeof opts.alpha === "number" ? opts.alpha : 0.6;
const semMap = opts.semanticVectors || null;
const qVec = opts.queryVec || null;
let maxLex = 0, maxSem = 0;
for (const c of cand) {
  if (c.score > maxLex) maxLex = c.score;
  c.sem = 0;
  if (semMap && qVec) {
    const part = this.parts[c.pi];
    const vid = part && part.videos && part.videos[part.vid[c.pid]] ? part.videos[part.vid[c.pid]][0] : null;
    const vec = vid && (semMap[vid] || semMap[vid + ":" + c.pid]);
    if (vec) {
      c.sem = Math.max(0, cosineSim(qVec, vec));
      if (c.sem > maxSem) maxSem = c.sem;
    }
  }
}
for (const c of cand) {
  const lexNorm = maxLex > 0 ? c.score / maxLex : 0;
  const semNorm = maxSem > 0 ? c.sem / maxSem : 0;
  if (maxSem > 0) {
    c.score = alpha * lexNorm + (1 - alpha) * semNorm;
  }
}
    cand.sort((a, b) => b.score - a.score);
    const best = cand[0].score, groups = new Map(), order = [];
    const mg = P.margin_sec;
    for (const c of cand) {
      const part = this.parts[c.pi], v = part.vid[c.pid], key = c.pi + ":" + v;
      const pas = { start: part.start[c.pid], end: part.end[c.pid], score: c.score, frac: c.frac };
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
    return {
      status: "ok", terms: used, ignored: raw.filter((t) => this.stop.has(t)), results: order,
      tooBroad: close >= P.broad_videos && used.length <= 2, margin: mg,
    };
  }
}
