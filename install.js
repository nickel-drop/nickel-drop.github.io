// NickelDrop installer (docs/nickeldrop-design.md, "Install"). Runs in Chrome or Edge, which can
// write to a drive the person chooses (File System Access API).
//
//  0. What to have ready, and the newest version.
//  1. The person chooses the Kobo's drive; .kobo/version says it's a Kobo and which firmware.
//  2. The files come from this site (files/), checked against manifest.json (size, SHA-256). They
//     never come from the relay, so a relay can't change what gets installed.
//  3. A new account on the relay the person picks (official, community, or their own; checked
//     with GET /d/info): POST /d/new (with this browser's public key, if it connects too). The relay
//     returns the device id, a one-time setup token and the recovery code. "Official" is one choice
//     for several relays: the one that's open and has the fewest e-readers is used.
//  4. Written to the Kobo: .adds/nickeldrop/nickeldrop, .adds/nickeldrop/setup.json, and the add-on
//     (required) as .kobo/Kobo.tgz or .kobo/KoboRoot.tgz, picked by firmware. On its first poll,
//     nickeldrop makes its own keys and claims the account.
//  5. The recovery code is shown once. This browser's private key stays in this browser
//     (IndexedDB, not extractable), for sending.

import { $, relayOrigin, relayInfo, officialRelays, fullToday, browserName, saveSession, newSessionKey } from "./common.js";

const state = {
  relay: "",         // the relay this install uses (an origin, no path)
  relays: null,      // relays.json: {official: {name, urls}, community: [{url, name, operator}]}
  relayInfo: null,   // GET /d/info of the chosen relay, once checked
  existingRelay: "", // from the Kobo's setup.json or device.json, for updates
  blocked: "",       // why the add-on can't be installed, if it can't
  root: null,        // the Kobo's drive
  firmware: "",
  model: "",         // "Kobo Clara Colour", from .kobo/version
  hasAccount: false, // device.json or setup.json on the Kobo
  modInstalled: "",  // "<version> <firmware>" from .adds/nickeldrop/mod-installed
  programVersion: "", // from .adds/nickeldrop/version (written by the program from 0.4.4 on)
  programSha: null,   // SHA-256 of the Kobo's .adds/nickeldrop/nickeldrop, or null if it has none
  upToDate: false,    // the program and add-on are the ones this page has
  manifest: null,
  result: null,      // from /d/new
};

// Kobo product ids, the last three digits of the last field of .kobo/version (from
// pgaskin/koboutils). The Kobo program has the same list, and tells the relay itself too.
const KOBO_MODELS = {
  310: "Kobo Touch", 320: "Kobo Touch", 330: "Kobo Glo", 340: "Kobo Mini", 350: "Kobo Aura HD",
  360: "Kobo Aura", 370: "Kobo Aura H2O", 371: "Kobo Glo HD", 372: "Kobo Touch 2.0", 373: "Kobo Aura ONE",
  374: "Kobo Aura H2O", 375: "Kobo Aura", 376: "Kobo Clara HD", 377: "Kobo Forma", 378: "Kobo Aura H2O",
  379: "Kobo Aura", 380: "Kobo Forma", 381: "Kobo Aura ONE", 382: "Kobo Nia", 383: "Kobo Sage",
  384: "Kobo Libra H2O", 386: "Kobo Clara 2E", 387: "Kobo Elipsa", 388: "Kobo Libra 2", 389: "Kobo Elipsa 2E",
  390: "Kobo Libra Colour", 391: "Kobo Clara BW", 393: "Kobo Clara Colour",
};

function modelFrom(version) {
  const id = version.trim().split(",").pop() || "";
  return KOBO_MODELS[id.slice(-3)] || "";
}

// "24 hours", "30 days": how long a relay keeps what's sent (older relays only say days).
function keptText(limits) {
  const h = limits.keep_hours || (limits.keep_days || 0) * 24;
  return h >= 48 && h % 24 === 0 ? `${h / 24} days` : `${h} hours`;
}

// ------------------------------------------------------------------ small helpers

function showError(message) {
  const e = $("error");
  e.textContent = message;
  e.hidden = !message;
  $("stage").classList.toggle("worried", !!message);
  if (message) e.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function show(step) {
  for (const s of document.querySelectorAll("main > section")) s.hidden = s.id !== "step-" + step;
  $("stage").dataset.scene = step;
  let seen = false;
  for (const li of document.querySelectorAll(".steps li")) {
    const current = li.dataset.step === step;
    li.classList.toggle("current", current);
    li.classList.toggle("done", !current && !seen);
    if (current) seen = true;
  }
}

// The add-on build for this firmware: one with min_firmware <= firmware < max_firmware.
function modFor(manifest, firmware) {
  if (!firmware) return null;
  return manifest.files.find((f) => f.role === "mod" &&
    compareVersions(firmware, f.min_firmware) >= 0 && (!f.max_firmware || compareVersions(firmware, f.max_firmware) < 0)) || null;
}

function modRanges(manifest) {
  return manifest.files.filter((f) => f.role === "mod")
    .map((f) => f.max_firmware ? `${f.min_firmware} up to ${f.max_firmware}` : `${f.min_firmware} or later`).join(", or ") || "a newer installer";
}

function compareVersions(a, b) {
  const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

async function sha256hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function dirAt(root, parts, create) {
  let dir = root;
  for (const p of parts) dir = await dir.getDirectoryHandle(p, { create });
  return dir;
}

async function readText(root, path) {
  try {
    const dir = await dirAt(root, path.slice(0, -1), false);
    const file = await (await dir.getFileHandle(path[path.length - 1])).getFile();
    return await file.text();
  } catch {
    return null;
  }
}

async function exists(root, path) {
  try {
    const dir = await dirAt(root, path.slice(0, -1), false);
    await dir.getFileHandle(path[path.length - 1]);
    return true;
  } catch {
    return false;
  }
}

// The browser writes to a temporary file and swaps it in on close, so a half-written file never
// takes the real one's place.
async function writeFile(root, path, data) {
  const dir = await dirAt(root, path.slice(0, -1), true);
  const handle = await dir.getFileHandle(path[path.length - 1], { create: true });
  const out = await handle.createWritable();
  try {
    await out.write(data);
    await out.close();
  } catch (e) {
    await out.abort().catch(() => {});
    throw e;
  }
}

// SHA-256 of a file on the Kobo (hex), or null if it isn't there.
async function fileSha(root, path) {
  try {
    const dir = await dirAt(root, path.slice(0, -1), false);
    const file = await (await dir.getFileHandle(path[path.length - 1])).getFile();
    return await sha256hex(await file.arrayBuffer());
  } catch {
    return null;
  }
}

// Removes a file if it's there.
async function removeFile(root, path) {
  try {
    const dir = await dirAt(root, path.slice(0, -1), false);
    await dir.removeEntry(path[path.length - 1]);
  } catch (e) {
    if (e.name !== "NotFoundError" && e.name !== "TypeMismatchError") throw e;
  }
}

async function relayCall(path, body) {
  let res;
  try {
    res = await fetch(state.relay + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error(`Couldn't reach the relay (${new URL(state.relay).host}). Check the internet connection and try again.`);
  }
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || `The relay answered ${res.status}.`);
  return out;
}

// ------------------------------------------------------------------ progress list

let stepsDone = 0, stepsTotal = 1;

// The bar on the pictured Kobo's screen, 0 to 1.
function showLevel(level) {
  $("stage").style.setProperty("--level", String(Math.min(1, Math.max(0, level))));
}

function step(text) {
  const li = document.createElement("li");
  li.textContent = text;
  $("progress").append(li);
  return {
    ok(more) { li.classList.add("ok"); showLevel(++stepsDone / stepsTotal); if (more) li.textContent = text + " " + more; },
    bad() { li.classList.add("bad"); },
  };
}

// ------------------------------------------------------------------ 0. before you start

async function loadManifest() {
  const res = await fetch("files/manifest.json", { cache: "no-cache" });
  if (!res.ok) throw new Error();
  return res.json();
}

async function showLatest() {
  try {
    const m = await loadManifest();
    $("latest-version").textContent = `NickelDrop ${m.program_version} (add-on ${m.version})`;
    $("latest-firmware").textContent = `It needs firmware ${modRanges(m)}. On the Kobo, it's under Settings → Device information.`;
    $("latest").hidden = $("latest-firmware").hidden = false;
  } catch { /* choosing the drive loads it again, and says so if it can't */ }
}

// ------------------------------------------------------------------ 1. connect

async function choose() {
  showError("");
  let root;
  try {
    root = await window.showDirectoryPicker({ id: "kobo", mode: "readwrite" });
  } catch (e) {
    if (e.name !== "AbortError") showError("Couldn't open that drive: " + e.message);
    return;
  }
  const version = await readText(root, [".kobo", "version"]);
  if (version === null) {
    showError("That doesn't look like a Kobo: there's no .kobo/version on it. Choose the Kobo's drive itself (KOBOeReader), not a folder on it.");
    return;
  }
  if ((await root.requestPermission?.({ mode: "readwrite" })) === "denied") {
    showError("The browser wasn't allowed to change the Kobo's drive. Choose it again and allow changes.");
    return;
  }
  state.root = root;
  state.firmware = version.trim().split(",")[2] || "";
  state.model = modelFrom(version);
  state.hasAccount = (await exists(root, [".adds", "nickeldrop", "device.json"])) || (await exists(root, [".adds", "nickeldrop", "setup.json"]));
  state.modInstalled = ((await readText(root, [".adds", "nickeldrop", "mod-installed"])) || "").trim();
  state.programVersion = ((await readText(root, [".adds", "nickeldrop", "version"])) || "").trim();
  state.programSha = await fileSha(root, [".adds", "nickeldrop", "nickeldrop"]);
  state.existingRelay = "";
  for (const name of ["setup.json", "device.json"]) {
    try {
      const conf = JSON.parse((await readText(root, [".adds", "nickeldrop", name])) || "null");
      if (conf && conf.relay) {
        state.existingRelay = relayOrigin(conf.relay) || "";
        break;
      }
    } catch { /* damaged: it can be set up again */ }
  }
  await options();
}

// ------------------------------------------------------------------ 2. options

async function options() {
  try {
    const [manifest, relays] = await Promise.all([loadManifest(), fetch("relays.json", { cache: "no-cache" })]);
    if (!relays.ok) throw new Error();
    state.manifest = manifest;
    state.relays = await relays.json();
  } catch {
    showError("Couldn't load the list of files. Try again in a moment.");
    return;
  }
  fillRelays();
  const m = state.manifest;
  $("version").textContent = `NickelDrop ${m.program_version || ""} (add-on ${m.version}).`;
  $("firmware").textContent = state.firmware || "unknown";
  const installedVersion = state.modInstalled.split(" ")[0];
  const installed = state.hasAccount || state.programSha !== null;
  $("current").textContent = installed
    ? `${state.programVersion || "installed"}${installedVersion ? ` (add-on ${installedVersion})` : ""}`
    : "not installed";
  $("account-choice").hidden = !state.hasAccount;

  // NickelDrop works through its add-on, so the firmware decides whether it can be installed,
  // and which build (Kobo.tgz for 5.18 and later, KoboRoot.tgz for 4.23 up to 5.0).
  state.modFile = modFor(m, state.firmware);
  const pending = (await exists(state.root, [".kobo", "Kobo.tgz"])) ? "Kobo.tgz"
    : (await exists(state.root, [".kobo", "KoboRoot.tgz"])) ? "KoboRoot.tgz" : "";
  state.modCurrent = state.modInstalled === `${m.version} ${state.firmware}`;
  const fw = state.firmware || "unknown";
  const row = $("mod-row");
  row.classList.remove("caution");
  let blocked = "";
  if (!state.modFile) {
    blocked = `NickelDrop doesn't work on firmware ${fw} yet: it needs ${modRanges(m)}. ` +
      "Update the Kobo's firmware (Settings → Device information → Check for update), then try again.";
    $("mod-title").textContent = "The NickelDrop add-on";
  } else {
    $("mod-title").textContent = `The NickelDrop add-on (.kobo/${state.modFile.target}, for firmware ${fw})`;
    if (state.modCurrent) {
      $("mod-note").textContent = `Add-on ${m.version} is already installed, so it's left as it is.`;
    } else if (pending) {
      blocked = `Another package is waiting to be installed (.kobo/${pending}). Eject the Kobo, let it install and restart, ` +
        "then run this again.";
    } else if (compareVersions(state.firmware, "6") >= 0 && compareVersions(state.firmware, "7") < 0) {
      $("mod-note").textContent = "Preview: it has been tested on a Kobo Clara Colour with firmware 6.0.";
    } else {
      row.classList.add("caution");
      $("mod-note").textContent = `Not tested on firmware ${fw} yet, so be cautious: back up your books first. ` +
        "If it crashes while the Kobo starts, it takes itself out. To remove it, make an empty file named " +
        "uninstall-mod in .adds/nickeldrop and restart the Kobo.";
    }
  }
  if (blocked) {
    row.classList.add("caution");
    $("mod-note").textContent = blocked;
  }
  state.blocked = blocked;
  showStatus(installed, installedVersion);
  $("browser-name").value = browserName();
  updateOptions();
  show("options");
}

// The card at the top: whether there's an update, and what it changes, or that it's up to date.
function showStatus(installed, installedVersion) {
  const m = state.manifest;
  const box = $("kobo-status");
  const list = $("status-list");
  list.textContent = "";
  state.upToDate = false;
  box.hidden = !installed;
  if (!installed) return;
  const program = m.files.find((f) => f.role === "program");
  const changes = [];
  if (state.programSha !== program?.sha256) {
    changes.push(`NickelDrop ${state.programVersion || "(an older version)"} → ${m.program_version || "the newest"}`);
  }
  if (state.modFile && !state.modCurrent) {
    const installedFw = state.modInstalled.split(" ")[1] || "";
    changes.push(installedVersion === m.version && installedFw !== state.firmware
      ? `The add-on again, for the Kobo's new firmware (${state.firmware})`
      : `Add-on ${installedVersion || "(not installed)"} → ${m.version}`);
  }
  for (const c of changes) {
    const li = document.createElement("li");
    li.textContent = c;
    list.append(li);
  }
  if (changes.length) {
    box.className = "status update";
    $("status-title").textContent = "Update available";
    $("status-text").textContent = state.blocked
      ? ""
      : "Choose Update below. Connected browsers and apps stay connected, and what's waiting for the Kobo stays too.";
  } else {
    state.upToDate = true;
    box.className = "status ok";
    $("status-title").textContent = "Up to date";
    $("status-text").textContent = `This Kobo has NickelDrop ${m.program_version || ""} and add-on ${m.version}, the newest. ` +
      "You can install it again if something isn't working.";
  }
}

// A new account, or an update of the one the Kobo has (on the relay it already uses).
function isFresh() {
  return !state.hasAccount || !state.existingRelay || document.querySelector("input[name=account]:checked").value === "new";
}

function updateOptions() {
  const fresh = isFresh();
  $("browser-row").hidden = !fresh;
  $("name-row").hidden = !fresh || !$("connect-browser").checked;
  $("install").textContent = fresh ? "Install" : state.upToDate ? "Install again" : "Update";
  $("update-label").textContent = state.upToDate ? "Install it again" : "Update it";
  $("relay-choice").hidden = !fresh;
  $("relay-kept").hidden = fresh;
  if (fresh) {
    chooseRelay();
  } else {
    // A relay that moved to a new address (same relay, same data): the Kobo's program changes its
    // settings to the new address when it next runs.
    const moved = relayOrigin(state.relays.moved?.[state.existingRelay]);
    state.relay = moved || state.existingRelay;
    $("relay-kept").textContent = moved
      ? `Relay: ${new URL(moved).host} (it moved from ${new URL(state.existingRelay).host}; the Kobo follows it).`
      : `Relay: ${new URL(state.existingRelay).host} (stays the same).`;
    state.relayInfo = { kept: true };
    updateInstall();
  }
}

function updateInstall() {
  const needsKey = isFresh() && state.relayInfo?.needs_key && !$("setup-key").value.trim();
  $("install").disabled = !!state.blocked || !state.relayInfo || !!needsKey;
}

// ------------------------------------------------------------------ the relay

function fillRelays() {
  const r = state.relays;
  const list = $("community-list");
  list.textContent = "";
  for (const c of r.community || []) {
    const o = document.createElement("option");
    o.value = c.url;
    o.textContent = `${c.name}${c.operator ? `, run by ${c.operator}` : ""} (${new URL(c.url).host})`;
    list.append(o);
  }
  $("community-row").hidden = !list.options.length; // none listed yet
  // install.html?relay=https://... (a relay's own page links here): choose that relay.
  const linked = relayOrigin(new URLSearchParams(location.search).get("relay") || "");
  if (!linked) return;
  const listed = [...list.options].find((o) => relayOrigin(o.value) === linked);
  const kind = officialRelays(r).includes(linked) ? "official" : listed ? "community" : "own";
  if (listed) list.value = listed.value;
  if (kind === "own") $("own-url").value = linked;
  document.querySelector(`input[name=relay][value=${kind}]`).checked = true;
}

let relayCheck = 0;
async function chooseRelay() {
  const kind = document.querySelector("input[name=relay]:checked").value;
  $("community-list").disabled = kind !== "community";
  $("own-url").disabled = kind !== "own";
  const text = kind === "community" ? $("community-list").value : $("own-url").value;
  const status = $("relay-status");
  const mine = ++relayCheck;
  state.relayInfo = null;
  $("key-row").hidden = true;
  updateInstall();
  const say = (text, how = "") => { status.className = "small " + how; status.textContent = text; };
  const books = (info) => {
    const mb = Math.floor((info.limits?.max_file || 0) / 1048576);
    return mb ? ` Books up to ${mb} MB, kept ${keptText(info.limits)} until collected.` : "";
  };
  if (kind === "official") {
    say("Checking the official relay…");
    const picked = await pickOfficial();
    if (mine !== relayCheck) return; // something else was chosen meanwhile
    if (picked.error) return say(picked.error, "bad");
    say("✓ Ready." + books(picked.info), "ok");
    state.relay = picked.origin;
    state.relayInfo = picked.info;
    return updateInstall();
  }
  if (kind === "own" && !text.trim()) return say("Type your relay's address.");
  const origin = relayOrigin(text);
  if (!origin) return say("That isn't a relay address. It looks like https://relay.example.com, with no path.", "bad");
  const host = new URL(origin).host;
  say(`Checking ${host}…`);
  let info = null;
  try {
    const res = await fetch(origin + "/d/info", { cache: "no-cache" });
    info = await res.json();
  } catch { /* below */ }
  if (mine !== relayCheck) return; // something else was chosen meanwhile
  if (!info || info.app !== "nickeldrop-relay") return say(`${host} didn't answer as a NickelDrop relay.`, "bad");
  if (info.api !== 1) return say(`${host} runs a version of NickelDrop this page doesn't know.`, "bad");
  if (!info.open) return say(`${info.name || host} isn't taking new e-readers. Choose another relay.`, "bad");
  if (fullToday(info)) return say(`${info.name || host} has taken all the new e-readers it can for today. Try again tomorrow.`, "bad");
  say(`✓ ${info.name || host}${info.operator ? `, run by ${info.operator}` : ""}.` + books(info) +
    (info.needs_key ? " It's private: type its setup key below." : ""), "ok");
  $("key-row").hidden = !info.needs_key;
  state.relay = origin;
  state.relayInfo = info;
  updateInstall();
}

// The official relays are one choice: ask them all, leave out any that's down, closed or full
// today, and use the one with the fewest e-readers (a tie is broken at random), so new Kobos spread
// over them. A relay that doesn't say how busy it is comes last.
async function pickOfficial() {
  const origins = officialRelays(state.relays);
  const answers = await Promise.all(origins.map((origin) =>
    relayInfo(origin).then((info) => ({ origin, info }), () => ({ origin, info: null }))));
  const reached = answers.filter((a) => a.info);
  const usable = reached.filter((a) => a.info.open && !a.info.needs_key && !fullToday(a.info));
  if (!usable.length) {
    return { error: reached.length
      ? "The official relay has taken all the new Kobos it can for today. Try again tomorrow, or use your own relay."
      : "Couldn't reach the official relay. Check the internet connection and try again." };
  }
  const busy = (a) => (Number.isInteger(a.info.load?.kobos) ? a.info.load.kobos : Infinity);
  const least = Math.min(...usable.map(busy));
  const best = usable.filter((a) => busy(a) === least);
  return best[Math.floor(Math.random() * best.length)];
}

// ------------------------------------------------------------------ 3. install

async function install() {
  showError("");
  const fresh = isFresh();
  if (!state.modFile || !state.relayInfo) return;
  const withMod = !state.modCurrent;
  const connect = fresh && $("connect-browser").checked;
  const name = $("browser-name").value.trim() || browserName();
  $("progress").textContent = "";
  stepsDone = 0;
  stepsTotal = 2 + (withMod ? 2 : 0) + (fresh ? 1 : 0) + (connect ? 1 : 0);
  showLevel(0);
  show("install");

  let current;
  try {
    // Files first: nothing is created on the relay if they can't be had.
    const wanted = state.manifest.files.filter((f) => f.role === "program" || (withMod && f === state.modFile));
    const data = {};
    for (const f of wanted) {
      current = step(`Downloading ${f.name}…`);
      const res = await fetch("files/" + encodeURIComponent(f.name), { cache: "no-cache" });
      if (!res.ok) throw new Error(`Couldn't download ${f.name} (${res.status}).`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length !== f.size || (await sha256hex(bytes)) !== f.sha256) {
        throw new Error(`${f.name} didn't arrive intact (its size or SHA-256 is wrong). Try again; if it keeps happening, don't install.`);
      }
      data[f.role] = bytes;
      current.ok("checked");
    }

    let key = null;
    if (fresh) {
      current = step("Making this Kobo's account…");
      let session;
      if (connect) {
        const made = await newSessionKey();
        key = made.key;
        session = { pub: made.pub, name, kind: "browser" };
      }
      const setupKey = state.relayInfo?.needs_key ? $("setup-key").value.trim() : "";
      state.result = await relayCall("/d/new", {
        ...(session ? { session } : {}), model: state.model || undefined, ...(setupKey ? { setup_key: setupKey } : {}),
      });
      current.ok();
    }

    current = step("Writing NickelDrop to the Kobo…");
    await writeFile(state.root, [".adds", "nickeldrop", "nickeldrop"], data.program);
    if (fresh) {
      await writeFile(state.root, [".adds", "nickeldrop", "setup.json"], JSON.stringify({
        relay: state.relay, device_id: state.result.device_id, setup_token: state.result.setup_token,
      }));
    }
    // NickelMenu items from earlier versions (NickelDrop now works through its add-on only).
    for (const name of ["nickeldrop", "rbsync", "rbsync_links"]) {
      await removeFile(state.root, [".adds", "nm", name]);
    }
    current.ok();
    if (withMod) {
      const target = state.modFile.target;
      current = step(`Writing the add-on (.kobo/${target})…`);
      await writeFile(state.root, [".kobo", target], data.mod);
      current.ok();
    }
    if (connect) {
      current = step("Connecting this browser…");
      await saveSession({
        relay: state.relay, device_id: state.result.device_id, session_id: state.result.session_id, name,
        key: key.privateKey, created: Date.now(), device_model: state.model,
      });
      current.ok();
    }
  } catch (e) {
    current?.bad();
    showError(e.message || String(e));
    const again = document.createElement("li");
    const b = document.createElement("button");
    b.textContent = "Back";
    b.addEventListener("click", () => { showError(""); show("options"); });
    again.append(b);
    $("progress").append(again);
    return;
  }

  doneSteps({ fresh, withMod, connect });
  if (fresh) {
    $("recovery-code").textContent = state.result.recovery_code;
    show("recovery");
  } else {
    show("done");
  }
}

// ------------------------------------------------------------------ 4. recovery code, 5. done

function downloadCode() {
  const text = `NickelDrop recovery code\n\n${state.result.recovery_code}\n\nE-reader: ${state.result.device_id}\nRelay: ${state.relay}\n\n` +
    "Keep this private. It takes the e-reader's NickelDrop account back and disconnects everything.\n";
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  a.download = "NickelDrop recovery code.txt";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

async function copyCode() {
  try {
    await navigator.clipboard.writeText(state.result.recovery_code);
    $("copy-code").textContent = "Copied";
  } catch {
    showError("Couldn't copy. Select the code and copy it by hand.");
  }
}

function doneSteps({ fresh, withMod, connect }) {
  const steps = ["Eject the Kobo safely (in the computer's file manager), then unplug it."];
  if (withMod) steps.push("It installs the add-on and restarts. That takes a minute.");
  steps.push(fresh
    ? "Turn on Wi-Fi on the Kobo. Within a minute or so, NickelDrop finishes setting itself up."
    : "Turn on Wi-Fi on the Kobo.");
  steps.push("Open NickelDrop from the More menu to see what's connected, or to connect another browser or app with a code.");
  const ol = $("done-steps");
  ol.textContent = "";
  for (const s of steps) {
    const li = document.createElement("li");
    li.textContent = s;
    ol.append(li);
  }
  $("next-browser").textContent = connect
    ? "This browser is ready: drop a book or paste a link."
    : "Connect any browser with a code from the Kobo, then drop a book or paste a link.";
  $("next-browser-go").textContent = connect ? "Start sending" : "Open";
  $("done-note").textContent = connect
    ? `This browser is connected as "${$("browser-name").value.trim() || browserName()}". What you send waits on the relay until the Kobo collects it.`
    : "";
}

// ------------------------------------------------------------------ start

if (!("showDirectoryPicker" in window) || !window.isSecureContext) {
  show("unsupported");
  document.querySelector(".steps").hidden = true;
} else {
  $("ready").addEventListener("click", () => show("connect"));
  $("choose").addEventListener("click", choose);
  $("install").addEventListener("click", install);
  $("connect-browser").addEventListener("change", updateOptions);
  for (const r of document.querySelectorAll("input[name=account]")) r.addEventListener("change", updateOptions);
  for (const r of document.querySelectorAll("input[name=relay]")) r.addEventListener("change", chooseRelay);
  $("community-list").addEventListener("change", chooseRelay);
  $("own-url").addEventListener("change", chooseRelay);
  $("setup-key").addEventListener("input", updateInstall);
  $("download-code").addEventListener("click", downloadCode);
  $("copy-code").addEventListener("click", copyCode);
  $("saved").addEventListener("change", () => { $("recovery-done").disabled = !$("saved").checked; });
  $("recovery-done").addEventListener("click", () => show("done"));
  show("before");
  showLatest();
}
