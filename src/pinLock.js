// PIN lock for Hisaab totals. Hash stored in localStorage (per phone, instant, no sync delay).
const KEY = 'dd_totals_pin_hash';

export async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function getPinHash() {
  try {
    return localStorage.getItem(KEY) || '';
  } catch {
    return '';
  }
}

// Wrong-PIN throttle: a 4-digit PIN has only 10,000 combinations and verifyPin could be tried
// endlessly (Hisaab unlock and the new "current PIN" step in Settings). After 5 wrong tries,
// wait 30 s, doubling each further wrong try (max 15 min). Kept in localStorage so restarting
// the app does not reset it.
//
// The wait counts REAL time, not the phone's clock (sec2 #5): moving the clock forward used to
// skip it. Saved: { n, left, seen, id } = wrong tries, ms of lock still to wait, wall time of the
// last save (info only), and an id for this lock. Time passes only while the app runs, measured
// with performance.now() (monotonic, ignores clock changes). After a restart the saved `left`
// carries on from where it was: time while the app was closed is not counted, because the wall
// clock there cannot be trusted. Moving the clock back or forward never shortens the wait.
// Old { n, until } data (earlier versions) is read once as left = until - now, at most 15 min.
const FAIL_KEY = 'dd_pin_fails';
const MAX_FREE_TRIES = 5;
const MAX_WAIT_MS = 15 * 60000;
function monoNow() {
  try {
    if (globalThis.performance && typeof globalThis.performance.now === 'function') return globalThis.performance.now();
  } catch {
    /* ignore */
  }
  return Date.now();
}
// This app session's anchor for the current lock: { id, mono0, left0 }.
let session = null;
function newId() {
  return Math.random().toString(36).slice(2, 10);
}
function readFails(now) {
  try {
    const v = JSON.parse(localStorage.getItem(FAIL_KEY) || '{}') || {};
    const n = Number(v.n) || 0;
    if ('left' in v) {
      const left = Math.min(Math.max(Number(v.left) || 0, 0), MAX_WAIT_MS);
      return { n, left, id: typeof v.id === 'string' ? v.id : '' };
    }
    if (v.until) {
      // pre-sec2 format: absolute lock end by the wall clock
      const left = Math.min(Math.max((Number(v.until) || 0) - now, 0), MAX_WAIT_MS);
      return { n, left, id: '' };
    }
    return { n, left: 0, id: '' };
  } catch {
    return { n: 0, left: 0, id: '' };
  }
}
function writeFails(v) {
  try {
    if (v) localStorage.setItem(FAIL_KEY, JSON.stringify(v));
    else localStorage.removeItem(FAIL_KEY);
  } catch {
    /* ignore */
  }
}
function startLock(n, left, now, mono) {
  const id = newId();
  session = { id, mono0: mono, left0: left };
  writeFails({ n, left, seen: now, id });
}
/** Seconds the user must still wait before the next PIN try (0 = may try now).
 *  `now` is the wall clock (only saved as info); `mono` a monotonic clock in ms (tests). */
export function pinWaitSeconds(now = Date.now(), mono = monoNow()) {
  const f = readFails(now);
  if (!(f.left > 0)) {
    session = null;
    return 0;
  }
  if (!f.id || !session || session.id !== f.id) {
    // A lock from an earlier run of the app (or old data): resume it from its saved `left`.
    startLock(f.n, f.left, now, mono);
    return Math.ceil(f.left / 1000);
  }
  const elapsed = Math.max(0, mono - session.mono0);
  const left = Math.max(0, session.left0 - elapsed);
  writeFails({ n: f.n, left, seen: now, id: f.id });
  if (left <= 0) session = null;
  return left > 0 ? Math.ceil(left / 1000) : 0;
}

// v2 PIN hash: PBKDF2-SHA256 with a random per-phone salt, "v2$<salt hex>$<hash hex>".
// (v1 was an unsalted SHA-256, which a 4-digit PIN gives up instantly.)
const PBKDF2_ITER = 150000;
const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (h) => new Uint8Array((h.match(/../g) || []).map((x) => parseInt(x, 16)));
async function pbkdf2Hex(pin, salt, iter = PBKDF2_ITER) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('dd-pin:' + pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256);
  return hex(new Uint8Array(bits));
}
async function matches(pin, stored) {
  if (stored.startsWith('v2$')) {
    const [, saltHex, h] = stored.split('$');
    return (await pbkdf2Hex(pin, unhex(saltHex))) === h;
  }
  return (await sha256Hex('dd-pin:' + pin)) === stored; // v1 (older phones / old synced PIN)
}

export async function verifyPin(pin) {
  const h = getPinHash();
  if (!h) return true; // no lock set
  if (pinWaitSeconds() > 0) return false;
  if (await matches(pin, h)) {
    writeFails(null);
    if (!h.startsWith('v2$')) {
      // upgrade an old v1 hash the first time the right PIN is typed
      try {
        localStorage.setItem(KEY, await hashPin(pin));
      } catch {
        /* ignore */
      }
    }
    return true;
  }
  const now = Date.now();
  const f = readFails(now);
  const n = f.n + 1;
  const extra = n - MAX_FREE_TRIES;
  const left = extra > 0 ? Math.min(30000 * 2 ** (extra - 1), MAX_WAIT_MS) : 0;
  if (left > 0) startLock(n, left, now, monoNow());
  else {
    session = null;
    writeFails({ n, left: 0, seen: now, id: '' });
  }
  return false;
}

export async function hashPin(pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `v2$${hex(salt)}$${await pbkdf2Hex(pin, salt)}`;
}

export function savePinHash(hash) {
  try {
    localStorage.setItem(MIGRATED_KEY, '1'); // a PIN set/removed here wins over the old synced one
    if (hash) localStorage.setItem(KEY, hash);
    else localStorage.removeItem(KEY);
    localStorage.removeItem(FAIL_KEY);
  } catch {
    /* ignore */
  }
}

// v1.9.3 and earlier kept the hash in Firestore settings.totalsPinHash. Copy it to this phone
// once, so updating the app does not silently remove a PIN the user had already set.
const MIGRATED_KEY = 'dd_totals_pin_migrated';
export function migrateLegacyPin(settings) {
  try {
    if (localStorage.getItem(MIGRATED_KEY) === '1') return false;
    const legacy = settings && settings.totalsPinHash;
    if (!legacy) return false; // settings not loaded yet, or no old PIN: try again next time
    if (!getPinHash()) localStorage.setItem(KEY, legacy);
    localStorage.setItem(MIGRATED_KEY, '1');
    return true;
  } catch {
    return false;
  }
}

/** True once this phone has its own copy (or its own choice) of the PIN, so the old synced
 *  settings.totalsPinHash is no longer needed and can be deleted from Firestore. */
export function legacyPinCleared() {
  try {
    return localStorage.getItem(MIGRATED_KEY) === '1';
  } catch {
    return false;
  }
}
