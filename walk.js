/* Costco walk mode.

   Walk the warehouse scanning the barcode on each shelf sign. That barcode is
   Code 39 and holds nothing but the Costco item number, which is the key
   Linnworks stores against every Supplier C line. The phone looks the number
   up in the catalogue it already holds, so it works with no signal, and keeps
   one record per sign scanned.

   Built for the Zebra TC26 / TC27. The handheld's own scanner types whatever
   it reads into the focused text box and presses Enter, exactly like a
   keyboard. The app keeps a text box focused the whole time, so the walk is
   just point and pull. For a sign that comes up red (not in Linnworks) the app
   asks for a second scan of the product's own barcode: that EAN either matches
   a product we already hold (so the Costco code just needs updating in
   Linnworks) or it does not (a genuinely new line). Everything is saved on the
   device; export when back on wi-fi.

   Sign photos: after any scan an "Add photo" button opens the device camera. The
   picture is shrunk on the device, kept in its own IndexedDB store (so the scan
   list stays light), and sent to the office one photo per request before the scan
   list, all under one walk id so a retry overwrites rather than duplicates. The
   review puts each photo next to the Linnworks cost and the offer sheet. */

const DB_NAME = "wf-walk";
const DB_VER = 2;
const STORE = "scans";
const PHOTOS = "photos";          // { code, blob, ts }
const WALK_ID_KEY = "wf.walk.id";
const PHOTO_MAX_EDGE = 1600;      // long edge in pixels: sign text stays legible
const PHOTO_QUALITY = 0.72;

const STATUS = {
  held:    { label: "STOCKED",            hint: "held in the warehouse",         cls: "ok" },
  cpick:   { label: "PICK FROM COSTCO",   hint: "listed, bought when it sells",  cls: "warn" },
  zero:    { label: "ZERO STOCK",         hint: "in Linnworks, nothing on hand", cls: "warn" },
  unknown: { label: "NOT IN LINNWORKS",   hint: "no SKU carries this number",    cls: "bad" },
};

/* Zig-zag cards (Jason, 16 Dec 2026). Four printed Code 39 cards tell the office
   which part of the store the next signs are in, so the route tool can set the
   pickers' order: both sides of an aisle in one pass, snaking past the back wall.
   A card is saved as its own record (code "#KIND-<time>", marker KIND) and is
   never looked up in the catalogue. Older app versions ignore the cards. */
const CARDS = {
  AISLE: { label: "NEW AISLE",  next: "first side, walking towards the back wall" },
  WALL:  { label: "BACK WALL",  next: "back wall section facing this aisle" },
  SIDE2: { label: "OTHER SIDE", next: "other side, walking back to the front" },
  END:   { label: "AISLE END",  next: "aisle-end display; scan the next card when you carry on" },
};

export function cardOf(raw) {
  const s = String(raw || "").trim().toUpperCase().replace(/^\*+|\*+$/g, "");
  const m = /^WF-?(AISLE|WALL|SIDE2|END)$/.exec(s);
  return m ? m[1] : null;
}

let part = null;         // last card scanned on this walk
let aisleNo = 0;         // AISLE cards scanned on this walk

let ctx = null;          // { lookup(code), lookupEan(ean), built(), showScreen(name) }
let pendingUnknown = null;   // code waiting for a product-barcode scan (gun mode)
let wakeLock = null;
let audio = null;
let gunTimer = null;
let photoFor = null;         // code the camera was opened for
let listUrls = [];           // object URLs shown in the list, revoked on re-render

const $ = (id) => document.getElementById(id);

/* ---------------------------------------------------------------- storage */

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "code" });
      }
      if (!db.objectStoreNames.contains(PHOTOS)) {
        db.createObjectStore(PHOTOS, { keyPath: "code" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(mode, fn, store = STORE) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req && req.result !== undefined ? req.result : undefined);
    t.onerror = () => reject(t.error);
  }));
}

const dbAll = () => tx("readonly", (s) => s.getAll()).then((r) => r || []);
const dbGet = (code) => tx("readonly", (s) => s.get(code)).then((r) => r || null);
const dbPut = (rec) => tx("readwrite", (s) => s.put(rec));
const dbDelete = (code) => tx("readwrite", (s) => s.delete(code));
const dbClear = () => tx("readwrite", (s) => s.clear());
const photoAll = () => tx("readonly", (s) => s.getAll(), PHOTOS).then((r) => r || []);
const photoGet = (code) => tx("readonly", (s) => s.get(code), PHOTOS).then((r) => r || null);
const photoPut = (rec) => tx("readwrite", (s) => s.put(rec), PHOTOS);
const photoDelete = (code) => tx("readwrite", (s) => s.delete(code), PHOTOS);
const photoClear = () => tx("readwrite", (s) => s.clear(), PHOTOS);

/* ---------------------------------------------------------------- codes */

/* A scanner returns the Code 39 payload verbatim, which on Costco signs is the
   item number padded with a leading zero. Linnworks holds it unpadded. */
export function normaliseCode(raw) {
  const digits = String(raw || "").replace(/\D/g, "").replace(/^0+/, "");
  // Costco item numbers run from 3 digits (Wrigley's 758) to 7 (1920491).
  return digits.length >= 3 && digits.length <= 8 ? digits : null;
}

function gs1Check(body) {
  let total = 0;
  for (let i = body.length - 1, w = 3; i >= 0; i--, w = w === 3 ? 1 : 3) total += Number(body[i]) * w;
  return (10 - (total % 10)) % 10;
}

/* A product barcode (EAN-8 / UPC-A / EAN-13 / GTIN-14) with a valid check digit.
   Costco item numbers are 5 to 7 digits, so length alone separates the two. */
export function asEan(raw) {
  const s = String(raw || "").replace(/\D/g, "");
  if (![8, 12, 13, 14].includes(s.length)) return null;
  if (gs1Check(s.slice(0, -1)) !== Number(s.slice(-1))) return null;
  return s;
}

export function classify(entries) {
  if (!entries || !entries.length) return "unknown";
  let held = 0, cpick = 0;
  for (const e of entries) { held += Math.max(0, (e.q || 0) - (e.qc || 0)); cpick += e.qc || 0; }
  if (held > 0) return "held";
  if (cpick > 0) return "cpick";
  return "zero";
}

function summarise(entries) {
  return (entries || []).map((e) => ({
    s: e.s, t: e.t, c: e.c, q: e.q, qc: e.qc, held: Math.max(0, (e.q || 0) - (e.qc || 0)),
  }));
}

/* ---------------------------------------------------------------- feedback */

function beep(status) {
  try {
    if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
    const freq = { held: 1200, cpick: 800, zero: 800, unknown: 400, ean: 1500, card: 1000 }[status] || 600;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.frequency.value = freq;
    gain.gain.value = 0.15;
    osc.connect(gain).connect(audio.destination);
    osc.start();
    osc.stop(audio.currentTime + (status === "unknown" || status === "card" ? 0.25 : 0.1));
  } catch (e) { /* no audio - the colour band still tells the story */ }
}

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ---------------------------------------------------------------- result */

function eanLine(rec) {
  if (!rec.ean) return "";
  return rec.ean_sku
    ? `<div class="sku"><span class="t">Product barcode ${esc(rec.ean)} is ${esc(rec.ean_title)}</span>
       <span class="m">${esc(rec.ean_sku)} · we hold this product: update its Costco code to ${esc(rec.code)}</span></div>`
    : `<div class="sku"><span class="t">Product barcode ${esc(rec.ean)} noted</span>
       <span class="m">not in our catalogue either: a new line to consider</span></div>`;
}

async function photoBlock(rec) {
  const p = rec.photo ? await photoGet(rec.code) : null;
  let img = "";
  if (p) {
    const url = URL.createObjectURL(p.blob);
    img = `<img class="sign-photo" src="${url}" alt="Sign photo for ${esc(rec.code)}">`;
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  return `<div class="photo-row">${img}<button class="photo-btn" data-photo="${esc(rec.code)}">${
    p ? "Retake photo" : "Add photo"}</button></div>`;
}

async function showResult(rec, repeat) {
  const st = STATUS[rec.status];
  const card = $("walkResult");
  card.className = "walk-result " + st.cls;
  const lines = rec.skus.length
    ? rec.skus.map((e) =>
        `<div class="sku"><span class="t">${esc(e.t)}</span>
         <span class="m">${esc(e.s)} · held ${e.held}${e.qc ? " · Costco pick " + e.qc : ""} · cost £${Number(e.c || 0).toFixed(2)}</span></div>`).join("")
    : `<div class="sku"><span class="m">Nothing in Linnworks carries item ${esc(rec.code)}.</span></div>`;
  card.innerHTML =
    `<div class="band">${st.label}<span class="code">${esc(rec.code)}</span>${repeat ? '<span class="rep">already scanned</span>' : ""}</div>
     <div class="hint">${st.hint}</div>${await photoBlock(rec)}${lines}${eanLine(rec)}`;
}

/* ---------------------------------------------------------------- photos */

function openCamera(code) {
  photoFor = code;
  const inp = $("walkPhotoInput");
  inp.value = "";
  inp.click();
}

/* Shrink to PHOTO_MAX_EDGE on the long edge as JPEG. createImageBitmap honours the
   EXIF orientation, so a portrait shot stays portrait. */
async function shrink(file) {
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch (e) {
    bmp = await createImageBitmap(file);
  }
  const scale = Math.min(1, PHOTO_MAX_EDGE / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  if (bmp.close) bmp.close();
  return new Promise((resolve, reject) =>
    c.toBlob((b) => (b ? resolve(b) : reject(new Error("could not encode photo"))), "image/jpeg", PHOTO_QUALITY));
}

async function handlePhotoFile(file) {
  const code = photoFor;
  photoFor = null;
  if (!file || !code) { gunFocus(); return; }
  const rec = await dbGet(code);
  if (!rec) { gunFocus(); return; }
  try {
    const blob = await shrink(file);
    await photoPut({ code, blob, ts: new Date().toISOString() });
    rec.photo = true;
    await dbPut(rec);
    beep("ean");
    await showResult(rec, false);
  } catch (e) {
    $("gunPrompt").textContent = "That photo could not be saved. Try again.";
  }
  gunFocus();
}

function syncPart(all) {
  part = null; aisleNo = 0;
  for (const r of all.slice().sort((a, b) => (a.ts < b.ts ? -1 : 1))) {
    if (!r.marker) continue;
    part = r.marker;
    if (r.marker === "AISLE") aisleNo += 1;
  }
}

function showPart() {
  document.querySelectorAll("#partBar button").forEach((b) =>
    b.classList.toggle("on", b.dataset.part === part));
}

function partText() {
  if (!part) return "";
  return `Aisle ${aisleNo || "-"} · ${CARDS[part].next}. `;
}

function setGunPrompt() {
  const p = $("gunPrompt");
  if (!p) return;
  if (pendingUnknown) {
    p.className = "gun-prompt bad";
    p.textContent = `Item ${pendingUnknown} is not in Linnworks. Now scan the PRODUCT's own barcode, or scan the next sign to skip.`;
  } else {
    p.className = "gun-prompt";
    p.textContent = partText() + "Ready. Scan the barcode in the corner of a shelf sign.";
  }
}

async function handleCard(kind, source) {
  pendingUnknown = null;
  const ts = new Date().toISOString();
  const rec = { code: `#${kind}-${ts}`, marker: kind, ts, status: "marker", skus: [],
                source, manual: source === "typed", seen: 1 };
  await dbPut(rec);
  part = kind;
  if (kind === "AISLE") aisleNo += 1;
  const card = $("walkResult");
  card.className = "walk-result card";
  card.innerHTML = `<div class="band">CARD: ${CARDS[kind].label}<span class="code">Aisle ${aisleNo || "-"}</span></div>
    <div class="hint">Now scan the ${CARDS[kind].next}.</div>`;
  beep("card");
  setGunPrompt();
  showPart();
  refreshCount();
}

async function handleCode(raw, source) {
  const kind = cardOf(raw);
  if (kind) { await handleCard(kind, source); return; }
  const code = normaliseCode(raw);
  if (!code) return;
  pendingUnknown = null;

  const existing = await dbGet(code);
  if (existing) {
    existing.seen = (existing.seen || 1) + 1;
    // Every repeat keeps its time, so the office can tell a product seen on an
    // aisle end from the same product on its own shelf.
    existing.also = (existing.also || []).concat(new Date().toISOString()).slice(-20);
    await dbPut(existing);
    await showResult(existing, true);
    beep(existing.status);
    if (existing.status === "unknown" && !existing.ean) pendingUnknown = code;
    setGunPrompt();
    return;
  }
  const entries = ctx.lookup(code);
  const status = classify(entries);
  const rec = {
    code,
    ts: new Date().toISOString(),
    status,
    skus: summarise(entries),
    thumb: null,
    source,
    manual: source === "typed",
    seen: 1,
  };
  await dbPut(rec);
  await showResult(rec, false);
  beep(status);
  if (status === "unknown") pendingUnknown = code;
  setGunPrompt();
  refreshCount();
}

/* Second scan on a red sign: the product's own barcode. */
async function handleEan(ean) {
  const code = pendingUnknown;
  pendingUnknown = null;
  const rec = await dbGet(code);
  if (!rec) return;
  const p = ctx.lookupEan(ean);
  rec.ean = ean;
  rec.ean_sku = p ? p.s : null;
  rec.ean_title = p ? p.t : null;
  await dbPut(rec);
  await showResult(rec, false);
  beep("ean");
  setGunPrompt();
}

/* ---------------------------------------------------------------- gun */

function gunCommit() {
  clearTimeout(gunTimer);
  const inp = $("gunInput");
  const v = inp.value.trim();
  inp.value = "";
  if (!v) return;
  if (pendingUnknown) {
    const ean = asEan(v);
    if (ean) { handleEan(ean); return; }
  }
  handleCode(v, "gun");
}

function gunFocus() {
  const inp = $("gunInput");
  if (document.activeElement !== inp) { try { inp.focus({ preventScroll: true }); } catch (e) {} }
}

/* ---------------------------------------------------------------- wake */

async function keepAwake() {
  try {
    if ("wakeLock" in navigator && !wakeLock) wakeLock = await navigator.wakeLock.request("screen");
  } catch (e) { /* not supported or denied: the device's own timeout applies */ }
}

function releaseAwake() {
  if (wakeLock) { try { wakeLock.release(); } catch (e) {} wakeLock = null; }
}

/* ---------------------------------------------------------------- list */

async function refreshCount() {
  const all = await dbAll();
  $("walkListBtn").textContent = `List (${all.filter((r) => !r.marker).length})`;
  return all;
}

async function renderList() {
  const all = (await dbAll()).sort((a, b) => (a.ts < b.ts ? 1 : -1));
  for (const u of listUrls) URL.revokeObjectURL(u);
  listUrls = [];
  const photos = {};
  for (const p of await photoAll()) photos[p.code] = p;
  const counts = { held: 0, cpick: 0, zero: 0, unknown: 0 };
  for (const r of all) counts[r.status] = (counts[r.status] || 0) + 1;
  $("walkSummary").innerHTML = Object.keys(STATUS).map((k) =>
    `<span class="chip ${STATUS[k].cls}">${STATUS[k].label} ${counts[k] || 0}</span>`).join("") +
    `<span class="chip">CARDS ${counts.marker || 0}</span>` +
    `<span class="chip">PHOTOS ${Object.keys(photos).length}</span>`;
  const list = $("walkRows");
  if (!all.length) {
    list.innerHTML = `<div class="empty">Nothing scanned yet.</div>`;
    return;
  }
  list.innerHTML = all.map((r) => {
    if (r.marker) {
      return `<div class="row walk-row" data-code="${esc(r.code)}">
        <div class="noimg">card</div>
        <div class="body"><div class="t">CARD: ${esc((CARDS[r.marker] || { label: r.marker }).label)}</div>
        <div class="m">${esc(String(r.ts).slice(11, 16))} UTC</div></div>
        <button class="del" data-del="${esc(r.code)}" aria-label="Remove">×</button>
      </div>`;
    }
    const first = r.skus[0];
    let desc = first
      ? `${esc(first.t)}${r.skus.length > 1 ? ` (+${r.skus.length - 1} more)` : ""}`
      : r.ean_sku ? `EAN = ${esc(r.ean_title)}: update code in Linnworks`
      : r.ean ? `EAN ${esc(r.ean)} noted: new line`
      : "not in Linnworks";
    const held = first
      ? "held " + r.skus.reduce((a, e) => a + e.held, 0) + " · Costco pick " + r.skus.reduce((a, e) => a + (e.qc || 0), 0)
      : "";
    let img = `<div class="noimg">${r.source === "typed" ? "typed" : "gun"}</div>`;
    if (photos[r.code]) {
      const url = URL.createObjectURL(photos[r.code].blob);
      listUrls.push(url);
      img = `<img src="${url}" alt="">`;
    }
    return `<div class="row walk-row ${STATUS[r.status].cls}" data-code="${esc(r.code)}">
      ${img}
      <div class="body">
        <div class="t">${esc(r.code)} · ${STATUS[r.status].label}</div>
        <div class="m">${desc}</div>
        <div class="m">${held} ${r.seen > 1 ? "· seen ×" + r.seen : ""}</div>
      </div>
      <button class="del" data-del="${esc(r.code)}" aria-label="Remove">×</button>
    </div>`;
  }).join("");
}

/* ---------------------------------------------------------------- export */

function csvOf(all) {
  const q = (s) => '"' + String(s == null ? "" : s).replace(/"/g, '""') + '"';
  const rows = [["costco_code", "status", "scanned_at", "seen", "source", "sku", "title",
                 "held", "costco_pick", "linnworks_cost", "ean", "ean_sku", "ean_title"]];
  for (const r of all) {
    const src = r.source || (r.manual ? "typed" : "camera");
    if (!r.skus.length) rows.push([r.code, r.status, r.ts, r.seen, src, "", "", "", "", "",
                                   r.ean || "", r.ean_sku || "", r.ean_title || ""]);
    for (const e of r.skus) rows.push([r.code, r.status, r.ts, r.seen, src, e.s, e.t, e.held, e.qc, e.c,
                                       r.ean || "", r.ean_sku || "", r.ean_title || ""]);
  }
  return rows.map((row) => row.map(q).join(",")).join("\r\n") + "\r\n";
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",", 2)[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/* Fallback files carry the photos inline, so a walk that goes home by download or
   share loses nothing. Send to office sends them separately instead. */
async function exportFiles(all) {
  const day = new Date().toISOString().slice(0, 10);
  const photos = {};
  for (const p of await photoAll()) photos[p.code] = p;
  const scans = [];
  for (const r of all) {
    const p = photos[r.code];
    scans.push(p ? Object.assign({}, r, { thumb: "data:image/jpeg;base64," + await blobToBase64(p.blob) }) : r);
  }
  const payload = {
    kind: "wildflower-costco-walk",
    v: 4,
    exported: new Date().toISOString(),
    catalogue_built: ctx.built(),
    count: all.length,
    scans,
  };
  return [
    new File([JSON.stringify(payload)], `costco-walk-${day}.json`, { type: "application/json" }),
    new File([csvOf(all)], `costco-walk-${day}.csv`, { type: "text/csv" }),
  ];
}

function downloadFiles(files) {
  for (const f of files) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(f);
    a.download = f.name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  }
}

/* Always saves the two files into the device's Downloads folder, for a
   handheld with no email or share target: upload them from Chrome afterwards. */
async function downloadWalk() {
  const all = (await dbAll()).sort((a, b) => (a.ts < b.ts ? -1 : 1));
  if (!all.length) { $("walkListMsg").textContent = "Nothing to download."; return; }
  downloadFiles(await exportFiles(all));
  $("walkListMsg").textContent = `Saved ${all.length} scans to this device's Downloads folder (JSON and CSV).`;
}

async function exportWalk() {
  const all = (await dbAll()).sort((a, b) => (a.ts < b.ts ? -1 : 1));
  if (!all.length) { $("walkListMsg").textContent = "Nothing to export."; return; }
  const day = new Date().toISOString().slice(0, 10);
  const files = await exportFiles(all);
  try {
    if (navigator.canShare && navigator.canShare({ files })) {
      await navigator.share({ files, title: `Costco walk ${day}` });
      $("walkListMsg").textContent = `Shared ${all.length} scans.`;
      return;
    }
  } catch (e) {
    if (e && e.name === "AbortError") return;   // user closed the share sheet
  }
  // Fallback: plain downloads.
  downloadFiles(files);
  $("walkListMsg").textContent = `Downloaded ${all.length} scans.`;
}

/* ---------------------------------------------------------------- office */

const OFFICE_URL = "https://wildflower-gateway.tail9d1c28.ts.net/walk";

/* Post the walk to the gateway, which saves it and runs the review. The
   handhelds have no email, so this is the normal way home for a walk. */
function walkId() {
  let id = null;
  try { id = localStorage.getItem(WALK_ID_KEY); } catch (e) {}
  if (!id) {
    const rnd = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, "0")).join("");
    id = "walk-" + new Date().toISOString().slice(0, 10) + "-" + rnd;
    try { localStorage.setItem(WALK_ID_KEY, id); } catch (e) {}
  }
  return id;
}

async function postSigned(url, payload) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const tag = await ctx.sign(bytes);
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Walk-Mac": tag },
    body: bytes,
  });
  const out = await res.json().catch(() => ({}));
  return { res, out };
}

async function sendToOffice() {
  const msg = $("walkListMsg");
  const all = (await dbAll()).sort((a, b) => (a.ts < b.ts ? -1 : 1));
  if (!all.length) { msg.textContent = "Nothing to send."; return; }
  if (!navigator.onLine) { msg.textContent = "No connection. Try again on wi-fi; the scans are safe here."; return; }
  const btn = $("walkSend");
  btn.disabled = true;
  const id = walkId();
  try {
    // Photos first, one per request, so no request is large and a failure part
    // way is retried cleanly (the gateway overwrites by walk id and item number).
    const photos = await photoAll();
    for (let i = 0; i < photos.length; i++) {
      msg.textContent = `Sending photo ${i + 1} of ${photos.length}…`;
      const { res } = await postSigned(OFFICE_URL + "/photo", {
        kind: "wildflower-costco-walk-photo", walk_id: id, code: photos[i].code,
        jpeg: await blobToBase64(photos[i].blob),
      });
      if (res.status === 401) throw new Error("REFUSED");
      if (!res.ok) throw new Error("PHOTO_" + res.status);
    }
    msg.textContent = `Sending ${all.length} scans…`;
    const { res, out } = await postSigned(OFFICE_URL, {
      kind: "wildflower-costco-walk", v: 4, walk_id: id,
      exported: new Date().toISOString(), catalogue_built: ctx.built(),
      count: all.length, photos: photos.length, scans: all,
    });
    if (res.ok && out.ok) {
      msg.textContent = `Office has it: ${out.scans} scans and ${photos.length} photos received. The review runs by itself.`;
    } else if (res.status === 401) {
      msg.textContent = "The office refused it (passcode mismatch). Re-enter the passcode on the search screen and try again.";
    } else {
      msg.textContent = `The office could not take it (HTTP ${res.status}). Scans are still safe here.`;
    }
  } catch (e) {
    const m = e && e.message;
    msg.textContent = m === "NO_PASSCODE" ? "Unlock the catalogue first, then send again."
      : m === "REFUSED" ? "The office refused it (passcode mismatch). Re-enter the passcode on the search screen and try again."
      : m && m.startsWith("PHOTO_") ? `A photo could not be sent (HTTP ${m.slice(6)}). Try again; nothing is lost.`
      : "Could not reach the office. Check wi-fi and try again; the scans are safe here.";
  } finally {
    btn.disabled = false;
  }
}

/* ---------------------------------------------------------------- wiring */

export function initWalk(context) {
  ctx = context;

  $("walkOpen").addEventListener("click", async () => {
    ctx.showScreen("walk");
    $("walkResult").className = "walk-result";
    $("walkResult").innerHTML = `<div class="hint">Pull the trigger on the barcode in the corner of a shelf sign.</div>`;
    pendingUnknown = null;
    syncPart(await dbAll());
    setGunPrompt();
    showPart();
    await refreshCount();
    keepAwake();
    gunFocus();
  });

  $("walkBack").addEventListener("click", () => {
    pendingUnknown = null;
    releaseAwake();
    ctx.showScreen("search");
  });

  // Gun: the scanner types the code then Enter (or Tab). Some DataWedge profiles
  // send no suffix at all, so a short pause after the last keystroke also commits.
  const gun = $("gunInput");
  gun.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); gunCommit(); }
  });
  gun.addEventListener("input", () => {
    clearTimeout(gunTimer);
    if (gun.value.trim().length >= 5) gunTimer = setTimeout(gunCommit, 300);
  });
  gun.addEventListener("blur", () => {
    if (!$("walk").classList.contains("active")) return;
    setTimeout(() => {
      const a = document.activeElement;
      if (a && (a.tagName === "INPUT" || a.tagName === "BUTTON")) return;
      gunFocus();
    }, 150);
  });
  $("gunPanel").addEventListener("click", gunFocus);
  // Buttons do the same as scanning a printed card (Jason, 16 Dec 2026: no
  // cards to carry). Focus goes straight back to the scanner input.
  $("partBar").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-part]");
    if (!b) return;
    await handleCard(b.dataset.part, "button");
    gunFocus();
  });

  $("walkResult").addEventListener("click", (e) => {
    const b = e.target.closest("[data-photo]");
    if (b) openCamera(b.dataset.photo);
  });
  $("walkPhotoInput").addEventListener("change", (e) => {
    handlePhotoFile(e.target.files && e.target.files[0]);
  });

  $("walkManualGo").addEventListener("click", () => {
    const v = $("walkManual").value;
    $("walkManual").value = "";
    $("walkManual").blur();
    handleCode(v, "typed");
  });
  $("walkManual").addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("walkManualGo").click();
  });

  $("walkListBtn").addEventListener("click", async () => {
    $("walkListMsg").textContent = "";
    await renderList();
    ctx.showScreen("walkList");
  });

  $("walkListBack").addEventListener("click", () => {
    ctx.showScreen("walk");
    gunFocus();
  });

  $("walkRows").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-del]");
    if (!btn) return;
    await dbDelete(btn.dataset.del);
    await photoDelete(btn.dataset.del);
    syncPart(await dbAll());
    showPart();
    await renderList();
    refreshCount();
  });

  $("walkExport").addEventListener("click", exportWalk);
  $("walkSend").addEventListener("click", sendToOffice);
  $("walkDownload").addEventListener("click", downloadWalk);

  $("walkClear").addEventListener("click", async () => {
    const all = await dbAll();
    if (!all.length) return;
    if (!confirm(`Delete all ${all.length} scans and their photos from this device? Send or export first if you have not.`)) return;
    await dbClear();
    await photoClear();
    try { localStorage.removeItem(WALK_ID_KEY); } catch (e) {}
    part = null; aisleNo = 0;
    showPart();
    await renderList();
    refreshCount();
  });

  // Coming back to the app mid-walk: the list is already saved, just pick up
  // the scanner focus and the wake lock again (Android drops it on hide).
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && $("walk").classList.contains("active")) { keepAwake(); gunFocus(); }
  });
}
