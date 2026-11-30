// NickelDrop home page: connects this browser to a Kobo with the code the Kobo shows, then sends
// books and links to it (docs/nickeldrop-design.md, "Sessions" and "Sending").
//
//  - Connect: POST /d/connect {code, pub, name, kind} on the relay, then the Kobo asks its owner to
//    allow it; this page waits on GET /d/<id>/session until it's "active".
//  - Send: POST /d/<id>/inbox/new, then for a file PUT .../part/<n> (1 MB each) and POST .../done.
//  - GET /d/<id>/inbox/sent says what arrived. Everything is signed with this browser's key, which
//    stays in this browser (IndexedDB, not extractable). The installer makes sessions here too.
import { $, relayOrigin, relayInfo, officialRelays, browserName, saveSession, forgetSession, listSessions, newSessionKey, signedFetch } from "./common.js";

// The official relays, if relays.json can't be had.
const OFFICIAL = ["https://nickeldrop-relay.blobcat.workers.dev", "https://relay.mafurufa.workers.dev"];
const WAIT_MS = 10 * 60_000;    // the relay drops a request the Kobo hasn't answered after this
// How often the Sent list is refreshed: often while the page is being used or a file is
// uploading, less after a few quiet minutes, and not at all after half an hour until the page is
// used again. A tab left open shouldn't use up the relay's daily requests.
const SENT_FAST_MS = 20_000;
const SENT_SLOW_MS = 2 * 60_000;
const FAST_FOR_MS = 5 * 60_000;
const PAUSE_AFTER_MS = 30 * 60_000;
const CONNECTED_MS = 1600;      // how long "Connected" shows before the sender opens

let relays = { official: { name: "NickelDrop official relay", urls: OFFICIAL }, community: [], moved: {} };
let sessions = [];
let current = null;   // the session being sent with
let limits = null;    // the current relay's limits, from /d/info
let uploads = new Map(); // item id -> {sent, size}, for files uploading from this page
let lastItems = [];   // the Sent list as last fetched
let queue = Promise.resolve();
let sentTimer = 0;
let lastActivity = 0; // when the page was last used (a send, a click, a key, coming back to the tab)
let lastRefresh = 0;
let isGone = false;   // the Kobo no longer accepts this browser
let waiting = null;   // the connect request being waited on

class Gone extends Error {}

// ------------------------------------------------------------------ small helpers

function say(el, text) {
  el.textContent = text || "";
  el.hidden = !text;
}

function megabytes(n) {
  return n >= 1048576 ? `${(n / 1048576).toFixed(n >= 10485760 ? 0 : 1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

// "just now", "5 min ago", "3 h ago", "yesterday", or a date.
function ago(ms) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  const d = new Date(ms), today = new Date();
  if (d.toDateString() === today.toDateString()) return `${Math.floor(s / 3600)} h ago`;
  if (new Date(today - 86400_000).toDateString() === d.toDateString()) return "yesterday";
  return d.toLocaleDateString([], { day: "numeric", month: "short" });
}

const devicePath = (s) => `/d/${s.device_id}`;

// A signed call with the current session. A 401 that isn't about the clock means the Kobo no
// longer accepts this browser (removed on the Kobo, or set up again).
async function call(method, path, body) {
  const session = current;
  const res = await signedFetch(session, method, devicePath(session) + path, body);
  const out = await res.json().catch(() => ({}));
  if (res.status === 401 && !out.clock) {
    if (session === current) gone();
    throw new Gone();
  }
  if (!res.ok) throw new Error(out.error || `The relay answered ${res.status}.`);
  return out;
}

function showProblem(e) {
  if (e instanceof Gone) return;
  say($("sender-error"), e.message || String(e));
}

let toastTimer = 0;
function toast(text) {
  const t = $("toast");
  clearTimeout(toastTimer);
  t.textContent = text;
  t.classList.remove("leaving");
  t.hidden = false;
  toastTimer = setTimeout(() => {
    t.classList.add("leaving");
    toastTimer = setTimeout(() => { t.hidden = true; }, 260);
  }, 2600);
}


// ------------------------------------------------------------------ which screen

// The hero shows one panel; the Kobo beside it shows the matching screen, and the steps follow.
function showHome(panel = "intro") {
  stopSent();
  $("top-install").textContent = "Install";
  closeMenu();
  $("sender").hidden = true;
  $("hero").hidden = false;
  const panels = ["intro", "connect-form", "connect-wait", "connect-done"];
  const step = panels.indexOf(panel); // 1 and 2 are the steps, 3 is done
  $("hero").classList.toggle("back", step < panels.indexOf($("hero").dataset.panel));
  $("hero").dataset.panel = panel;
  for (const id of panels) $(id).hidden = id !== panel;
  $("stepper").hidden = !step;
  for (const li of $("stepper").children) {
    const n = Number(li.dataset.step);
    li.classList.toggle("done", n < step);
    li.classList.toggle("current", n === step);
    if (n === step) li.setAttribute("aria-current", "step"); else li.removeAttribute("aria-current");
  }
  window.scrollTo(0, 0);
}

function compareVersions(a, b) {
  const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

// This site's newest program and add-on (files/manifest.json), fetched once.
let newest = null;
async function newestVersions() {
  if (!newest) {
    newest = fetch("files/manifest.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  }
  return newest;
}

// The Kobo reports its versions when it checks for news (from 0.4.5 on). A Kobo that has set up
// but never reported runs an older program. Shows what's new, and a way to the installer.
async function showUpdate(session, st) {
  const box = $("update-notice");
  box.hidden = true;
  $("top-install").textContent = "Install";
  const m = await newestVersions();
  if (!m || !st?.device || session !== current) return;
  const changes = [];
  if (!st.device_version || (m.program_version && compareVersions(st.device_version, m.program_version) < 0)) {
    changes.push(`NickelDrop ${m.program_version || "(the newest)"}${st.device_version ? ` (it has ${st.device_version})` : ""}`);
  }
  if (st.device_addon && compareVersions(st.device_addon, m.version) < 0) {
    changes.push(`the add-on ${m.version} (it has ${st.device_addon})`);
  }
  if (!changes.length) return;
  $("update-text").textContent = `${changes.join(", and ")} ${changes.length > 1 ? "are" : "is"} out. ` +
    "Plug the Kobo into a computer and run the installer: it keeps everything connected, and what's waiting stays too.";
  $("top-install").textContent = "Update";
  box.hidden = false;
}

// What the sender calls a Kobo: the name someone gave it, else its model ("Your Kobo Clara Colour").
const koboTitle = (s) => s.device_name || `Your ${s.device_model || "Kobo"}`;

function showKoboName() {
  $("kobo-name").textContent = koboTitle(current);
  // The list the name opens, when there are several; two with the same name also say their relay.
  const names = sessions.map((s, i) => s.device_name || s.device_model || `Kobo ${i + 1}`);
  $("kobo-switch").disabled = sessions.length < 2;
  $("kobo-list").replaceChildren(...sessions.map((s, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("role", "menuitemradio");
    b.setAttribute("aria-checked", String(s === current));
    const name = document.createElement("span");
    name.textContent = names.indexOf(names[i]) !== names.lastIndexOf(names[i]) ? `${names[i]} (${new URL(s.relay).host})` : names[i];
    b.append(name);
    b.addEventListener("click", () => {
      closeKobos();
      $("kobo-switch").focus();
      if (s !== current) showSender(s);
    });
    return b;
  }));
}

function closeKobos() {
  $("kobo-list").hidden = true;
  $("kobo-switch").setAttribute("aria-expanded", "false");
}

function toggleKobos() {
  const open = $("kobo-list").hidden;
  closeMenu();
  if (!open) return;
  $("kobo-list").hidden = false;
  $("kobo-switch").setAttribute("aria-expanded", "true");
  $("kobo-list").querySelector("[aria-checked=true]").focus();
}

// The relay's answer from GET /session or PUT /name: keep the name with the session here too.
async function keepNaming(session, answer) {
  if (!answer || !("device_name" in answer)) return;
  const name = answer.device_name || "", model = answer.device_model || session.device_model || "";
  if (name === (session.device_name || "") && model === (session.device_model || "")) return;
  session.device_name = name;
  session.device_model = model;
  await saveSession(session).catch(() => {});
  if (session === current) showKoboName();
}

async function showSender(session) {
  current = session;
  isGone = false;
  limits = null;
  lastItems = [];
  closeMenu();
  closeRename();
  say($("sender-error"), "");
  say($("sender-notice"), "");
  $("hero").hidden = true;
  $("sender").hidden = false;
  window.scrollTo(0, 0);
  $("sender-sub").textContent = `Connected as “${session.name}”`;
  $("menu-relay").textContent = `Relay: ${new URL(session.relay).host}`;
  $("menu-relay").title = session.relay;

  showKoboName();

  $("sent").textContent = "";
  $("sent-empty").hidden = true;
  $("sent-count").textContent = "";
  relayInfo(session.relay).then((info) => {
    if (current !== session) return;
    limits = info.limits || null;
    if (limits?.max_file) {
      $("drop-note").textContent = `EPUB, KEPUB, PDF, CBZ, CBR, TXT, HTML or RTF, up to ${megabytes(limits.max_file)} each.`;
    }
  }).catch(() => {});
  try {
    const st = await call("GET", "/session");
    await keepNaming(session, st);
    showUpdate(session, st);
    if (!st.device) {
      say($("sender-notice"), "The Kobo hasn't finished setting up yet: turn on its Wi-Fi. You can send already; it collects everything once it's ready.");
    }
  } catch (e) {
    showProblem(e);
  }
  await refreshSent();
  startSent();
}

// The Kobo removed this browser: say so, and offer to forget it here.
function gone() {
  isGone = true;
  stopSent();
  const n = $("sender-notice");
  n.textContent = "This Kobo doesn't accept this browser anymore. It was removed on the Kobo, or the Kobo was set up again. ";
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = "Forget it here";
  b.addEventListener("click", async () => {
    await forgetSession(current.device_id).catch(() => {});
    await reload();
  });
  n.append(document.createElement("br"), b);
  n.hidden = false;
}

async function reload() {
  sessions = await listSessions().catch(() => []);
  if (sessions.length) await showSender(sessions[0]);
  else showHome();
}

// ------------------------------------------------------------------ the menu

// Closes the list of Kobos too: only one of the two is open at a time.
function closeMenu() {
  closeKobos();
  $("menu").hidden = true;
  $("menu-btn").setAttribute("aria-expanded", "false");
  disarmDisconnect();
}

function toggleMenu() {
  const open = $("menu").hidden;
  closeMenu();
  if (open) {
    $("menu").hidden = false;
    $("menu-btn").setAttribute("aria-expanded", "true");
    $("menu").querySelector("button").focus();
  }
}

// ------------------------------------------------------------------ renaming

// Back to what's next to the name: the pencil, or with several Kobos (no pencil) the name itself.
function focusName() {
  $(sessions.length > 1 ? "kobo-switch" : "rename-btn").focus();
}

function openRename() {
  closeMenu();
  $("rename-input").value = current.device_name || "";
  $("rename-input").placeholder = `Your ${current.device_model || "Kobo"}`;
  $("kobo-title").hidden = true;
  $("rename-form").hidden = false;
  $("rename-input").focus();
  $("rename-input").select();
}

function closeRename() {
  $("rename-form").hidden = true;
  $("kobo-title").hidden = false;
}

async function rename(event) {
  event.preventDefault();
  const session = current;
  const name = $("rename-input").value.trim();
  if (name === (session.device_name || "")) return closeRename();
  const button = $("rename-form").querySelector("button[type=submit]");
  button.disabled = true;
  try {
    await keepNaming(session, await call("PUT", "/name", { name }));
    closeRename();
    focusName();
    toast(name ? `Renamed to “${name}”` : "Name set back to the model");
  } catch (e) {
    showProblem(e);
  } finally {
    button.disabled = false;
  }
}

// ------------------------------------------------------------------ connecting

const codeInputs = () => [...$("code-boxes").querySelectorAll("input")];
const codeValue = () => codeInputs().map((i) => i.value).join("");

// The pictured Kobo has a pale sample code; the letters typed turn up on it in black.
const SAMPLE_CODE = "K7QM2XPA";
function showCode() {
  const boxes = codeInputs();
  for (const b of boxes) b.classList.toggle("filled", !!b.value);
  for (const s of document.querySelectorAll(".ku-code span")) {
    const typed = boxes[s.dataset.i].value;
    s.textContent = typed || SAMPLE_CODE[s.dataset.i];
    s.classList.toggle("typed", !!typed);
  }
  if (codeValue()) $("hero").classList.add("coded");
}

// It shows the button to tap first, and after a moment (or the first letter typed) the code.
let whereTimer = 0;
function showWhere() {
  clearTimeout(whereTimer);
  $("hero").classList.toggle("coded", matchMedia("(prefers-reduced-motion: reduce)").matches);
  whereTimer = setTimeout(() => $("hero").classList.add("coded"), 2600);
}

function badCode() {
  $("code-boxes").classList.remove("bad");
  void $("code-boxes").offsetWidth; // so it shakes again
  $("code-boxes").classList.add("bad");
}

function setCode(text, from = 0) {
  const chars = String(text).toUpperCase().replace(/[^A-Z0-9]/g, "").split("");
  const boxes = codeInputs();
  let i = from;
  for (const c of chars) {
    if (i >= boxes.length) break;
    boxes[i++].value = c;
  }
  showCode();
  $("code-boxes").classList.remove("bad");
  boxes[Math.min(i, boxes.length - 1)].focus();
  if (codeValue().length === 8 && !$("connect-go").disabled) $("connect-form").requestSubmit();
}

function codeBoxes() {
  codeInputs().forEach((box, i) => {
    box.maxLength = 1;
    box.autocomplete = "off";
    box.spellcheck = false;
    box.setAttribute("autocapitalize", "characters");
    box.setAttribute("inputmode", "text");
    if (i === 0) box.autocomplete = "one-time-code";
    box.addEventListener("input", () => {
      const v = box.value;
      box.value = "";
      if (v) setCode(v, i);
      else showCode();
    });
    box.addEventListener("keydown", (e) => {
      const boxes = codeInputs();
      if (e.key === "Backspace" && !box.value && i > 0) {
        e.preventDefault();
        boxes[i - 1].value = "";
        showCode();
        boxes[i - 1].focus();
      } else if (e.key === "ArrowLeft" && i > 0) {
        e.preventDefault();
        boxes[i - 1].focus();
      } else if (e.key === "ArrowRight" && i < boxes.length - 1) {
        e.preventDefault();
        boxes[i + 1].focus();
      }
    });
    box.addEventListener("paste", (e) => {
      e.preventDefault();
      setCode(e.clipboardData?.getData("text") || "", i);
    });
    box.addEventListener("focus", () => box.select());
  });
}

function openConnect() {
  say($("connect-error"), "");
  for (const b of codeInputs()) b.value = "";
  showCode();
  showWhere();
  $("code-boxes").classList.remove("bad");
  if (!$("name").value) $("name").value = browserName();
  $("connect-cancel").textContent = sessions.length ? "Back" : "Cancel";
  showHome("connect-form");
  codeInputs()[0].focus();
}

function ownRelay() {
  return !$("own-relay-row").hidden;
}

function toggleOwnRelay() {
  const open = !ownRelay();
  $("own-relay-row").hidden = !open;
  $("own-relay-toggle").setAttribute("aria-expanded", String(open));
  $("own-relay-toggle").textContent = open ? "My Kobo uses the official relay" : "My Kobo uses its own relay";
  if (open) $("relay-url").focus();
}

// Where to try the code: the relay typed, or the official relays, the ones this browser already
// uses first. A code only works on the relay its Kobo uses; the others say it's wrong.
function relaysToTry() {
  if (ownRelay()) return [relayOrigin($("relay-url").value)];
  const official = officialRelays(relays);
  const used = sessions.map((s) => s.relay).filter((r) => official.includes(r));
  return [...new Set([...used, ...official])];
}

let connecting = false; // a code is being tried (typing the last letter sends it too)

async function connect(event) {
  event.preventDefault();
  if (connecting) return;
  const err = $("connect-error");
  say(err, "");
  const code = codeValue();
  if (code.length !== 8) {
    badCode();
    return say(err, "The code has 8 letters and numbers, like K7QM-2XPA.");
  }
  const tries = relaysToTry();
  if (!tries[0]) return say(err, "That isn't a relay address. It looks like https://relay.example.com, with no path.");
  const name = $("name").value.trim() || browserName();

  connecting = true;
  $("connect-go").disabled = true;
  $("connect-go").textContent = "Connecting…";
  let made;
  try {
    made = await newSessionKey();
  } catch {
    connecting = false;
    $("connect-go").disabled = false;
    $("connect-go").textContent = "Connect";
    return say(err, "This browser can't make the kind of key NickelDrop needs (Ed25519). Update it, or use another browser.");
  }
  try {
    // Wrong code (404) or too many tries (429) on one relay: the code may be on the next one.
    let wrong = null, limited = null;
    for (const relay of tries) {
      let res;
      try {
        res = await fetch(relay + "/d/connect", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ code, pub: made.pub, name, kind: "browser" }),
        });
      } catch {
        continue; // unreachable: try the next
      }
      const out = await res.json().catch(() => ({}));
      if (res.ok) {
        return waitForKobo({ relay, device_id: out.device_id, session_id: out.session_id, name, key: made.key.privateKey, created: Date.now() });
      }
      if (res.status === 404) wrong = out.error || "That code isn't right, or it has run out.";
      else if (res.status === 429) limited = out.error || "Too many tries. Try again later.";
      else throw new Error(out.error || `The relay answered ${res.status}.`);
    }
    if (limited) throw new Error(limited);
    if (wrong) {
      badCode();
      throw new Error("That code isn't right, or it has run out. Make a new one on the Kobo." +
        (ownRelay() ? "" : " If your Kobo uses its own relay, choose “My Kobo uses its own relay” and type its address."));
    }
    throw new Error(ownRelay()
      ? `Couldn't reach ${new URL(tries[0]).host}. Check the internet connection, and the relay's address.`
      : "Couldn't reach the official relay. Check the internet connection and try again.");
  } catch (e) {
    say(err, e.message);
  } finally {
    $("connect-go").disabled = false;
    $("connect-go").textContent = "Connect";
    connecting = false;
  }
}

function waitForKobo(pending) {
  const me = { pending, timer: 0, until: Date.now() + WAIT_MS };
  waiting = me;
  $("wait-name").textContent = `“${pending.name}”`;
  $("allow-name").textContent = pending.name.length > 40 ? pending.name.slice(0, 39) + "…" : pending.name;
  $("wait-status").textContent = "Waiting for your Kobo…";
  showHome("connect-wait");
  const look = async () => {
    if (waiting !== me) return;
    if (Date.now() > me.until) return backToForm("The Kobo didn't answer in time. Make a new code on it and try again.");
    try {
      const res = await signedFetch(pending, "GET", devicePath(pending) + "/session");
      const out = await res.json().catch(() => ({}));
      if (waiting !== me) return;
      if (res.status === 401 && out.clock) return backToForm(out.error);
      if (res.status === 401 || res.status === 404) return backToForm("The Kobo refused it, or the request ran out. Make a new code on the Kobo to try again.");
      if (res.ok && out.state === "active") {
        waiting = null;
        await saveSession(pending);
        sessions = await listSessions().catch(() => [pending]);
        showHome("connect-done");
        setTimeout(() => showSender(sessions.find((s) => s.device_id === pending.device_id) || pending), CONNECTED_MS);
        return;
      }
      $("wait-status").textContent = "Waiting for your Kobo…";
    } catch {
      $("wait-status").textContent = "Can't reach the relay right now. Still trying…";
    }
    me.timer = setTimeout(look, 3000);
  };
  me.timer = setTimeout(look, 2000);
}

function backToForm(message) {
  if (waiting) clearTimeout(waiting.timer);
  waiting = null;
  openConnect();
  say($("connect-error"), message || "");
}

function cancelWait() {
  // The relay forgets the request by itself after ten minutes; the Kobo's question goes with it.
  if (waiting) clearTimeout(waiting.timer);
  waiting = null;
  if (sessions.length) showSender(current || sessions[0]);
  else showHome();
}

// ------------------------------------------------------------------ the Sent list

function nextRefresh() {
  const quiet = Date.now() - lastActivity;
  if (uploads.size || quiet < FAST_FOR_MS) return SENT_FAST_MS;
  if (quiet < PAUSE_AFTER_MS) return SENT_SLOW_MS;
  return 0; // paused until the page is used again
}

function scheduleSent() {
  stopSent();
  if (!current || isGone || $("sender").hidden || document.hidden) return;
  const delay = nextRefresh();
  if (delay) sentTimer = setTimeout(() => refreshSent(false), delay);
}

function startSent() {
  lastActivity = Date.now();
  scheduleSent();
}

function stopSent() {
  clearTimeout(sentTimer);
  sentTimer = 0;
}

// The page is being used: if refreshing had slowed down or stopped, refresh now (or soon).
function pageUsed() {
  if (!current || isGone || $("sender").hidden || document.hidden) return;
  const wasQuiet = Date.now() - lastActivity >= FAST_FOR_MS;
  lastActivity = Date.now();
  if (!wasQuiet && sentTimer) return;
  if (Date.now() - lastRefresh > SENT_FAST_MS) refreshSent(false);
  else scheduleSent();
}

// `byUser`: after something the person did (sent, removed), which keeps refreshing quick.
async function refreshSent(byUser = true) {
  if (!current) return;
  if (byUser) lastActivity = Date.now();
  stopSent();
  try {
    lastItems = (await call("GET", "/inbox/sent")).items;
    lastRefresh = Date.now();
  } catch (e) {
    showProblem(e);
    return scheduleSent();
  }
  renderSent();
  scheduleSent();
}

function timeLeft(t) {
  const m = Math.max(0, Math.round((t - Date.now()) / 60_000));
  if (m < 1) return "less than a minute left";
  if (m < 60) return `${m} min left`;
  const h = Math.floor(m / 60), r = m % 60;
  return h < 3 && r ? `${h} h ${r} min left` : `${Math.round(m / 60)} h left`;
}

function keptFor() {
  const h = limits?.keep_hours || 24;
  return h >= 48 && h % 24 === 0 ? `${h / 24} days` : `${h} hours`;
}

// The badge for a file: its type, coloured by family; a link gets a link icon.
const SVG = "http://www.w3.org/2000/svg";
function badge(it) {
  const b = document.createElement("span");
  b.className = "badge";
  if (it.kind === "link") {
    b.classList.add(it.article ? "b-article" : "b-link");
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    const p = document.createElementNS(SVG, "path");
    p.setAttribute("d", it.article
      ? "M5 4.5h11.5v15H6.5A1.5 1.5 0 0 1 5 18zM16.5 8.5H19v9.5a1.5 1.5 0 0 1-3 0M8 8h5.5M8 11.5h5.5M8 15h3.5"
      : "M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1");
    p.setAttribute("stroke-linejoin", "round");
    p.setAttribute("fill", "none");
    p.setAttribute("stroke", "currentColor");
    p.setAttribute("stroke-width", "2");
    p.setAttribute("stroke-linecap", "round");
    svg.append(p);
    b.append(svg);
    return b;
  }
  const ext = (String(it.name).match(/\.([a-z0-9]{1,5})$/i)?.[1] || "file").toLowerCase();
  const family = { epub: "epub", kepub: "epub", pdf: "pdf", mobi: "mobi", azw: "mobi", azw3: "mobi", cbz: "comic", cbr: "comic" }[ext];
  if (family) b.classList.add("b-" + family);
  b.textContent = ext === "kepub" ? "KEPUB" : ext.toUpperCase().slice(0, 4);
  return b;
}

function renderSent() {
  const list = $("sent");
  list.textContent = "";
  const items = [...lastItems].reverse();
  for (const item of items) {
    // Ran out since the last refresh: show it now, the relay agrees.
    const it = item.state === "waiting" && item.expires && item.expires <= Date.now() ? { ...item, state: "expired" } : item;
    const li = document.createElement("li");
    li.className = "card";
    li.dataset.id = it.id;
    const main = document.createElement("div");
    main.className = "card-main";
    const what = document.createElement("span");
    what.className = "what";
    what.textContent = it.name;
    what.title = it.name;
    const meta = document.createElement("span");
    meta.className = "meta";
    const bits = [];
    if (it.kind === "file") bits.push(megabytes(it.size || 0));
    else bits.push(it.article ? "Article" : "Link");
    bits.push(`sent ${ago(it.added)}`);
    if (it.state === "waiting" && it.expires) bits.push(timeLeft(it.expires));
    meta.textContent = bits.join(" · ");
    main.append(what, meta);

    const chip = document.createElement("span");
    chip.className = "chip";
    const up = uploads.get(it.id);
    let removable = false;
    if (it.state === "received") {
      chip.classList.add("ok");
      chip.textContent = "On your Kobo";
      chip.title = it.received ? `Arrived ${ago(it.received)}` : "";
    } else if (it.state === "waiting") {
      chip.textContent = "Waiting for Kobo";
      if (it.expires && it.expires - Date.now() < 3600_000) chip.classList.add("warn");
      chip.title = `If the Kobo doesn't collect it within ${keptFor()} of sending, it's removed.`;
      removable = true;
    } else if (it.state === "expired") {
      chip.classList.add("bad");
      chip.textContent = "Ran out";
      chip.title = `The Kobo didn't collect it within ${keptFor()}, so the relay removed it. Send it again when the Kobo's Wi-Fi is on.`;
      removable = true;
    } else if (up) {
      chip.textContent = `Uploading ${Math.floor((up.sent / (it.size || up.size || 1)) * 100)}%`;
    } else {
      chip.classList.add("bad");
      chip.textContent = "Didn't finish";
      removable = true;
    }
    li.append(badge(it), main, chip);
    if (removable) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "icon-btn remove";
      b.setAttribute("aria-label", `Remove ${it.name}`);
      b.title = "Remove";
      b.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
      b.addEventListener("click", () => removeItem(it.id));
      li.append(b);
    }
    if (up && it.state === "uploading") {
      const bar = document.createElement("span");
      bar.className = "bar";
      const fill = document.createElement("i");
      fill.style.width = `${(up.sent / (it.size || up.size || 1)) * 100}%`;
      bar.append(fill);
      li.append(bar);
    }
    list.append(li);
  }
  $("sent-empty").hidden = items.length > 0;
  const arrived = lastItems.filter((x) => x.state === "received").length;
  $("sent-count").textContent = items.length ? `${arrived} of ${items.length} on your Kobo` : "";
}

async function removeItem(id) {
  say($("sender-error"), "");
  try {
    await call("DELETE", `/inbox/${id}`);
    toast("Removed");
  } catch (e) {
    showProblem(e);
  }
  await refreshSent();
}

// ------------------------------------------------------------------ sending

function sendFiles(files) {
  say($("sender-error"), "");
  for (const f of files) queue = queue.then(() => sendFile(f));
}

async function sendFile(file) {
  if (!current) return;
  if (limits?.max_file && file.size > limits.max_file) {
    return say($("sender-error"), `${file.name} is too big for the relay (the limit is ${megabytes(limits.max_file)}).`);
  }
  let id = null;
  let ok = false;
  try {
    const r = await call("POST", "/inbox/new", { kind: "file", name: file.name, size: file.size });
    id = r.id;
    uploads.set(id, { sent: 0, size: file.size });
    await refreshSent();
    for (let off = 0, n = 0; off < file.size; off += r.part_size, n++) {
      const part = new Uint8Array(await file.slice(off, off + r.part_size).arrayBuffer());
      await call("PUT", `/inbox/${id}/part/${n}`, part);
      uploads.get(id).sent = Math.min(off + r.part_size, file.size);
      updateProgress(id);
    }
    await call("POST", `/inbox/${id}/done`, {});
    ok = true;
  } catch (e) {
    showProblem(e);
    if (id !== null && !(e instanceof Gone)) await call("DELETE", `/inbox/${id}`).catch(() => {});
  } finally {
    if (id !== null) uploads.delete(id);
  }
  if (ok) toast(`Sent ${file.name}`);
  await refreshSent();
}

// Only the numbers change while a file uploads; the list is fetched again when it's done.
function updateProgress(id) {
  const up = uploads.get(id);
  const li = $("sent").querySelector(`li[data-id="${id}"]`);
  if (!up || !li) return;
  const pct = (up.sent / (up.size || 1)) * 100;
  const fill = li.querySelector(".bar i");
  if (fill) fill.style.width = `${pct}%`;
  const chip = li.querySelector(".chip");
  if (chip) chip.textContent = `Uploading ${Math.floor(pct)}%`;
}

function linkFrom(text) {
  const t = String(text || "").trim();
  if (!t || /\s/.test(t)) return null;
  const withScheme = /^https?:\/\//i.test(t) ? t : /^[\w-]+(\.[\w-]+)+(\/|$)/.test(t) ? "https://" + t : "";
  try {
    const u = new URL(withScheme);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

// The title of the link being typed, looked up on the relay (a page here can't read other sites).
let preview = { url: "", title: "", site: "" };
let previewTimer = 0;
let previewAsk = 0;

function showPreview() {
  const p = $("link-preview");
  p.textContent = "";
  p.classList.remove("looking");
  const url = linkFrom($("link-url").value);
  if (!url) { p.hidden = true; return; }
  p.hidden = false;
  if (preview.url !== url) {
    p.classList.add("looking");
    p.textContent = "Looking up the title…";
    return;
  }
  const b = document.createElement("b");
  b.textContent = preview.title || url;
  b.title = url;
  const site = document.createElement("span");
  site.textContent = preview.site ? `· ${preview.site}` : "";
  p.append(b, site);
}

function lookUpLater() {
  clearTimeout(previewTimer);
  const url = linkFrom($("link-url").value);
  showPreview();
  if (!url || url === preview.url) return;
  previewTimer = setTimeout(async () => {
    const mine = ++previewAsk;
    let info = { title: "", site: "" };
    try {
      info = await call("POST", "/inbox/preview", { url });
    } catch { /* the relay looks it up again when it's sent */ }
    if (mine !== previewAsk) return;
    preview = { url, title: info.title || "", site: info.site || "" };
    showPreview();
  }, 450);
}

function linkAs() {
  return document.querySelector("input[name=link-as]:checked").value;
}

function updateLinkAs() {
  $("link-as-note").textContent = linkAs() === "article"
    ? "The Kobo saves the page as a book, to read without Wi-Fi."
    : "Shows up on the Kobo, to open in its browser.";
}

async function sendLink(event) {
  event.preventDefault();
  say($("sender-error"), "");
  const url = linkFrom($("link-url").value);
  if (!url) return say($("sender-error"), "That isn't a web address. It starts with https://.");
  const article = linkAs() === "article";
  $("link-send").disabled = true;
  try {
    const title = preview.url === url ? preview.title : "";
    await call("POST", "/inbox/new", { kind: "link", url, title, ...(article ? { as: "article" } : {}) });
    $("link-url").value = "";
    previewAsk++;
    clearTimeout(previewTimer);
    showPreview();
    toast(article ? "Article sent to your Kobo" : "Link sent to your Kobo");
  } catch (e) {
    showProblem(e);
  } finally {
    $("link-send").disabled = false;
  }
  await refreshSent();
}

// Asks once more on the menu item itself; a second click within a few seconds disconnects.
let disconnectArmed = 0;
function disarmDisconnect() {
  clearTimeout(disconnectArmed);
  disconnectArmed = 0;
  $("disconnect").textContent = "Disconnect this browser";
}

async function disconnect() {
  if (!current) return;
  if (!disconnectArmed) {
    $("disconnect").textContent = "Click again to disconnect";
    disconnectArmed = setTimeout(disarmDisconnect, 6000);
    return;
  }
  disarmDisconnect();
  closeMenu();
  try {
    await call("DELETE", `/sessions/${current.session_id}`);
  } catch (e) {
    if (!(e instanceof Gone) && !/no such session/i.test(e.message)) return showProblem(e);
  }
  await forgetSession(current.device_id).catch(() => {});
  current = null;
  toast("Disconnected");
  await reload();
}

// ------------------------------------------------------------------ start

function dropTarget() {
  const drop = $("drop");
  const title = $("drop-title");
  let depth = 0;
  const active = () => !$("sender").hidden && current;
  const set = (over) => {
    drop.classList.toggle("over", over);
    title.textContent = over ? "Release to send" : "Drop books here";
  };
  document.addEventListener("dragenter", (e) => {
    if (!active() || !e.dataTransfer?.types.includes("Files")) return;
    depth++;
    set(true);
  });
  document.addEventListener("dragleave", () => {
    if (--depth <= 0) { depth = 0; set(false); }
  });
  document.addEventListener("dragover", (e) => {
    if (active() && e.dataTransfer?.types.includes("Files")) e.preventDefault();
  });
  document.addEventListener("drop", (e) => {
    depth = 0;
    set(false);
    if (!active() || !e.dataTransfer?.files.length) return;
    e.preventDefault();
    sendFiles([...e.dataTransfer.files]);
  });
  // A link pasted anywhere on the sender goes into the link box.
  document.addEventListener("paste", (e) => {
    if (!active() || e.target.closest?.("input, textarea")) return;
    const url = linkFrom(e.clipboardData?.getData("text"));
    if (url) {
      $("link-url").value = url;
      $("link-url").focus();
      lookUpLater();
    }
  });
}

async function start() {
  $("connect").addEventListener("click", openConnect);
  $("connect-form").addEventListener("submit", connect);
  $("connect-cancel").addEventListener("click", () => (sessions.length ? showSender(current || sessions[0]) : showHome()));
  codeBoxes();
  $("own-relay-toggle").addEventListener("click", toggleOwnRelay);
  $("wait-cancel").addEventListener("click", cancelWait);
  $("files").addEventListener("change", (e) => { sendFiles([...e.target.files]); e.target.value = ""; });
  $("link-form").addEventListener("submit", sendLink);
  $("link-url").addEventListener("input", lookUpLater);
  for (const r of document.querySelectorAll("input[name=link-as]")) r.addEventListener("change", updateLinkAs);
  $("menu-btn").addEventListener("click", (e) => { e.stopPropagation(); toggleMenu(); });
  $("menu").addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => { if (!$("menu").hidden || !$("kobo-list").hidden) closeMenu(); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("menu").hidden) { closeMenu(); $("menu-btn").focus(); }
    if (e.key === "Escape" && !$("kobo-list").hidden) { closeKobos(); $("kobo-switch").focus(); }
  });
  $("disconnect").addEventListener("click", disconnect);
  $("rename-btn").addEventListener("click", openRename);
  $("rename-item").addEventListener("click", openRename);
  $("rename-form").addEventListener("submit", rename);
  $("rename-cancel").addEventListener("click", () => { closeRename(); focusName(); });
  $("rename-input").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); closeRename(); focusName(); } });
  $("connect-another").addEventListener("click", () => { closeMenu(); openConnect(); });
  $("kobo-switch").addEventListener("click", (e) => { e.stopPropagation(); toggleKobos(); });
  $("kobo-list").addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("visibilitychange", () => { if (document.hidden) stopSent(); else pageUsed(); });
  for (const type of ["pointerdown", "keydown", "focus"]) window.addEventListener(type, pageUsed, { passive: true });
  setInterval(() => { if (!document.hidden && !$("sender").hidden) renderSent(); }, 60_000); // keep "5 min ago" current
  dropTarget();

  try {
    const res = await fetch("relays.json", { cache: "no-cache" });
    if (res.ok) relays = { ...relays, ...(await res.json()) };
  } catch { /* the built-in list */ }

  sessions = await listSessions().catch(() => []);
  // A relay that moved to a new address keeps its data: follow it.
  for (const s of sessions) {
    const moved = relayOrigin(relays.moved?.[s.relay]);
    if (moved) {
      s.relay = moved;
      await saveSession(s).catch(() => {});
    }
  }
  if (sessions.length) await showSender(sessions[0]);
  else showHome();
}

start();
