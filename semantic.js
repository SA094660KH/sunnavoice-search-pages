// Couche « sens » (multilingual-e5-small, q8) : chargée en arrière-plan, après les résultats par mots.
// Tout échec (réseau, mémoire, bibliothèque) laisse la recherche par mots telle quelle.
// Les vecteurs des passages sont calculés à l'indexation (embed_vectors.py) : int8, un facteur d'échelle par vecteur.

export const MODEL = "Xenova/multilingual-e5-small";
const LIB = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.3.3/+esm";

// Même modèle et même préfixe que le calcul des vecteurs (« query: » côté requête, « passage: » côté index).
export async function defaultEmbedFactory() {
  const { pipeline, env } = await import(LIB);
  env.allowLocalModels = false;
  const fe = await pipeline("feature-extraction", MODEL, { dtype: "q8", device: "wasm" });
  return async (q) => Float32Array.from((await fe("query: " + q, { pooling: "mean", normalize: true })).data);
}

const pad4 = (i) => String(i).padStart(4, "0");
const tick = () => new Promise((r) => setTimeout(r, 0));

export class VectorStore {
  constructor(dim, chunk, n, chunks, scales) {
    this.dim = dim; this.chunk = chunk; this.n = n; this.chunks = chunks; this.scales = scales;
  }

  // Cosinus de la requête (vecteur normalisé) avec chaque passage ; -2 = passage sans vecteur.
  async cosines(q, out) {
    const dim = this.dim, sc = this.scales;
    for (let c = 0; c < this.chunks.length; c++) {
      const a = this.chunks[c], base = c * this.chunk, cnt = a.length / dim;
      for (let i = 0; i < cnt; i++) {
        const s = sc[base + i];
        if (!(s > 0)) { out[base + i] = -2; continue; }
        let o = i * dim, s0 = 0, s1 = 0, s2 = 0, s3 = 0;
        for (let d = 0; d < dim; d += 4, o += 4) {
          s0 += q[d] * a[o]; s1 += q[d + 1] * a[o + 1]; s2 += q[d + 2] * a[o + 2]; s3 += q[d + 3] * a[o + 3];
        }
        out[base + i] = (s0 + s1 + s2 + s3) * s;
      }
      await tick();
    }
    return out;
  }
}

export async function loadVectors(fetchFn, dirUrl, info) {
  const v = "?v=" + info.ver, dim = info.dim, nch = Math.ceil(info.n / info.chunk);
  const get = async (name) => {
    const r = await fetchFn(dirUrl + name + v);
    if (!r || !r.ok) throw new Error("vecteurs : " + name + " indisponible");
    return r.arrayBuffer();
  };
  const [sb, ...cb] = await Promise.all([get("scales.bin"), ...Array.from({ length: nch }, (_, i) => get("c" + pad4(i) + ".bin"))]);
  if (sb.byteLength !== 4 * info.n) throw new Error("vecteurs : échelles incohérentes");
  const chunks = cb.map((b, i) => {
    const want = Math.min(info.chunk, info.n - i * info.chunk) * dim;
    if (b.byteLength !== want) throw new Error("vecteurs : bloc " + i + " incohérent");
    return new Int8Array(b);
  });
  return new VectorStore(dim, info.chunk, info.n, chunks, new Float32Array(sb));
}

// Moyenne et écart-type d'une liste de valeurs (la liste est déjà limitée aux K meilleures).
export function stats(vals) {
  let s = 0, s2 = 0; const n = vals.length || 1;
  for (const x of vals) { s += x; s2 += x * x; }
  const mu = s / n;
  return { mu, sd: Math.sqrt(Math.max(0, s2 / n - mu * mu)) };
}
export const zpos = (x, st) => Math.max(0, (x - st.mu) / (st.sd + 1e-9));
