import { notify, runSchedule, pushReady, livePagesRevision } from "./push.js";
import { accountRoute, AccountError } from "./accounts.js";
import { keyStatus, keyChange, versionGet, versionSet, VersionError } from "./worldversion.js";

// scuffed-perms Worker: the only thing that can change the Scuffed role lists from the site.
// It also saves the spawn announcements (/announcements) and the world images (/images, see further down).
//
// The editor page (kanaris-beans.com/scuffed_perms/) signs in with the same Supabase player account as the
// games and chat. Every request carries that session (Authorization: Bearer <access token>) and, for the
// master login, the moderation session token (X-Mod-Token). Before anything else the Worker asks Supabase
// who that is (public.mod_me, the same check the moderation panel uses) and refuses anyone below ADMIN.
// Hiding the editor in the page is only convenience: this check is what keeps everyone else out.
//
// POST /account/*  player usernames, passwords and recovery email (accounts.js)
// /world-version   the world's version numbers, sent by the Unity editor with a developer's upload key (worldversion.js)
// GET  /lists  -> { head, files: [{ name, sha, text }] }       (admins only)
// POST /save   <- { head, changes: { "<file>": { sha, names: [..] } } }
//              -> { commit, files }   one commit: the changed lists + a rebuilt all.txt
//
// Config: cloudflare.config.ts (Supabase URL + anon key are public). GITHUB_TOKEN is a secret added after
// deploying (npx wrangler secret put GITHUB_TOKEN --name scuffed-perms). Without it the lists can still be
// viewed (read from the public all.txt) but /save refuses.
//
// A list's "sha" here is a hash of its non-blank lines, not GitHub's blob id, so it means the same thing
// whether the lists came from the GitHub API or from all.txt.

const ADMIN_LEVEL = 3;      // role lists: admin and up
const MODERATOR_LEVEL = 2;  // announcements: moderator and up
// (helper 1, moderator 2, admin 3, dev 4, master 5 - supabase/migrations/2026-10-10-chat-moderation.sql)
const BUNDLE = "all.txt";
// When two saves land at the same moment, GitHub accepts one and refuses the other (not a fast-forward). The
// refused one starts again from the new newest commit, re-checks its files and tries again.
const SAVE_RETRIES = 4;
const backoff = (n) => new Promise((r) => setTimeout(r, 120 + Math.random() * 250 * (n + 1)));
const MAX_NAMES = 500;
const MAX_NAME_LENGTH = 64;

// ---------- small helpers ----------

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Mod-Token",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (allowed.includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors },
  });
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function encodeBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function decodeBase64(b64) {
  const bin = atob(String(b64).replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

function splitLines(text) {
  return String(text || "").replace(/\r/g, "").split("\n").filter((l) => !/^\s*$/.test(l));
}

const byteOrder = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Identifies a list's contents (blank lines and CRs ignored), for "did someone else change it?".
async function contentId(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(splitLines(text).join("\n")));
  return "h" + [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// The lists from the public all.txt: { name, text } per "### FILE:" section.
function parseBundle(text) {
  const files = [];
  let current = null;
  for (const line of String(text || "").replace(/\r/g, "").split("\n")) {
    if (line.startsWith("### FILE: ")) { current = { name: line.slice(10).trim(), lines: [] }; files.push(current); continue; }
    if (current && !/^\s*$/.test(line)) current.lines.push(line);
  }
  return files.map((f) => ({ name: f.name, text: f.lines.length ? f.lines.join("\n") + "\n" : "" }));
}

// Same output as .github/scripts/combine-scuffed-perms.sh (and the old page). Keep them in step.
function buildBundle(dir, fileLines) {
  const out = [
    "# AUTO-GENERATED - do not edit this file.",
    `# Built from the other files in ${dir}/ (kanaris-beans.com/scuffed_perms/ or .github/workflows/combine-scuffed-perms.yml).`,
    "# Edit the individual role files instead.",
  ];
  for (const name of Object.keys(fileLines).sort(byteOrder)) {
    out.push("", `### FILE: ${name}`, ...fileLines[name]);
  }
  return out.join("\n") + "\n";
}

// Why a name can't go on a list, or "" if it can. Mirrors the checks in the page.
function nameProblem(name) {
  if (!name) return "empty name";
  if (name.length > MAX_NAME_LENGTH) return `"${name.slice(0, 20)}…" is longer than ${MAX_NAME_LENGTH} characters`;
  if (/[\r\n]/.test(name)) return "names can't contain line breaks";
  if (name.includes(",")) return `"${name}" contains a comma (the world reads a comma as "next name")`;
  if (name.startsWith("#") || name.startsWith("//")) return `"${name}" starts with # or // (the world reads that as a comment)`;
  if (name.startsWith("### FILE:")) return `"${name}" is reserved`;
  return "";
}

// ---------- deploy checks ----------
// git's id for a file's bytes: sha1("blob <length>\0" + bytes). The page computes the same from the file it gets
// back from kanaris-beans.com, so "it's live" means the exact bytes are being served, not just "a build ran".
async function gitBlobSha(content) {
  const body = new TextEncoder().encode(content);
  const head = new TextEncoder().encode(`blob ${body.length}\0`);
  const all = new Uint8Array(head.length + body.length);
  all.set(head); all.set(body, head.length);
  const digest = await crypto.subtle.digest("SHA-1", all);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// What a commit's tree should make the site serve: [{ path, sha }] (sha null = the file should be gone).
async function liveFiles(tree) {
  return Promise.all(tree.map(async (e) => ({
    path: e.path,
    sha: e.content !== undefined ? await gitBlobSha(e.content) : e.sha === null ? null : e.sha,
  })));
}

// ---------- Supabase: who is asking? ----------

async function staffOf(request, env, need = ADMIN_LEVEL) {
  const auth = request.headers.get("Authorization") || "";
  const userJwt = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const modToken = (request.headers.get("X-Mod-Token") || "").trim();
  if (!userJwt && !modToken) throw new HttpError(401, "Sign in first.");

  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/mod_me`, {
    method: "POST",
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${userJwt || env.SUPABASE_ANON_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ token: modToken || null }),
  });
  if (res.status === 401) throw new HttpError(401, "Your sign-in has expired. Reload the page.");
  if (!res.ok) throw new HttpError(502, `Couldn't check your staff level (${res.status}).`);
  const me = await res.json();
  const level = Number(me && me.level) || 0;
  if (level < need) throw new HttpError(403, need >= 4 ? "Developers only." : need >= ADMIN_LEVEL ? "Admins only." : "Moderators only.");
  return { level, actor: (me && me.actor) || "admin" };
}

// ---------- GitHub ----------

class GitHub {
  constructor(env) {
    this.base = `https://api.github.com/repos/${env.REPO_OWNER}/${env.REPO_NAME}`;
    this.branch = env.BRANCH || "main";
    this.dir = env.ROLES_DIR || "scuffed_perms/roles";
    this.raw = `https://raw.githubusercontent.com/${env.REPO_OWNER}/${env.REPO_NAME}/refs/heads/${this.branch}/`;
    this.headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "scuffed-perms",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (env.GITHUB_TOKEN) this.headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  }

  // No token: read the lists from the public all.txt (can lag a few minutes behind a save: GitHub's CDN).
  async listsFromBundle() {
    const res = await fetch(this.raw + this.dir + "/" + BUNDLE, { headers: { "User-Agent": "scuffed-perms" } });
    if (!res.ok) throw new HttpError(502, `Couldn't read ${BUNDLE} (${res.status}).`);
    const files = parseBundle(await res.text());
    return Promise.all(files.map(async (f) => ({ ...f, sha: await contentId(f.text) })));
  }

  async call(path, method, body) {
    const res = await fetch(this.base + path, {
      method: method || "GET",
      headers: body ? { ...this.headers, "Content-Type": "application/json" } : { ...this.headers, "Cache-Control": "no-cache" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      const err = new HttpError(res.status === 409 || res.status === 422 ? 409 : 502,
        `GitHub ${method || "GET"} ${path} failed: ${res.status} ${(data && data.message) || ""}`.trim());
      err.github = res.status;
      throw err;
    }
    return data;
  }

  // "What's the newest commit?" is cached by GitHub for up to 60 s (Cache-Control: public, s-maxage=60), so
  // right after a save a plain request can return the commit from BEFORE it: the next save then builds on that,
  // GitHub refuses it (not a fast-forward) and two quick saves in a row looked like a clash. A unique query
  // string + no-cache gets a fresh answer every time. (Reads by commit sha never change, so they don't need it.)
  fresh(path) { return `${path}${path.includes("?") ? "&" : "?"}nocache=${Date.now()}${Math.random().toString(36).slice(2, 8)}`; }

  head() { return this.call(this.fresh(`/git/ref/heads/${this.branch}`)).then((d) => d.object.sha); }

  // Every role list at a commit, all.txt left out.
  async lists(commit) {
    const items = await this.call(`/contents/${this.dir.split("/").map(encodeURIComponent).join("/")}?ref=${commit}`);
    const files = (items || []).filter((it) => it.type === "file" && it.name !== BUNDLE);
    return Promise.all(files.map(async (f) => {
      const blob = await this.call(`/git/blobs/${f.sha}`);
      const text = decodeBase64(blob.content);
      return { name: f.name, sha: await contentId(text), text };
    }));
  }

  // One file's text at a commit, or null if it doesn't exist.
  async file(path, commit) {
    const res = await fetch(`${this.base}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${commit}`, { headers: this.headers });
    if (res.status === 404) return null;
    if (!res.ok) throw new HttpError(502, `GitHub GET ${path} failed: ${res.status}`);
    const data = await res.json();
    return decodeBase64(data.content);
  }

  commit(head, tree, message) { return this.commitOn(this.branch, head, tree, message); }

  // One commit on any branch. head null = the branch doesn't exist yet: it starts with just this tree.
  async commitOn(branch, head, tree, message) {
    if (!head) {
      const first = await this.call("/git/trees", "POST", { tree });
      const commit = await this.call("/git/commits", "POST", { message, tree: first.sha, parents: [] });
      await this.call("/git/refs", "POST", { ref: `refs/heads/${branch}`, sha: commit.sha });
      return commit.sha;
    }
    const parent = await this.call(`/git/commits/${head}`);
    const newTree = await this.call("/git/trees", "POST", { base_tree: parent.tree.sha, tree });
    const commit = await this.call("/git/commits", "POST", { message, tree: newTree.sha, parents: [head] });
    await this.call(`/git/refs/heads/${branch}`, "PATCH", { sha: commit.sha, force: false });
    return commit.sha;
  }

  // A branch's newest commit, or null if there's no such branch.
  async branchHead(name) {
    const res = await fetch(this.base + this.fresh(`/git/ref/heads/${name}`), { headers: { ...this.headers, "Cache-Control": "no-cache" } });
    if (res.status === 404) return null;
    if (!res.ok) throw new HttpError(502, `GitHub GET branch ${name} failed: ${res.status}`);
    return (await res.json()).object.sha;
  }
}

// ---------- handlers ----------

async function handleLists(env) {
  const gh = new GitHub(env);
  if (!env.GITHUB_TOKEN) return { head: null, files: await gh.listsFromBundle(), canSave: false };
  const head = await gh.head();
  const files = await gh.lists(head);
  return { head, files, canSave: true };
}

async function handleSave(request, env, who) {
  if (!env.GITHUB_TOKEN) throw new HttpError(503, "Saving isn't switched on yet: the perms server still needs its GitHub token.");
  let body;
  try { body = await request.json(); } catch { throw new HttpError(400, "Body must be JSON."); }
  const changes = body && body.changes && typeof body.changes === "object" ? body.changes : null;
  if (!changes || !Object.keys(changes).length) throw new HttpError(400, "Nothing to save.");

  const gh = new GitHub(env);

  for (let attempt = 0; ; attempt++) {
    const head = await gh.head();
    const current = await gh.lists(head);
    const byName = Object.fromEntries(current.map((f) => [f.name, f]));

    // Only existing role files can be edited, and only from the version the editor loaded.
    const clashes = [];
    const fileLines = Object.fromEntries(current.map((f) => [f.name, splitLines(f.text)]));
    const tree = [];
    const summary = [];
    for (const [name, change] of Object.entries(changes)) {
      const file = byName[name];
      if (!file) throw new HttpError(400, `There's no role list called "${name}".`);
      if (!change || !Array.isArray(change.names)) throw new HttpError(400, `Bad change for "${name}".`);
      if (change.sha !== file.sha) { clashes.push(name); continue; }
      if (change.names.length > MAX_NAMES) throw new HttpError(400, `"${name}" can hold at most ${MAX_NAMES} names.`);

      // Comment lines in the file stay where they are; the names become exactly what the editor sent.
      const names = [];
      const seen = new Set();
      for (const raw of change.names) {
        const n = String(raw).trim();
        const problem = nameProblem(n);
        if (problem) throw new HttpError(400, `${name}: ${problem}.`);
        if (seen.has(n.toLowerCase())) continue;
        seen.add(n.toLowerCase());
        names.push(n);
      }
      const before = fileLines[name];
      const isComment = (l) => { const t = l.trim(); return t.startsWith("#") || t.startsWith("//"); };
      const lines = [...before.filter(isComment), ...names];
      const oldNames = before.filter((l) => !isComment(l)).map((l) => l.trim());
      const added = names.filter((n) => !oldNames.some((o) => o.toLowerCase() === n.toLowerCase()));
      const removed = oldNames.filter((o) => !names.some((n) => n.toLowerCase() === o.toLowerCase()));
      if (!added.length && !removed.length && lines.join("\n") === before.join("\n")) continue;
      fileLines[name] = lines;
      tree.push({ path: `${gh.dir}/${name}`, mode: "100644", type: "blob", content: lines.length ? lines.join("\n") + "\n" : "" });
      summary.push(`${name} ${[...added.map((n) => "+" + n), ...removed.map((n) => "-" + n)].join(" ")}`.trim());
    }
    if (clashes.length) {
      throw new HttpError(409, `Someone else changed ${clashes.join(", ")} after you opened the page. Reload and make your changes again.`);
    }
    if (!tree.length) return { commit: null, unchanged: true };

    tree.push({ path: `${gh.dir}/${BUNDLE}`, mode: "100644", type: "blob", content: buildBundle(gh.dir, fileLines) });
    let message = `Scuffed perms: ${summary.join("; ")}`;
    if (message.length > 300) message = message.slice(0, 297) + "...";
    message += `\n\nSaved by ${who.actor} from kanaris-beans.com/scuffed_perms/`;

    try {
      const commit = await gh.commit(head, tree, message);
      return { commit, live: await liveFiles(tree) };
    } catch (err) {
      // The branch moved between our read and our write: start again from the new head once.
      if (err.github === 422 && attempt < SAVE_RETRIES) { await backoff(attempt); continue; }
      throw err;
    }
  }
}

// ---------- spawn announcements (each world's board reads <world>/announcements.txt) ----------

const WORLDS = { scuffed: "Scuffed", straya: "Straya" };
const MAX_ANNOUNCEMENT = 8000;

// Identifies an announcement's exact text (only CRs ignored: blank lines matter on the board).
async function textId(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text || "").replace(/\r/g, "")));
  return "t" + [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function worldOf(value) {
  const w = String(value || "").toLowerCase();
  if (!Object.hasOwn(WORLDS, w)) throw new HttpError(400, "Pick a world: scuffed or straya.");
  return w;
}

async function handleAnnouncementGet(request, env) {
  const world = worldOf(new URL(request.url).searchParams.get("world"));
  if (!env.GITHUB_TOKEN) throw new HttpError(503, "The perms server still needs its GitHub token.");
  const gh = new GitHub(env);
  const text = await gh.file(`${world}/announcements.txt`, await gh.head());
  return { world, exists: text !== null, text: text || "", sha: await textId(text || ""), canSave: true };
}

async function handleAnnouncementSave(request, env, who) {
  if (!env.GITHUB_TOKEN) throw new HttpError(503, "Saving isn't switched on yet: the perms server still needs its GitHub token.");
  let body;
  try { body = await request.json(); } catch { throw new HttpError(400, "Body must be JSON."); }
  const world = worldOf(body && body.world);
  const text = String((body && body.text) || "").replace(/\r/g, "");
  if (text.length > MAX_ANNOUNCEMENT) throw new HttpError(400, `Announcements can be at most ${MAX_ANNOUNCEMENT} characters.`);
  const gh = new GitHub(env);
  const path = `${world}/announcements.txt`;
  for (let attempt = 0; ; attempt++) {
    const head = await gh.head();
    const current = await gh.file(path, head);
    if ((body.sha || "") !== await textId(current || "")) {
      throw new HttpError(409, `Someone else changed the ${WORLDS[world]} announcements after you opened them. Reload and make your changes again.`);
    }
    if (current !== null && current.replace(/\r/g, "") === text) return { commit: null, unchanged: true };
    const content = text.endsWith("\n") || !text ? text : text + "\n";
    try {
      const entry = [{ path, mode: "100644", type: "blob", content }];
      const commit = await gh.commit(head, entry,
        `${WORLDS[world]} announcements update\n\nSaved by ${who.actor} from kanaris-beans.com/scuffed_perms/`);
      return { commit, sha: await textId(content), live: await liveFiles(entry), world, text: content, before: current || "" };
    } catch (err) {
      if (err.github === 422 && attempt < SAVE_RETRIES) { await backoff(attempt); continue; }
      throw err;
    }
  }
}

// ---------- world images (kanaris-beans.com/scuffed_dev/images/) ----------
//
// Who can do what (levels from the moderation panel):
//   moderator  look at everything, including pending suggestions
//   admin      suggest an image for a slot (a new one or a replacement); nothing changes on the site
//   developer  add, replace, rename and delete directly, and approve or reject suggestions
//
// GET  /images          -> { head, files: [{ path, sha, size }], manifest, suggestions, suggestHead, you }
// GET  /images/log      -> { commits: [{ sha, date, message, branch }] }   the page's audit console
// POST /images          <- { ops: [ { op: "put", path, data, sha|null, from }      new (sha null) or replace
//                                 { op: "delete", path, sha }
//                                 { op: "move", path, to, sha }
//                                 { op: "words", path, caption, vrchat: [..] } ] }   the name shown in the world
//                                                                            (developers)
//                       -> { commit, changes: [{ path, sha|null }] }   one commit for the whole batch
// POST /images/suggest  <- { items: [{ path, sha|null, data, from }], note }  (admins and up)
// POST /images/review   <- { id, action: "approve" | "reject" | "withdraw", reason, force }
//                          approve/reject: developers. withdraw: whoever suggested it.
//
// Suggestions live on their own branch (SUGGEST_BRANCH: suggestions.json + pending/<id>.png). GitHub Pages only
// serves main, so a suggested picture is never on kanaris-beans.com until a developer approves it; approving
// copies the same blob into main at the slot's path.
//
// Paths are "<folder>/<name>.png" under IMAGES_DIR. The page converts every upload to a PNG whose longest side is
// at most 512px before sending it; this checks the PNG header again, so nothing else gets in. Every op carries the
// sha the page last saw, so two people replacing the same image can't overwrite each other silently.
// manifest.json in the folder keeps who uploaded what, from which file, and when (shown on the page), plus the names
// shown in the world: caption (under the picture) and vrchat (the display names that light it up).
//
// world.json is what the Scuffed world reads. It is written with every save, never by hand:
//   players  { "<file name without .png>": { name, vrchat: [..], v } }   the pictures on the walls
//   hosting  { "1".."50": { name, v } }                                  only the slots that have a picture
// v changes whenever the picture does, so the world downloads a picture only if it isn't the one it already has.
// n is which of the picture's links to use, "<file>?n=0..3" (left out when 0). Every new picture moves on to the next
// one, so neither the website's cache nor a world that is already running can hand out the picture that was there before.
// The world's links are fixed when it is uploaded, so hosting has numbered slots and wall pictures keep their name.

const IMAGES_DIR = "scuffed/images";
const IMAGE_LEVEL = MODERATOR_LEVEL;      // look
const IMAGE_SUGGEST_LEVEL = ADMIN_LEVEL;  // suggest
const IMAGE_DEV_LEVEL = 4;                // change the site, review suggestions
const SUGGEST_BRANCH = "scuffed-image-suggestions";
const SUGGEST_FILE = "suggestions.json";
const MAX_SUGGESTIONS = 200;
const MAX_NOTE = 300;
const IMAGE_MANIFEST = "manifest.json";
const IMAGE_WORLD = "world.json";
const HOSTING = "hosting";
const HOSTING_SLOTS = 50;
const PLAYERS = "players";
const MAX_CAPTION = 48;
const MAX_VRCHAT_NAMES = 6;
const IMAGE_MAX_SIDE = 512;
const IMAGE_MAX_BYTES = 3 * 1024 * 1024;
const IMAGE_MAX_OPS = 24;
const IMAGE_MAX_BODY = 10 * 1024 * 1024;
const FOLDER_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const FILE_RE = /^[a-z0-9][a-z0-9_-]{0,63}\.png$/;

function imagePath(value) {
  const p = String(value || "");
  const parts = p.split("/");
  if (parts.length !== 2 || !FOLDER_RE.test(parts[0]) || !FILE_RE.test(parts[1])) {
    throw new HttpError(400, `"${p.slice(0, 80)}" isn't a valid image path (folder/name.png, lowercase letters, numbers, - and _).`);
  }
  if (parts[0] === HOSTING) {
    const slot = /^([1-9]\d?)\.png$/.exec(parts[1]);
    if (!slot || Number(slot[1]) > HOSTING_SLOTS) throw new HttpError(400, `Group hosting has slots 1 to ${HOSTING_SLOTS}, so "${parts[1]}" can't go there.`);
  }
  return p;
}

// Names go on signs in the world: one line, and no < > because the text there understands tags.
function oneLine(value, max) {
  // eslint-disable-next-line no-control-regex
  return String(value || "").replace(/[\u0000-\u001f\u007f<>]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function words(op) {
  const list = op && Array.isArray(op.vrchat) ? op.vrchat : [];
  if (list.length > MAX_VRCHAT_NAMES) throw new HttpError(400, `At most ${MAX_VRCHAT_NAMES} VRChat names for one picture.`);
  return { caption: oneLine(op && op.caption, MAX_CAPTION), vrchat: [...new Set(list.map((n) => oneLine(n, 64)).filter(Boolean))] };
}

const IMAGE_LINKS = 4;
const nextLink = (old) => (old ? ((old.n || 0) + 1) % IMAGE_LINKS || undefined : undefined);

// A new picture in a slot keeps what belongs to the slot: its name, who lights it up, and that it hangs in the world.
function keepWords(old) {
  const { caption, vrchat, wall } = old || {};
  return { caption, vrchat, wall, n: nextLink(old) };
}

// A hosting slot that is emptied remembers which link it was on, for the next picture in it. Also when that was link 0:
// without an entry the next group would get link 0 again, and running worlds would show it with the old group's logo.
function forget(manifest, path) {
  if (path.startsWith(`${HOSTING}/`)) manifest.files[path] = { n: (manifest.files[path] && manifest.files[path].n) || 0 };
  else delete manifest.files[path];
}

// What a "words" change would overwrite that the page hadn't seen, or "" when it's fine. The page sends which fields were
// edited, what they said before, and (hosting: the name belongs to that group) which picture was there.
function wordsClash(c, entry, now) {
  const old = entry || {};
  if (c.seen !== undefined && c.path.startsWith(`${HOSTING}/`) && c.seen !== now) return "the group in it";
  if (!c.was) return "";
  if (c.edits.includes("caption") && c.was.caption !== (old.caption || "")) return "its name";
  if (c.edits.includes("vrchat") && c.was.vrchat.join("\n") !== (old.vrchat || []).join("\n")) return "who lights it up";
  return "";
}

// manifest.json and world.json for a commit. shas = { path: sha } as they are after it.
function indexFiles(manifest, shas) {
  const files = Object.fromEntries(Object.keys(manifest.files).sort(byteOrder).map((k) => [k, manifest.files[k]]));
  const world = { about: "Read by the Scuffed world. Written by the scuffed-perms Worker; edit names on kanaris-beans.com/scuffed_dev/images/.", players: {}, hosting: {} };
  const entry = (path) => ({ name: (files[path] && files[path].caption) || "", v: shas[path].slice(0, 12), n: (files[path] && files[path].n) || undefined });
  for (const path of Object.keys(shas).sort(byteOrder)) {
    const [folder, file] = path.split("/");
    if (folder === PLAYERS && file) world.players[file.replace(/\.png$/, "")] = { ...entry(path), vrchat: (files[path] && files[path].vrchat) || [] };
  }
  for (let i = 1; i <= HOSTING_SLOTS; i++) if (shas[`${HOSTING}/${i}.png`]) world.hosting[i] = entry(`${HOSTING}/${i}.png`);
  const blob = (name, value) => ({ path: `${IMAGES_DIR}/${name}`, mode: "100644", type: "blob", content: JSON.stringify(value, null, 1) + "\n" });
  return [blob(IMAGE_MANIFEST, { ...manifest, files }), blob(IMAGE_WORLD, world)];
}

// Width and height from a base64 PNG, or an error if it isn't one. Only the first 24 bytes are decoded.
function pngSize(b64) {
  const head = atob(String(b64).slice(0, 32));
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) if (head.charCodeAt(i) !== sig[i]) throw new HttpError(400, "Uploads must be PNG files.");
  if (head.slice(12, 16) !== "IHDR") throw new HttpError(400, "That PNG has no header.");
  const u32 = (o) => ((head.charCodeAt(o) << 24) >>> 0) + (head.charCodeAt(o + 1) << 16) + (head.charCodeAt(o + 2) << 8) + head.charCodeAt(o + 3);
  return { w: u32(16), h: u32(20) };
}

async function imageFiles(gh, commit) {
  const root = await gh.call(`/contents/${IMAGES_DIR.split("/").slice(0, -1).join("/")}?ref=${commit}`);
  const dir = (root || []).find((it) => it.type === "dir" && it.name === IMAGES_DIR.split("/").pop());
  if (!dir) return [];
  const tree = await gh.call(`/git/trees/${dir.sha}?recursive=1`);
  return (tree.tree || []).filter((t) => t.type === "blob").map((t) => ({ path: t.path, sha: t.sha, size: t.size || 0 }));
}

function pngShas(files) { return Object.fromEntries(files.filter((f) => f.path.endsWith(".png")).map((f) => [f.path, f.sha])); }

async function readManifest(gh, commit) {
  const text = await gh.file(`${IMAGES_DIR}/${IMAGE_MANIFEST}`, commit);
  if (!text) return { files: {} };
  try {
    const m = JSON.parse(text);
    if (!m.files || typeof m.files !== "object") m.files = {};
    return m;
  } catch { return { files: {} }; }
}

// A base64 PNG from the page, checked: { data, w, h }. Shared by direct uploads and suggestions.
function checkPng(path, value) {
  const data = String(value || "");
  if (!data || !/^[A-Za-z0-9+/]+=*$/.test(data)) throw new HttpError(400, `${path}: missing or broken image data.`);
  if (data.length * 0.75 > IMAGE_MAX_BYTES) throw new HttpError(400, `${path} is bigger than ${IMAGE_MAX_BYTES / 1048576} MB.`);
  const size = pngSize(data);
  if (!size.w || !size.h || size.w > IMAGE_MAX_SIDE || size.h > IMAGE_MAX_SIDE) {
    throw new HttpError(400, `${path} is ${size.w}x${size.h}. Images can be at most ${IMAGE_MAX_SIDE}px on their longest side.`);
  }
  return { data, w: size.w, h: size.h };
}

async function readSuggestions(gh) {
  const head = await gh.branchHead(SUGGEST_BRANCH);
  if (!head) return { head: null, list: [] };
  const text = await gh.file(SUGGEST_FILE, head);
  let list = [];
  try { list = (JSON.parse(text || "{}").suggestions || []).filter((s) => s && s.id && s.path && s.blob); } catch { list = []; }
  return { head, list };
}

function suggestionsTree(list, extra) {
  return [...(extra || []), {
    path: SUGGEST_FILE, mode: "100644", type: "blob",
    content: JSON.stringify({ about: "Pending image suggestions for kanaris-beans.com/scuffed_dev/images/. Not served by the site.", suggestions: list }, null, 1) + "\n",
  }];
}

async function handleImagesGet(env) {
  if (!env.GITHUB_TOKEN) throw new HttpError(503, "The perms server still needs its GitHub token.");
  const gh = new GitHub(env);
  const head = await gh.head();
  const [files, manifest, sugg] = await Promise.all([imageFiles(gh, head), readManifest(gh, head), readSuggestions(gh)]);
  return {
    head, canSave: true, files: files.filter((f) => f.path.endsWith(".png")), manifest: manifest.files,
    suggestions: sugg.list, suggestHead: sugg.head,
  };
}

async function handleImagesLog(env) {
  if (!env.GITHUB_TOKEN) throw new HttpError(503, "The perms server still needs its GitHub token.");
  const gh = new GitHub(env);
  const pick = (branch) => (c) => ({ sha: c.sha, date: c.commit.author.date, message: c.commit.message, branch });
  const [main, sugg] = await Promise.all([
    gh.call(gh.fresh(`/commits?sha=${gh.branch}&path=${IMAGES_DIR}&per_page=40`)),
    gh.branchHead(SUGGEST_BRANCH).then((h) => (h ? gh.call(gh.fresh(`/commits?sha=${SUGGEST_BRANCH}&per_page=30`)) : [])),
  ]);
  // an approval shows once: as the main commit that put the picture on the site
  const commits = [...(main || []).map(pick("main")), ...(sugg || []).map(pick("suggestions"))
    .filter((c) => !/^Image suggestion approved/.test(c.message))];
  commits.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  return { commits: commits.slice(0, 60) };
}

async function handleImagesSuggest(request, env, who) {
  if (!env.GITHUB_TOKEN) throw new HttpError(503, "Saving isn't switched on yet: the perms server still needs its GitHub token.");
  const raw = await request.text();
  if (raw.length > IMAGE_MAX_BODY) throw new HttpError(413, "That batch is too big. Send fewer images at once.");
  let body;
  try { body = JSON.parse(raw); } catch { throw new HttpError(400, "Body must be JSON."); }
  const items = body && Array.isArray(body.items) ? body.items : null;
  if (!items || !items.length) throw new HttpError(400, "Nothing to suggest.");
  if (items.length > IMAGE_MAX_OPS) throw new HttpError(400, `At most ${IMAGE_MAX_OPS} suggestions at once.`);
  const note = String((body && body.note) || "").replace(/\r/g, "").trim().slice(0, MAX_NOTE);
  const seen = new Set();
  const clean = items.map((o) => {
    const path = imagePath(o && o.path);
    if (seen.has(path)) throw new HttpError(400, `${path} appears twice in one suggestion.`);
    seen.add(path);
    return { path, sha: o.sha ? String(o.sha) : null, from: String(o.from || "").slice(0, 120), ...checkPng(path, o.data) };
  });

  const gh = new GitHub(env);
  const head = await gh.head();
  const files = await imageFiles(gh, head);
  const current = Object.fromEntries(files.map((f) => [f.path, f.sha]));
  const stale = clean.filter((c) => (current[c.path] || null) !== c.sha).map((c) => c.path);
  if (stale.length) throw new HttpError(409, `${stale.join(", ")} changed after you loaded the page. It has been refreshed; try again.`);

  for (const c of clean) c.blob = (await gh.call("/git/blobs", "POST", { content: c.data, encoding: "base64" })).sha;

  for (let attempt = 0; ; attempt++) {
    const sugg = await readSuggestions(gh);
    if (sugg.list.length + clean.length > MAX_SUGGESTIONS) throw new HttpError(400, `There are already ${sugg.list.length} suggestions waiting. Ask a developer to review some first.`);
    const at = new Date().toISOString();
    const added = clean.map((c, i) => {
      const id = Date.now().toString(36) + i + Math.random().toString(36).slice(2, 7);
      return { id, path: c.path, sha: c.sha, file: `pending/${id}.png`, blob: c.blob, w: c.w, h: c.h, from: c.from || undefined, note: note || undefined, by: who.actor, at };
    });
    const tree = suggestionsTree([...sugg.list, ...added], added.map((s) => ({ path: s.file, mode: "100644", type: "blob", sha: s.blob })));
    const lines = added.map((s) => `? ${s.path}  (${s.sha ? "replace" : "new"}${s.from ? `, from ${s.from}` : ""})`);
    const message = `Image suggestion: ${added.length === 1 ? added[0].path : added.length + " images"}\n\n${lines.join("\n")}${note ? `\n\nNote: ${note}` : ""}\n\nSuggested by ${who.actor} from kanaris-beans.com/scuffed_dev/images/`;
    try {
      const commit = await gh.commitOn(SUGGEST_BRANCH, sugg.head, tree, message);
      return { commit, suggestions: added };
    } catch (err) {
      if (err.github === 422 && attempt < SAVE_RETRIES) { await backoff(attempt); continue; }
      throw err;
    }
  }
}

async function handleImagesReview(request, env, who) {
  if (!env.GITHUB_TOKEN) throw new HttpError(503, "Saving isn't switched on yet: the perms server still needs its GitHub token.");
  let body;
  try { body = await request.json(); } catch { throw new HttpError(400, "Body must be JSON."); }
  const action = String(body && body.action);
  if (!["approve", "reject", "withdraw"].includes(action)) throw new HttpError(400, "Pick approve, reject or withdraw.");
  const reason = String((body && body.reason) || "").replace(/\r/g, "").trim().slice(0, MAX_NOTE);
  const gh = new GitHub(env);
  const sugg = await readSuggestions(gh);
  const s = sugg.list.find((x) => x.id === String(body.id));
  if (!s) throw new HttpError(404, "That suggestion isn't waiting any more: someone already reviewed or withdrew it.");
  if (action === "withdraw" && s.by !== who.actor && who.level < IMAGE_DEV_LEVEL) throw new HttpError(403, "Only the person who suggested it can withdraw it.");
  if (action !== "withdraw" && who.level < IMAGE_DEV_LEVEL) throw new HttpError(403, "Only developers can approve or reject suggestions.");

  let commit = null, live = [];
  if (action === "approve") {
    for (let attempt = 0; ; attempt++) {
      const head = await gh.head();
      const [files, manifest] = await Promise.all([imageFiles(gh, head), readManifest(gh, head)]);
      const now = (files.find((f) => f.path === s.path) || {}).sha || null;
      if (now !== s.sha && !body.force) {
        const e = new HttpError(409, now
          ? `${s.path} has changed since this was suggested. Approve anyway to replace the newer picture.`
          : `${s.path} was ${s.sha ? "deleted" : "added by someone else"} since this was suggested.`);
        e.code = "slot-changed";
        throw e;
      }
      const at = new Date().toISOString();
      manifest.files[s.path] = { w: s.w, h: s.h, from: s.from, by: s.by, approvedBy: who.actor, at, note: s.note, ...keepWords(manifest.files[s.path]) };
      const shas = { ...pngShas(files), [s.path]: s.blob };
      const tree = [{ path: `${IMAGES_DIR}/${s.path}`, mode: "100644", type: "blob", sha: s.blob }, ...indexFiles(manifest, shas)];
      const message = `Scuffed images: approve ${now ? "replacement" : "new image"}\n\n${now ? "~" : "+"} ${s.path}  (${s.from ? `from ${s.from}, ` : ""}suggested by ${s.by})\n\nApproved by ${who.actor}; suggested by ${s.by} from kanaris-beans.com/scuffed_dev/images/`;
      try { commit = await gh.commit(head, tree, message); live = await liveFiles(tree); break; } catch (err) {
        if (err.github === 422 && attempt < SAVE_RETRIES) { await backoff(attempt); continue; }
        throw err;
      }
    }
  }

  // take it off the waiting list (re-read: someone may have suggested something meanwhile)
  for (let attempt = 0; ; attempt++) {
    const now = attempt ? await readSuggestions(gh) : sugg;
    const list = now.list.filter((x) => x.id !== s.id);
    if (list.length === now.list.length) break;
    const word = { approve: "approved", reject: "rejected", withdraw: "withdrawn" }[action];
    const by = { approve: "Approved", reject: "Rejected", withdraw: "Withdrawn" }[action];
    const message = `Image suggestion ${word}: ${s.path}\n\n${action === "approve" ? "=" : "x"} ${s.path}  (suggested by ${s.by})${reason ? `\n\nReason: ${reason}` : ""}\n\n${by} by ${who.actor} from kanaris-beans.com/scuffed_dev/images/`;
    try {
      await gh.commitOn(SUGGEST_BRANCH, now.head, suggestionsTree(list, [{ path: s.file, mode: "100644", type: "blob", sha: null }]), message);
      break;
    } catch (err) {
      if (err.github === 422 && attempt < SAVE_RETRIES) { await backoff(attempt); continue; }
      throw err;
    }
  }
  return { ok: true, action, commit, live, path: s.path, sha: action === "approve" ? s.blob : null };
}

async function handleImagesSave(request, env, who) {
  if (!env.GITHUB_TOKEN) throw new HttpError(503, "Saving isn't switched on yet: the perms server still needs its GitHub token.");
  const raw = await request.text();
  if (raw.length > IMAGE_MAX_BODY) throw new HttpError(413, "That batch is too big. Send fewer images at once.");
  let body;
  try { body = JSON.parse(raw); } catch { throw new HttpError(400, "Body must be JSON."); }
  const ops = body && Array.isArray(body.ops) ? body.ops : null;
  if (!ops || !ops.length) throw new HttpError(400, "Nothing to save.");
  if (ops.length > IMAGE_MAX_OPS) throw new HttpError(400, `At most ${IMAGE_MAX_OPS} changes at once.`);

  // Check every op before touching GitHub.
  const touched = new Set();
  const clean = ops.map((o) => {
    const op = String(o && o.op);
    const path = imagePath(o.path);
    const c = { op, path, sha: o.sha ? String(o.sha) : null };
    if (op === "put") {
      Object.assign(c, checkPng(path, o.data), { from: String(o.from || "").slice(0, 120) });
    } else if (op === "move") {
      c.to = imagePath(o.to);
      if (!c.sha) throw new HttpError(400, `${path}: rename needs the image's sha.`);
      if (touched.has(c.to)) throw new HttpError(400, `${c.to} appears twice in one save.`);
      touched.add(c.to);
    } else if (op === "delete") {
      if (!c.sha) throw new HttpError(400, `${path}: delete needs the image's sha.`);
    } else if (op === "words") {
      Object.assign(c, words(o), { edits: ["caption", "vrchat"], was: o.was ? words(o.was) : null, seen: "sha" in o ? c.sha : undefined });
      if (Array.isArray(o.edits)) c.edits = c.edits.filter((k) => o.edits.includes(k));
      if (!c.edits.length) throw new HttpError(400, `${path}: nothing to rename.`);
    } else {
      throw new HttpError(400, `Unknown change "${op}".`);
    }
    if (touched.has(path)) throw new HttpError(400, `${path} appears twice in one save.`);
    touched.add(path);
    return c;
  });

  const gh = new GitHub(env);
  // Blobs don't depend on the branch, so they're made once even if the commit has to be retried.
  const blobs = {};
  for (const c of clean) {
    if (c.op === "put") blobs[c.path] = (await gh.call("/git/blobs", "POST", { content: c.data, encoding: "base64" })).sha;
  }

  for (let attempt = 0; ; attempt++) {
    const head = await gh.head();
    const [files, manifest] = await Promise.all([imageFiles(gh, head), readManifest(gh, head)]);
    const current = Object.fromEntries(files.map((f) => [f.path, f.sha]));
    const clashes = [];
    for (const c of clean) {
      const now = current[c.path] || null;
      if ((c.op === "delete" || c.op === "move") && manifest.files[c.path] && manifest.files[c.path].wall) {
        throw new HttpError(400, `${c.path} hangs on a wall in the world under this name. Replace the picture or change the name under it instead.`);
      }
      if (c.op === "words" && !now && !c.path.startsWith(`${HOSTING}/`)) clashes.push(`${c.path} (it was deleted)`);
      else if (c.op === "words") { const what = wordsClash(c, manifest.files[c.path], now); if (what) clashes.push(`${c.path} (${what})`); }
      if (c.op === "put" && c.sha !== now) clashes.push(now ? `${c.path} (it already exists or changed)` : `${c.path} (it was deleted)`);
      if ((c.op === "delete" || c.op === "move") && c.sha !== now) clashes.push(c.path);
      if (c.op === "move" && current[c.to]) clashes.push(`${c.to} (already taken)`);
    }
    if (clashes.length) throw new HttpError(409, `Someone else changed ${clashes.join(", ")} after you loaded the page. It has been refreshed; try again.`);

    const at = new Date().toISOString();
    const tree = [];
    const lines = [];
    const changes = [];
    const counts = { put: 0, rep: 0, del: 0, mov: 0, wor: 0 };
    const shas = pngShas(files);
    for (const c of clean) {
      const full = `${IMAGES_DIR}/${c.path}`;
      if (c.op === "put") {
        tree.push({ path: full, mode: "100644", type: "blob", sha: blobs[c.path] });
        manifest.files[c.path] = { w: c.w, h: c.h, from: c.from || undefined, by: who.actor, at, ...keepWords(manifest.files[c.path]) };
        shas[c.path] = blobs[c.path];
        changes.push({ path: c.path, sha: blobs[c.path] });
        if (c.sha) { counts.rep++; lines.push(`~ ${c.path}${c.from ? `  (from ${c.from})` : ""}`); }
        else { counts.put++; lines.push(`+ ${c.path}${c.from ? `  (from ${c.from})` : ""}`); }
      } else if (c.op === "delete") {
        tree.push({ path: full, mode: "100644", type: "blob", sha: null });
        forget(manifest, c.path);
        delete shas[c.path];
        changes.push({ path: c.path, sha: null });
        counts.del++; lines.push(`- ${c.path}`);
      } else if (c.op === "words") {
        const entry = { ...(manifest.files[c.path] || {}) };
        if (c.edits.includes("caption")) { if (c.caption) entry.caption = c.caption; else delete entry.caption; }
        if (c.edits.includes("vrchat")) { if (c.vrchat.length) entry.vrchat = c.vrchat; else delete entry.vrchat; }
        if (Object.keys(entry).length) manifest.files[c.path] = entry; else delete manifest.files[c.path];
        counts.wor++; lines.push(`~ ${c.path}  name: ${entry.caption || "(blank)"}${entry.vrchat ? `, lights up for ${entry.vrchat.join(", ")}` : ""}`);
      } else {
        tree.push({ path: `${IMAGES_DIR}/${c.to}`, mode: "100644", type: "blob", sha: c.sha });
        tree.push({ path: full, mode: "100644", type: "blob", sha: null });
        manifest.files[c.to] = Object.assign({}, manifest.files[c.path] || {}, { by: who.actor, at, n: nextLink(manifest.files[c.to]) });
        forget(manifest, c.path);
        delete shas[c.path];
        shas[c.to] = c.sha;
        changes.push({ path: c.path, sha: null }, { path: c.to, sha: c.sha });
        counts.mov++; lines.push(`> ${c.path} -> ${c.to}`);
      }
    }
    tree.push(...indexFiles(manifest, shas));

    const did = [];
    if (counts.put) did.push(`add ${counts.put}`);
    if (counts.rep) did.push(`replace ${counts.rep}`);
    if (counts.mov) did.push(`rename ${counts.mov}`);
    if (counts.del) did.push(`delete ${counts.del}`);
    if (counts.wor) did.push(`name ${counts.wor}`);
    const message = `Scuffed images: ${did.join(", ")}\n\n${lines.join("\n")}\n\nSaved by ${who.actor} from kanaris-beans.com/scuffed_dev/images/`;
    try {
      const commit = await gh.commit(head, tree, message);
      return { commit, changes, live: await liveFiles(tree) };
    } catch (err) {
      if (err.github === 422 && attempt < SAVE_RETRIES) { await backoff(attempt); continue; }
      throw err;
    }
  }
}

// ---------- deploys: is a commit live on kanaris-beans.com yet? ----------
//
// GET  /deploy?sha=<commit>  -> { run: { status, conclusion, url, created } | null, latest: { sha, status,
//                               conclusion, created } | null }   the "pages build and deployment" run for that
//                               commit, and the newest one (GitHub skips a build when a newer commit came first)
// POST /redeploy  <- { sha }  -> { commit }   an empty commit on main, so GitHub Pages builds the site again

const PAGES_RUN = "pages build and deployment";

async function githubDeployData(gh, path, etag) {
  const url = gh.fresh(gh.base + path);
  const signal = AbortSignal.timeout(5000);
  const publicHeaders = { Accept: gh.headers.Accept, "User-Agent": "scuffed-perms", "Cache-Control": "no-cache" };
  const headers = { ...gh.headers, "Cache-Control": "no-cache" };
  if (etag) headers["If-None-Match"] = etag;
  let res = await fetch(url, { headers, signal });
  if (gh.headers.Authorization && (res.status === 403 || res.status === 404) &&
      res.headers.get("X-RateLimit-Remaining") !== "0" && !res.headers.has("Retry-After")) {
    res = await fetch(url, { headers: publicHeaders, signal });
  }
  return res;
}

async function actionsData(gh, path) {
  const res = await githubDeployData(gh, path);
  if (!res.ok) throw new HttpError(502, `Couldn't read the GitHub Pages builds (${res.status}).`);
  return res.json();
}

function pagesRuns(data) {
  return (data.workflow_runs || []).filter((r) => r.name === PAGES_RUN)
    .map((r) => ({ id: r.id, sha: r.head_sha, status: r.status, conclusion: r.conclusion, url: r.html_url, created: r.created_at, message: (r.head_commit && r.head_commit.message) || "" }));
}

async function actionsRuns(gh, query) {
  return pagesRuns(await actionsData(gh, `/actions/runs?${query}`));
}

// What main holds now for some paths: { path: sha | null }. One directory listing per folder, so a watch on an
// image + the manifest costs two requests. Lets the watcher tell "replaced by a newer commit" from "not live yet".
async function currentShas(gh, paths) {
  const head = await gh.head();
  const dirs = {};
  paths.forEach((p) => { const d = p.split("/").slice(0, -1).join("/"); (dirs[d] = dirs[d] || []).push(p); });
  const out = {};
  await Promise.all(Object.keys(dirs).slice(0, 10).map(async (d) => {
    let list = [];
    try { list = await gh.call(`/contents/${d.split("/").map(encodeURIComponent).join("/")}?ref=${head}`); } catch (e) { if (e.github !== 404) throw e; }
    const byName = Object.fromEntries((Array.isArray(list) ? list : []).map((it) => [it.path, it.sha]));
    dirs[d].forEach((p) => { out[p] = byName[p] || null; });
  }));
  return { head, shas: out };
}

function recentPagesRuns(gh) {
  return actionsRuns(gh, `branch=${encodeURIComponent(gh.branch)}&event=dynamic&per_page=20`);
}

function pagesJobs({ jobs = [] }) {
  return jobs.filter((job) => job.name === "build" || job.name === "deploy").map((job) => ({
    name: job.name,
    status: job.status,
    conclusion: job.conclusion,
    step: (job.steps || []).find((step) => step.status === "in_progress")?.name || null,
  }));
}

async function handleDeployStatus(request, env, ctx) {
  const cache = globalThis.caches?.default;
  const key = new Request(new URL("/__scuffed-pages-status-v2", request.url));
  const saved = await cache?.match(key).then((res) => res?.json()).catch(() => null);
  if (saved?.expires > Date.now()) {
    if (saved.error) throw new HttpError(502, saved.error);
    return saved.result;
  }

  const gh = new GitHub(env);
  const sources = {};
  function store(snapshot) {
    if (!cache) return;
    const response = Response.json(snapshot, { headers: { "Cache-Control": "public, max-age=3600" } });
    ctx.waitUntil(cache.put(key, response).catch(() => {}));
  }
  async function read(path, select) {
    const previous = saved?.sources[path];
    const res = await githubDeployData(gh, path, previous?.etag);
    if (res.status === 304 && previous) {
      sources[path] = previous;
    } else if (res.ok) {
      sources[path] = { etag: res.headers.get("ETag"), data: select(await res.json()) };
    } else {
      const err = new HttpError(502, `Couldn't read the GitHub Pages builds (${res.status}).`);
      if (res.status === 403 || res.status === 429) {
        const reset = res.headers.get("X-RateLimit-Remaining") === "0" ? Number(res.headers.get("X-RateLimit-Reset")) * 1000 : 0;
        err.retryAt = Math.max(Date.now() + (Number(res.headers.get("Retry-After")) || 60) * 1000, reset);
      }
      throw err;
    }
    return sources[path].data;
  }

  try {
    const [runs, head, live] = await Promise.all([
      read(`/actions/runs?branch=${encodeURIComponent(gh.branch)}&event=dynamic&per_page=50`, pagesRuns),
      read(`/git/ref/heads/${gh.branch}`, (data) => data.object.sha),
      livePagesRevision(),
    ]);
    const active = runs.filter((run) => run.status !== "completed");
    const jobs = new Map();
    // A job listing can lag the run. Limit concurrent requests and keep the workflow-level status if it does.
    for (let i = 0; i < active.length; i += 4) {
      await Promise.all(active.slice(i, i + 4).map(async (run) => {
        const path = `/actions/runs/${run.id}/jobs?filter=latest&per_page=20`;
        try {
          jobs.set(run.id, await read(path, pagesJobs));
        } catch (err) {
          if (err.retryAt) throw err;
        }
      }));
    }
    const result = { runs: runs.map((run) => jobs.has(run.id) ? { ...run, jobs: jobs.get(run.id) } : run), head, live };
    store({ result, sources, expires: Date.now() + 3000 });
    return result;
  } catch (err) {
    store({ error: err.message, sources: { ...saved?.sources, ...sources }, expires: err.retryAt || Date.now() + 3000 });
    throw err;
  }
}

async function handleDeploy(request, env) {
  const q = new URL(request.url).searchParams;
  const sha = String(q.get("sha") || "");
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new HttpError(400, "Give the full commit sha.");
  const paths = String(q.get("paths") || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 40);
  const gh = new GitHub(env);
  const [mine, recent, cur, live] = await Promise.all([
    actionsRuns(gh, `head_sha=${sha}&per_page=5`),
    recentPagesRuns(gh),
    paths.length && env.GITHUB_TOKEN ? currentShas(gh, paths) : Promise.resolve(null),
    livePagesRevision(),
  ]);
  return { run: mine[0] || null, latest: recent[0] || null, head: cur && cur.head, current: cur ? cur.shas : null, live };
}

async function handleRedeploy(request, env, who) {
  if (!env.GITHUB_TOKEN) throw new HttpError(503, "The perms server still needs its GitHub token.");
  let body = {};
  try { body = await request.json(); } catch { /* sha is optional */ }
  const was = /^[0-9a-f]{40}$/.test(String(body.sha || "")) ? String(body.sha) : "";
  const gh = new GitHub(env);
  for (let attempt = 0; ; attempt++) {
    const head = await gh.head();
    const parent = await gh.call(`/git/commits/${head}`);
    // same files as now, new commit: GitHub Pages sees a push and builds again
    const commit = await gh.call("/git/commits", "POST", {
      message: `Redeploy kanaris-beans.com${was ? ` (for ${was.slice(0, 7)})` : ""}\n\nRequested by ${who.actor} from scuffed_dev`,
      tree: parent.tree.sha, parents: [head],
    });
    try {
      await gh.call(`/git/refs/heads/${gh.branch}`, "PATCH", { sha: commit.sha, force: false });
      return { commit: commit.sha };
    } catch (err) {
      if (err.github === 422 && attempt < SAVE_RETRIES) { await backoff(attempt); continue; }
      throw err;
    }
  }
}

// The announcement notification: the title says whose board it is. The file is the board text plus
// "[notifier] @<time> text" lines (lobby pop-ups). The app keeps each pop-up's @time when you save again and stamps
// new ones with the save time, so a pop-up line that wasn't in the file before (`before`) was just sent: when there
// is one, the notification shows exactly that message. With no new pop-up (only the board text changed) it shows
// the board text. The app's history keeps the same body, in full if the push service had to trim it.
function announceNotice(world, text, before) {
  const name = WORLDS[world] || world;
  const NOTE = /^\s*\[notifier\]\s*(?:@\S+\s+)?(.*)$/i;
  const lines = (t) => String(t || "").replace(/\r/g, "").split("\n");
  const old = new Set(lines(before).filter((l) => NOTE.test(l)).map((l) => l.trim()));
  const board = [], fresh = [];
  lines(text).forEach((line) => {
    const m = NOTE.exec(line);
    if (!m) board.push(line);
    else if (m[1].trim() && !old.has(line.trim())) fresh.push(m[1].trim());
  });
  const body = fresh.length ? fresh.join("\n") : board.join("\n").trim();
  return { kind: "announce", title: `📣 ${name} announcement`, body: body || "(the announcements were cleared)",
    url: `/scuffed_dev/app/#announce/${world}`, tag: `announce-${world}` };
}

export default {
  async scheduled(event, env, ctx) {
    // once a minute: new world builds, new dev board activity, finished GitHub Pages builds -> notifications
    ctx.waitUntil(runSchedule(env, () => recentPagesRuns(new GitHub(env))).then((r) => {
      if (r && (r.boardError || r.deployError || r.worldError)) console.error("push schedule:", JSON.stringify(r));
    }));
  },

  async fetch(request, env, ctx) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const { pathname } = new URL(request.url);

    try {
      if (request.method === "GET" && pathname === "/health") return json({ ok: true }, 200, cors);
      // player accounts: usernames, passwords, recovery email (accounts.js)
      const account = accountRoute(request);
      if (account) return json(await account(request, env), 200, cors);

      // push notifications for the scuffed_dev app (push.js)
      if (request.method === "GET" && pathname === "/push/key") {
        return json({ key: env.VAPID_PUBLIC || null, ready: pushReady(env) }, 200, cors);
      }
      if (request.method === "POST" && pathname === "/push/test") {
        const who = await staffOf(request, env, MODERATOR_LEVEL);
        let body = {};
        try { body = await request.json(); } catch { /* checked below */ }
        if (!/^https:\/\//.test(String(body.endpoint || ""))) throw new HttpError(400, "Turn notifications on in the app first.");
        if (!pushReady(env)) throw new HttpError(503, "Notifications aren't switched on yet on the server.");
        const r = await notify(env, { kind: "test", title: "🔔 scuffed_dev", body: `Notifications work, ${who.actor}. This is what they'll look like.`, url: "/scuffed_dev/app/#settings", tag: "test" }, String(body.endpoint));
        return json(r, 200, cors);
      }

      // Read-only status from this site's public Pages builds. File checks and retries still require staff.
      if (request.method === "GET" && pathname === "/deploy/status") {
        return json(await handleDeployStatus(request, env, ctx), 200, cors);
      }
      if (request.method === "GET" && pathname === "/deploy") {
        await staffOf(request, env, MODERATOR_LEVEL);
        return json(await handleDeploy(request, env), 200, cors);
      }
      if (request.method === "POST" && pathname === "/redeploy") {
        const who = await staffOf(request, env, MODERATOR_LEVEL);
        return json(await handleRedeploy(request, env, who), 200, cors);
      }

      // world version numbers from the Unity editor (worldversion.js)
      if (pathname === "/world-version/key" && (request.method === "GET" || request.method === "POST")) {
        const who = await staffOf(request, env, 4);
        return json(await (request.method === "GET" ? keyStatus : keyChange)(request, env, who.level), 200, cors);
      }
      if (pathname === "/world-version" && (request.method === "GET" || request.method === "POST")) {
        if (!env.GITHUB_TOKEN) throw new HttpError(503, "The perms server still needs its GitHub token.");
        return json(await (request.method === "GET" ? versionGet : versionSet)(request, env, new GitHub(env)), 200, cors);
      }

      if (request.method === "GET" && pathname === "/lists") {
        const who = await staffOf(request, env);
        return json({ ...(await handleLists(env)), you: who }, 200, cors);
      }
      if (request.method === "POST" && pathname === "/save") {
        const who = await staffOf(request, env);
        return json(await handleSave(request, env, who), 200, cors);
      }
      if (request.method === "GET" && pathname === "/announcements") {
        await staffOf(request, env, MODERATOR_LEVEL);
        return json(await handleAnnouncementGet(request, env), 200, cors);
      }
      if (request.method === "POST" && pathname === "/announcements") {
        const who = await staffOf(request, env, MODERATOR_LEVEL);
        const { before, ...res } = await handleAnnouncementSave(request, env, who);
        if (res.commit && pushReady(env)) ctx.waitUntil(notify(env, announceNotice(res.world, res.text, before)).catch((e) => console.error("announce push:", e)));
        return json(res, 200, cors);
      }
      // App-only announcement (the app's Announcements > App only): a notification and an Inbox entry for everyone
      // on the scuffed_dev app who gets announcements (moderator and up, per-phone prefs as usual). Nothing in the
      // worlds changes and nothing is committed. Its url opens the Inbox, which is how the app tells these apart
      // from world announcements (those open #announce/<world>).
      if (request.method === "POST" && pathname === "/announcements/app") {
        const who = await staffOf(request, env, MODERATOR_LEVEL);
        let body;
        try { body = await request.json(); } catch { throw new HttpError(400, "Body must be JSON."); }
        const text = String((body && body.text) || "").replace(/\r/g, "").trim();
        const title = String((body && body.title) || "").replace(/[\r\n]+/g, " ").trim().slice(0, 120);
        if (!text) throw new HttpError(400, "Write the announcement first.");
        if (text.length > MAX_ANNOUNCEMENT) throw new HttpError(400, `Announcements can be at most ${MAX_ANNOUNCEMENT} characters.`);
        if (!pushReady(env)) throw new HttpError(503, "Notifications aren't switched on yet on the server.");
        const r = await notify(env, { kind: "announce", title: `📣 ${title || "scuffed_dev announcement"}`, body: `${text}\n\n— ${who.actor}`,
          url: "/scuffed_dev/app/#history", tag: `app-announce-${Date.now()}`, meta: { app: true, by: who.actor } });
        return json(r, 200, cors);
      }
      if (request.method === "GET" && pathname === "/images") {
        const who = await staffOf(request, env, IMAGE_LEVEL);
        return json({ ...(await handleImagesGet(env)), you: who }, 200, cors);
      }
      if (request.method === "GET" && pathname === "/images/log") {
        await staffOf(request, env, IMAGE_LEVEL);
        return json(await handleImagesLog(env), 200, cors);
      }
      if (request.method === "POST" && pathname === "/images") {
        const who = await staffOf(request, env, IMAGE_DEV_LEVEL);
        return json(await handleImagesSave(request, env, who), 200, cors);
      }
      if (request.method === "POST" && pathname === "/images/suggest") {
        const who = await staffOf(request, env, IMAGE_SUGGEST_LEVEL);
        const res = await handleImagesSuggest(request, env, who);
        if (pushReady(env) && res.suggestions && res.suggestions.length) {
          const paths = res.suggestions.map((s) => s.path);
          const note = res.suggestions[0].note;
          ctx.waitUntil(notify(env, {
            kind: "suggest", title: "💡 New image suggestion" + (paths.length > 1 ? `s (${paths.length})` : ""),
            body: `${who.actor} suggested ${paths.join(", ")}${note ? `\n\n“${note}”` : ""}`,
            url: "/scuffed_dev/app/#images/suggestions", tag: "suggest-images",
          }).catch((e) => console.error("suggest push:", e)));
        }
        return json(res, 200, cors);
      }
      if (request.method === "POST" && pathname === "/images/review") {
        const who = await staffOf(request, env, IMAGE_SUGGEST_LEVEL);
        return json(await handleImagesReview(request, env, who), 200, cors);
      }
      return json({ error: "Not found" }, 404, cors);
    } catch (err) {
      const status = err instanceof HttpError || err instanceof AccountError || err instanceof VersionError ? err.status : 500;
      if (status >= 500) console.error(`${request.method} ${pathname}:`, err);
      return json({ error: err.message || "Something went wrong", code: err.code || undefined }, status, cors);
    }
  },
};
