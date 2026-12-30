// Google OAuth ID tokens are verified against Google's rotating public keys.
// No ID token, account identity or price supplied by the browser is trusted.
const encoder = new TextEncoder();
export const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', encoder.encode(s)));
export const hex = (bytes) => [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, '0')).join('');
export const randomHex = (n = 32) => hex(crypto.getRandomValues(new Uint8Array(n)));
export const now = () => Math.floor(Date.now() / 1000);
const SESSION = '__Host-slk-session';
const CHALLENGE = '__Host-slk-google-nonce';
const SESSION_TTL = 86400;
const NONCE_TTL = 600;
let jwkCache = { keys: [], expires: 0 };

function decode64(s) {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw Error('Invalid JWT encoding');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '='));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

async function googleKey(kid, fetcher) {
  // Refresh on cache expiry or key rotation; HTTPS endpoint is fixed.
  if (now() >= jwkCache.expires || !jwkCache.keys.some(k => k.kid === kid)) {
    const res = await fetcher('https://www.googleapis.com/oauth2/v3/certs', {redirect:'error', signal:AbortSignal.timeout(8000)});
    if (!res.ok) throw Error('Google verification unavailable');
    const data = await res.json();
    if (!Array.isArray(data.keys)) throw Error('Invalid Google keys');
    const maxAge = Number(/max-age=(\d+)/i.exec(res.headers.get('cache-control') || '')?.[1] || 300);
    jwkCache = {keys: data.keys, expires: now() + Math.min(maxAge, 3600)};
  }
  const key = jwkCache.keys.find(k => k.kid === kid && k.kty === 'RSA' && (!k.alg || k.alg === 'RS256') && (!k.use || k.use === 'sig'));
  if (!key) throw Error('Unknown Google key');
  return crypto.subtle.importKey('jwk', key, {name:'RSASSA-PKCS1-v1_5', hash:'SHA-256'}, false, ['verify']);
}

export async function verifyGoogleToken(token, clientId, nonce, fetcher = fetch) {
  if (typeof token !== 'string' || token.length > 12000 || !clientId || !nonce) throw Error('Invalid credential');
  const parts = token.split('.');
  if (parts.length !== 3) throw Error('Invalid credential');
  const [head, payload, signature] = parts;
  const parse = s => JSON.parse(new TextDecoder().decode(decode64(s)));
  const h = parse(head);
  if (h.alg !== 'RS256' || typeof h.kid !== 'string' || h.kid.length > 256) throw Error('Unsupported credential');
  const key = await googleKey(h.kid, fetcher);
  if (!await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decode64(signature), encoder.encode(head + '.' + payload))) throw Error('Invalid credential signature');
  const c = parse(payload);
  const t = now();
  if (!['accounts.google.com','https://accounts.google.com'].includes(c.iss) ||
      c.aud !== clientId || (c.azp && c.azp !== clientId) ||
      !Number.isInteger(c.exp) || c.exp <= t ||
      !Number.isInteger(c.iat) || c.iat > t + 60 ||
      (c.nbf !== undefined && (!Number.isInteger(c.nbf) || c.nbf > t + 60)) ||
      typeof c.sub !== 'string' || !/^[\w-]{1,255}$/.test(c.sub) ||
      c.email_verified !== true || typeof c.email !== 'string' || c.email.length > 255 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email) || c.nonce !== nonce) {
    throw Error('Invalid or expired Google credential');
  }
  let picture = '';
  try { const u = new URL(c.picture); if (u.protocol === 'https:' && !u.username && !u.password && u.hostname.endsWith('.googleusercontent.com')) picture = u.href; } catch {}
  return {sub:c.sub, email:c.email.toLowerCase(), name:String(c.name || c.email).slice(0,255), picture};
}

export function readCookie(req, name) {
  const item = (req.headers.get('cookie') || '').split(';').map(x => x.trim()).find(x => x.startsWith(name + '='));
  return item ? item.slice(name.length + 1) : '';
}
function cookie(name, value, ttl) {
  return name+'='+value+'; Path=/; Max-Age='+ttl+'; HttpOnly; Secure; SameSite=Lax';
}

export async function createChallenge(env) {
  const nonce = randomHex();
  await env.DB.prepare('INSERT INTO auth_challenges(nonce_hash,expires_at) VALUES(?,?)').bind(await sha256(nonce),now()+NONCE_TTL).run();
  return {nonce, cookie:cookie(CHALLENGE,nonce,NONCE_TTL)};
}
export async function getSession(req, env) {
  const session = readCookie(req,SESSION);
  if (!/^[a-f0-9]{64}$/.test(session)) return null;
  return env.DB.prepare('SELECT google_sub AS sub,email,name,picture FROM sessions WHERE session_hash=? AND expires_at>?').bind(await sha256(session),now()).first();
}
export async function googleLogin(req, env, credential, fetcher = fetch) {
  const nonce = readCookie(req,CHALLENGE);
  if (!/^[a-f0-9]{64}$/.test(nonce)) throw Error('Please reopen Google Sign-In');
  const nonceHash = await sha256(nonce);
  const existing = await env.DB.prepare('SELECT expires_at FROM auth_challenges WHERE nonce_hash=?').bind(nonceHash).first();
  if (!existing || existing.expires_at <= now()) throw Error('Sign-in challenge expired');
  const user = await verifyGoogleToken(credential,env.GOOGLE_CLIENT_ID,nonce,fetcher);
  const consumed = await env.DB.prepare('DELETE FROM auth_challenges WHERE nonce_hash=? AND expires_at>?').bind(nonceHash,now()).run();
  if (consumed.meta.changes !== 1) throw Error('Sign-in challenge already used');
  const previous = readCookie(req,SESSION);
  if (/^[a-f0-9]{64}$/.test(previous)) await env.DB.prepare('DELETE FROM sessions WHERE session_hash=?').bind(await sha256(previous)).run();
  const session = randomHex();
  await env.DB.prepare('INSERT INTO sessions(session_hash,google_sub,email,name,picture,expires_at) VALUES(?,?,?,?,?,?)')
    .bind(await sha256(session),user.sub,user.email,user.name,user.picture,now()+SESSION_TTL).run();
  return {user, cookies:[cookie(SESSION,session,SESSION_TTL),cookie(CHALLENGE,'',0)]};
}
export async function logout(req,env) {
  const session = readCookie(req,SESSION);
  if (/^[a-f0-9]{64}$/.test(session)) await env.DB.prepare('DELETE FROM sessions WHERE session_hash=?').bind(await sha256(session)).run();
  return cookie(SESSION,'',0);
}
