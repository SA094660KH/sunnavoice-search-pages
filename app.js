import { SearchEngine } from "./engine.js";

let semanticVectors = {};
fetch("./semantic_vectors.json")
  .then((r) => (r.ok ? r.json() : {}))
  .then((d) => { semanticVectors = d || {}; })
  .catch(() => { semanticVectors = {}; });

function textToVec256(str) {
  const vec = new Array(256).fill(0);
  const tokens = (str || "").toLowerCase().trim().split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    let h = 2166136261;
    for (let i = 0; i < tok.length; i++) {
      h ^= tok.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    vec[(h >>> 0) % 256] += 1;
  }
  const norm = Math.hypot(...vec);
  return norm > 0 ? vec.map((v) => v / norm) : null;
}

const $ = (id) => document.getElementById(id);
const eng = new SearchEngine("data/");
const seen = new Set();
let current = null, shown = 10;

const fmt = (s) => {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0");
};
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

async function run(q, push = true) {
  q = q.trim();
  if (!q) {
    current = null;
    $("results").innerHTML = "";
    $("status").textContent = "";
    if (push) history.replaceState(null, "", window.location.pathname);
    return;
  }
  if (push) history.replaceState(null, "", "?q=" + encodeURIComponent(q));
  $("status").textContent = "Searching…";
  $("results").innerHTML = "";
  let r;
  try {
    r = await eng.search(q, { semanticVectors, queryVec: textToVec256(q), alpha: 0.6 });
  } catch (e) {
    $("status").textContent = "The search index could not be loaded. Please try again in a moment.";
    console.error(e);
    return;
  }
  current = r; shown = eng.params.top_videos;
  render();
}

function render() {
  const r = current, box = $("results");
  box.innerHTML = "";
  if (r.status === "empty") { $("status").textContent = "Please type at least one Arabic word."; return; }
  if (r.status === "too_common") { $("status").textContent = "These words are too common to search on. Add more specific words."; return; }
  if (r.status === "none" || !r.results.length) { $("status").textContent = "No matching passage found. Try different words."; return; }
  const n = r.results.length;
  $("status").textContent = (n >= eng.params.max_videos ? n + "+" : n) + " video" + (n > 1 ? "s" : "") + " with a matching passage, best match first.";
  if (r.tooBroad) {
    const d = document.createElement("div");
    d.className = "info";
    d.textContent = "Many videos match this search. Add more words to narrow it down.";
    box.appendChild(d);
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
    (partial ? ' · <span class="pill">Partial match</span>' : "") + "</div>" +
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
function embed(start, end) {
  P.win = [start, end];
  $("p-frame").src = "https://www.youtube-nocookie.com/embed/" + P.g.id + "?start=" + start + "&end=" + end +
    "&autoplay=1&rel=0&playsinline=1&modestbranding=1";
  $("p-range").textContent = "Playing " + fmt(start) + " to " + fmt(end);
  $("p-yt").href = "https://www.youtube.com/watch?v=" + P.g.id + "&t=" + start + "s";
}
function openPlayer(g, pas) {
  const m = eng.params.margin_sec;
  seen.add(g.id + "@" + pas.start);
  P = { g, pas, from: Math.max(0, pas.start - m), to: pas.end + m };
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
$("p-before").onclick = () => { if (P) embed(Math.max(0, P.win[0] - step()), P.to); };
$("p-after").onclick = () => { if (P) embed(P.win[1], P.win[1] + step()); };
$("p-reset").onclick = () => { if (P) embed(P.from, P.to); };
$("p-close").onclick = closePlayer;
$("player").addEventListener("click", (e) => { if (e.target.id === "player") closePlayer(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && P) closePlayer(); });

$("go").onclick = () => run($("q").value);
$("q").addEventListener("keydown", (e) => { if (e.key === "Enter") run($("q").value); });

eng.load().then((m) => {
  const v = m.parts.reduce((a, p) => a + p.videos, 0), p = m.parts.reduce((a, p) => a + p.passages, 0);
  $("foot").textContent = "Index built " + m.built + " · " + v.toLocaleString("en-US") + " videos · " + p.toLocaleString("en-US") +
    " passages. Videos without a YouTube transcript (mostly from 2020 to 2022) cannot be found here.";
}).catch(() => {});
const q0 = new URLSearchParams(location.search).get("q");
if (q0) { $("q").value = q0; run(q0, false); } else { $("q").focus(); }

document.addEventListener("DOMContentLoaded", () => {
  const inp = $("q") || document.querySelector("input[type='search'], input[type='text'], input");
  if (inp) {
    inp.addEventListener("input", () => {
      if (!inp.value.trim()) {
        current = null;
        $("results").innerHTML = "";
        $("status").textContent = "";
        history.replaceState(null, "", window.location.pathname);
      }
    });
  }
});
