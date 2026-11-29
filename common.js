// Shared by the home page (app.js) and the installer (install.js): relay addresses, this browser's
// sessions (IndexedDB), and signed requests (docs/nickeldrop-design.md, "Signed requests").

export const $ = (id) => document.getElementById(id);

const enc = new TextEncoder();

export function b64u(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// The relay's origin, or null: https only (http on this computer, for testing), and no path.
export function relayOrigin(text) {
  const t = String(text || "").trim();
  let u;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : "https://" + t);
  } catch {
    return null;
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return null;
  if ((u.pathname !== "/" && u.pathname !== "") || u.search || u.hash || u.username || u.password) return null;
  return u.origin;
}

// The official relays' addresses, from relays.json: {official: {urls: [...]}} (older lists had one url).
export function officialRelays(relays) {
  const o = relays?.official || {};
  return [...new Set((o.urls || [o.url]).map(relayOrigin).filter(Boolean))];
}

// A relay that takes no more new e-readers today (GET /d/info's load; older relays don't say).
export function fullToday(info) {
  const l = info?.load;
  return !!l && l.new_per_day > 0 && l.new_today >= l.new_per_day;
}

// GET /d/info: {app, api, name, operator, contact, open, limits}, or an Error saying what's wrong.
export async function relayInfo(origin) {
  const host = new URL(origin).host;
  let info = null;
  try {
    const res = await fetch(origin + "/d/info", { cache: "no-cache" });
    info = await res.json();
  } catch { /* below */ }
  if (!info || info.app !== "nickeldrop-relay") throw new Error(`${host} didn't answer as a NickelDrop relay.`);
  if (info.api !== 1) throw new Error(`${host} runs a version of NickelDrop this page doesn't know.`);
  return info;
}

export function browserName() {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Vivaldi/.test(ua) ? "Vivaldi"
    : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Windows/.test(ua) ? "Windows" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS"
    : /CrOS/.test(ua) ? "ChromeOS" : /Android/.test(ua) ? "Android" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

// ------------------------------------------------------------------ this browser's sessions
// One per e-reader: {relay, device_id, session_id, name, key (a CryptoKey that can't be exported),
// created}. The private key never leaves this browser.

function db() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("nickeldrop", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("sessions", { keyPath: "device_id" });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
}

async function sessionsTx(mode, work) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction("sessions", mode);
    const req = work(tx.objectStore("sessions"));
    tx.oncomplete = () => { d.close(); resolve(req?.result); };
    tx.onerror = () => { d.close(); reject(tx.error); };
  });
}

export const saveSession = (s) => sessionsTx("readwrite", (store) => store.put(s));
export const forgetSession = (deviceId) => sessionsTx("readwrite", (store) => store.delete(deviceId));
export async function listSessions() {
  const all = (await sessionsTx("readonly", (store) => store.getAll())) || [];
  return all.sort((a, b) => (b.created || 0) - (a.created || 0));
}

// A new key pair for a session: {key (pair), pub (base64url, 32 bytes)}.
export async function newSessionKey() {
  const key = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", key.publicKey));
  return { key, pub: b64u(pub) };
}

// ------------------------------------------------------------------ signed requests

// A request signed with the session's key. body: undefined, bytes (Uint8Array), or an object (JSON).
// Returns the Response; network failures throw an Error that says so.
export async function signedFetch(session, method, path, body) {
  const bytes = body === undefined ? new Uint8Array() : body instanceof Uint8Array ? body : enc.encode(JSON.stringify(body));
  const seconds = String(Math.floor(Date.now() / 1000));
  const nonce = b64u(crypto.getRandomValues(new Uint8Array(18)));
  const message = `ND1\n${method}\n${path}\n${seconds}\n${nonce}\n${await sha256hex(bytes)}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, session.key, enc.encode(message)));
  const headers = { authorization: `ND1 ${session.session_id}.${seconds}.${nonce}.${b64u(sig)}` };
  if (body !== undefined && !(body instanceof Uint8Array)) headers["content-type"] = "application/json";
  try {
    return await fetch(session.relay + path, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : bytes });
  } catch {
    throw new Error(`Couldn't reach the relay (${new URL(session.relay).host}). Check the internet connection.`);
  }
}
