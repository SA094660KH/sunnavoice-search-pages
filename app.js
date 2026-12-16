import { SearchEngine } from "./engine.js";

const $ = (id) => document.getElementById(id);
const eng = new SearchEngine("data/");
const seen = new Set();

// ---- journal anonyme des recherches sans bon résultat : texte seul, aucun identifiant ; adresse vide = désactivé
const LOG_URL = "https://script.google.com/macros/s/AKfycby4CFDq73f7EFTX8Td5xnzI9h-QwLMlA4kL41TQ0vwfplL8VAZe_19fwPu2rQZlWQaylg/exec";
const logged = new Set();
const flt = { channel: null, year: "", rel: "high" };
function logUncertain(q, reason) {
  if (!LOG_URL || !q || flt.channel != null || flt.year) return;
  const t = q.trim().replace(/\s+/g, " ").slice(0, 120);
  if (t.length < 2 || !/[\u0600-\u06FF]/.test(t) || logged.has(t)) return;
  logged.add(t);
  try {
    fetch(LOG_URL, { method: "POST", mode: "no-cors", credentials: "omit", referrerPolicy: "no-referrer", keepalive: true,
      headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ q: t, r: reason }) }).catch(() => {});
  } catch (e) {}
}
let current = null, shown = 10;

const fmt = (s) => {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0");
};
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function info(box, text) {
  const d = document.createElement("div");
  d.className = "info";
  d.textContent = text;
  box.appendChild(d);
}

// Tant que l'analyse par Gemini n'est pas terminée, un « non trouvé » ne prouve pas que le sujet est absent.
const improving = () => eng.level1Share !== undefined && eng.level1Share < 0.999;
const IMPROVING_NOTE = "The search is still being improved: not finding a topic does not mean it is absent from the videos. Try other words.";

function clearResults() {
  current = null;
  $("results").innerHTML = "";
  $("status").textContent = "";
}

async function run(q, push = true) {
  q = q.trim();
  if (!q) {
    clearResults();
    if (push) history.replaceState(null, "", window.location.pathname);
    return;
  }
  if (push) history.replaceState(null, "", "?q=" + encodeURIComponent(q));
  $("status").textContent = "Searching…";
  $("results").innerHTML = "";
  let r;
  try {
    r = await eng.search(q, flt);
  } catch (e) {
    $("status").textContent = "The search index could not be loaded. Please try again in a moment.";
    console.error(e);
    return;
  }
  current = r; current.query = q; shown = eng.params.top_videos;
  render();
}

function render() {
  const r = current, box = $("results");
  box.innerHTML = "";
  if (r.status === "empty") { $("status").textContent = "Please type at least one Arabic word."; return; }
  if (r.status === "too_common") { $("status").textContent = "These words are too common to search on. Add more specific words."; return; }
  if (r.status === "filtered") {
    logUncertain(r.query, "weak");
    $("status").textContent = "No video matches strongly (" + (r.hiddenCount || 0) + " weaker matches hidden). Choose \"All matches\" in the Relevance filter to see the closest ones.";
    return;
  }
  if (r.status === "none" && r.phraseMode) {
    $("status").textContent = "No video contains this exact expression. Check the spelling, or search without quotation marks.";
    return;
  }
  if (r.status === "none" || !r.results.length) {
    logUncertain(r.query, "none");
    $("status").textContent = "No matching passage found. Try different words.";
    if (improving()) info(box, IMPROVING_NOTE);
    return;
  }
  const n = r.results.length;
  $("status").textContent = (n >= eng.params.max_videos ? n + "+" : n) + " video" + (n > 1 ? "s" : "") +
    (r.phraseMode ? (r.terms.length > 1 ? " containing all the expressions" : " containing this exact expression") : " with a matching passage") + ", best match first.";
  if (r.phraseMode) {
    if (r.ignored && r.ignored.length) info(box, "Ignored (too common to search on): " + r.ignored.join(", ") + ".");
    if (r.split) info(box, "Some videos contain all the expressions, but not in the same passage: the other passages are listed under \u201cAlso at\u201d.");
    if (r.approx) info(box, "Exact-phrase checking is not available for part of the index: some results contain your words without them being side by side.");
    if (r.capped) info(box, "Very common expression: only the best-ranked matches were checked.");
  } else if (r.tooBroad) {
    logUncertain(r.query, "broad");
    info(box, "Many videos match this search. Please make your question more specific by adding more words.");
  } else if (r.weak) {
    logUncertain(r.query, "weak");
    info(box, "No passage contains all your words. These are the closest matches: check them before relying on them.");
  }
  r.results.slice(0, shown).forEach((g) => box.appendChild(card(g)));
  if (shown < n) {
    const b = document.createElement("button");
    b.className = "more"; b.textContent = "Show more";
    b.onclick = () => { shown += 10; render(); };
    box.appendChild(b);
  }
}

function card(g) {
  const el = document.createElement("div");
  el.className = "card" + (seen.has(g.id + "@" + g.best.start) ? " seen" : "");
  const partial = g.best.frac < 0.5 && current.terms.length > 1;
  el.innerHTML =
    '<div class="r-title" dir="auto">' + esc(g.title) + "</div>" +
    '<div class="r-meta">' + esc(g.channel) + " · " + esc(g.date) + " · passage at " + fmt(g.best.start) +
    (partial ? ' · <span class="pill">Partial match</span>' : "") +
    (g.split && !partial ? ' · <span class="pill">Expressions at different times</span>' : "") + "</div>" +
    '<div class="r-row"><button type="button" class="watch">Watch this passage</button></div>';
  el.querySelector(".watch").onclick = () => { openPlayer(g, g.best); el.classList.add("seen"); };
  if (g.others.length) {
    const s = document.createElement("span");
    s.className = "also"; s.append("Also at:");
    g.others.forEach((o) => {
      const b = document.createElement("button");
      b.type = "button"; b.textContent = fmt(o.start);
      b.onclick = () => openPlayer(g, o);
      s.appendChild(b);
    });
    el.querySelector(".r-row").appendChild(s);
  }
  return el;
}

// ---- lecteur borné : le lecteur YouTube démarre et s'arrête aux bornes du passage
let P = null;
let curWin = null, nowAt = null;
let passWin = null;
function fmtDist(s) { return s < 120 ? Math.round(s) + " s" : Math.round(s / 60) + " min"; }
function showRange() {
  if (!passWin) return;
  let h = "Passage " + fmt(passWin[0]) + " \u2013 " + fmt(passWin[1]);
  if (nowAt != null && nowAt >= 1) {
    const a = passWin[0], b = passWin[1];
    let l;
    if (nowAt < a - 2) l = fmtDist(a - nowAt) + " before the passage";
    else if (nowAt > b + 2) l = fmtDist(nowAt - b) + " after the passage";
    else l = "inside the passage";
    h += "<br>At " + fmt(Math.floor(nowAt)) + " \u00b7 " + l;
  }
  $("p-range").innerHTML = h;
}
window.addEventListener("message", (ev) => {
  try {
    if (!/(^|\.)youtube(-nocookie)?\.com$/.test(new URL(ev.origin).hostname)) return;
    const d = typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data;
    if (d && d.event === "infoDelivery" && d.info && typeof d.info.currentTime === "number") {
      nowAt = d.info.currentTime; showRange();
    }
  } catch (e) {}
});
let listenTimers = [];
function sendListening() {
  try { $("p-frame").contentWindow.postMessage(JSON.stringify({ event: "listening", id: 1, channel: "widget" }), "*"); } catch (e) {}
}
// YouTube ignore le premier message s'il arrive avant que son lecteur soit prêt : on le répète pendant quelques secondes
// Position de lecture : API officielle du lecteur YouTube (getCurrentTime), rattachée à l'iframe existante.
// Les messages bruts ci-dessus restent en secours.
// La vidéo ne dépasse jamais la hauteur de la fenêtre : le libellé à deux lignes reste visible sans défiler.
(function () {
  const st = document.createElement("style");
  st.textContent = ".frame{width:min(100%,calc((100vh - 250px) * 16 / 9));margin-left:auto;margin-right:auto}";
  document.head.appendChild(st);
})();

let ytp = null;
function attachYT() {
  try {
    const f = $("p-frame");
    if (P && window.YT && YT.Player && /youtube/.test(f.src)) ytp = new YT.Player("p-frame", { events: { onStateChange: (e) => { try { if (e.data === 0 && P) e.target.cueVideoById({ videoId: P.g.id, startSeconds: P.win[0], endSeconds: P.win[1] }); } catch (x) {} } } });
  } catch (e) {}
}
window.onYouTubeIframeAPIReady = attachYT;
try { const sc = document.createElement("script"); sc.src = "https://www.youtube.com/iframe_api"; sc.async = true; document.head.appendChild(sc); } catch (e) {}
setInterval(() => {
  try {
    if (!ytp || !P || typeof ytp.getCurrentTime !== "function") return;
    const t = ytp.getCurrentTime();
    if (typeof t === "number" && t > 0 && Math.abs(t - (nowAt == null ? -9 : nowAt)) >= 0.4) { nowAt = t; showRange(); }
  } catch (e) {}
}, 500);
$("p-frame").addEventListener("load", () => {
  listenTimers.forEach(clearTimeout);
  listenTimers = [0, 400, 1000, 2000, 4000, 8000].map((d) => setTimeout(sendListening, d));
  attachYT();
});
function embed(start, end, kind) {
  if (!(end > start)) end = start + 60;
  P.win = [start, end];
  $("p-frame").src = "https://www.youtube-nocookie.com/embed/" + P.g.id + "?start=" + start + "&end=" + end + "&hl=en&enablejsapi=1&origin=" + encodeURIComponent(location.origin) +
    "&autoplay=1&rel=0&playsinline=1&modestbranding=1";
  if (!kind) passWin = [start, end]; nowAt = null; showRange();
  $("p-yt").href = "https://www.youtube.com/watch?v=" + P.g.id + "&t=" + start + "s";
}
function openPlayer(g, pas) {
  const m = eng.params.margin_sec;
  seen.add(g.id + "@" + pas.start);
  P = { g, pas, from: Math.max(0, pas.start - m), to: (() => { const t = pas.end + (eng.params.margin_end_sec != null ? eng.params.margin_end_sec : 6); const d = Number(g.dur); return Number.isFinite(d) && d > 60 ? Math.min(t, d) : t; })() };
  $("p-title").textContent = g.title;
  $("player").hidden = false;
  embed(P.from, P.to);
  $("p-reset").focus();
}
function closePlayer() {
  $("player").hidden = true;
  $("p-frame").src = "about:blank";
  P = null;
}
const step = () => eng.params.step_sec;
$("p-before").onclick = () => { if (P) embed(Math.max(0, P.win[0] - step()), P.win[0], "Earlier"); };
$("p-after").onclick = () => { if (P) embed(P.win[1], P.win[1] + step(), "Later"); };
$("p-reset").onclick = () => { if (P) embed(P.from, P.to); };
$("p-close").onclick = closePlayer;
$("player").addEventListener("click", (e) => { if (e.target.id === "player") closePlayer(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && P) closePlayer(); });

// le sens est prêt : on reclasse la recherche affichée (sauf si un lecteur est ouvert)
eng.onSemantic = () => { try { const q = $("q").value.trim(); if (q && !P && !(current && current.phraseMode)) run(q); } catch (e) {} };
$("go").onclick = () => run($("q").value);
$("q").addEventListener("keydown", (e) => { if (e.key === "Enter") run($("q").value); });

// effacer le champ remet la page à zéro (conservé du travail précédent)
$("q").addEventListener("input", () => {
  if (!$("q").value.trim()) {
    clearResults();
    history.replaceState(null, "", window.location.pathname);
  }
});

eng.load().then((m) => {
  const v = m.parts.reduce((a, p) => a + p.videos, 0), p = m.parts.reduce((a, p) => a + p.passages, 0);
  $("foot").textContent = "Index built " + m.built + " · " + v.toLocaleString("en-US") + " videos · " + p.toLocaleString("en-US") +
    " passages. Videos without a YouTube transcript (mostly from 2020 to 2022) cannot be found here." +
    (improving() ? " The index is being improved step by step." : "");
}).catch(() => {});
const q0 = new URLSearchParams(location.search).get("q");
if (q0) { $("q").value = q0; run(q0, false); } else { $("q").focus(); }

function buildFilters() {
  const st = $("status");
  if (!st || document.getElementById("filters")) return;
  const bar = document.createElement("div");
  bar.id = "filters";
  bar.style.cssText = "display:flex;gap:8px;flex-wrap:wrap;margin:12px 0";
  const mk = (label, opts, on) => {
    const s = document.createElement("select");
    s.setAttribute("aria-label", label);
    s.style.cssText = "padding:6px 8px;border:1px solid #c9ced6;border-radius:6px;background:transparent;color:inherit;font:inherit";
    opts.forEach(([v, x]) => { const o = document.createElement("option"); o.value = v; o.textContent = x; s.appendChild(o); });
    s.onchange = () => { on(s.value); const q = $("q").value.trim(); if (q) run(q, true); };
    return s;
  };
  bar.appendChild(mk("Sheikh", [["", "All sheikhs"]].concat(eng.manifest.channels.map((c, i) => [String(i), c])),
    (v) => { flt.channel = v === "" ? null : Number(v); }));
  bar.appendChild(mk("Year", [["", "All years"]].concat(eng.years.map((y) => [y, y])), (v) => { flt.year = v; }));
  bar.appendChild(mk("Relevance", [["high", "Strong matches"], ["medium", "Good matches"], ["all", "All matches"]], (v) => { flt.rel = v; }));
  st.parentNode.insertBefore(bar, st);
}
eng.load().then(buildFilters).catch(() => {});
