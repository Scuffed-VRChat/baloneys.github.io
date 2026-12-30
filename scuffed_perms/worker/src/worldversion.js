// scuffed-perms Worker: world version numbers sent by the Unity editor (Assets/!baloneys/WorldVersion/Editor).
//
// Each world's <world>/version.txt holds the newest uploaded PC and Quest build. The version checker in the world reads
// it from kanaris-beans.com, and the once-a-minute check in push.js announces a change. Whoever uploads the world used
// to need a copy of the website's repository to change it; now the editor sends the number here instead.
//
// The editor can't sign in like a page does, so a developer makes an upload key once on /scuffed_dev/ and pastes it into
// the World Version window. A key can only do what is in this file. Only its hash is kept, in scuffed_push_state
// (upload_key:<hash> -> { owner, name, at }), and the owner's role is looked up on every use, so a key stops working
// the moment its owner is no longer a developer. Making a new key ends the old one. The master login has one of its own.
//
//   GET  /world-version/key           (developer, signed in)  -> { exists, at }
//   POST /world-version/key  <- {}    (developer, signed in)  -> { key, name }   shown once
//   POST /world-version/key  <- { remove: true }              -> { removed: true }
//   GET  /world-version?world=scuffed (X-Upload-Key)          -> { world, pc, quest, name }
//   POST /world-version               (X-Upload-Key)
//        <- { world, platform: "pc" | "quest" | "both", version, by_hand? }
//        -> { world, pc, quest, commit }
//        A number lower than the one already there is refused unless by_hand is true (the window's own button).

import { parseVersion, sb } from "./push.js";

export const KEY_RE = /^suk_[0-9a-f]{48}$/;
const PLATFORMS = ["pc", "quest", "both"];
const MAX_VERSION = 99999;
const RETRIES = 4;
const TITLES = { scuffed: "Scuffed World", straya: "Goon And Glory (Straya)" };
const NAMES = { scuffed: "Scuffed", straya: "Straya" };

export class VersionError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
async function hashKey(key) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))));
}

function worldOf(value) {
  const w = String(value || "").toLowerCase();
  if (!Object.hasOwn(NAMES, w)) throw new VersionError(400, "Pick a world: scuffed or straya.");
  return w;
}

/* ---------- keys ---------- */

const keyRows = (env, filter) => sb(env, `scuffed_push_state?${filter}&select=key,value`);

// Only developers and the master login may use a key. The role is on the account's profile (moderation panel).
const MASTER = "master";
async function developer(env, owner) {
  if (owner === MASTER) return { name: "baloneys" };
  const rows = await sb(env, `tetris_profiles?id=eq.${encodeURIComponent(owner)}&select=name,role`);
  const p = rows && rows[0];
  return p && p.role === "dev" ? p : null;
}

// The account behind a signed-in request (the one a QR-linked device acts for).
async function accountOf(request, env, level) {
  if (level >= 5) return { id: MASTER, name: "baloneys" };   // mod_me said so: a live master session
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) throw new VersionError(400, "Sign in with your own account first.");
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/tetris_me`, {
    method: "POST", headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: auth, "Content-Type": "application/json" }, body: "{}",
  });
  if (res.status === 401) throw new VersionError(401, "Your sign-in has expired. Reload the page.");
  const id = res.ok ? await res.json() : null;
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) throw new VersionError(502, "Couldn't check your account.");
  const p = await developer(env, id);
  if (!p) throw new VersionError(403, "Upload keys are for accounts with the developer role.");
  return { id: id.toLowerCase(), name: p.name || "developer" };
}

async function ownKeys(env, owner) {
  const rows = (await keyRows(env, "key=like.upload_key:*")) || [];
  return rows.map((r) => { try { return { key: r.key, ...JSON.parse(r.value) }; } catch { return { key: r.key }; } }).filter((r) => r.owner === owner);
}
async function dropKeys(env, rows) {
  for (const r of rows) await sb(env, `scuffed_push_state?key=eq.${encodeURIComponent(r.key)}`, { method: "DELETE" });
}

export async function keyStatus(request, env, level) {
  const me = await accountOf(request, env, level);
  const mine = await ownKeys(env, me.id);
  return { exists: mine.length > 0, at: mine.length ? mine[0].at || "" : "" };
}

export async function keyChange(request, env, level) {
  const me = await accountOf(request, env, level);
  let body = {};
  try { body = await request.json(); } catch { /* an empty body makes a key */ }
  const old = await ownKeys(env, me.id);
  if (body && body.remove === true) { await dropKeys(env, old); return { removed: true }; }
  const key = "suk_" + hex(crypto.getRandomValues(new Uint8Array(24)));
  const at = new Date().toISOString();
  await sb(env, "scuffed_push_state", { method: "POST", body: JSON.stringify({ key: `upload_key:${await hashKey(key)}`, value: JSON.stringify({ owner: me.id, name: me.name, at }), updated_at: at }) });
  await dropKeys(env, old);
  return { key, name: me.name };
}

async function uploader(request, env) {
  const key = (request.headers.get("X-Upload-Key") || "").trim();
  if (!key) throw new VersionError(401, "This needs an upload key.");
  const bad = () => new VersionError(401, "That upload key doesn't work any more. Make a new one on kanaris-beans.com/scuffed_dev/ and paste it into the World Version window.");
  if (!KEY_RE.test(key)) throw bad();
  const rows = await keyRows(env, `key=eq.${encodeURIComponent(`upload_key:${await hashKey(key)}`)}`);
  if (!rows || !rows[0]) throw bad();
  let saved;
  try { saved = JSON.parse(rows[0].value); } catch { throw bad(); }
  const p = await developer(env, saved.owner);
  if (!p) throw new VersionError(403, "Only developers can change the world's version.");
  return { name: p.name || saved.name || "developer" };
}

/* ---------- the numbers ---------- */

// Same file as WriteSite in BaloneysWorldVersionPublisher.cs. Keep them in step.
export function versionFile(world, v) {
  return [`# ${TITLES[world]} world build versions - written by the Unity editor after each upload.`,
    "# The world's version checker reads pc= and quest=. They match when both builds are out.",
    `pc=${v.pc || 0}`, `quest=${v.quest || 0}`,
    ...(v.pcAt ? [`pc_uploaded=${v.pcAt}`] : []), ...(v.questAt ? [`quest_uploaded=${v.questAt}`] : [])].join("\n") + "\n";
}

// A missing or broken file must never read as v0: the numbers would start again from the bottom. (502, so the editor
// falls back to the website for a build and keeps an uploaded number to send later.)
function readable(text, world) {
  const v = parseVersion(text);
  if (!v || v.pc === null || v.quest === null) throw new VersionError(502, `${world}/version.txt is missing or has no readable pc= and quest= numbers. Set both by hand in the World Version window first.`);
  return v;
}

export async function versionGet(request, env, gh) {
  const who = await uploader(request, env);
  const world = worldOf(new URL(request.url).searchParams.get("world"));
  const v = readable(await gh.file(`${world}/version.txt`, await gh.head()), world);
  return { world, pc: v.pc || 0, quest: v.quest || 0, name: who.name };
}

export async function versionSet(request, env, gh) {
  const who = await uploader(request, env);
  let body;
  try { body = await request.json(); } catch { throw new VersionError(400, "Body must be JSON."); }
  body = body || {};
  const world = worldOf(body.world), platform = String(body.platform || ""), version = body.version;
  if (!PLATFORMS.includes(platform)) throw new VersionError(400, "The platform must be pc, quest or both.");
  if (!Number.isInteger(version) || version < 1 || version > MAX_VERSION) throw new VersionError(400, `The version must be a whole number from 1 to ${MAX_VERSION}.`);
  const path = `${world}/version.txt`, doPc = platform !== "quest", doQuest = platform !== "pc";
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
  for (let attempt = 0; ; attempt++) {
    const head = await gh.head();
    const text = await gh.file(path, head);
    const v = body.by_hand === true && platform === "both" ? parseVersion(text) || {} : readable(text, world);   // setting both by hand repairs it
    const has = Math.max(doPc ? v.pc || 0 : 0, doQuest ? v.quest || 0 : 0);
    if (version < has && body.by_hand !== true) throw new VersionError(409, `The website already has v${has}, so v${version} was not saved.`);
    if (doPc) { v.pc = version; v.pcAt = stamp; }
    if (doQuest) { v.quest = version; v.questAt = stamp; }
    const what = platform === "both" ? "PC + Quest" : doPc ? "PC" : "Quest";
    try {
      const commit = await gh.commit(head, [{ path, mode: "100644", type: "blob", content: versionFile(world, v) }],
        `${NAMES[world]} world version: ${what} v${version} (${body.by_hand === true ? "set by hand" : "upload"})\n\nSent from the Unity editor by ${String(who.name).replace(/[\r\n]+/g, " ")}`);
      return { world, pc: v.pc || 0, quest: v.quest || 0, commit };
    } catch (err) {
      if (err.github === 422 && attempt < RETRIES) { await new Promise((r) => setTimeout(r, 120 + Math.random() * 250 * (attempt + 1))); continue; }
      throw err;
    }
  }
}
