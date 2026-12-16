// Moteur de recherche côté navigateur. Aucune donnée n'est envoyée à un serveur.
// normalize / stem / tokenize / fnv1a DOIVENT rester identiques à arabic_text.py et build_index.py.
// v2 : retrait du mélange « sémantique » par hachage (il favorisait artificiellement 30 vidéos) ;
//      complétude (niveau 1 Gemini) dans le classement ; indicateur de confiance.

import { defaultEmbedFactory, loadVectors, stats, zpos } from "./semantic.js";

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

// Requête seulement (l'index ne change pas) : mots de question et auxiliaires sans contenu (« هل », « مازال »…),
// jamais exigés par le filtre Strong. Calculés avec tokenize() pour avoir la même forme que les mots de la requête.
export const QSTOP = new Set(tokenize("هل مازال ما زال يزال لازال لايزال لا هو هي كان يكون"));

// « حيا » (tanwin) -> « حي » : variante sans alif final, retenue seulement si elle est plus fréquente dans l'index.
export function variant(t) {
  if (t.length < 3 || !t.endsWith("ا")) return null;
  const v = stem(t.slice(0, -1));
  return v.length >= 2 && v !== t ? v : null;
}

// ---- Requête : nettoyage, expressions entre guillemets.
// Nettoyage appliqué à la REQUÊTE seulement (l'index ne change pas) : formes de présentation arabes (NFKC, « ﷲ » -> « الله »),
// caractères invisibles, signes coraniques et marques d'honorifiques (qui coupaient un mot en deux), lettres persanes collées.
export function cleanQuery(s) {
  s = String(s == null ? "" : s).normalize("NFKC");
  s = s.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "");
  s = s.replace(/[\u0610-\u061a\u06d6-\u06ed\u08d3-\u08ff]/g, "");
  return s.replace(/\u06a9/g, "\u0643").replace(/[\u06cc\u06d2]/g, "\u064a").replace(/[\u06be\u06c1\u06c0]/g, "\u0647");
}

const MAX_PHRASES = 6, MAX_PHRASE_TOK = 20;

// "xxxx" ou « xxxx » ou “xxxx” : expression exacte ; "xx" + "yy" (ou "xx" "yy") : toutes les expressions ; le reste : mots libres.
// Un guillemet isolé est ignoré. Chaque expression est ramenée à la forme de l'index (normalize + stem), comme le texte.
export function parseQuery(raw) {
  const q = cleanQuery(raw), phrases = [], seen = new Set();
  const rest = q.replace(/["\u201c\u201d\u201e\u00ab\u00bb]([^"\u201c\u201d\u201e\u00ab\u00bb]*)["\u201c\u201d\u201e\u00ab\u00bb]/g, (m, inner) => {
    const t = tokenize(inner).slice(0, MAX_PHRASE_TOK), k = t.join(" ");
    if (t.length && !seen.has(k) && phrases.length < MAX_PHRASES) { seen.add(k); phrases.push(t); }
    return " ";
  });
  return { phrases, loose: [...new Set(tokenize(rest))] };
}

// Filtre de Bloom des paires de mots consécutifs : DOIT rester identique à fmix32 / BigramWriter de build_index.py.
function fmix32(h) {
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
  return h >>> 0;
}
export function pairHash(ta, tb) {
  const h1 = fmix32((Math.imul(ta, 0x9e3779b1) ^ tb) >>> 0);
  return [h1, (fmix32((h1 ^ 0x85ebca6b) >>> 0) | 1) >>> 0];
}
function bloomHasAll(blk, idx, bgs, K) {
  const o0 = blk.offs[idx], m = (blk.offs[idx + 1] - o0) * 8;
  if (!(m > 0)) return false;
  const u8 = blk.u8, base = blk.base + o0;
  for (const [h1, h2] of bgs) {
    for (let i = 0; i < K; i++) {
      const bit = (h1 + i * h2) % m;
      if (!(u8[base + (bit >>> 3)] & (1 << (bit & 7)))) return false;
    }
  }
  return true;
}
function bsearch(a, x) {
  let lo = 0, hi = a.length - 1;
  while (lo <= hi) { const mid = (lo + hi) >>> 1, v = a[mid]; if (v === x) return mid; if (v < x) lo = mid + 1; else hi = mid - 1; }
  return -1;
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
  constructor(base = "data/", fetchFn = (u, o) => fetch(u, o), opts = {}) {
    this.base = base; this.fetch = fetchFn; this.cache = new Map(); this.ready = null;
    this.opts = opts; this.sem = null; this.semReady = false; this.semError = null; this.onSemantic = null;
    this.bgCache = new Map();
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

  // ---- couche « sens » : chargée en arrière-plan ; tant qu'elle n'est pas prête (ou en cas d'échec) : mots seuls.
  _semOff() {
    try {
      if (/[?&]sem=0(&|$)/.test(globalThis.location ? globalThis.location.search : "")) return true;
      const n = globalThis.navigator || {};
      if (n.deviceMemory && n.deviceMemory < 2) return true;
      if (n.connection && n.connection.saveData) return true;
    } catch (e) { /* ignoré */ }
    return false;
  }

  _semStart() {
    if (this._semP) return;
    const P = this.params;
    if (!((P.semantic_weight || 0) > 0) || this._semOff()) return;
    const vec = (p) => (p.meta.vectors && p.meta.vectors.n === p.N ? p.meta.vectors : null);
    if (this.parts.reduce((a, p) => a + (vec(p) ? p.N : 0), 0) / this.N < 0.9) return;
    this._semP = (async () => {
      try {
        const factory = this.opts.embedFactory || defaultEmbedFactory;
        const [stores, embed] = await Promise.all([
          Promise.all(this.parts.map((p) => (vec(p) ? loadVectors(this.fetch, this.base + p.meta.dir + "/vectors/", vec(p)) : null))),
          factory(),
        ]);
        const memo = new Map();
        this.sem = {
          stores,
          embed: async (q) => {
            if (!memo.has(q)) { if (memo.size > 20) memo.clear(); memo.set(q, await embed(q)); }
            return memo.get(q);
          },
        };
        this.semReady = true;
        if (this.onSemantic) this.onSemantic();
      } catch (e) { this.semError = String(e); }
    })();
  }

  // Fusion par scores normalisés (z) : mots (BM25 existant) + sens (cosinus). Les deux listes sont limitées à leurs K meilleurs.
  // Modifie `cand` en place, seulement une fois tous les calculs asynchrones terminés (une erreur ne laisse rien à moitié fait).
  async _fuse(query, cand, flt, maxLex) {
    const P = this.params, K = P.semantic_topk || 100;
    const wl = P.lexical_weight == null ? 1 : P.lexical_weight, ws = P.semantic_weight;
    const q = await this.sem.embed(query);
    const cos = [];
    for (let pi = 0; pi < this.parts.length; pi++) {
      const st = this.sem.stores[pi];
      cos.push(st ? await st.cosines(q, new Float32Array(this.parts[pi].N)) : null);
    }
    let m = 0;
    for (const a of cos) if (a) m += a.length;
    const all = new Float32Array(m);
    let k = 0;
    for (const a of cos) if (a) for (let i = 0; i < a.length; i++) if (a[i] > -1.5) all[k++] = a[i];
    if (k < K) return false;
    const srt = all.subarray(0, k).sort();
    const thr = srt[k - K], sS = stats(srt.subarray(k - K));
    const lt = [];
    for (let i = 0; i < K; i++) lt.push(i < cand.length ? cand[i].score : 0);
    const sL = stats(lt);
    // passages du haut de la liste « sens » sans aucun mot en commun avec la requête
    const seen = new Set(cand.map((c) => c.pi * 16777216 + c.pid)), extra = [];
    cos.forEach((a, pi) => {
      if (!a) return;
      const part = this.parts[pi];
      for (let pid = 0; pid < a.length; pid++) {
        if (a[pid] < thr || seen.has(pi * 16777216 + pid)) continue;
        const vd = part.videos[part.vid[pid]];
        if (flt.channel != null && vd[4] !== flt.channel) continue;
        if (flt.year && vd[2].slice(0, 4) !== flt.year) continue;
        extra.push({ pi, pid, frac: 0, score: 0 });
      }
    });
    const all2 = cand.concat(extra);
    for (const c of all2) {
      const a = cos[c.pi];
      c.cos = a ? a[c.pid] : -2;
      c.fused = wl * zpos(c.score, sL) + ws * (c.cos > -1.5 ? zpos(c.cos, sS) : 0) + 1e-3 * c.score / maxLex;
    }
    all2.sort((x, y) => y.fused - x.fused);
    cand.length = 0;
    for (const c of all2) cand.push(c);
    return true;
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

  async _dfTotal(t) {
    const S = this.manifest.shards;
    const sh = await Promise.all(this.parts.map((_, pi) => this._shard(pi, fnv1a(t) % S)));
    return sh.reduce((a, x) => { const e = x && x.map.get(t); return a + (e ? e.df : 0); }, 0);
  }

  // Mots de la requête réellement cherchés : sans mots de question ; un mot en alif final (« حيا ») est cherché
  // avec sa variante sans alif (« حي ») : le passage compte s'il contient l'une OU l'autre.
  async resolveTerms(raw) {
    let kept = raw.filter((t) => !QSTOP.has(t));
    if (!kept.length) kept = raw;
    const alts = new Map(), terms = [];
    for (const t of kept) {
      const v = variant(t);
      if (!v) { terms.push(t); continue; }
      const [a, b] = await Promise.all([this._dfTotal(t), this._dfTotal(v)]);
      if (a > 0 && b > 0) { terms.push(t); alts.set(t, [v]); } else terms.push(b > a ? v : t);
    }
    return { terms: [...new Set(terms)], alts };
  }

  // ---- Expressions exactes : blocs de filtres de Bloom (bigrams/bNNNN.bin), chargés seulement pour ce type de recherche.
  _bigramBlock(pi, b) {
    const key = pi + ":" + b;
    if (!this.bgCache.has(key)) {
      this.bgCache.set(key, (async () => {
        try {
          const r = await this.fetch(this.base + this.parts[pi].meta.dir + "/bigrams/b" + String(b).padStart(4, "0") + ".bin?v=" + this.ver);
          if (!r || !r.ok) return null;
          const buf = await r.arrayBuffer(), n = new DataView(buf).getUint32(0, true);
          if (buf.byteLength < 8 + 4 * n) return null;
          return { u8: new Uint8Array(buf), offs: new Uint32Array(buf, 4, n + 1), base: 4 + 4 * (n + 1), n };
        } catch (e) { return null; }
      })());
    }
    return this.bgCache.get(key);
  }

  // Passages qui contiennent TOUS les mots (hors mots trop fréquents) de la contrainte, avec leur score BM25 (ordre décroissant).
  async _consCands(c, okVid, post, dfOf) {
    const P = this.params, out = [];
    this.parts.forEach((part, pi) => {
      const lists = c.groups.map((g) => {
        const ls = g.map((t) => post(pi, t)).filter(Boolean);
        if (!ls.length) return null;
        if (ls.length === 1) return ls[0];
        const mm = new Map();                                     // variantes d'un mot : union, tf maximal
        for (const d of ls) for (let i = 0; i < d.ids.length; i++) if ((mm.get(d.ids[i]) || 0) < d.tfs[i]) mm.set(d.ids[i], d.tfs[i]);
        const ids = Int32Array.from([...mm.keys()].sort((x, y) => x - y));
        return { ids, tfs: Uint8Array.from(Array.from(ids, (k) => mm.get(k))) };
      });
      if (lists.some((l) => !l)) return;
      const order = lists.map((_, i) => i).sort((x, y) => lists[x].ids.length - lists[y].ids.length);
      const L0 = lists[order[0]];
      for (let a = 0; a < L0.ids.length; a++) {
        const pid = L0.ids[a];
        if (!okVid[pi][part.vid[pid]]) continue;
        let s = 0, ok = true;
        for (let gi = 0; gi < lists.length; gi++) {
          const l = lists[gi], x = gi === order[0] ? a : bsearch(l.ids, pid);
          if (x < 0) { ok = false; break; }
          const tf = l.tfs[x];
          s += c.idf[gi] * tf * (P.k1 + 1) / (tf + P.k1 * (1 - P.b + P.b * part.len[pid] / this.avgdl));
        }
        if (ok) out.push({ pi, pid, s });
      }
    });
    out.sort((x, y) => y.s - x.s);
    return out;
  }

  // Vérifie l'adjacence des mots d'une expression par les filtres de Bloom, dans l'ordre du score, par lots.
  async _verifyPhrase(c, list, targetVideos) {
    const P = this.params, cap = P.phrase_verify_cap || 8000, BATCH = 512;
    const bgs = [];
    for (let i = 0; i + 1 < c.toks.length; i++) bgs.push(pairHash(fnv1a(c.toks[i]), fnv1a(c.toks[i + 1])));
    const out = [], vids = new Set();
    let approx = false, capped = false, done = 0;
    for (let off = 0; off < list.length; off += BATCH) {
      if (done >= cap) { capped = true; break; }
      const batch = list.slice(off, off + BATCH), need = new Map();
      for (const x of batch) {
        const bg = this.parts[x.pi].meta.bigrams;
        if (bg) need.set(x.pi + ":" + Math.floor(x.pid / bg.block), [x.pi, Math.floor(x.pid / bg.block)]);
      }
      const blocks = new Map();
      await Promise.all([...need].map(async ([k, [pi, b]]) => { blocks.set(k, await this._bigramBlock(pi, b)); }));
      for (const x of batch) {
        const bg = this.parts[x.pi].meta.bigrams;
        let ok;
        if (!bg) ok = true, approx = true;                        // ancien index : sans vérification d'adjacence
        else {
          const b = Math.floor(x.pid / bg.block), blk = blocks.get(x.pi + ":" + b);
          if (!blk) ok = true, approx = true;
          else ok = bloomHasAll(blk, x.pid - b * bg.block, bgs, bg.k);
        }
        if (ok) { out.push(x); vids.add(x.pi * 65536 + this.parts[x.pi].vid[x.pid]); }
      }
      done += batch.length;
      if (vids.size >= targetVideos) break;
    }
    return { out, approx, capped };
  }

  // Recherche d'expressions exactes : "xxxx" (mots consécutifs, texte normalisé comme l'index) ; "xx" + "yy" : chaque expression doit
  // figurer dans la vidéo (comme Google) ; les mots hors guillemets sont aussi exigés. Le meilleur passage est celui qui réunit le plus
  // d'expressions ; les autres passages (« Also at ») portent les expressions restantes. Pas de sens ni de filtre de pertinence ici :
  // l'exactitude est le filtre.
  async _searchPhrases(pq, flt) {
    const P = this.params, S = this.manifest.shards, mg = P.margin_sec;
    const cons = [], ignored = [];
    for (const toks of pq.phrases) {
      const ns = [...new Set(toks.filter((t) => !this.stop.has(t)))];
      if (!ns.length) { ignored.push(toks.join(" ")); continue; }   // que des mots trop fréquents : introuvable par l'index
      if (toks.length === 1) cons.push({ kind: "word", toks, groups: [[toks[0]]], label: toks[0] });
      else cons.push({ kind: "phrase", toks, groups: ns.map((t) => [t]), label: toks.join(" ") });
    }
    if (pq.loose.length) {
      const rt = await this.resolveTerms(pq.loose);
      for (const t of rt.terms) {
        if (this.stop.has(t)) { ignored.push(t); continue; }
        if (!cons.some((c) => c.kind === "word" && c.toks[0] === t)) cons.push({ kind: "word", toks: [t], groups: [[t, ...(rt.alts.get(t) || [])]], label: t });
      }
    }
    const labels = cons.map((c) => (c.kind === "phrase" ? "\u00ab" + c.label + "\u00bb" : c.label));
    if (!cons.length) return { status: "too_common", phraseMode: true, results: [], ignored, terms: [] };
    // postings de tous les mots utiles, par partie (une seule lecture de chaque shard)
    const need = new Set(cons.flatMap((c) => c.groups.flat()));
    const cache = new Map(), dfTot = new Map();
    await Promise.all([...need].flatMap((t) => this.parts.map(async (_, pi) => {
      const sh = await this._shard(pi, fnv1a(t) % S), e = sh && sh.map.get(t);
      if (e) { cache.set(pi + "|" + t, { sh, e }); dfTot.set(t, (dfTot.get(t) || 0) + e.df); }
    })));
    const dec = new Map();
    const post = (pi, t) => {
      const k = pi + "|" + t, x = cache.get(k);
      if (!x) return null;
      if (!dec.has(k)) dec.set(k, decodePostings(x.sh, x.e));
      return dec.get(k);
    };
    for (const c of cons) {
      c.idf = c.groups.map((g) => {
        const df = g.reduce((a, t) => a + (dfTot.get(t) || 0), 0);
        return Math.log(1 + (this.N - df + 0.5) / (df + 0.5));
      });
      if (c.groups.some((g) => g.every((t) => !dfTot.get(t)))) return { status: "none", phraseMode: true, results: [], ignored, terms: labels };
    }
    const okVid = this.parts.map((part) => Uint8Array.from(part.videos, (v) =>
      (flt.channel != null && v[4] !== flt.channel) || (flt.year && v[2].slice(0, 4) !== flt.year) ? 0 : 1));
    for (const c of cons) c.cands = await this._consCands(c, okVid, post, dfTot);
    const none = () => ({ status: "none", phraseMode: true, results: [], ignored, terms: labels });
    // contraintes dans l'ordre de rareté : la plus rare fixe l'ensemble de vidéos, les suivantes ne sont vérifiées que dedans
    const order = cons.map((_, i) => i).sort((x, y) => cons[x].cands.length - cons[y].cands.length);
    const maps = new Array(cons.length), vkey = (x) => x.pi * 65536 + this.parts[x.pi].vid[x.pid];
    const target = P.phrase_video_target || 60;
    let V = null, approx = false, capped = false;
    for (const ci of order) {
      const c = cons[ci];
      let list = c.cands;
      if (V) list = list.filter((x) => V.has(vkey(x)));
      if (c.kind === "phrase") {
        const r = await this._verifyPhrase(c, list, cons.length === 1 ? target : Infinity);
        list = r.out; approx = approx || r.approx; capped = capped || r.capped;
      } else if (cons.length === 1 && list.length > 4000) list = list.slice(0, 4000);
      const m = new Map(), nv = new Set();
      for (const x of list) { m.set(x.pi * 16777216 + x.pid, x.s); nv.add(vkey(x)); }
      maps[ci] = m; V = nv;
      if (!V.size) return none();
    }
    // assemblage : un passage = les contraintes qu'il satisfait ; une vidéo = ses passages classés
    const pas = new Map();
    cons.forEach((c, ci) => {
      for (const [k, s] of maps[ci]) {
        const pi = Math.floor(k / 16777216), pid = k - pi * 16777216;
        if (!V.has(pi * 65536 + this.parts[pi].vid[pid])) continue;
        let p = pas.get(k);
        if (!p) { p = { pi, pid, cov: 0, score: 0 }; pas.set(k, p); }
        p.cov++; p.score += s;
      }
    });
    const byVid = new Map();
    for (const p of pas.values()) {
      const key = p.pi * 65536 + this.parts[p.pi].vid[p.pid];
      if (!byVid.has(key)) byVid.set(key, []);
      byVid.get(key).push(p);
    }
    const n = cons.length, rw = P.recency_weight || 0, groups = [];
    for (const [key, arr] of byVid) {
      const pi = Math.floor(key / 65536), part = this.parts[pi], v = key - pi * 65536;
      arr.sort((x, y) => y.cov - x.cov || y.score - x.score);
      const mk = (p) => ({ start: part.start[p.pid], end: part.end[p.pid], score: p.score, frac: p.cov / n, cov: p.cov,
        lvl: part.lvl ? part.lvl[p.pid] : 0, comp: part.comp ? part.comp[p.pid] : 255 });
      const best = mk(arr[0]), others = [];
      for (let i = 1; i < arr.length && others.length < P.max_others; i++) {
        const o = mk(arr[i]);
        if (![best, ...others].some((q) => o.start < q.end + 30 && o.end > q.start - 30)) others.push(o);
      }
      const vd = part.videos[v], rec = (part.days[v] - this.dayLo) / Math.max(1, this.dayHi - this.dayLo);
      groups.push({ id: vd[0], title: vd[1], date: vd[2], dur: vd[3], channel: this.manifest.channels[vd[4]], best, others,
        split: best.cov < n, _k: best.cov * 1e9 + best.score * (1 + rw * rec) });
    }
    groups.sort((x, y) => y._k - x._k);
    const results = groups.slice(0, P.max_videos);
    results.forEach((g) => delete g._k);
    return { status: "ok", phraseMode: true, terms: labels, ignored, results, tooBroad: false, weak: results.some((g) => g.split),
      split: results.some((g) => g.split), approx, capped, margin: mg, hiddenCount: 0 };
  }

  async search(query, flt = {}) {
    await this.load();
    const pq = parseQuery(query);
    if (pq.phrases.length) return this._searchPhrases(pq, flt);   // recherche d'expressions exactes : ni sens ni niveaux de pertinence
    this._semStart();
    const P = this.params, S = this.manifest.shards;
    const wc = P.completeness_weight || 0;
    const raw = [...new Set(tokenize(cleanQuery(query)))];
    if (!raw.length) return { status: "empty", results: [] };
    const rt = await this.resolveTerms(raw);
    const terms = rt.terms.filter((t) => !this.stop.has(t));
    if (!terms.length) return { status: "too_common", results: [], ignored: raw };
    const groups0 = terms.map((t) => [t, ...(rt.alts.get(t) || [])]);
    const fetched = await Promise.all(this.parts.map((_, pi) => Promise.all(groups0.map((g) => Promise.all(g.map((t) => this._shard(pi, fnv1a(t) % S)))))));
    // df global par terme
    const entries = groups0.map((g, qi) => this.parts.map((_, pi) => {
      const list = g.map((t, k) => { const sh = fetched[pi][qi][k]; const e = sh && sh.map.get(t); return e ? { sh, e } : null; }).filter(Boolean);
      return list.length ? list : null;
    }));
    const dfTot = entries.map((row) => row.reduce((a, x) => a + (x ? x.reduce((u, y) => u + y.e.df, 0) : 0), 0));
    const present = terms.map((_, i) => dfTot[i] > 0);
    const used = terms.filter((_, i) => present[i]);
    if (!used.length) return { status: "none", results: [], terms };
    const cand = [];
    this.parts.forEach((part, pi) => {
      const score = new Float32Array(part.N), hits = new Uint8Array(part.N), touched = [];
      terms.forEach((t, qi) => {
        const x = entries[qi][pi]; if (!x) return;
        const idf = Math.log(1 + (this.N - dfTot[qi] + 0.5) / (dfTot[qi] + 0.5));
        let ids, tfs;
        if (x.length === 1) ({ ids, tfs } = decodePostings(x[0].sh, x[0].e));
        else {
          const mm = new Map();
          for (const y of x) { const d = decodePostings(y.sh, y.e); for (let i = 0; i < d.ids.length; i++) { if ((mm.get(d.ids[i]) || 0) < d.tfs[i]) mm.set(d.ids[i], d.tfs[i]); } }
          ids = Int32Array.from([...mm.keys()].sort((p, q) => p - q)); tfs = Uint8Array.from(Array.from(ids, (k) => mm.get(k)));
        }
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
    const best = cand[0].score;
    let fusedMode = false;
    if (this.semReady && (P.semantic_weight || 0) > 0) {
      try { fusedMode = await this._fuse(query, cand, flt, best); } catch (e) { fusedMode = false; }
    }
    const groups = new Map(), order = [];
    const mg = P.margin_sec;
    const lvl = flt.rel || "high";
    // avec le sens, la liste contient aussi des passages sans mot commun : on garde de la place pour ceux qui passent le filtre
    const cap = fusedMode && lvl !== "all" ? P.max_videos * 4 : P.max_videos;
    for (const c of cand) {
      const part = this.parts[c.pi], v = part.vid[c.pid], key = c.pi + ":" + v;
      const pas = {
        start: part.start[c.pid], end: part.end[c.pid], score: c.score, frac: c.frac, fused: c.fused,
        lvl: part.lvl ? part.lvl[c.pid] : 0, comp: part.comp ? part.comp[c.pid] : 255,
      };
      let g = groups.get(key);
      if (!g) {
        if (order.length >= cap) continue;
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
    let shownOrder = order;
    if (lvl !== "all") {
      const hi = P.rel_high_ratio || 0.6, md = P.rel_med_ratio || 0.35;
      const keep = (p) => lvl === "high"
        ? p.frac >= 1 && p.score >= hi * best
        : p.frac >= 0.5 && p.score >= md * best;
      if (fusedMode) {
        // le meilleur passage retenu par la fusion peut ne pas passer le filtre : on prend alors le premier qui le passe
        shownOrder = order.map((g) => {
          const k = [g.best, ...g.others].filter(keep);
          return k.length ? Object.assign({}, g, { best: k[0], others: k.slice(1) }) : null;
        }).filter(Boolean).slice(0, P.max_videos);
      } else {
        shownOrder = order.filter((g) => keep(g.best));
        shownOrder = shownOrder.map((g) => Object.assign({}, g, { others: g.others.filter(keep) }));
      }
      if (!shownOrder.length) return { status: "filtered", terms: used, ignored: [], results: [], weak, margin: mg, hiddenCount: order.length };
    }
    return {
      status: "ok", terms: used, ignored: raw.filter((t) => this.stop.has(t)), results: shownOrder,
      tooBroad: tooBroad && shownOrder.length >= P.broad_videos, weak, margin: mg, hiddenCount: order.length - shownOrder.length,
    };
  }
}
