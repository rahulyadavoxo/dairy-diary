// Day editor: correct any past day (or today) for every customer, or for one customer.
// Opened from the Register tab ("Edit this day") and from a customer's calendar (tap a date).
// Rows: milk for the chosen session (morning / evening / total), skip, paneer, note. Nothing is
// written until Save is pressed (user, 15 Oct 2026); Back / date change with unsaved edits asks
// before throwing them away.
import { useEffect, useMemo, useRef, useState } from 'react';
import { saveFeedback } from '../feedback.js';
import { useLang } from '../i18n.js';
import { saveEntries, deleteEntry } from '../db.js';
import { toMilli } from '../billing.js';
import { normaliseEntry, usualMorning, usualEvening, pastRateSnapshot } from '../entry.js';
import { addDays, dmy, fmtQty, istParts, timeHM, todayISO } from '../format.js';
import PaneerGrams from '../components/PaneerGrams.jsx';
import { pushBackHandler } from '../backStack.js';

export function sortCustomers(list) {
  return [...list].sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9) || String(a.name || '').localeCompare(String(b.name || '')));
}

export function isPaused(c, date) {
  if (!c.pauseFrom && !c.pauseTo) return false;
  const from = c.pauseFrom || '0000-00-00';
  const to = c.pauseTo || '9999-12-31';
  return date >= from && date <= to;
}

/** Search: name / area as text; the phone by digits only ("98765 43210" finds 9876543210). */
export function matchesQuery(c, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  if ([c.name, c.area].some((v) => String(v || '').toLowerCase().includes(q))) return true;
  const qd = q.replace(/\D/g, '');
  return qd.length > 0 && qd.length === q.replace(/[\s+()-]/g, '').length && String(c.phone || '').replace(/\D/g, '').includes(qd);
}

/** Suggestion for a customer with no entry that day: the usual morning / evening litres. */
function defaultRow(c, date) {
  const m = usualMorning(c);
  const e = usualEvening(c);
  return { milkL: Math.round((m + e) * 1000) / 1000, milkMorningL: m, milkEveningL: e, paneerKg: 0, skip: isPaused(c, date), note: '' };
}

export const SESSION_KEY = 'dd_session';
export function defaultSession() {
  try {
    const s = localStorage.getItem(SESSION_KEY);
    if (s === 'morning' || s === 'evening' || s === 'total') return s;
  } catch {
    /* ignore */
  }
  return Number(istParts().hour) < 13 ? 'morning' : 'evening';
}


/** lockDate: "Edit this day" edits only that day (no ◀ ▶). "Edit old records" passes lockDate=false. */
export default function DayEditor({ fb, customers, days, pendingDays = {}, settings, displayName, date: initialDate, customerId, lockDate = false, minDate, maxDate, onClose }) {
  const { t, lang } = useLang();
  const maxD = maxDate && maxDate < todayISO() ? maxDate : todayISO();
  const [date, setDate] = useState(() => (initialDate && initialDate <= maxD ? initialDate : maxD));
  const [drafts, setDrafts] = useState({});
  const [query, setQuery] = useState('');
  const [openPaneer, setOpenPaneer] = useState({});
  const [flash, setFlash] = useState('');
  // Always opens on Total (user, 15 Oct 2026); Morning / Evening are one tap away.
  const [session, setSession] = useState('total');
  const dirty = useRef({}); // cid -> edited row, written only by Save
  const bases = useRef({}); // cid -> saved entry when its edit started (only changed fields are written)
  const timer = useRef(null);
  const ctx = useRef({});
  const flashT = useRef(null);
  useEffect(() => () => clearTimeout(flashT.current), []);

  const pickSession = (s) => {
    setSession(s);
    try {
      localStorage.setItem(SESSION_KEY, s);
    } catch {
      /* ignore */
    }
  };

  const day = days[date] || null;
  const saved = (day && day.entries) || {};
  const active = useMemo(
    () => (customerId ? customers.filter((c) => c.id === customerId) : sortCustomers(customers.filter((c) => c.active !== false))),
    [customers, customerId],
  );
  const byId = useMemo(() => Object.fromEntries(customers.map((c) => [c.id, c])), [customers]);

  // A saved entry may lack fields (older 0 L saves were written without milkL): show them as 0.
  // Opened from a customer's calendar, a day with no entry shows empty (0), exactly like the
  // calendar, not the usual litres (user, 16 Oct 2026).
  const ZERO = { milkL: 0, milkMorningL: 0, milkEveningL: 0, paneerKg: 0, skip: false, note: '' };
  // Morning + evening win over the stored total when a split exists (same rule as billing): two
  // phones may each have written their own session, and milkL is only as fresh as the last writer.
  const fromSaved = (en) => {
    const r = { ...ZERO, ...en };
    const sum = toMilli(r.milkMorningL) + toMilli(r.milkEveningL);
    return sum > 0 ? { ...r, milkL: sum / 1000 } : r;
  };
  const rowFor = (c) =>
    drafts[c.id] || (saved[c.id] ? fromSaved(saved[c.id]) : customerId ? { ...ZERO, skip: isPaused(c, date) } : defaultRow(c, date));

  // Saving here records the whole day, so a morning-only Delivery save becomes complete.
  // ...except today's 'evening left' day stays open when the evening is still empty.
  // Only a real morning-only row keeps the flag: a typed Total or a Skip closes the day.
  const normalise = (c, r, st) => {
    const morningOnly = r.half === 'morning' && date === todayISO() && !r.skip &&
      Number(r.milkMorningL) > 0 && !(Number(r.milkEveningL) > 0) &&
      Math.abs((Number(r.milkL) || 0) - Number(r.milkMorningL)) < 0.0005; // not a typed Total
    return normaliseEntry(c, { ...r, half: morningOnly ? 'morning' : null }, st);
  };

  ctx.current = { date, displayName, byId, settings, saved, days };

  const flush = () => {
    clearTimeout(timer.current);
    const { date: d, displayName: who, byId: map, settings: st } = ctx.current;
    const rows = dirty.current;
    const ids = Object.keys(rows);
    if (!ids.length) return;
    const base = {};
    ids.forEach((id) => {
      base[id] = id in bases.current ? bases.current[id] : ctx.current.saved[id];
      delete bases.current[id];
    });
    const out = {};
    const today = todayISO();
    ids.forEach((id) => {
      if (!map[id]) return;
      let r = rows[id];
      // A NEW entry on a past day is billed at the rate of that time (the customer's nearby
      // entries), not today's rate (a rate raised since then used to reprice old days).
      if (!base[id] && d < today) {
        const snap = pastRateSnapshot(map[id], ctx.current.days, d, today);
        r = {
          ...r,
          milkRatePaise: r.milkRatePaise > 0 ? r.milkRatePaise : snap.milkRatePaise,
          paneerRatePaise: r.paneerRatePaise > 0 ? r.paneerRatePaise : snap.paneerRatePaise,
        };
      }
      out[id] = normalise(map[id], r, st);
    });
    dirty.current = {};
    saveEntries(fb, d, out, who, base);
    setDrafts((prev) => {
      const n = { ...prev };
      ids.forEach((id) => delete n[id]);
      return n;
    });
    setFlash(navigator.onLine ? t('saved') : t('savedOffline'));
    clearTimeout(flashT.current);
    flashT.current = setTimeout(() => setFlash(''), 2500);
  };


  // Unsaved edits are only thrown away after the user agrees.
  const discardOk = () => !Object.keys(dirty.current).length || window.confirm(t('discardUnsaved'));
  const discard = () => {
    clearTimeout(timer.current);
    dirty.current = {};
    bases.current = {};
    setDrafts({});
  };
  const close = () => {
    if (!discardOk()) return false;
    discard();
    onClose();
    return true;
  };
  // Hardware back closes the editor (after saving pending edits), not the whole Register tab.
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    // handleBack pops the handler: when the user chose to stay, put it back.
    let off;
    const onBack = () => {
      if (closeRef.current() === false) off = pushBackHandler(onBack);
    };
    off = pushBackHandler(onBack);
    return () => off();
  }, []);

  const changeDate = (d) => {
    if (!discardOk()) return;
    discard();
    setOpenPaneer({});
    setDate(d);
  };

  const update = (c, patch) => {
    if (!(c.id in bases.current)) bases.current[c.id] = saved[c.id];
    const next = { ...rowFor(c), ...patch };
    setDrafts((prev) => ({ ...prev, [c.id]: next }));
    dirty.current[c.id] = next;
  };

  /** Write a quantity into the active session field, keeping milkL (= total) in sync. */
  const updateQty = (c, v) => {
    const r = rowFor(c);
    const val = Math.max(0, toMilli(v) / 1000);
    // A total-only row: the other session keeps the rest of the old total (it was lost before).
    const tot = toMilli(r.milkL) / 1000;
    const totalOnly = tot > 0 && !(toMilli(r.milkMorningL) > 0) && !(toMilli(r.milkEveningL) > 0);
    if (session === 'morning') {
      const e = totalOnly ? Math.max(0, tot - val) : toMilli(r.milkEveningL) / 1000;
      if (totalOnly) return update(c, { milkMorningL: val, milkEveningL: e, milkL: Math.round((val + e) * 1000) / 1000 });
      update(c, { milkMorningL: val, milkL: Math.round((val + e) * 1000) / 1000 });
    } else if (session === 'evening') {
      const m = totalOnly ? Math.max(0, tot - val) : toMilli(r.milkMorningL) / 1000;
      if (totalOnly) return update(c, { milkEveningL: val, milkMorningL: m, milkL: Math.round((m + val) * 1000) / 1000 });
      update(c, { milkEveningL: val, milkL: Math.round((m + val) * 1000) / 1000 });
    } else {
      // Total mode: either Total OR Morning + Evening, never both (same as the Delivery card).
      // Total set -> morning and evening are 0; editing morning/evening later makes the day m + e.
      update(c, { milkL: val, milkMorningL: 0, milkEveningL: 0 });
    }
  };

  const qtyFor = (r) => (session === 'morning' ? r.milkMorningL || 0 : session === 'evening' ? r.milkEveningL || 0 : r.milkL || 0);

  const saveAll = () => {
    // Rows without a saved entry only show the usual litres as a suggestion. Saving them creates
    // entries (= bills) for that day, so ask first when editing the whole day.
    const fresh = active.filter((c) => !saved[c.id] && !drafts[c.id]).length;
    if (!customerId && fresh > 0 && !window.confirm(t('saveAllConfirm').replace('{n}', fresh))) return;
    const isToday = date === todayISO();
    active.forEach((c) => {
      // Whole day: an untouched saved row is left as it is. Today an "Evening left" row stays open
      // (rewriting it cleared the half flag = evening 0 before the evening round). A PAST day:
      // Save all records the whole day, so a half row is closed (evening 0), as before 1.10.57.
      if (!customerId && saved[c.id] && !drafts[c.id] && (isToday || !saved[c.id].half)) return;
      if (!(c.id in bases.current)) bases.current[c.id] = saved[c.id];
      dirty.current[c.id] = rowFor(c);
    });
    flush();
    saveFeedback(true);
  };

  const visible = active.filter((c) => matchesQuery(c, query));

  // Day total = milk sold to customers, from saved / edited rows only (suggestions are not
  // deliveries; supplier rows are milk bought, not sold).
  let totalMl = 0;
  let totalPaneerG = 0;
  active.forEach((c) => {
    if (c.isSupplier || !(drafts[c.id] || saved[c.id])) return;
    const r = rowFor(c);
    if (!r.skip) totalMl += toMilli(r.milkL);
    totalPaneerG += toMilli(r.paneerKg);
  });

  const unsavedCount = active.filter((c) => drafts[c.id]).length;

  const only = customerId ? active[0] : null;

  return (
    <div className="full-overlay" data-testid="day-editor">
      <div className="screen register">
        <header className="screen-head">
          <button type="button" className="btn small ghost" onClick={close}>
            ← {t('back')}
          </button>
          <h1>
            ✏️ {only ? only.name : t('editDayTitle')} · {dmy(date, lang)}
          </h1>
          {!lockDate && (
            <div className="date-nav">
              <button
                className="btn icon"
                disabled={!!minDate && date <= minDate}
                onClick={() => {
                  const p = addDays(date, -1);
                  if (!minDate || p >= minDate) changeDate(p);
                }}
                aria-label={t('prevDay')}
              >
                ◀
              </button>
              <label className="date-pick">
                <span>{dmy(date, lang)}</span>
                <input
                  type="date"
                  value={date}
                  min={minDate || undefined}
                  max={maxD}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v) changeDate(v > maxD ? maxD : minDate && v < minDate ? minDate : v);
                  }}
                />
              </label>
              <button
                className="btn icon"
                disabled={date >= maxD}
                onClick={() => {
                  const n = addDays(date, 1);
                  if (n <= maxD) changeDate(n);
                }}
                aria-label={t('nextDay')}
              >
                ▶
              </button>
            </div>
          )}
          <p className="muted small">
            {day && day.lastEditedBy ? `${t('lastEdited')}: ${day.lastEditedBy}, ${timeHM(day.lastEditedAt)}` : t('nobodyYet')}
            {pendingDays[date] ? ` · ${t('pendingSync')}` : day ? ` · ${t('synced')}` : ''}
          </p>
          {!only && (
            <input className="search" type="search" placeholder={t('search')} value={query} onChange={(e) => setQuery(e.target.value)} />
          )}
          {!only && (
            <p className="day-total">
              {t('dayTotal')}: <b>{fmtQty(totalMl / 1000)} {t('litre')}</b>
              {totalPaneerG > 0 && (
                <>
                  {' '}
                  · {t('paneer')}: <b>{totalPaneerG} {t('gram')}</b>
                </>
              )}
            </p>
          )}
          <div className="chips session-chips" role="tablist" aria-label={t('session')}>
            {['morning', 'evening', 'total'].map((s) => (
              <button
                key={s}
                type="button"
                role="tab"
                aria-selected={session === s}
                className={'btn chip' + (session === s ? ' on' : '')}
                onClick={() => pickSession(s)}
              >
                {t('session_' + s)}
              </button>
            ))}
          </div>
          <p className="muted small">{t('editDayHint')}</p>
        </header>

      {!settings.milkRatePaise && <p className="card warn small">{t('rateMissing')}</p>}
      {active.length === 0 && <p className="empty">{t('noCustomers')}</p>}
      {active.length > 0 && visible.length === 0 && <p className="empty">{t('noResults')}</p>}

      <ul className="rows">
        {visible.map((c) => {
          const r = rowFor(c);
          const s = saved[c.id];
          const status = drafts[c.id] || !s ? 'unsaved' : pendingDays[date] ? 'pending' : 'synced';
          const showPaneer = openPaneer[c.id] || Number(r.paneerKg) > 0;
          return (
            <li key={c.id} className={'row' + (r.skip ? ' skipped' : '')}>
              <div className="row-top">
                <div className="who">
                  <span className={'dot ' + status} title={status === 'unsaved' ? t('notSavedYet') : status === 'pending' ? t('pendingSync') : t('synced')} />
                  <b>{c.name}</b>
                  {c.area && <span className="muted small"> · {c.area}</span>}
                  {isPaused(c, date) && <span className="tag">{t('paused')}</span>}
                  {c.isSupplier && <span className="tag supplier-tag">🏷️ {t('supplier')}</span>}
                  {s && s.updatedBy && <span className="muted tiny"> · {s.updatedBy}</span>}
                </div>
                <button className={'btn toggle' + (r.skip ? ' on' : '')} onClick={() => update(c, { skip: !r.skip })}>
                  {r.skip ? t('skipped') : t('skip')}
                </button>
              </div>
              <div className="row-controls">
                <div className="stepper">
                  <button className="btn step" disabled={r.skip} onClick={() => updateQty(c, (toMilli(qtyFor(r)) - 250) / 1000)}>
                    −
                  </button>
                  <input
                    className="qty"
                    type="number"
                    inputMode="decimal"
                    step="0.25"
                    min="0"
                    disabled={r.skip}
                    value={qtyFor(r)}
                    onChange={(e) => updateQty(c, e.target.value)}
                  />
                  <span className="unit">{t('litre')}</span>
                  <button className="btn step" disabled={r.skip} onClick={() => updateQty(c, (toMilli(qtyFor(r)) + 250) / 1000)}>
                    +
                  </button>
                </div>
                {session !== 'total' && !r.skip && Number(r.milkL) > 0 && !(Number(r.milkMorningL) > 0) && !(Number(r.milkEveningL) > 0) && (
                  <span className="muted small total-only">{t('totalOnlyHint').replace('{q}', `${fmtQty(r.milkL)} ${t('litre')}`)}</span>
                )}
                {showPaneer ? (
                  <PaneerGrams className="paneer" value={r.paneerKg} onChange={(kg) => update(c, { paneerKg: kg })} />
                ) : (
                  <button className="btn small ghost" onClick={() => setOpenPaneer({ ...openPaneer, [c.id]: true })}>
                    + {t('paneer')}
                  </button>
                )}
                <button
                  className={'btn small ghost' + (r.note ? ' has-note' : '')}
                  onClick={() => {
                    const v = window.prompt(t('note'), r.note || '');
                    if (v !== null) update(c, { note: v });
                  }}
                  aria-label={t('note')}
                >
                  📝
                </button>
              </div>
              {r.note && <div className="note muted small">📝 {r.note}</div>}
            </li>
          );
        })}
      </ul>

      <div className="savebar">
        <span className="small">{flash || (unsavedCount ? `${t('notSavedYet')}: ${unsavedCount}` : t('saved'))}</span>
        {only && saved[only.id] && (
          <button
            type="button"
            className="btn danger"
            onClick={() => {
              if (!window.confirm(t('confirmClearEntry').replace('{name}', only.name).replace('{date}', dmy(date, lang)))) return;
              dirty.current = {};
              delete bases.current[only.id];
              clearTimeout(timer.current);
              setDrafts({});
              deleteEntry(fb, date, only.id, displayName);
              saveFeedback(true);
            }}
          >
            {t('clearEntry')}
          </button>
        )}
        <button className="btn primary big" onClick={saveAll} disabled={!active.length}>
          {only ? t('save') : t('saveAll')}
        </button>
      </div>
      </div>
    </div>
  );
}
