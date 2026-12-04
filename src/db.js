// Firestore data layer.
import { deleteCachedPhoto } from './billCache.js';
import { paneerRateFor, milkRateFor, validRate } from './billing.js';
import { vibrateFail } from './feedback.js';
import { addDays, addMonths, todayISO } from './format.js';
import { trackWrite } from './pendingSync.js';
//
// All data lives under farms/{farmId}/ (see src/devices.js and firestore.rules); fb.farmId is
// set once this phone is an authorized device of the farm. Paths below are relative to it:
//   settings/main            { milkRatePaise, paneerRatePaise, farmName, phone }
//   customers/{id}           { name, phone, area, usualL, rateOverridePaise|null, openingDuePaise,
//                              order, active, pauseFrom, pauseTo, createdAt, updatedAt }
//   days/{yyyy-mm-dd}        { date, lastEditedBy, lastEditedAt,
//                              entries: { [customerId]: { milkL, paneerKg, skip, note,
//                                         milkRatePaise, paneerRatePaise, updatedBy, updatedAt } } }
//                            -> one document per day; each entry is addressed by date + customer.
//                               Writes use merge so the two phones never overwrite each other's
//                               rows for the same day, and a whole month is only ~30 reads.
//   payments/{id}            { customerId, date, amountPaise, mode: 'cash'|'upi', note, createdBy, createdAt }
//   settings/history         { v, at }  bumped on every write to a date before liveCutoff()

/** Farm-scoped refs: farms/{farmId}/{coll}[/{id}] */
function fdoc(fb, coll, id) {
  if (!fb.farmId) throw new Error('farmId missing');
  return fb.fsMod.doc(fb.db, 'farms', fb.farmId, coll, id);
}
function fcol(fb, coll) {
  if (!fb.farmId) throw new Error('farmId missing');
  return fb.fsMod.collection(fb.db, 'farms', fb.farmId, coll);
}

// ---------------------------------------------------------------- live window + old history
// Free Firestore allows 50,000 reads a day, and a listener that reconnects after 30 min is
// billed like a fresh query. Listening to EVERY day and payment ever made would read the whole
// history on each app open and cross that limit in a year or two. So (v1.10.42):
//   * days and payments from the last LIVE_MONTHS months (this month included) are listened live;
//   * everything older is read ONCE and then served from this phone's offline cache;
//   * settings/history { v } is a counter that every write to an old date bumps. When it changes
//     (another phone edited an old record), the old part is read from the server again.
// The screens still receive the full, merged history, so every balance stays exactly the same.
export const LIVE_MONTHS = 3;

/** First date that is listened live: the 1st of the month LIVE_MONTHS-1 months back. */
export function liveCutoff(today = todayISO()) {
  return `${addMonths(today.slice(0, 7), -(LIVE_MONTHS - 1))}-01`;
}

export const HIST_KEY = 'dd_hist_v1';
function readHistMark(farmId) {
  try {
    const m = JSON.parse(localStorage.getItem(HIST_KEY) || 'null');
    return m && m.farmId === farmId ? m : null;
  } catch {
    return null;
  }
}
function writeHistMark(mark) {
  try {
    localStorage.setItem(HIST_KEY, JSON.stringify(mark));
  } catch {
    /* private mode */
  }
}

/** Bump the old-history counter after a write to a date before the live window. */
function touchHistory(fb, date) {
  const { fsMod } = fb;
  // 2-day margin: a phone a little ahead (month-end midnight, slightly wrong clock) may already treat
  // this month as old and serve it from cache, so bump for it too (an extra bump only costs a re-read).
  if (!date || date >= liveCutoff(addDays(todayISO(), 2)) || !fsMod.increment) return;
  log(fsMod.setDoc(fdoc(fb, 'settings', 'history'), { v: fsMod.increment(1), at: Date.now() }, { merge: true }));
}

export function listenAll(fb, handlers) {
  const { onSnapshot } = fb.fsMod;
  const fs = fb.fsMod;
  const unsubs = [];
  const opts = { includeMetadataChanges: true };
  const cutoff = liveCutoff();
  const windowed = !!(fs.query && fs.where && fs.documentId && fs.getDocs);
  let stopped = false;

  // live part
  let liveDays = null; // null until the first snapshot
  let livePending = {};
  let liveFromCache = true;
  let livePays = null;
  // old part (before cutoff)
  let oldDays = {};
  let oldPays = [];
  let oldReady = !windowed;
  // money #7: false while the old part (before cutoff) may be missing on this phone (new / wiped
  // phone offline: empty cache and no server read yet). 4th arg of handlers.days, so screens can
  // warn that the previous due may be incomplete. Once true it stays true.
  let oldConfirmed = !windowed;

  const emitDays = () => {
    if (stopped || liveDays === null || !oldReady) return;
    handlers.days({ ...oldDays, ...liveDays }, livePending, liveFromCache, oldConfirmed);
  };
  const emitPays = () => {
    if (stopped || livePays === null || !oldReady) return;
    handlers.payments([...oldPays, ...livePays]);
  };

  unsubs.push(
    // 2nd arg fromCache: true while this copy is only the phone's cache (may be stale)
    onSnapshot(fdoc(fb, 'settings', 'main'), opts, (s) =>
      handlers.settings(s.exists() ? s.data() : {}, !!(s.metadata && s.metadata.fromCache)), handlers.error),
  );
  unsubs.push(
    onSnapshot(fcol(fb, 'customers'), opts, (qs) => {
      handlers.customers(qs.docs.map((d) => ({ id: d.id, ...d.data() })), !!(qs.metadata && qs.metadata.fromCache));
    }, handlers.error),
  );

  const daysQ = windowed ? fs.query(fcol(fb, 'days'), fs.where(fs.documentId(), '>=', cutoff)) : fcol(fb, 'days');
  const paysQ = windowed ? fs.query(fcol(fb, 'payments'), fs.where('date', '>=', cutoff)) : fcol(fb, 'payments');
  unsubs.push(
    onSnapshot(daysQ, opts, (qs) => {
      const days = {};
      const pending = {};
      qs.docs.forEach((d) => {
        days[d.id] = fixDayDoc(d.data());
        if (d.metadata.hasPendingWrites) pending[d.id] = true;
      });
      liveDays = days;
      livePending = pending;
      liveFromCache = qs.metadata.fromCache;
      emitDays();
    }, handlers.error),
  );
  unsubs.push(
    onSnapshot(paysQ, opts, (qs) => {
      livePays = qs.docs.map((d) => ({ id: d.id, ...d.data(), _pending: d.metadata.hasPendingWrites }));
      emitPays();
    }, handlers.error),
  );

  if (windowed) {
    const oldDaysQ = fs.query(fcol(fb, 'days'), fs.where(fs.documentId(), '<', cutoff));
    const oldPaysQ = fs.query(fcol(fb, 'payments'), fs.where('date', '<', cutoff));
    const take = (dq, pq) => {
      oldDays = {};
      dq.docs.forEach((d) => {
        oldDays[d.id] = fixDayDoc(d.data());
      });
      oldPays = pq.docs.map((d) => ({ id: d.id, ...d.data(), _pending: d.metadata.hasPendingWrites }));
      oldReady = true;
      emitDays();
      emitPays();
    };
    const fromCache = async () => {
      if (!fs.getDocsFromCache) throw new Error('no cache api');
      const [dq, pq] = await Promise.all([fs.getDocsFromCache(oldDaysQ), fs.getDocsFromCache(oldPaysQ)]);
      return [dq, pq];
    };
    let serverFor = null; // history version already read from the server in this session
    let busy = Promise.resolve();
    const loadOld = (v, confirmed) => {
      busy = busy.then(async () => {
        if (stopped) return;
        const mark = readHistMark(fb.farmId);
        let cacheOk = false;
        // 1) Instant: this phone's cache (also shows this phone's own unsynced old edits).
        try {
          const [dq, pq] = await fromCache();
          // the cache must still hold everything the last server read had (not wiped/evicted)
          cacheOk = !!mark && dq.docs.length >= (mark.nd || 0) && pq.docs.length >= (mark.np || 0);
          if (cacheOk) oldConfirmed = true; // history is on this phone (maybe not the newest edit)
          if (!stopped) take(dq, pq);
        } catch {
          /* no cache yet */
        }
        const sameAsSaved = cacheOk && mark.v === v && mark.cutoff === cutoff;
        // 2) Server, only when the old part may differ from what this phone has.
        if (!confirmed || sameAsSaved || serverFor === v) {
          if (!oldReady) take({ docs: [] }, { docs: [] });
          return;
        }
        try {
          const [dq, pq] = await Promise.all([fs.getDocs(oldDaysQ), fs.getDocs(oldPaysQ)]);
          if (stopped) return;
          if (!dq.metadata || !dq.metadata.fromCache) oldConfirmed = true; // before take() emits
          take(dq, pq);
          if (!dq.metadata || !dq.metadata.fromCache) {
            serverFor = v;
            writeHistMark({ farmId: fb.farmId, v, cutoff, nd: dq.docs.length, np: pq.docs.length });
          }
        } catch (e) {
          console.error('[history]', e); // offline: keep the cached copy, retry on the next change
          if (!oldReady) take({ docs: [] }, { docs: [] });
        }
      });
    };
    unsubs.push(
      onSnapshot(fdoc(fb, 'settings', 'history'), opts, (s) => {
        const v = (s.exists() && s.data().v) || 0;
        // confirmed = the server has answered (not just this phone's cache or its own pending write)
        loadOld(v, !s.metadata.fromCache && !s.metadata.hasPendingWrites);
      }, (e) => {
        handlers.error(e);
        loadOld(-1, true); // can't watch the counter: read the old part from the server once
      }),
    );
  }
  return () => {
    stopped = true;
    unsubs.forEach((u) => u());
  };
}

// NOTE: we never `await` writes in the UI. With offline persistence, a write is applied to the
// local cache instantly and the promise only resolves once the server confirms, which never
// happens while offline. Errors are logged.
// A write the server refused (rules, removed phone...) vibrates once so it is not silent.
const log = (p) =>
  trackWrite(p).catch((e) => {
    console.error('[firestore]', e);
    vibrateFail();
  });

export function saveSettings(fb, data) {
  const { fsMod } = fb;
  return log(fsMod.setDoc(fdoc(fb, 'settings', 'main'), data, { merge: true }));
}

/** fix-bills #3: a customer whose bill for `billMonth` was sent BY HAND while auto-bill is on.
 *  Written into the same run log the auto-bill server reads (farms/{id}/waRuns/{month}.manual),
 *  so the server never sends that customer the same month again. firestore.rules lets a farm
 *  device write only the `manual` field there. */
export function markHandSent(fb, billMonth, customerId) {
  const { fsMod } = fb;
  return log(fsMod.setDoc(fdoc(fb, 'waRuns', billMonth), { manual: { [customerId]: Date.now() } }, { merge: true }));
}

/** fix-money2 A: the auto-bill server's run log for `billMonth` (waRuns/{month}: sent, uncertain,
 *  manual...), live, so the hand sender skips customers the server already sent. One doc read per
 *  open (+ one per server update). cb(null) when there is no Firestore (tests / not set up). */
export function watchWaRun(fb, billMonth, cb, onErr = () => {}) {
  const fsMod = fb && fb.fsMod;
  if (!fsMod || !fb.farmId || !fb.db) {
    cb(null);
    return () => {};
  }
  let ref;
  try {
    ref = fdoc(fb, 'waRuns', billMonth);
  } catch (e) {
    onErr(e);
    return () => {};
  }
  const data = (snap) => (snap && (typeof snap.exists === 'function' ? snap.exists() : snap.exists) ? snap.data() : {}) || {};
  if (typeof fsMod.onSnapshot === 'function') {
    return fsMod.onSnapshot(ref, (snap) => cb(data(snap)), (e) => onErr(e));
  }
  if (typeof fsMod.getDoc !== 'function') {
    cb(null);
    return () => {};
  }
  let live = true;
  Promise.resolve(fsMod.getDoc(ref)).then((snap) => live && cb(data(snap)), (e) => live && onErr(e));
  return () => {
    live = false;
  };
}

export function saveCustomer(fb, id, data) {
  const { fsMod } = fb;
  const { doc, setDoc } = fsMod;
  const ref = id ? fdoc(fb, 'customers', id) : doc(fcol(fb, 'customers'));
  const payload = { ...data, updatedAt: Date.now() };
  if (!id) payload.createdAt = Date.now();
  log(setDoc(ref, payload, { merge: true }));
  return ref.id;
}

/** v1.10.56 (user, 26 Oct 2026): a changed / removed special paneer rate also applies to this
 *  customer's days from `fromIso` on (the current month). Days with paneer get the new rate; days
 *  without paneer keep no rate. Only differing entries are written. Returns the number of days changed.
 *  Removed (ratePaise null): paneer days get the Settings default rate in effect NOW
 *  (`defaultPaneerPaise`), not null, so the month is frozen: a later Settings change or a new
 *  special rate next month never reprices it (money #1). No valid default -> null as before. */
export function applyPaneerRate(fb, customerId, ratePaise, days, fromIso, defaultPaneerPaise) {
  const { db, fsMod } = fb;
  const rate = validRate(ratePaise) ? ratePaise : validRate(defaultPaneerPaise) ? defaultPaneerPaise : null;
  let batch = null;
  let n = 0;
  for (const [iso, d] of Object.entries(days || {})) {
    if (iso < fromIso) continue;
    const e = d && d.entries && d.entries[customerId];
    if (!e) continue;
    const hasPaneer = Number(e.paneerKg) > 0;
    const want = hasPaneer && rate ? rate : null;
    const have = validRate(e.paneerRatePaise) ? e.paneerRatePaise : null;
    if (want === have) continue;
    if (!batch) batch = fsMod.writeBatch(db);
    batch.update(fdoc(fb, 'days', iso), { [`entries.${customerId}.paneerRatePaise`]: want });
    n++;
  }
  if (n) log(batch.commit());
  return n;
}

/** One-time repair (money #1): entries with paneer but no stored paneer rate (written as null by
 *  1.10.56's "remove special rate") float with the current customer / Settings rate on every later
 *  bill. Freeze each of them, from `fromIso` on, at exactly the rate billing uses for it right now
 *  (billing.paneerRateFor), so no amount changes today and none changes later. Unknown (deleted)
 *  customers are skipped (billing ignores them). Returns the number of entries written. */
export function lockNullPaneerRates(fb, customers, days, settings, fromIso, commits = null) {
  const { db, fsMod } = fb;
  const byId = new Map((customers || []).map((c) => [c.id, c]));
  const perDay = {};
  let n = 0;
  for (const [iso, d] of Object.entries(days || {})) {
    if (iso < fromIso || !d || !d.entries) continue;
    for (const [cid, e] of Object.entries(d.entries)) {
      const c = byId.get(cid);
      if (!c || !e || !(Number(e.paneerKg) > 0) || validRate(e.paneerRatePaise)) continue;
      const rate = paneerRateFor(settings, null, c);
      if (!validRate(rate)) continue;
      (perDay[iso] = perDay[iso] || {})[`entries.${cid}.paneerRatePaise`] = rate;
      n++;
    }
  }
  const isos = Object.keys(perDay).sort();
  // one update per day document; a batch holds at most 500 writes
  for (let i = 0; i < isos.length; i += 450) {
    const batch = fsMod.writeBatch(db);
    isos.slice(i, i + 450).forEach((iso) => batch.update(fdoc(fb, 'days', iso), perDay[iso]));
    const p = batch.commit();
    if (commits) commits.push(p); // raw promise: the caller waits for the server to confirm
    log(p);
  }
  if (isos.length) touchHistory(fb, isos[0]);
  return n;
}

/** v1.10.70 (user, 4 Nov 2026): a new rate starts from the moment it is changed; days already
 *  saved keep the rate they had. Days saved without a rate snapshot (null) would float with the new
 *  rate, so BEFORE a milk / paneer rate change (customer special rate or Settings) each of them is
 *  frozen at the rate billing uses for it right now. `onlyCustomerId` limits it to one customer.
 *  Returns the number of entries written. */
export function lockCurrentRates(fb, customers, days, settings, onlyCustomerId = null) {
  const { db, fsMod } = fb;
  const byId = new Map((customers || []).map((c) => [c.id, c]));
  const perDay = {};
  let n = 0;
  for (const [iso, d] of Object.entries(days || {})) {
    if (!d || !d.entries) continue;
    for (const [cid, e] of Object.entries(d.entries)) {
      if (onlyCustomerId && cid !== onlyCustomerId) continue;
      const c = byId.get(cid);
      if (!c || !e) continue;
      const hasMilk = !e.skip && (Number(e.milkL) > 0 || Number(e.milkMorningL) > 0 || Number(e.milkEveningL) > 0);
      if (hasMilk && !validRate(e.milkRatePaise)) {
        const r = milkRateFor(c, settings, null);
        if (validRate(r)) ((perDay[iso] = perDay[iso] || {})[`entries.${cid}.milkRatePaise`] = r), n++;
      }
      if (Number(e.paneerKg) > 0 && !validRate(e.paneerRatePaise)) {
        const r = paneerRateFor(settings, null, c);
        if (validRate(r)) ((perDay[iso] = perDay[iso] || {})[`entries.${cid}.paneerRatePaise`] = r), n++;
      }
    }
  }
  const isos = Object.keys(perDay).sort();
  for (let i = 0; i < isos.length; i += 450) {
    const batch = fsMod.writeBatch(db);
    isos.slice(i, i + 450).forEach((iso) => batch.update(fdoc(fb, 'days', iso), perDay[iso]));
    log(batch.commit());
  }
  if (isos.length) touchHistory(fb, isos[0]);
  return n;
}

/** Re-number route order for the given ordered list of customer ids (only writes changed ones). */
export function saveOrder(fb, orderedCustomers) {
  const { db, fsMod } = fb;
  const batch = fsMod.writeBatch(db);
  let n = 0;
  orderedCustomers.forEach((c, i) => {
    const order = (i + 1) * 10;
    if (c.order !== order) {
      batch.update(fdoc(fb, 'customers', c.id), { order });
      n++;
    }
  });
  if (n) log(batch.commit());
}

const emptyVal = (v) => v == null || v === 0 || v === '' || v === false;
const sameVal = (a, b) => Object.is(a, b) || (emptyVal(a) && emptyVal(b));

/** Only the fields of `next` that differ from `base` (the entry the editor started from).
 *  undefined / null / 0 / '' / false count as the same "empty" value.
 *  own (optional): 'morning' | 'evening' = this save is one delivery round and owns only that
 *  session's milk field. The other session's field is never written by it (unless it really
 *  changed against a known base), so two phones recording the two rounds of the same day (one
 *  of them offline) both keep their milk. Billing uses morning + evening, never a stale milkL. */
const MILK_FIELDS = ['milkL', 'milkMorningL', 'milkEveningL', 'half', 'skip'];
// On a brand-new entry these are left out when empty: the other phone may already have recorded
// paneer / a note / a rate snapshot for this day, and a 0 / '' / null here is just "not given".
const NEW_OPTIONAL = ['paneerKg', 'paneerRatePaise', 'note', 'milkRatePaise'];

export function entryChanges(base, next, own) {
  next = next || {};
  const ownField = own === 'morning' ? 'milkMorningL' : own === 'evening' ? 'milkEveningL' : null;
  const other = own === 'morning' ? 'milkEveningL' : own === 'evening' ? 'milkMorningL' : null;
  if (!base) {
    // New entry on this phone (the day may still exist on the server, written by another phone).
    const out = {};
    for (const k of Object.keys(next)) {
      const v = next[k];
      if (NEW_OPTIONAL.includes(k) && emptyVal(v)) continue;
      if (own) {
        if (k === other) continue; // never write the other round's milk (as 0) on a new entry
        // "Evening left": only the morning round sets it, only an evening / whole-day save clears it
        if (k === 'half' && own === 'morning' && v !== 'morning') continue;
      }
      out[k] = v;
    }
    // milkL of a one-round entry = that round (billing adds the other round from the server copy)
    if (ownField && ownField in out && !out.skip) out.milkL = Math.max(0, Number(out[ownField]) || 0);
    return out;
  }
  const out = {};
  for (const k of Object.keys(next)) if (!sameVal(base[k], next[k])) out[k] = next[k];
  // The milk fields are one unit: if any changed, write all of them (consistent day total).
  // A one-round save leaves the other round's field alone when it did not change it.
  if (MILK_FIELDS.some((k) => k in out)) MILK_FIELDS.forEach((k) => { if (k in next && !(k === other && !(k in out))) out[k] = next[k]; });
  return out;
}

/** An entry whose evening is recorded is never "evening left": a morning-only save from a phone
 *  that had not seen the evening yet (offline) may land after it and leave half: 'morning'. */
export function fixHalf(en) {
  if (en && en.half === 'morning' && !en.skip && (Number(en.milkEveningL) || 0) > 0) return { ...en, half: null };
  return en;
}
function fixDayDoc(d) {
  if (!d || !d.entries) return d;
  let changed = false;
  const entries = {};
  for (const [cid, en] of Object.entries(d.entries)) {
    entries[cid] = fixHalf(en);
    if (entries[cid] !== en) changed = true;
  }
  return changed ? { ...d, entries } : d;
}

/** Save several register rows for one date. rows: { [customerId]: entry }
 *  bases (optional): { [customerId]: entry as it was when the user started editing }. When given,
 *  only the fields the user actually changed are written, so two phones (or a phone that was
 *  offline) editing different fields of the same customer's day don't overwrite each other.
 *  own (optional): 'morning' | 'evening' - a one-round save (see entryChanges). */
export function saveEntries(fb, date, rows, editorName, bases, own) {
  const { fsMod } = fb;
  const now = Date.now();
  const entries = {};
  for (const [cid, e] of Object.entries(rows)) {
    const part = bases ? entryChanges(bases[cid], e, own) : e;
    // Nothing changed for an entry that already exists: skip it. But a NEW all-zero entry
    // (0 L / didn't take) must still be created - "entry exists, no milk" is what shows the ✕
    // in the calendar and counts the customer as filled for the day (lock, Edit this day).
    if (bases && !Object.keys(part).length && bases[cid]) continue;
    entries[cid] = { ...part, updatedBy: editorName, updatedAt: now };
  }
  if (!Object.keys(entries).length) return Promise.resolve();
  rows = entries;
  // Invalidate cached bill photos for this month (they'll regenerate)
  const month = date.slice(0, 7);
  for (const cid of Object.keys(rows)) deleteCachedPhoto(cid, month);
  // setDoc + merge: only the fields in `entries` are written, every other field of the day (and of
  // each entry) already on the server stays as it is.
  const done = log(
    fsMod.setDoc(
      fdoc(fb, 'days', date),
      { date, entries, lastEditedBy: editorName, lastEditedAt: now },
      { merge: true },
    ),
  );
  touchHistory(fb, date);
  return done;
}

export function addPayment(fb, p) {
  const { fsMod } = fb;
  const ref = fsMod.doc(fcol(fb, 'payments'));
  if (p.customerId && p.date) deleteCachedPhoto(p.customerId, p.date.slice(0, 7));
  log(fsMod.setDoc(ref, { ...p, createdAt: Date.now() }));
  touchHistory(fb, p.date);
  return ref.id;
}

export function deletePayment(fb, id, payment) {
  const { fsMod } = fb;
  if (payment && payment.customerId && payment.date) deleteCachedPhoto(payment.customerId, payment.date.slice(0, 7));
  const done = log(fsMod.deleteDoc(fdoc(fb, 'payments', id)));
  if (payment) touchHistory(fb, payment.date);
  return done;
}

/** Delete one customer's entry for a date (removes it from the day's entries map). */
// Not awaited by the UI (same reason as saveEntries: offline the promise never resolves).
export function deleteEntry(fb, date, customerId, editorName) {
  const { fsMod } = fb;
  const now = Date.now();
  deleteCachedPhoto(customerId, date.slice(0, 7));
  // updateDoc (not setDoc+merge) is the reliable way to delete a nested field
  const done = log(
    fsMod.updateDoc(fdoc(fb, 'days', date), {
      [`entries.${customerId}`]: fsMod.deleteField(),
      lastEditedBy: editorName,
      lastEditedAt: now,
    }),
  );
  touchHistory(fb, date);
  return done;
}
