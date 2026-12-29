// scuffed-perms Worker: usernames, passwords and email recovery for player accounts (the whole site and the
// scuffed_dev app). Tables and lookups: supabase/migrations/2026-12-29-account-logins.sql.
//
// Every account starts as an anonymous Supabase user kept by one browser. Setting a username and password here
// turns that same user into a permanent one through the Supabase Auth admin API, so its id (profile, friends,
// XP, staff level, linked devices) never changes. Supabase signs in by email, so the account's sign-in address is
// an internal one, u-<id>@players.kanaris-beans.com, never mailed; the page looks it up by username
// (public.login_address) and signs in with it. The real recovery email is stored separately (account_logins),
// confirmed by a link, and used only for "Forgot password" mail sent through Resend (templates in the Resend
// dashboard: account-password-reset, account-verify-email).
//
// A device linked to an account with a QR code is a separate anonymous user acting for its owner
// (public.tetris_me), so everything here works on the owner's account, whichever device asks.
//
//   POST /account/register  <- { username, password, email? }   (signed in)   set up a login for this account
//   POST /account/password  <- { current, password }            (signed in)   change the password
//   POST /account/email     <- { email }                        (signed in)   set / change / remove ("") the recovery email
//   POST /account/verify    <- { token }                                      confirm a recovery email (link in the email)
//   POST /account/forgot    <- { name }                                       username or email: mail a reset link
//   POST /account/reset     <- { token, password }                            set a new password from a reset link
//
// Settings: RESEND_API_KEY (secret, a sending-only key for kanaris-beans.com) and, as plain text in
// cloudflare.config.ts, MAIL_FROM and SITE_URL. Without the key everything works except sending mail.

import { Resend } from "resend";
import { sbKeyHeaders, sb } from "./push.js";

const NAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const PASSWORD_MIN = 8, PASSWORD_MAX = 72;          // bcrypt reads at most 72 bytes
const RESET_MINUTES = 30, VERIFY_HOURS = 24, RESETS_PER_HOUR = 3, VERIFIES_PER_HOUR = 5;
const TEMPLATE_RESET = "account-password-reset", TEMPLATE_VERIFY = "account-verify-email";

export class AccountError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function loginAddress(id) { return `u-${String(id).toLowerCase()}@players.kanaris-beans.com`; }
export function mailReady(env) { return !!env.RESEND_API_KEY; }

/* ---------- who's asking ---------- */

// The signed-in device's account: { device, owner } (owner = the account a QR-linked device acts for).
async function caller(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const jwt = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!jwt) throw new AccountError(401, "Sign in first.");
  const headers = { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" };
  const u = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, { headers });
  if (u.status === 401 || u.status === 403) throw new AccountError(401, "Your sign-in has expired. Reload the page.");
  if (!u.ok) throw new AccountError(502, `Couldn't check your sign-in (${u.status}).`);
  const user = await u.json();
  const me = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/tetris_me`, { method: "POST", headers, body: "{}" });
  const owner = me.ok ? await me.json() : null;
  return { device: user.id, owner: typeof owner === "string" ? owner : user.id };
}

/* ---------- Supabase Auth admin ---------- */

async function adminUpdate(env, id, patch) {
  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users/${id}`, {
    method: "PUT",
    headers: { ...sbKeyHeaders(env.SUPABASE_SERVICE_KEY), "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 200);
    try { const d = JSON.parse(text); msg = d.msg || d.message || d.error_description || msg; } catch { /* raw text */ }
    if (/weak|password/i.test(msg) && res.status === 422) throw new AccountError(400, `That password isn't accepted: ${msg}`);
    throw new AccountError(502, `Couldn't update the account (${res.status}): ${msg}`);
  }
  return JSON.parse(text);
}

// Is this the account's password? (A normal sign-in attempt with the internal address.)
async function passwordOk(env, id, password) {
  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: env.SUPABASE_ANON_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ email: loginAddress(id), password }),
  });
  if (res.status === 429) throw new AccountError(429, "Too many tries. Wait a minute and try again.");
  return res.ok;
}

/* ---------- checks ---------- */

function cleanName(v) {
  const n = String(v || "").trim();
  if (!NAME_RE.test(n)) throw new AccountError(400, "Usernames are 3 to 20 letters, numbers or _.");
  return n;
}
function cleanPassword(v) {
  const p = String(v || "");
  if (p.length < PASSWORD_MIN) throw new AccountError(400, `Passwords need at least ${PASSWORD_MIN} characters.`);
  if (new TextEncoder().encode(p).length > PASSWORD_MAX) throw new AccountError(400, `Passwords can be at most ${PASSWORD_MAX} characters.`);
  return p;
}
function cleanEmail(v) {
  const e = String(v || "").trim().toLowerCase();
  if (!e) return null;
  if (e.length > 254 || !EMAIL_RE.test(e)) throw new AccountError(400, "That email address doesn't look right.");
  if (/@players\.kanaris-beans\.com$/.test(e)) throw new AccountError(400, "Use your own email address.");
  return e;
}
async function body(request) {
  try { return (await request.json()) || {}; } catch { throw new AccountError(400, "Body must be JSON."); }
}
async function loginOf(env, id) {
  const rows = await sb(env, `account_logins?user_id=eq.${id}&select=*`);
  return rows && rows[0] ? rows[0] : null;
}

/* ---------- one-time links ---------- */

function randomToken() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function hashToken(token) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(token)));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function recentTokens(env, id, kind) {
  const since = new Date(Date.now() - 3600e3).toISOString();
  const rows = await sb(env, `account_tokens?user_id=eq.${id}&kind=eq.${kind}&created_at=gte.${since}&select=id`);
  return (rows || []).length;
}
async function newToken(env, id, kind, email, minutes) {
  const token = randomToken();
  await sb(env, "account_tokens", { method: "POST", body: JSON.stringify({ user_id: id, kind, token_hash: await hashToken(token), email, expires_at: new Date(Date.now() + minutes * 60e3).toISOString() }) });
  return token;
}
// A token that's still good: { id, user_id, email } (or an error).
async function useToken(env, token, kind) {
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(String(token || ""))) throw new AccountError(400, "That link isn't valid. Ask for a new one.");
  const rows = await sb(env, `account_tokens?token_hash=eq.${await hashToken(token)}&kind=eq.${kind}&select=*`);
  const t = rows && rows[0];
  if (!t) throw new AccountError(400, "That link isn't valid. Ask for a new one.");
  if (t.used_at) throw new AccountError(400, "That link has already been used. Ask for a new one if you need it.");
  if (new Date(t.expires_at).getTime() < Date.now()) throw new AccountError(400, "That link has expired. Ask for a new one.");
  return t;
}
async function spendToken(env, t) {
  await sb(env, `account_tokens?id=eq.${t.id}`, { method: "PATCH", body: JSON.stringify({ used_at: new Date().toISOString() }) });
}

/* ---------- mail (Resend, by template) ---------- */

async function sendTemplate(env, to, template, variables, idempotencyKey) {
  if (!mailReady(env)) throw new AccountError(503, "Email isn't set up on the server yet, so recovery emails can't be sent.");
  const resend = new Resend(env.RESEND_API_KEY);
  // Network errors, 5xx and 429 are retried with the same idempotency key (so a retry never sends twice);
  // other 4xx errors are not.
  for (let attempt = 0; attempt < 3; attempt++) {
    let result;
    try {
      result = await resend.emails.send({ from: env.MAIL_FROM || "balcade <noreply@kanaris-beans.com>", to, template: { id: template, variables } }, { idempotencyKey });
    } catch (e) {
      if (attempt < 2) { await new Promise((r) => setTimeout(r, 400 * 2 ** attempt)); continue; }
      throw new AccountError(502, "Couldn't send the email. Try again in a minute.");
    }
    if (!result.error) { console.log(`mail ${template}: ${result.data && result.data.id}`); return result.data; }
    const code = Number(result.error.statusCode) || 0;
    console.error(`mail ${template} failed:`, code, result.error.name, result.error.message);
    if ((code === 429 || code >= 500 || code === 0) && attempt < 2) { await new Promise((r) => setTimeout(r, 600 * 2 ** attempt)); continue; }
    throw new AccountError(502, "Couldn't send the email. Try again in a minute.");
  }
}

function siteUrl(env) { return String(env.SITE_URL || "https://kanaris-beans.com").replace(/\/+$/, ""); }

async function sendVerify(env, id, username, email) {
  if ((await recentTokens(env, id, "verify")) >= VERIFIES_PER_HOUR) throw new AccountError(429, "That's a lot of confirmation emails. Try again in an hour.");
  const token = await newToken(env, id, "verify", email, VERIFY_HOURS * 60);
  await sendTemplate(env, email, TEMPLATE_VERIFY, { USERNAME: username, VERIFY_URL: `${siteUrl(env)}/account/#verify=${token}` }, `account-verify/${await hashToken(token)}`);
}

/* ---------- handlers ---------- */

async function register(request, env) {
  const who = await caller(request, env);
  const b = await body(request);
  const username = cleanName(b.username), password = cleanPassword(b.password), email = cleanEmail(b.email);
  if (await loginOf(env, who.owner)) throw new AccountError(409, "This account already has a username. Sign in with it, or change the password in your account settings.");
  // claim the username first (the unique index settles races), then set the password
  try {
    await sb(env, "account_logins", { method: "POST", body: JSON.stringify({ user_id: who.owner, username, email }) });
  } catch (e) {
    if (/409|23505|duplicate/i.test(e.message)) throw new AccountError(409, "That username is taken. Try another.");
    throw e;
  }
  try {
    await adminUpdate(env, who.owner, { email: loginAddress(who.owner), email_confirm: true, password });
  } catch (e) {
    await sb(env, `account_logins?user_id=eq.${who.owner}`, { method: "DELETE" }).catch(() => {});
    throw e;
  }
  let emailNote = null;
  if (email) {
    try { await sendVerify(env, who.owner, username, email); emailNote = "sent"; }
    catch (e) { emailNote = e.message; }
  }
  return { ok: true, username, email: !!email, emailNote };
}

async function changePassword(request, env) {
  const who = await caller(request, env);
  const b = await body(request);
  const login = await loginOf(env, who.owner);
  if (!login) throw new AccountError(400, "Set up a username and password first.");
  const password = cleanPassword(b.password);
  if (!(await passwordOk(env, who.owner, String(b.current || "")))) throw new AccountError(400, "Your current password isn't right.");
  await adminUpdate(env, who.owner, { password });
  await sb(env, `account_logins?user_id=eq.${who.owner}`, { method: "PATCH", body: JSON.stringify({ updated_at: new Date().toISOString() }) });
  return { ok: true };
}

async function setEmail(request, env) {
  const who = await caller(request, env);
  const b = await body(request);
  const login = await loginOf(env, who.owner);
  if (!login) throw new AccountError(400, "Set up a username and password first.");
  const email = cleanEmail(b.email);
  await sb(env, `account_logins?user_id=eq.${who.owner}`, { method: "PATCH", body: JSON.stringify({ email, email_verified: false, updated_at: new Date().toISOString() }) });
  if (!email) return { ok: true, email: null };
  await sendVerify(env, who.owner, login.username, email);
  return { ok: true, email: true, emailNote: "sent" };
}

async function verify(request, env) {
  const b = await body(request);
  const t = await useToken(env, b.token, "verify");
  const login = await loginOf(env, t.user_id);
  if (!login || login.email !== t.email) throw new AccountError(400, "That email was changed after this link was sent. Use the newest link.");
  await sb(env, `account_logins?user_id=eq.${t.user_id}`, { method: "PATCH", body: JSON.stringify({ email_verified: true, updated_at: new Date().toISOString() }) });
  await spendToken(env, t);
  return { ok: true, username: login.username };
}

// Always answers the same way whether or not the account exists, so it can't be used to find out who has
// an account or what their email is.
async function forgot(request, env) {
  const b = await body(request);
  const name = String(b.name || "").trim();
  if (!name) throw new AccountError(400, "Enter your username or email.");
  if (!mailReady(env)) throw new AccountError(503, "Email isn't set up on the server yet, so reset emails can't be sent.");
  const q = name.includes("@")
    ? `account_logins?email=eq.${encodeURIComponent(name.toLowerCase())}&email_verified=is.true&select=*`
    : `account_logins?username_key=eq.${encodeURIComponent(name.toLowerCase())}&select=*`;
  const rows = await sb(env, q);
  const login = rows && rows[0];
  if (login && login.email && login.email_verified && (await recentTokens(env, login.user_id, "reset")) < RESETS_PER_HOUR) {
    const token = await newToken(env, login.user_id, "reset", login.email, RESET_MINUTES);
    await sendTemplate(env, login.email, TEMPLATE_RESET, { USERNAME: login.username, RESET_URL: `${siteUrl(env)}/account/#reset=${token}` }, `account-reset/${await hashToken(token)}`);
  }
  return { ok: true };
}

async function reset(request, env) {
  const b = await body(request);
  const password = cleanPassword(b.password);
  const t = await useToken(env, b.token, "reset");
  const login = await loginOf(env, t.user_id);
  if (!login) throw new AccountError(400, "That account no longer has a login.");
  await adminUpdate(env, t.user_id, { password });
  await spendToken(env, t);
  // any other unused reset links for this account stop working too
  await sb(env, `account_tokens?user_id=eq.${t.user_id}&kind=eq.reset&used_at=is.null`, { method: "PATCH", body: JSON.stringify({ used_at: new Date().toISOString() }) }).catch(() => {});
  return { ok: true, username: login.username };
}

const ROUTES = { "/account/register": register, "/account/password": changePassword, "/account/email": setEmail,
  "/account/verify": verify, "/account/forgot": forgot, "/account/reset": reset };

// null when the path isn't an account route
export function accountRoute(request) {
  const { pathname } = new URL(request.url);
  return request.method === "POST" && ROUTES[pathname] ? ROUTES[pathname] : null;
}
