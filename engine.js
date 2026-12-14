/* Accent Coach scoring engine, running entirely in the browser.
   A line-by-line port of server.py: the same phoneme model (full precision), the same
   American dictionary, the same comparison rules, so scores match the laptop app. */
(function () {
"use strict";
const SR = 16000;
const MODEL_URL = "https://huggingface.co/onnx-community/wav2vec2-lv-60-espeak-cv-ft-ONNX/resolve/main/onnx/model.onnx";
const VOCAB_URL = "https://huggingface.co/onnx-community/wav2vec2-lv-60-espeak-cv-ft-ONNX/resolve/main/vocab.json";
const MODEL_BYTES = 1264009987;
/* ---------------- model download, storage and load ---------------- */
const M = { session: null, id2tok: null, blank: 0, inputName: "input_values", backend: "" };

/* The model is downloaded in 16 MB pieces, each saved on the phone (IndexedDB) as soon as it
   arrives, so a dropped connection or a closed app only loses the piece in flight.
   IndexedDB is used rather than the Cache API because browsers may silently drop old
   Cache API entries once a cache grows past a size limit. */
const PART = 16 * 1024 * 1024;
const NPARTS = Math.ceil(MODEL_BYTES / PART);
const DONE_KEY = "complete";
let DBP = null;
function db() {
  if (!DBP) DBP = new Promise((res, rej) => {
    const r = indexedDB.open("accent-coach-model", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("parts");
    r.onsuccess = () => res(r.result);
    r.onerror = () => { DBP = null; rej(r.error); };
  });
  return DBP;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction("parts", mode), st = t.objectStore("parts");
    let out; const req = fn(st); if (req) req.onsuccess = () => { out = req.result; };
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error("storage write was cancelled"));
  });
}
const idbGet = k => tx("readonly", st => st.get(k));
const idbPut = (k, v) => tx("readwrite", st => st.put(v, k));
const idbKeys = () => tx("readonly", st => st.getAllKeys());

async function isDownloaded() { try { return (await idbGet(DONE_KEY)) === "ok"; } catch (e) { return false; } }
async function partsHave() { const have = new Set(); for (const k of await idbKeys()) if (typeof k === "number") have.add(k); return have; }
async function downloadedBytes() {
  let n = 0; try { for (const i of await partsHave()) n += Math.min(PART, MODEL_BYTES - i * PART); } catch (e) {}
  return n;
}

async function download(onProgress, signal) {
  if (navigator.storage && navigator.storage.persist) { try { await navigator.storage.persist(); } catch (e) {} }
  try { await caches.delete("accent-coach-model-v1"); } catch (e) {} // storage used by an earlier test version
  const have = await partsHave();
  let got = 0; for (const i of have) got += Math.min(PART, MODEL_BYTES - i * PART);
  onProgress && onProgress(got, MODEL_BYTES);
  for (let i = 0; i < NPARTS; i++) {
    if (have.has(i)) continue;
    const a = i * PART, b = Math.min(MODEL_BYTES, a + PART) - 1, len = b - a + 1;
    for (let attempt = 1; ; attempt++) {
      if (signal && signal.aborted) throw new Error("paused");
      try {
        const resp = await fetch(MODEL_URL, { mode: "cors", headers: { Range: `bytes=${a}-${b}` }, signal, cache: "no-store" });
        if (resp.status !== 206) throw new Error("server said " + resp.status);
        const reader = resp.body.getReader(), buf = new Uint8Array(len); let off = 0;
        for (;;) {
          const { done, value } = await reader.read(); if (done) break;
          if (off + value.byteLength > len) throw new Error("piece too long");
          buf.set(value, off); off += value.byteLength;
          onProgress && onProgress(got + off, MODEL_BYTES);
        }
        if (off !== len) throw new Error("piece cut short");
        await idbPut(i, buf.buffer);
        got += len; break;
      } catch (e) {
        if (signal && signal.aborted) throw new Error("paused");
        if (e && e.name === "QuotaExceededError") throw new Error("Your phone ran out of storage space. Free up about 2 GB and try again.");
        if (attempt >= 6) throw new Error("The download keeps failing (" + (e.message || e) + "). Check your Wi-Fi and tap Resume.");
        await new Promise(r => setTimeout(r, 1500 * attempt));
      }
    }
  }
  await idbPut(DONE_KEY, "ok");
}

async function readModel(onStage) {
  const bytes = new Uint8Array(MODEL_BYTES);
  for (let i = 0; i < NPARTS; i++) {
    const part = await idbGet(i);
    const len = Math.min(PART, MODEL_BYTES - i * PART);
    if (!part || part.byteLength !== len) {
      await tx("readwrite", st => st.delete(DONE_KEY));
      throw new Error("Part of the sound model is missing on this phone. Open the app again and tap Resume download");
    }
    bytes.set(new Uint8Array(part), i * PART);
    if (onStage && i % 8 === 7) onStage(`Reading the sound model… ${Math.round(100 * (i + 1) / NPARTS)}%`);
  }
  return bytes;
}

async function deleteModel() {
  M.session = null;
  try { (await db()).close(); } catch (e) {}
  DBP = null;
  await new Promise(res => { const r = indexedDB.deleteDatabase("accent-coach-model"); r.onsuccess = r.onerror = r.onblocked = () => res(); });
}
async function load(onStage) {
  if (M.session) return M;
  // the sound list ships with the app (vocab.json); Hugging Face is only a backup
  let vr = await fetch("vocab.json").catch(() => null);
  if (!vr || !vr.ok) vr = await fetch(VOCAB_URL, { mode: "cors" }).catch(() => null);
  let vocab;
  if (vr && vr.ok) { vocab = await vr.json(); try { localStorage.setItem("ac.vocab", JSON.stringify(vocab)); } catch (e) {} }
  else vocab = JSON.parse(localStorage.getItem("ac.vocab") || "null");
  if (!vocab) throw new Error("Couldn't load the sound list. Check your internet connection");
  M.id2tok = {}; for (const [k, v] of Object.entries(vocab)) M.id2tok[v] = k;
  M.blank = vocab["<pad>"] ?? 0;
  onStage && onStage("Reading the sound model from your phone…");
  if (!(await isDownloaded())) throw new Error("The sound model isn't downloaded yet.");
  let bytes = await readModel(onStage);
  const ort = window.ort;
  ort.env.wasm.numThreads = (self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1);
  const tries = [];
  if (navigator.gpu && !/[?&]cpu\b/.test(location.search)) tries.push("webgpu"); // ?cpu forces the CPU path
  tries.push("wasm");
  let lastErr;
  for (const ep of tries) {
    try {
      onStage && onStage(ep === "webgpu" ? "Starting the sound model on your phone's graphics chip…" : "Starting the sound model…");
      M.session = await ort.InferenceSession.create(bytes, { executionProviders: [ep], graphOptimizationLevel: "all" });
      M.backend = ep; M.inputName = M.session.inputNames[0];
      break;
    } catch (e) { lastErr = e; M.session = null; }
  }
  bytes = null; // let the phone reclaim the 1.26 GB copy now that the model holds its own
  if (!M.session) throw lastErr || new Error("Couldn't start the sound model.");
  onStage && onStage("Warming up…");
  await recognize(new Float32Array(SR / 2));
  return M;
}

const SKIP_TOKENS = new Set(["<pad>", "<s>", "</s>", "<unk>", "|", " ", ""]);

// Python round(): halves go to the even number
function pyRound(x) { const f = Math.floor(x), d = x - f; return d > 0.5 ? f + 1 : d < 0.5 ? f : (f % 2 === 0 ? f : f + 1); }

async function recognize(audio) {
  const pad = Math.round(0.3 * SR), n = audio.length + 2 * pad;
  const x = new Float32Array(n); x.set(audio, pad);
  let mean = 0; for (let i = 0; i < n; i++) mean += x[i]; mean /= n;
  let v = 0; for (let i = 0; i < n; i++) { const d = x[i] - mean; v += d * d; }
  const sd = Math.sqrt(v / n) + 1e-7;
  for (let i = 0; i < n; i++) x[i] = (x[i] - mean) / sd;
  const ort = window.ort;
  const out = await M.session.run({ [M.inputName]: new ort.Tensor("float32", x, [1, n]) });
  const logits = out[M.session.outputNames[0]];
  const [, T, V] = logits.dims, L = logits.data;
  const res = []; let prev = -1;
  for (let t = 0; t < T; t++) {
    let bi = 0, bv = -Infinity; const o = t * V;
    for (let k = 0; k < V; k++) if (L[o + k] > bv) { bv = L[o + k]; bi = k; }
    if (bi !== prev && bi !== M.blank) {
      const tok = M.id2tok[bi] ?? "";
      if (!SKIP_TOKENS.has(tok)) res.push([tok, Math.round(t * 2) / 100, 1]);
    }
    prev = bi;
  }
  return res;
}

/* ---------------- American reference pronunciation ---------------- */
const ARPA = { AA: "ɑ", AE: "æ", AO: "ɔ", AW: "aʊ", AY: "aɪ", EH: "ɛ", EY: "eɪ", IH: "ɪ", IY: "i", OW: "oʊ", OY: "ɔɪ", UH: "ʊ", UW: "u", B: "b", CH: "tʃ", D: "d", DH: "ð", F: "f", G: "ɡ", HH: "h", JH: "dʒ", K: "k", L: "l", M: "m", N: "n", NG: "ŋ", P: "p", R: "ɹ", S: "s", SH: "ʃ", T: "t", TH: "θ", V: "v", W: "w", Y: "j", Z: "z", ZH: "ʒ" };
const VOWELS = new Set("ɑ æ ɔ aʊ aɪ ɛ eɪ ɪ i oʊ ɔɪ ʊ u ʌ ə ɝ ɚ".split(" "));
const FUNCTION = { the: "ð ə", a: "ə", to: "t ə", for: "f ɚ", of: "ə v", and: "ə n d", an: "ə n", are: "ɚ", your: "j ɚ", you: "j u", can: "k ə n", at: "ə t", from: "f ɹ ə m", was: "w ə z", as: "ə z", than: "ð ə n", them: "ð ə m", or: "ɚ", but: "b ə t", some: "s ə m", have: "h æ v", his: "ɪ z", her: "h ɚ" };
let CMU = null;
async function loadDict() { if (!CMU) CMU = await (await fetch("cmu.json")).json(); return CMU; }

function arpaToIpa(pron) {
  const out = pron.split(" ").map(p => {
    const base = p.replace(/[012]$/, ""), st = /[012]$/.test(p) ? p.slice(-1) : "";
    let ph;
    if (base === "AH") ph = (st === "1" || st === "2") ? "ʌ" : "ə";
    else if (base === "ER") ph = st === "0" ? "ɚ" : "ɝ";
    else ph = ARPA[base];
    return [ph, st];
  });
  for (let i = 1; i < out.length - 1; i++) {
    if ((out[i][0] === "t" || out[i][0] === "d") && (VOWELS.has(out[i - 1][0]) || out[i - 1][0] === "ɹ") && VOWELS.has(out[i + 1][0]) && out[i + 1][1] === "0") out[i][0] = "ɾ";
  }
  return out;
}
function wordsOf(text) { return (String(text).toLowerCase().replace(/’/g, "'").match(/[a-z']+/g)) || []; }
function reference(text) {
  const ws = wordsOf(text), multi = ws.length > 1;
  return ws.map(w => {
    const d = CMU[w] || CMU[w.replace(/^'+|'+$/g, "")];
    const vars = d ? d.map(arpaToIpa) : [];
    const fn = multi && Object.prototype.hasOwnProperty.call(FUNCTION, w);
    if (fn) vars.unshift(FUNCTION[w].split(" ").map(p => [p, "0"]));
    return { word: w, variants: vars.slice(0, 4), function: fn };
  });
}
function lookup(text) {
  return reference(text).map(r => {
    const v = r.variants[0];
    return { word: r.word, phones: v ? v.map(([p, s]) => ({ p, stress: s === "1" })) : null };
  });
}

/* ---------------- comparing sounds ---------------- */
const SPLIT = { "ɑɹ": ["ɑ", "ɹ"], "ɔɹ": ["ɔ", "ɹ"], "oɹ": ["ɔ", "ɹ"], "ɛɹ": ["ɛ", "ɹ"], "ɪɹ": ["ɪ", "ɹ"], "ʊɹ": ["ʊ", "ɹ"], "aɪɚ": ["aɪ", "ɚ"], "aɪə": ["aɪ", "ə"], "əl": ["ə", "l"], "ts": ["t", "s"], "ər": ["ɚ"], "ju": ["j", "u"], "ja": ["j", "a"], "tS": ["tʃ"], "dZ": ["dʒ"], "ei": ["eɪ"], "ai": ["aɪ"], "au": ["aʊ"], "ou": ["oʊ"], "əʊ": ["oʊ"], "ɛɪ": ["eɪ"] };
const ASP = { "tʰ": "t", "th": "t", "kʰ": "k", "kh": "k", "pʰ": "p", "ph": "p", "cʰ": "k" };
const CANON = { "g": "ɡ", "ɫ": "l", "ɜ": "ɝ", "ɐ": "ə", "ɒ": "ɑ", "ᵻ": "ɪ", "e̞": "e", "o̞": "o", "ɪu": "u" };
function canon(p) {
  p = p.replace(/[0-9ːˑˈˌ.^[\"]+/g, "");
  if (ASP[p]) p = ASP[p];
  p = p.replace(/ʲ/g, "");
  return CANON[p] ?? p;
}
function mergeHeard(phones) {
  const out = [];
  for (const ph of phones) {
    const c = canon(ph[0]);
    for (const c2 of (SPLIT[c] || [c])) {
      if (!c2) continue;
      const last = out[out.length - 1];
      if (c2 === "ɹ" && last && ["ɝ", "ə", "ɚ"].includes(last[0]) && last[3] !== "merged") {
        last[0] = last[0] === "ə" ? "ɚ" : "ɝ"; last[3] = "merged"; continue;
      }
      out.push([c2, ph[1], ph[2], ""]);
    }
  }
  return out;
}
const PAIR = new Map();
function pairs(v, list) { for (const [a, b] of list) { PAIR.set(a + "|" + b, v); PAIR.set(b + "|" + a, v); } }
pairs(1.0, [["ɝ", "ɚ"], ["l", "ɫ"]]);
pairs(0.9, [["ə", "ʌ"], ["ɹ", "ɻ"], ["ɑ", "ɔ"], ["ə", "ɪ"], ["ɾ", "d"], ["ɚ", "ɹ"]]);
pairs(0.7, [["ɛ", "e"]]);
pairs(0.6, [["ɾ", "t"], ["t", "t̪"], ["d", "d̪"], ["ə", "ɛ"]]);
pairs(0.6, [["d", "dʰ"], ["b", "bʰ"], ["ɡ", "ɡʰ"]]);
pairs(0.5, [["θ", "t̪"], ["ð", "d̪"], ["eɪ", "e"], ["oʊ", "o"], ["t", "ʈ"], ["d", "ɖ"], ["n", "ɳ"], ["v", "ʋ"], ["w", "ʋ"], ["ŋ", "n"], ["ɚ", "ə"], ["ʒ", "ʃ"], ["ʒ", "dʒ"], ["ɹ", "ɾ"], ["ɹ", "ɽ"]]);
pairs(0.4, [["θ", "t"], ["ð", "d"], ["v", "w"], ["æ", "ɛ"], ["æ", "e"], ["i", "ɪ"], ["u", "ʊ"], ["z", "s"], ["dʒ", "tʃ"], ["ɹ", "r"], ["ɝ", "ə"], ["ɚ", "ʌ"], ["oʊ", "ɔ"], ["æ", "a"], ["ɑ", "a"], ["ɔ", "o"], ["ɝ", "ʌ"], ["ð", "z"], ["θ", "s"]]);
pairs(0.3, [["θ", "f"], ["v", "b"], ["ɝ", "ɔ"], ["ɝ", "ɑ"], ["ɹ", "l"], ["ð", "θ"], ["s", "ʃ"], ["eɪ", "ɛ"], ["oʊ", "ʊ"], ["w", "u"], ["j", "i"]]);
const VLIKE = new Set(["e", "o", "a", "ɛ"]);
function sim(a, b, fn) {
  if (a === b) return 1.0;
  if (a === "ə" && (b === "ɚ" || b === "ʌ" || b === "ɪ")) return 0.85;
  let s = PAIR.get(a + "|" + b) ?? 0.0;
  if (s === 0.0 && VOWELS.has(a) && (VOWELS.has(b) || VLIKE.has(b))) s = 0.15;
  if (fn && VOWELS.has(a) && (VOWELS.has(b) || b === "e" || b === "o" || b === "a")) s = Math.max(s, 0.85);
  return s;
}
function align(ref, heard) {
  const n = ref.length, m = heard.length, DEL = 0.75, INS = 0.6, W = m + 1;
  const D = new Float64Array((n + 1) * W), S = new Float64Array(Math.max(1, n * m));
  for (let i = 1; i <= n; i++) D[i * W] = i * DEL;
  for (let j = 1; j <= m; j++) D[j] = j * INS;
  for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) S[i * m + j] = sim(ref[i][0], heard[j], ref[i][1]);
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++)
    D[i * W + j] = Math.min(D[(i - 1) * W + j - 1] + (1 - S[(i - 1) * m + j - 1]) * 1.2, D[(i - 1) * W + j] + DEL, D[i * W + j - 1] + INS);
  let i = n, j = m; const match = new Array(n).fill(null), ins = [];
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && Math.abs(D[i * W + j] - (D[(i - 1) * W + j - 1] + (1 - S[(i - 1) * m + j - 1]) * 1.2)) < 1e-9) { match[i - 1] = j - 1; i--; j--; }
    else if (i > 0 && Math.abs(D[i * W + j] - (D[(i - 1) * W + j] + DEL)) < 1e-9) i--;
    else { ins.push(j - 1); j--; }
  }
  return { match, ins, S: (a, b) => S[a * m + b] };
}
const TIPS = {
  "θ|t": "Your tongue tapped like a T. Put the tip between your teeth and blow air out, with no tap.",
  "θ|t̪": "That's a dental T (the Indian 'th'). Let the tongue tip stick out a little between the teeth and let air hiss out: don't stop the air.",
  "θ|s": "That came out as S. Push the tongue tip forward onto your top teeth and blow.",
  "θ|f": "That came out as F. Keep your lower lip relaxed and use the tongue tip between the teeth.",
  "ð|d": "Your tongue tapped like a D. Put the tip between your teeth and buzz, with no tap.",
  "ð|d̪": "That's a dental D (the Indian 'dh'). Let the tip peek between your teeth and keep a continuous buzz, without stopping the air.",
  "ð|z": "That came out as Z. Move the tongue tip forward between the teeth and keep the buzz.",
  "v|w": "That came out as W. Put your top teeth on your lower lip for V.",
  "v|ʋ": "That's the in-between Indian V/W sound. For American V, press your top teeth firmly on your lower lip and buzz.",
  "w|ʋ": "That's the in-between Indian V/W sound. For W, round your lips like 'oo' and keep your teeth off your lip.",
  "w|v": "That came out as V. Keep your teeth off your lip and round your lips like 'oo'.",
  "ɹ|ɾ": "That R was tapped (Indian R). For American R, don't touch the roof of your mouth: pull the tongue back, tip floating.",
  "ɹ|r": "That R was rolled. American R has no contact or trill: bunch the tongue back, tip floating.",
  "ɹ|l": "That came out as L. Keep the tongue tip off the roof of your mouth for R.",
  "ɝ|ə": "The R colour is missing. Hold the American R shape (tongue bunched back) through the whole vowel: 'werrk'.",
  "ɝ|ɔ": "That sounded like 'aw' without R. Make the vowel and R one sound: tongue bunched back from the start.",
  "ɝ|ɑ": "That sounded like 'ah' without R. Make the vowel and R one sound: tongue bunched back from the start.",
  "ɚ|ə": "Add the American R at the end: 'better' ends in 'er' with the tongue bunched back.",
  "ɾ|t": "Americans soften this T into a quick D-like tap (water = 'WAH-der'). Touch the ridge very briefly.",
  "t|ʈ": "Your T was retroflex (tongue curled back). Touch the ridge just behind your top teeth with the tip instead.",
  "t|t̪": "Your T was dental (tongue on the teeth). Move the tip back to the ridge behind your teeth.",
  "d|ɖ": "Your D was retroflex (tongue curled back). Touch the ridge just behind your top teeth instead.",
  "d|d̪": "Your D was dental (tongue on the teeth). Move the tip back to the ridge behind your teeth.",
  "æ|ɛ": "Open your jaw wider and spread your lips for the American 'a' (cat, man, bad).",
  "æ|e": "Open your jaw wider and spread your lips for the American 'a' (cat, man, bad).",
  "i|ɪ": "Too short and relaxed. Smile slightly, tense your tongue, and stretch the EE.",
  "ɪ|i": "Too long and tense. Relax and keep it short, like a quick 'ih'.",
  "eɪ|e": "Glide this vowel: start at 'e' and slide up to 'ee' (day = 'deh-ee').",
  "oʊ|o": "Glide this vowel: start at 'o' and round toward 'oo' (go = 'goh-oo').",
  "oʊ|ɔ": "Round your lips more and glide: 'oh-oo'.",
  "z|s": "Turn your voice on: Z buzzes in your throat, S doesn't.",
  "u|ʊ": "Stretch it longer with rounder, tighter lips (food, not 'foot').",
  "ʊ|u": "Keep it short and relaxed (book, good)."
};
const GENERIC = { "θ": "Tongue tip between your teeth, blow air.", "ð": "Tongue tip between your teeth, buzz.", "ɹ": "American R: tongue bunched back, tip touching nothing, lips slightly round.", "ɝ": "R-coloured vowel: hold the American R shape through the vowel.", "ɚ": "Unstressed 'er': quick, with the tongue bunched back.", "v": "Top teeth on the lower lip, buzz.", "w": "Round lips like 'oo', teeth off the lip.", "æ": "Jaw wide open, lips spread.", "ɾ": "Quick D-like tap." };
function advice(exp, got) {
  if (got == null) return `The /${exp}/ sound was missing. Say it fully.`;
  return TIPS[exp + "|" + got] || (`You said /${got}/ instead of /${exp}/. ` + (GENERIC[exp] || ""));
}
function score(text, heardRaw) {
  const heard = mergeHeard(heardRaw), hp = heard.map(h => h[0]), ref = reference(text);
  if (!ref.some(r => r.variants.length)) return { error: "None of those words are in the American dictionary." };
  let choice = ref.map(() => 0);
  const build = ch => { const seq = []; ref.forEach((r, wi) => { if (r.variants.length) for (const [ph, st] of r.variants[ch[wi]]) seq.push([ph, r.function, wi, st]); }); return seq; };
  const total = ch => {
    const seq = build(ch), a = align(seq.map(s => [s[0], s[1]]), hp);
    let t = 0; a.match.forEach((j, i) => { if (j != null) t += a.S(i, j); });
    return { v: t - 0.5 * a.ins.length, seq, a };
  };
  let best = total(choice);
  ref.forEach((r, wi) => { for (let v = 1; v < r.variants.length; v++) { const ch = choice.slice(); ch[wi] = v; const t = total(ch); if (t.v > best.v) { best = t; choice = ch; } } });
  const { seq, a } = best;
  const words = ref.map(r => ({ word: r.word, known: r.variants.length > 0, phones: [] }));
  const issues = []; let gotSum = 0;
  seq.forEach(([ph, fn, wi, st], i) => {
    const j = a.match[i], s = j != null ? a.S(i, j) : 0.0;
    gotSum += s;
    const status = s >= 0.8 ? "good" : s >= 0.35 ? "mid" : "bad";
    const item = { exp: ph, got: j != null ? hp[j] : null, status, stress: st === "1", t: j != null ? heard[j][1] : null };
    if (status !== "good") { item.tip = advice(ph, item.got); issues.push({ word: ref[wi].word, exp: ph, got: item.got, tip: item.tip, s }); }
    words[wi].phones.push(item);
  });
  const n = seq.length;
  const pct = Math.max(0, Math.min(100, pyRound(100 * gotSum / (n + 0.4 * a.ins.length))));
  for (const w of words) {
    const ps = w.phones;
    w.score = ps.length ? pyRound(100 * ps.reduce((x, p) => x + (p.status === "good" ? 1 : p.status === "mid" ? 0.5 : 0), 0) / ps.length) : null;
  }
  issues.sort((x, y) => x.s - y.s);
  return { score: pct, words, heard: hp.join(" "), expected: seq.map(s => s[0]).join(" "), extra: a.ins.slice().sort((x, y) => x - y).map(j => hp[j]), issues: issues.slice(0, 4) };
}

/* ---------------- pitch (intonation) ---------------- */
function pitch(audio) {
  const win = Math.trunc(0.04 * SR), hop = Math.trunc(0.01 * SR), lo = Math.trunc(SR / 400), hi = Math.trunc(SR / 75);
  let e = 0; for (let i = 0; i < audio.length; i++) e += audio[i] * audio[i];
  const rmsAll = Math.sqrt(e / Math.max(1, audio.length)) + 1e-9;
  const f0 = [], fr = new Float64Array(win);
  for (let start = 0; start < audio.length - win; start += hop) {
    let mean = 0; for (let k = 0; k < win; k++) mean += audio[start + k]; mean /= win;
    let en = 0; for (let k = 0; k < win; k++) { fr[k] = audio[start + k] - mean; en += fr[k] * fr[k]; }
    if (Math.sqrt(en / win) < 0.3 * rmsAll || en <= 0) { f0.push(null); continue; }
    let bk = 0, bv = -Infinity;
    for (let lag = lo; lag < hi; lag++) { let s = 0; for (let k = 0; k + lag < win; k++) s += fr[k] * fr[k + lag]; if (s > bv) { bv = s; bk = lag - lo; } }
    f0.push(bv / en > 0.45 ? SR / (lo + bk) : null);
  }
  const vals = f0.filter(v => v).sort((a, b) => a - b);
  if (vals.length < 5) return [];
  const mid = vals.length >> 1, med = vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
  return f0.map(v => { if (!v) return null; const st = Math.round(1200 * Math.log2(v / med)) / 100; return Math.abs(st) < 10 ? st : null; });
}

/* ---------------- the same API the laptop app's server offers ---------------- */
async function scoreAudio(text, audio) {
  if (!M.session) return { error: "The sound model is still loading." };
  if (audio.length < SR * 0.25) return { error: "That recording was too short." };
  audio = audio.subarray(0, SR * 20);
  const heard = await recognize(audio);
  if (!heard.length) return { error: "I couldn't hear any speech. Move closer to the mic and try again." };
  const res = score(text, heard);
  res.pitch = pitch(audio);
  return res;
}
window.Engine = { download, isDownloaded, load, loadDict, lookup, scoreAudio, score, reference, pitch, recognize, M, MODEL_BYTES, downloadedBytes, deleteModel };
})();
