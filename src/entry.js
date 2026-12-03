// Shared entry normalisation: raw register/delivery input -> Firestore entry.
// Keeps milkL (= total, what billing uses) in sync with the session split.
import { milkRateFor, paneerRateFor, toMilli } from './billing.js';

const q3 = (v) => Math.max(0, toMilli(v) / 1000);

export function normaliseEntry(customer, raw, settings) {
  const morn = q3(raw.milkMorningL);
  const eve = q3(raw.milkEveningL);
  // milkL is the source of truth for billing. The morning/evening split defines it only when
  // the split actually carries milk, or when no milkL was given at all. A stored "0 + 0" split
  // (total-mode / legacy entries) must NOT wipe an existing milkL when the row is re-saved.
  const hasMilkL = raw.milkL != null && raw.milkL !== '';
  const sessionsGiven = raw.milkMorningL != null || raw.milkEveningL != null;
  const hasSessions = sessionsGiven && (morn > 0 || eve > 0 || !hasMilkL);
  const total = hasSessions ? Math.round((morn + eve) * 1000) / 1000 : q3(raw.milkL);
  // Snapshot a rate only when one is actually set (> 0). null = "no rate yet": billing then uses
  // the customer / settings rate, so milk delivered before the rate was entered is not ₹0 forever.
  // Re-saving an existing entry keeps the rate it was billed at (raw carries the saved snapshot);
  // only a new entry (no valid snapshot) takes the customer / settings rate of today.
  const mr = milkRateFor(customer, settings, raw);
  const pr = paneerRateFor(settings, raw, customer);
  return {
    milkL: total,
    milkMorningL: morn,
    milkEveningL: eve,
    paneerKg: q3(raw.paneerKg),
    skip: !!raw.skip,
    note: raw.note || '',
    milkRatePaise: mr > 0 ? mr : null,
    // v1.10.56: a day without paneer keeps no paneer rate, so paneer added later takes the
    // customer's special rate of that time (it used to keep the default rate of the milk-only save).
    paneerRatePaise: pr > 0 && q3(raw.paneerKg) > 0 ? pr : null,
    // 'morning' = only the morning is recorded so far (evening still to come): the day is NOT
    // complete yet (Edit this day count, Delivery list). null = the whole day is recorded.
    half: raw.half === 'morning' || raw.half === 'evening' ? raw.half : null,
  };
}

const round3 = (n) => Math.max(0, Math.round(Number(n || 0) * 1000) / 1000);
// Number(null) and Number('') are 0 (finite), so a null/empty field used to count as "set to 0"
// and the legacy usualL fallback was never used.
const isSet = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));

/** Does this customer usually take milk both morning and evening? A customer who takes milk
    only once a day never has an "evening left" (user, 15 Oct 2026). */
export function takesTwice(c) {
  return !!c && usualMorning(c) > 0 && usualEvening(c) > 0;
}

/** Is this customer's day fully recorded? Morning + evening (or a total, or Absent / 0 L).
    A morning-only save from Delivery (half: 'morning') is not complete yet, unless the customer
    takes milk only once a day (pass the customer) and some milk was recorded. */
/** A morning-only save that recorded no milk and no paneer (morning 0, evening left empty).
    It means nothing was really filled: treated like no entry at all (user, 15 Oct 2026). */
export function emptyHalf(en) {
  return !!en && !!en.half && !en.skip &&
    (Number(en.milkMorningL) || 0) + (Number(en.milkEveningL) || 0) + (Number(en.milkL) || 0) <= 0 &&
    !((Number(en.paneerKg) || 0) > 0);
}

/** Show "Evening left" only for a twice-a-day customer whose morning milk is saved. */
export function eveningLeft(en, c) {
  return !!en && en.half === 'morning' && !emptyHalf(en) && !entryComplete(en, c);
}

export function entryComplete(en, c) {
  if (!en) return false;
  if (emptyHalf(en)) return false;
  if (!en.half) return true;
  // an evening already recorded wins over a stale 'morning' flag (offline morning save landing late)
  if (en.half === 'morning' && !en.skip && (Number(en.milkEveningL) || 0) > 0) return true;
  if (c && !takesTwice(c)) return (Number(en.milkMorningL) || 0) + (Number(en.milkEveningL) || 0) + (Number(en.milkL) || 0) > 0;
  return false;
}

/** Usual morning litres for a customer (falls back to half of legacy usualL). */
export function usualMorning(c) {
  if (isSet(c.usualMorningL)) return round3(c.usualMorningL);
  return round3((Number(c.usualL) || 0) / 2);
}
/** Usual evening litres for a customer (falls back to half of legacy usualL). */
export function usualEvening(c) {
  if (isSet(c.usualEveningL)) return round3(c.usualEveningL);
  return round3((Number(c.usualL) || 0) / 2);
}

/** customer.prefillMode (set in each customer's profile): 'lastDay' = Delivery pre-fills the
    customer's last day with milk, 'usual' (default) = the profile's usual litres (user, 16 Oct 2026). */
export const prefillLastDay = (c) => !!c && c.prefillMode === 'lastDay';

/** The customer with usual morning / evening replaced by their last day with milk before `date`
    (Absent / 0 L days skipped). No such day = the customer as is (profile usual). */
export function withLastDay(c, days, date) {
  const keys = Object.keys(days || {}).filter((d) => d < date).sort().reverse();
  for (const d of keys) {
    const en = days[d] && days[d].entries && days[d].entries[c.id];
    if (!en || en.skip) continue;
    const m = Math.max(0, Number(en.milkMorningL) || 0);
    const e = Math.max(0, Number(en.milkEveningL) || 0);
    const tot = Math.max(0, Number(en.milkL) || 0);
    if (m + e > 0) {
      // a morning-only day (evening never filled): keep the profile evening
      const eve = en.half === 'morning' && e === 0 ? undefined : e;
      return { ...c, usualMorningL: m, usualEveningL: eve === undefined ? usualEvening(c) : eve, usualL: undefined };
    }
    // A total-only last day: keep the profile's morning/evening split if it adds up to the same.
    if (tot > 0) {
      // helpers: an old profile with only usualL counts as half morning, half evening
      const pm = usualMorning(c), pe = usualEvening(c);
      if (pm + pe > 0 && Math.abs(pm + pe - tot) < 0.001) return c;
      if (pm + pe > 0) { const mm = Math.round((tot * pm) / (pm + pe) * 1000) / 1000; return { ...c, usualMorningL: mm, usualEveningL: Math.round((tot - mm) * 1000) / 1000, usualL: undefined }; }
      return { ...c, usualMorningL: tot, usualEveningL: 0, usualL: undefined };
    }
  }
  return c;
}

const okRate = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** Rate snapshot for a NEW entry on a PAST date (Edit old records, calendar, import): the rate this
    customer was billed at around that day, not today's rate. Per kind (milk / paneer):
    the customer's nearest earlier entry with a rate, else the nearest entry in the same month,
    else the customer's rate history (customer.rateHistory: [{ from: 'YYYY-MM-DD', milkRatePaise?,
    paneerRatePaise? }], if the doc keeps one), else null = the current rate (normaliseEntry's fallback).
    Today or later: always null (today's rate is right). */
export function pastRateSnapshot(c, days, date, today) {
  const out = { milkRatePaise: null, paneerRatePaise: null };
  if (!c || !date || !today || date >= today) return out;
  const keys = Object.keys(days || {}).sort();
  const entryOf = (d) => days[d] && days[d].entries && days[d].entries[c.id];
  const pick = (field) => {
    // 1) nearest earlier day
    for (let i = keys.length - 1; i >= 0; i--) {
      const d = keys[i];
      if (d >= date) continue;
      const en = entryOf(d);
      if (en && okRate(en[field])) return en[field];
    }
    // 2) nearest later day in the same month
    const month = date.slice(0, 7);
    for (const d of keys) {
      if (d <= date || d.slice(0, 7) !== month) continue;
      const en = entryOf(d);
      if (en && okRate(en[field])) return en[field];
    }
    // 3) rate history on the customer doc (latest change on or before the date)
    if (Array.isArray(c.rateHistory)) {
      const h = c.rateHistory
        .filter((r) => r && typeof r.from === 'string' && r.from <= date && okRate(r[field]))
        .sort((a, b) => (a.from < b.from ? 1 : -1))[0];
      if (h) return h[field];
    }
    return null;
  };
  out.milkRatePaise = pick('milkRatePaise');
  out.paneerRatePaise = pick('paneerRatePaise');
  return out;
}
