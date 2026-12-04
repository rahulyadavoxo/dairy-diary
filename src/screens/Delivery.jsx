// Delivery mode: walk through today's customers in route order, marking each
// delivered. Tapping "Delivered" instantly advances to the next customer.
// One card per customer for the whole day: paneer toggle, morning, evening, total.
// "As usual" fills the usual quantities; "Absent" records that the customer didn't take milk.
// The back button re-opens an earlier customer for corrections.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import PaneerGrams from '../components/PaneerGrams.jsx';
import { useLang } from '../i18n.js';
import { saveEntries, deleteEntry } from '../db.js';
import { playSound } from '../feedback.js';
import { normaliseEntry, takesTwice, emptyHalf, prefillLastDay, withLastDay } from '../entry.js';
import { sortCustomers, isPaused } from './Register.jsx';
import { usualMorning, usualEvening } from './Customers.jsx';
import { todayISO, fmtQty, istParts } from '../format.js';
import { toMilli } from '../billing.js';
import { pushBackHandler } from '../backStack.js';

const step = (v, d) => Math.max(0, (Math.round(Number(v || 0) * 1000) + d) / 1000);

/** A second tap within this time after the card changed is ignored (double-tap guard). */
export const TAP_GUARD_MS = 600;

/** Is this saved entry already delivered for the given round? A total-only entry (no
    morning/evening split) covers the whole day. */
export function deliveredFor(en, session) {
  if (!en || en.skip) return false;
  const total = Number(en.milkL) || 0;
  const m = Number(en.milkMorningL) || 0;
  const e = Number(en.milkEveningL) || 0;
  if (session === 'morning') return m > 0 || (total > 0 && m <= 0 && e <= 0);
  if (session === 'evening') return e > 0 || (total > 0 && m <= 0 && e <= 0);
  return total > 0;
}

/** Whole-day card: done when every round the customer usually takes has milk, or it is a
    total-only entry. A morning entered in the Register keeps the customer on the list for evening. */
export function dayComplete(en, c) {
  if (!en || en.skip) return false;
  // only the morning saved so far: comes back for the evening (not for a once-a-day customer)
  // (an evening already recorded wins over a stale half flag from an offline morning save)
  if (en.half && !((Number(en.milkEveningL) || 0) > 0) && (takesTwice(c) || emptyHalf(en))) return false;
  const m = Number(en.milkMorningL) || 0;
  const e = Number(en.milkEveningL) || 0;
  // paneer only, no milk yet: still on the milk round (v1.10.21)
  if (m <= 0 && e <= 0 && !((Number(en.milkL) || 0) > 0) && (Number(en.paneerKg) || 0) > 0) return false;
  // morning+evening, total-only or a recorded 0 L day (an evening of 0 L = "no evening milk today")
  return true;
}

/** Evening box on the card: what is saved, else empty (null = evening not delivered yet) for a
    customer who takes evening milk, 0 for one who doesn't. */
export function initEvening(en, c) {
  if (en && !en.skip && en.half !== 'morning' && (Number(en.milkMorningL) > 0 || Number(en.milkEveningL) > 0)) return Number(en.milkEveningL) || 0;
  // the usual evening, filled in and editable (user, 15 Oct 2026); clearing the box = evening not
  // delivered yet (morning only, day stays incomplete for a twice-a-day customer)
  return usualEvening(c);
}

/** Delivery format (Settings, farm-wide, user 17 Oct 2026):
    'split' = morning round and evening round separately, 'total' = one Total box only,
    'both'  = morning + evening + total on one card (default, the old behaviour). */
export const DELIVERY_FORMATS = ['split', 'total', 'both'];
export const deliveryFormat = (settings) => (DELIVERY_FORMATS.includes(settings && settings.deliveryFormat) ? settings.deliveryFormat : 'both');
/** Split format (user 17 Oct 2026): before the morning time (Settings, settings.morningUntil
    "HH:MM", default 14:00) only the morning is delivered; after it the card has morning + evening,
    with a morning that is already delivered shown locked (✏️ to edit). */
/** Total-only card: what is saved for the day, else the usual day. */
export function totalInit(en, c) {
  if (en && !en.skip) {
    const m = Number(en.milkMorningL) || 0;
    const e = en.half === 'morning' ? usualEvening(c) : Number(en.milkEveningL) || 0;
    const sum = Math.round((m + e) * 1000) / 1000;
    if (m > 0 || e > 0) return sum;
    if ((Number(en.milkL) || 0) > 0) return Number(en.milkL);
  }
  return usualMorning(c) + usualEvening(c);
}
export const MORNING_UNTIL = '14:00';
export const morningUntil = (settings) => {
  const v = settings && settings.morningUntil;
  return /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(v || '') ? v : MORNING_UNTIL;
};
export const roundFor = (now = new Date(), until = MORNING_UNTIL) => {
  // IST, not the phone's own time zone
  const p = istParts(now);
  const [h, mi] = until.split(':').map(Number);
  return Number(p.hour) * 60 + Number(p.minute) < h * 60 + mi ? 'morning' : 'day';
};

const usualFor = (c, session) =>
  session === 'morning' ? usualMorning(c) : session === 'evening' ? usualEvening(c) : usualMorning(c) + usualEvening(c);

/** Customers on today's round, in route order: active and not paused. Suppliers are included
    (their milk is recorded the same way; billing treats it as milk bought). For a morning/evening
    round only those who take milk in that round (or already got some). */
export function deliveryList(customers, saved, date, session) {
  return sortCustomers(
    customers.filter(
      (c) =>
        c.active !== false &&
        !isPaused(c, date) &&
        (session === 'total' || usualFor(c, session) > 0 || deliveredFor(saved[c.id], session)),
    ),
  );
}

// "Skip" is remembered on this phone for today's round only (it does not write an entry:
// a skip:true entry would zero the other round's milk in the bill).
const skipKey = (date, session) => `dd_deli_skip_${date}_${session}`;
function loadSkips(date, session) {
  try {
    return JSON.parse(localStorage.getItem(skipKey(date, session)) || '{}') || {};
  } catch {
    return {};
  }
}
function saveSkips(date, session, map) {
  try {
    // keep only today's keys
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && k.startsWith('dd_deli_skip_') && !k.startsWith(`dd_deli_skip_${date}_`)) localStorage.removeItem(k);
    }
    localStorage.setItem(skipKey(date, session), JSON.stringify(map));
  } catch {
    /* ignore */
  }
}

function QtyEdit({ label, value, onChange, testId, placeholder, allowEmpty, locked, onUnlock }) {
  if (locked) {
    // already delivered: shown, not editable until the ✏️ is tapped
    return (
      <div className="deli-qty locked" data-testid={testId}>
        {label}
        <div className="locked-row">
          <span className="locked-val" data-testid={testId + '-value'}>
            {fmtQty(Number(value) || 0)} L ✓
          </span>
          <button type="button" className="btn icon-btn" aria-label="edit" data-testid={testId + '-edit'} onClick={onUnlock}>
            ✏️
          </button>
        </div>
      </div>
    );
  }
  return (
    // a <div>, not a <label>: tapping the empty space next to the stepper used to "click" the first
    // button inside the label (−), so taps beside Total zeroed everything (bug, 17 Oct 2026)
    <div className="deli-qty lbl" data-testid={testId}>
      <span>{label}</span>
      <div className="stepper">
        <button type="button" className="btn step" onClick={() => onChange(step(value, -250))}>
          −
        </button>
        <input
          className="qty"
          type="number"
          inputMode="decimal"
          step="0.25"
          min="0"
          value={value == null ? '' : value}
          placeholder={placeholder}
          aria-label={typeof label === 'string' ? label : undefined}
          onChange={(e) => onChange(e.target.value === '' && (placeholder || allowEmpty) ? null : Math.max(0, toMilli(e.target.value) / 1000))}
        />
        <button type="button" className="btn step" onClick={() => onChange(step(value, 250))}>
          +
        </button>
      </div>
    </div>
  );
}

/** Morning + evening boxes with lines joining into one read-only total box (user 17 Oct 2026).
    When the Total is typed instead (fromTotal), the morning/evening lines go and one line runs
    from the Total box into it. Lines are drawn from the measured stepper positions. */
function SumJoin({ children, total, fromTotal = false, t }) {
  const ref = useRef(null);
  const [geo, setGeo] = useState(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const measure = () => {
      const base = el.getBoundingClientRect();
      const st = [...el.querySelectorAll('.sum-boxes .stepper')].map((x) => x.getBoundingClientRect());
      const boxEl = el.querySelector('.sum-box');
      if (!boxEl || st.length < 2 || !base.width) return;
      const box = boxEl.getBoundingClientRect();
      const mid = (r) => Math.round(r.top + r.height / 2 - base.top);
      const g = {
        w: Math.round(base.width),
        h: Math.round(base.height),
        x0: Math.round(Math.max(...st.map((r) => r.right)) - base.left + 6),
        bx: Math.round(box.left - base.left),
        bh: Math.round(box.height),
        ys: st.map(mid),
      };
      setGeo((prev) => (JSON.stringify(prev) === JSON.stringify(g) ? prev : g));
    };
    measure();
    window.addEventListener('resize', measure);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (ro) ro.observe(el);
    return () => {
      window.removeEventListener('resize', measure);
      if (ro) ro.disconnect();
    };
  });
  const ym = geo ? Math.round((geo.ys[0] + geo.ys[1]) / 2) : null;
  let path = '';
  if (geo) {
    const xb = Math.round((geo.x0 + geo.bx) / 2);
    path =
      fromTotal && geo.ys.length > 2
        ? `M${geo.x0} ${geo.ys[2]} H${xb} V${ym} H${geo.bx}`
        : `M${geo.x0} ${geo.ys[0]} H${xb} V${geo.ys[1]} H${geo.x0} M${xb} ${ym} H${geo.bx}`;
  }
  return (
    <div className={'sum-join' + (fromTotal ? ' from-total' : '')} ref={ref} data-from={fromTotal ? 'total' : 'me'}>
      <div className="sum-boxes">{children}</div>
      <div className="sum-right">
        <div className="sum-box" data-testid="sum-box" style={geo ? { top: ym - geo.bh / 2 } : undefined}>
          <small>{t('session_total')}</small>
          {fmtQty(total)} L
        </div>
      </div>
      {geo && (
        <svg className="sum-lines" width={geo.w} height={geo.h} aria-hidden="true">
          <path d={path} fill="none" strokeWidth="2.5" strokeLinejoin="round" />
        </svg>
      )}
    </div>
  );
}

/** A big on/off bar (used for Paneer and "Everyone's usual"). */
export function ToggleBar({ label, on, onChange, testId }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      data-testid={testId}
      className={'toggle-bar' + (on ? ' on' : '')}
      onClick={() => onChange(!on)}
    >
      <span>{label}</span>
      <span className="switch" aria-hidden="true">
        <span className="knob" />
      </span>
    </button>
  );
}

// One card per customer for the whole day: Paneer (toggle, rarely sold) on top, then morning,
// evening and the day's total. "As usual" (left) / "Delivered" (right); "Absent" = didn't take today.
function DeliveryCard({ c, initM, initE, initT, initPaneer, morningSaved, onDelivered, onAbsent, onBack, canGoBack, lastDay = false, format = 'both', session = 'total', morningLocked = false, twice }) {
  // twice a day: from the customer's profile (a "Same as last day" copy with yesterday's evening 0
  // must not turn a twice-a-day customer into a once-a-day one)
  const isTwice = twice === undefined ? takesTwice(c) : twice;
  const usualKey = lastDay ? 'sameAsLastDay' : 'asUsual';
  const { t } = useLang();
  const [m, setM] = useState(initM);
  const [e, setE] = useState(initE);
  // Total box: > 0 means "total only" (morning and evening are 0). Editing morning or evening
  // clears it again and the day is morning + evening.
  const [tot, setTot] = useState(initT || 0);
  const [paneerOn, setPaneerOn] = useState(initPaneer > 0);
  const [paneer, setPaneer] = useState(initPaneer);
  const pp = paneerOn ? paneer : 0;
  // Once morning or evening is changed by hand, "As usual" is hidden: Delivered saves what's typed.
  const [edited, setEdited] = useState(false);
  const editM = (v) => {
    setM(v);
    setTot(0);
    setEdited(true);
  };
  const editE = (v) => {
    setE(v);
    setTot(0);
    setEdited(true);
  };
  const editT = (v) => {
    setTot(v);
    setM(0);
    setE(0);
    // A typed Total hides "As usual" too (it ignored the Total and saved the usual quantity).
    setEdited(true);
  };
  const sum = Math.round((Number(m || 0) + Number(e || 0)) * 1000) / 1000;
  const total = tot > 0 ? tot : sum;
  const usual = usualMorning(c) + usualEvening(c);
  // Evening left empty (null) = only the morning is delivered now; the day stays incomplete and
  // the customer comes back for the evening. A Total, or morning + evening, completes the day.
  // 'total' format: one box; 'split' format: only this round's box (deliver() keeps the other round).
  const round = format === 'split' ? (session === 'morning' ? 'morning' : 'day') : null;
  const [mLock, setMLock] = useState(morningLocked);
  const deliverNow = () => {
    if (format === 'total') return onDelivered({ milkMorningL: 0, milkEveningL: 0, milkL: tot || 0, paneerKg: pp, half: null }, 'delivered');
    if (round === 'morning') return onDelivered({ milkMorningL: m || 0, paneerKg: pp }, 'delivered');
    if (round === 'day') return onDelivered({ milkMorningL: m || 0, milkEveningL: e || 0, paneerKg: pp, half: null }, 'delivered');
    return onDelivered(
      tot > 0
        ? { milkMorningL: 0, milkEveningL: 0, milkL: tot, paneerKg: pp, half: null }
        : { milkMorningL: m || 0, milkEveningL: e || 0, paneerKg: pp, half: e == null && (m || 0) > 0 && isTwice ? 'morning' : null },
      'delivered',
    );
  };
  // "As usual" fills the round being delivered now: the morning on the first visit (evening still
  // to come), the evening when the morning is already saved.
  const asUsual = () => {
    if (format === 'total') return onDelivered({ milkMorningL: 0, milkEveningL: 0, milkL: usual, paneerKg: pp, half: null }, 'usual');
    if (round === 'morning') return onDelivered({ milkMorningL: usualMorning(c), paneerKg: pp }, 'usual');
    if (round === 'day') return onDelivered({ milkMorningL: mLock || morningLocked ? m || 0 : usualMorning(c), milkEveningL: usualEvening(c), paneerKg: pp, half: null }, 'usual');
    return onDelivered(
      morningSaved
        ? { milkMorningL: m || 0, milkEveningL: usualEvening(c), paneerKg: pp, half: null }
        // As usual = the usual evening too, unless the evening box was cleared (null = evening still
        // to come). Not `e`: in review (Back from Absent / a total-only entry) the box holds 0.
        : { milkMorningL: usualMorning(c), milkEveningL: e == null ? 0 : usualEvening(c), paneerKg: pp, half: e == null && usualMorning(c) > 0 && isTwice ? 'morning' : null },
      'usual',
    );
  };
  const editTotalOnly = (v) => {
    setTot(v);
    setEdited(true);
  };
  const shownUsual = round === 'morning' ? usualMorning(c) : usual;
  const shownTotal = format === 'total' ? Number(tot) || 0 : round === 'morning' ? Number(m) || 0 : total;

  return (
    <div className="card deli-card">
      <h2>
        {c.name}
        {c.isSupplier && <span className="tag supplier-tag"> 🏷️ {t('supplier')}</span>}
        {c.area && <span className="muted small"> · {c.area}</span>}
      </h2>
      <ToggleBar label={'🧀 ' + t('paneer')} on={paneerOn} onChange={setPaneerOn} testId="paneer-toggle" />
      {paneerOn && <PaneerGrams label={t('paneer') + ' (' + t('gram') + ')'} value={paneer} onChange={setPaneer} testId="paneer-qty" />}
      {format === 'both' && (
        <>
          <SumJoin total={total} fromTotal={tot > 0} t={t}>
            <QtyEdit label={t('session_morning')} value={m} onChange={editM} testId="qty-morning" />
            <QtyEdit label={t('session_evening')} value={e} onChange={editE} testId="qty-evening" allowEmpty={isTwice} />
            <QtyEdit label={t('session_total')} value={tot} onChange={editT} testId="qty-total" />
          </SumJoin>
        </>
      )}
      {round === 'morning' && <QtyEdit label={'🌅 ' + t('session_morning')} value={m} onChange={editM} testId="qty-morning" />}
      {round === 'day' && (
        <SumJoin total={total} t={t}>
          <QtyEdit label={'🌅 ' + t('session_morning')} value={m} onChange={editM} testId="qty-morning" locked={mLock} onUnlock={() => setMLock(false)} />
          <QtyEdit label={'🌙 ' + t('session_evening')} value={e ?? 0} onChange={editE} testId="qty-evening" />
        </SumJoin>
      )}
      {format === 'total' && <QtyEdit label={t('session_total')} value={tot} onChange={editTotalOnly} testId="qty-total" />}
      {format === 'both' || round === 'day' ? (
        <p className="deli-total muted small" data-testid="deli-total">
          {t(usualKey)}: {fmtQty(shownUsual)} {t('litre')}
        </p>
      ) : (
        <p className="deli-total" data-testid="deli-total">
          {round === 'morning' ? t('session_morning') : t('session_total')}: <b>{fmtQty(shownTotal)} {t('litre')}</b>
          <span className="muted small"> · {t(usualKey)}: {fmtQty(shownUsual)} {t('litre')}</span>
        </p>
      )}
      <div className="form-actions">
        {!edited && (
          <button type="button" className="btn big" onClick={asUsual} data-testid="as-usual-btn">
            {t(usualKey)}
          </button>
        )}
        <button type="button" className="btn primary big" onClick={deliverNow}>
          {t('delivered')}
        </button>
      </div>
      <div className="form-actions">
        {canGoBack && (
          <button type="button" className="btn big" onClick={onBack}>
            ← {t('back')}
          </button>
        )}
        <button type="button" className="btn absent big" onClick={onAbsent}>
          {t('absent')}
        </button>
      </div>
    </div>
  );
}

// "Everyone's usual" can be switched off again: what it wrote is undone from this snapshot
// ({customerId: previous entry | null}), kept on this phone for today.
const allUsualKey = (date) => `dd_deli_allusual_${date}`;
function loadAllUsual(date) {
  try {
    return JSON.parse(localStorage.getItem(allUsualKey(date)) || 'null');
  } catch {
    return null;
  }
}
function saveAllUsual(date, snap) {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && k.startsWith('dd_deli_allusual_') && k !== allUsualKey(date)) localStorage.removeItem(k);
    }
    if (snap) localStorage.setItem(allUsualKey(date), JSON.stringify(snap));
    else localStorage.removeItem(allUsualKey(date));
  } catch {
    /* ignore */
  }
}

export default function Delivery(props) {
  const { t } = useLang();
  const format = deliveryFormat(props.settings);
  const until = morningUntil(props.settings);
  const [round, setRound] = useState(() => roundFor(new Date(), until));
  const [, setDay] = useState(() => todayISO());
  // the morning time passes while the screen is open -> switch to the whole-day card;
  // midnight passes -> a fresh round for the new date (re-render picks up todayISO()).
  useEffect(() => {
    const tick = () => {
      setRound(roundFor(new Date(), until));
      setDay(todayISO());
    };
    tick();
    const id = setInterval(tick, 30000);
    return () => clearInterval(id);
  }, [until]);
  // 'both' / 'total': one round for the whole day (Rahul 2026-10-14). 'split': a morning round and
  // an evening round, switchable at the top (each round is its own list, so it remounts).
  const session = format === 'split' && round === 'morning' ? 'morning' : 'total';
  // A new day = a fresh round: doneNow / skipped / history / allUsual belong to one date, and every
  // write of the round uses the date its state belongs to.
  const date = todayISO();
  // midnight check at tap time: a write that would land on yesterday re-renders on the new date instead
  const dayChanged = () => {
    const now = todayISO();
    if (now === date) return false;
    setDay(now);
    return true;
  };
  return <DeliveryRound key={date + format + session} {...props} date={date} session={session} format={format} until={until} t={t} dayChanged={dayChanged} />;
}

function DeliveryRound({ fb, customers, days, settings, displayName, onBack, date, session, format = 'both', until = MORNING_UNTIL, t, dayChanged = () => false }) {
  const split = format === 'split';
  const roundOnly = split && session === 'morning'; // morning-only round (before the morning time)
  /** Split, after the morning time: a morning already recorded today is shown locked. */
  const morningDone = (en) => !!en && !en.skip && (en.half === 'morning' || (Number(en.milkMorningL) || 0) > 0);
  const day = days[date] || null;
  const saved = (day && day.entries) || {};
  const prefilled = useMemo(
    () => customers.map((c) => (prefillLastDay(c) ? withLastDay(c, days, date) : c)),
    [customers, days, date],
  );
  // "Twice a day" is decided from the profile too, not only from the prefilled copy: with
  // "Same as last day" yesterday's evening 0 made a twice-a-day customer look once-a-day, so a
  // split morning Absent / As usual closed the whole day and the evening was never recorded.
  const profile = useMemo(() => Object.fromEntries(customers.map((c) => [c.id, c])), [customers]);
  const twiceC = (c) => (takesTwice(c) ? c : profile[c.id] && takesTwice(profile[c.id]) ? profile[c.id] : c);
  const twice = (c) => takesTwice(twiceC(c));
  const lastDay = prefilled.length > 0 && prefilled.every((c) => prefillLastDay(c));
  const list = useMemo(() => deliveryList(prefilled, saved, date, session), [prefilled, saved, date, session]);
  const byId = useMemo(() => Object.fromEntries(list.map((c) => [c.id, c])), [list]);
  const [skipped, setSkippedState] = useState(() => loadSkips(date, session));
  const setSkipped = (fn) =>
    setSkippedState((s) => {
      const n = fn(s);
      saveSkips(date, session, n);
      return n;
    });
  const [doneNow, setDoneNow] = useState({}); // id -> { base: saved entry at tap } delivered here, until the listener catches up
  const [history, setHistory] = useState([]); // [{id, m, e, p}] delivered, in order
  const [review, setReview] = useState(null); // {id, m, e, p, pos} | null — re-editing history[pos]
  const lastTap = useRef(0);

  /** Run an action unless the previous one was less than TAP_GUARD_MS ago (the next card
      appears under the finger, so a double tap used to mark the next customer too). */
  const guarded = (fn) => (...args) => {
    const now = Date.now();
    if (now - lastTap.current < TAP_GUARD_MS) return;
    lastTap.current = now;
    fn(...args);
  };

  // Hardware back button exits review mode first (before leaving delivery)
  useEffect(() => {
    if (!review) return;
    return pushBackHandler(() => setReview(null));
  }, [review]);

  // Done for this round: delivered now or earlier, or marked "didn't take" for the whole day in the register.
  // Paneer alone is not a milk delivery: a paneer-only "Delivered" is remembered via `skipped`.
  // Morning round: a half:'morning' entry means the morning round was done, even with 0 L (only the
  // split morning round writes one with no milk = Absent in the morning), so another phone hides it too.
  const morningRoundDone = (en) => deliveredFor(en, 'morning') || (!!en && !en.skip && en.half === 'morning');
  const roundDone = (en, c) => (roundOnly ? morningRoundDone(en) : dayComplete(en, twiceC(c)));
  // The saved entry decides once it is there (follows the other phone, a morning-only save,
  // Clear entry); doneNow only bridges the moment before the listener catches up.
  const caughtUp = (c) => !doneNow[c.id] || (saved[c.id] || null) !== doneNow[c.id].base;
  const isDelivered = (c) => (!caughtUp(c) ? true : saved[c.id] ? roundDone(saved[c.id], c) || !!saved[c.id].skip : false);
  const remaining = list.filter((c) => !isDelivered(c) && (!skipped[c.id] || (!roundOnly && emptyHalf(saved[c.id]))));
  const done = list.length - remaining.length;
  const current = review ? byId[review.id] : remaining[0];
  const canGoBack = review ? review.pos > 0 : history.length > 0;

  // Seed history from already-delivered customers (e.g. after an app restart) so Back works for them too.
  useEffect(() => {
    if (history.length === 0) {
      const seeded = list
        .filter((c) => roundDone(saved[c.id], c) || !!(saved[c.id] && saved[c.id].skip) || (!!skipped[c.id] && (Number(saved[c.id] && saved[c.id].paneerKg) || 0) > 0))
        .map((c) => {
          const en = saved[c.id] || {};
          if (en.skip) return { id: c.id, m: 0, e: 0, p: 0, total: 0, absent: true };
          return { id: c.id, m: en.milkMorningL || 0, e: en.milkEveningL || 0, p: en.paneerKg || 0, total: en.milkL || 0 };
        });
      if (seeded.length) setHistory(seeded);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done]);

  const deliver = (c, raw) => {
    if (dayChanged()) return;
    // Merge with what is already saved for today so delivering one session never wipes the
    // other session's milk (e.g. evening delivery must keep the morning quantity) or the note.
    const prev = saved[c.id] || {};
    const merged = { ...raw };
    if (split && session === 'morning') {
      // evening still to come for a twice-a-day customer (unless an evening is already saved)
      const hasEvening = !prev.skip && prev.half !== 'morning' && (Number(prev.milkEveningL) || 0) > 0;
      merged.half = !hasEvening && twice(c) ? 'morning' : null;
      if (!hasEvening) merged.milkEveningL = 0;
    }
    if (split && prev.skip) {
      merged.milkMorningL = merged.milkMorningL || 0;
      merged.milkEveningL = merged.milkEveningL || 0;
    }
    if (session === 'morning' && prev.milkEveningL != null && !(split && merged.half === 'morning')) merged.milkEveningL = Number(prev.milkEveningL) || 0;
    if (session === 'evening' && prev.milkMorningL != null && !prev.skip) merged.milkMorningL = Number(prev.milkMorningL) || 0;
    // A total-only entry from earlier (no split): keep that milk in the other session's slot.
    const prevTotalOnly = (Number(prev.milkL) || 0) > 0 && !(Number(prev.milkMorningL) > 0) && !(Number(prev.milkEveningL) > 0);
    if (prevTotalOnly && !prev.skip) {
      if (session === 'morning') merged.milkEveningL = Number(prev.milkL);
      if (session === 'evening') merged.milkMorningL = Number(prev.milkL);
    }
    // money #6: keep the milk rate this day was saved at (a mid-day rate change must not reprice the morning)
    const entry = normaliseEntry(c, { ...merged, milkRatePaise: prev.milkRatePaise, paneerRatePaise: prev.paneerRatePaise, skip: false, note: prev.note || '' }, settings);
    // Which round this save owns (two phones, one offline, must not wipe each other's round):
    // the split morning round owns only the morning; after the morning time, with the morning
    // already recorded and unchanged, the card only records the evening.
    const own = roundOnly ? 'morning'
      : split && morningDone(prev) && Number(entry.milkMorningL) === (Number(prev.milkMorningL) || 0) ? 'evening' : undefined;
    saveEntries(fb, date, { [c.id]: entry }, displayName, { [c.id]: saved[c.id] }, own);
    const item = { id: c.id, m: entry.milkMorningL, e: entry.half === 'morning' ? null : entry.milkEveningL, p: entry.paneerKg || 0, total: entry.milkL };
    if (!deliveredFor(entry, session) && !((entry.paneerKg || 0) > 0)) {
      // Nothing delivered in this round (0 L): move on instead of showing the same customer forever.
      setSkipped((s) => ({ ...s, [c.id]: true }));
      if (review) setHistory((h) => h.filter((_, i) => i !== review.pos));
    } else {
      // paneer only (no milk): remember it on this phone so the card does not come back
      if (!deliveredFor(entry, session)) setSkipped((s) => ({ ...s, [c.id]: true }));
      if (review) setHistory((h) => h.map((x, i) => (i === review.pos ? item : x)));
      else {
        setDoneNow((d) => ({ ...d, [c.id]: { base: saved[c.id] || null } }));
        setHistory((h) => [...h, item]);
      }
    }
    setReview(null);
  };

  // Absent: didn't take milk today (the register's "didn't take" for the whole day).
  const markAbsent = (c) => {
    if (dayChanged()) return;
    if (roundOnly && twice(c)) {
      // only the morning: a whole-day skip would also block the evening.
      // Paneer already recorded for the day stays (Absent is about milk only).
      const pv = saved[c.id] || {};
      deliver(c, { milkMorningL: 0, paneerKg: Number(pv.paneerKg) || 0 });
      return;
    }
    // A once-a-day customer has no other round: Absent in the morning round = Absent for the day
    // (a 0 L non-skip entry made the card come back, prefilled, after the morning time).
    // A saved morning stays on Absent in every format (it erased delivered milk in 'both'/'total').
    // Also after Back (review): a morning saved before this card stays (✏️ to set it to 0).
    const prevEn = saved[c.id];
    const keepMorning = (split || (prevEn && prevEn.half === 'morning')) && morningDone(prevEn) &&
      (!review || (split && !roundOnly && Number(prevEn.milkMorningL) > 0));
    if (keepMorning) {
      // after the morning time: the morning already delivered stays, evening = 0
      deliver(c, { milkMorningL: Number(prevEn.milkMorningL) || 0, milkEveningL: 0, paneerKg: Number(prevEn.paneerKg) || 0, half: null });
      return;
    }
    const prev = saved[c.id] || {};
    // Absent = no milk; paneer already recorded for the day (and its rate) is kept, not wiped.
    const entry = normaliseEntry(c, { milkMorningL: 0, milkEveningL: 0, paneerKg: Number(prev.paneerKg) || 0, paneerRatePaise: prev.paneerRatePaise, skip: true, milkRatePaise: prev.milkRatePaise, note: prev.note || '' }, settings);
    saveEntries(fb, date, { [c.id]: entry }, displayName, { [c.id]: saved[c.id] });
    const item = { id: c.id, m: 0, e: 0, p: entry.paneerKg || 0, total: 0, absent: true };
    if (review) setHistory((h) => h.map((x, i) => (i === review.pos ? item : x)));
    else {
      setDoneNow((d) => ({ ...d, [c.id]: { base: saved[c.id] || null } }));
      setHistory((h) => [...h, item]);
    }
    setReview(null);
  };

  const goBack = () => {
    const pos = review ? review.pos - 1 : history.length - 1;
    if (pos < 0 || !history[pos]) return;
    setReview({ ...history[pos], pos });
  };

  const [allUsual, setAllUsualState] = useState(() => loadAllUsual(date));
  const setAllUsual = (snap) => {
    saveAllUsual(date, snap);
    setAllUsualState(snap);
  };

  const deliverAllUsual = () => {
    if (dayChanged()) return;
    const rows = {};
    const now = {};
    const snap = {};
    remaining.forEach((c) => {
      const prev = saved[c.id] || {};
      // keep a round that is already recorded (e.g. morning entered in the Register)
      const pm = Number(prev.milkMorningL) || 0;
      const pe = Number(prev.milkEveningL) || 0;
      let raw = { milkMorningL: pm > 0 ? pm : usualMorning(c), milkEveningL: pe > 0 ? pe : usualEvening(c) };
      if (format === 'total') raw = { milkMorningL: 0, milkEveningL: 0, milkL: usualMorning(c) + usualEvening(c) };
      if (split && session === 'morning') {
        const hasE = prev.half !== 'morning' && pe > 0;
        raw = { milkMorningL: usualMorning(c), milkEveningL: hasE ? pe : 0, half: !hasE && twice(c) ? 'morning' : null };
      }
      if (split && session === 'total') raw = { milkMorningL: morningDone(prev) ? pm : usualMorning(c), milkEveningL: pe > 0 && prev.half !== 'morning' ? pe : usualEvening(c), half: null };
      rows[c.id] = normaliseEntry(c, { ...raw, milkRatePaise: prev.milkRatePaise, paneerRatePaise: prev.paneerRatePaise, paneerKg: prev.paneerKg || 0, skip: false, note: prev.note || '' }, settings);
      snap[c.id] = { prev: saved[c.id] || null, wrote: rows[c.id] };
      now[c.id] = { base: saved[c.id] || null };
    });
    if (Object.keys(rows).length) {
      saveEntries(fb, date, rows, displayName, saved, roundOnly ? 'morning' : undefined);
      setDoneNow((d) => ({ ...d, ...now }));
      setAllUsual(snap);
    }
  };

  // Switching "Everyone's usual" off puts back exactly what was there before it.
  const undoAllUsual = () => {
    const all = allUsual || {};
    const same = (a, b) =>
      !!a &&
      !!b &&
      !a.skip &&
      !b.skip &&
      Number(a.milkL || 0) === Number(b.milkL || 0) &&
      Number(a.milkMorningL || 0) === Number(b.milkMorningL || 0) &&
      Number(a.milkEveningL || 0) === Number(b.milkEveningL || 0) &&
      Number(a.paneerKg || 0) === Number(b.paneerKg || 0);
    // Only undo customers still exactly as the toggle wrote them: a correction made since then
    // (Back + edit, Absent, or on another phone) stays.
    const snap = {};
    Object.entries(all).forEach(([id, v]) => {
      const rec = v && typeof v === 'object' && 'wrote' in v ? v : { prev: v, wrote: null }; // 1.10.4 snapshots
      const now = saved[id];
      // (!now / same as prev: the listener has not caught up with the toggle's write yet)
      const untouched = !rec.wrote || same(now, rec.wrote) || (!now && !rec.prev) || same(now, rec.prev);
      if (untouched) snap[id] = rec.prev;
    });
    const restore = {};
    Object.entries(snap).forEach(([id, prev]) => {
      if (prev) restore[id] = prev;
      else deleteEntry(fb, date, id, displayName);
    });
    if (Object.keys(restore).length) saveEntries(fb, date, restore, displayName);
    setDoneNow((d) => {
      const n = { ...d };
      Object.keys(snap).forEach((id) => delete n[id]);
      return n;
    });
    const ids = new Set(Object.keys(snap));
    setHistory((h) => h.filter((x) => !ids.has(x.id)));
    setAllUsual(null);
  };

  return (
    <div className="screen">
      <header className="screen-head">
        <h1>
          🚚 {t('deliveryTitle')} <span className="muted small">({done}/{list.length})</span>
        </h1>
        {split && (
          <p className="round-label" data-testid={'round-' + (roundOnly ? 'morning' : 'day')}>
            {roundOnly ? '🌅 ' + t('roundMorningUntil').replace('{time}', until) : '🌅 + 🌙 ' + t('roundDay')}
          </p>
        )}
        {!settings.milkRatePaise && <p className="card warn small">{t('rateMissing')}</p>}
        {!review && (remaining.length > 0 || allUsual) && (
          <ToggleBar
            label={t(lastDay ? 'markAllLastDay' : 'markAllUsual')}
            on={!!allUsual}
            onChange={guarded((v) => (v ? deliverAllUsual() : undoAllUsual()))}
            testId="all-usual-toggle"
          />
        )}
      </header>
      {list.length === 0 ? (
        <div className="center-screen">
          <p className="empty">{t('noCustomers')}</p>
          <button type="button" className="btn primary big" onClick={onBack}>
            ← {t('back')}
          </button>
        </div>
      ) : remaining.length === 0 && !review ? (
        <div className="center-screen">
          <h2>{t('deliveryDone')}</h2>
          {canGoBack && (
            <button type="button" className="btn big" onClick={guarded(goBack)}>
              ← {t('deliveryEditLast')}
            </button>
          )}
          <button type="button" className="btn primary big" onClick={onBack}>
            ← {t('back')}
          </button>
        </div>
      ) : (
        current && (
          <DeliveryCard
            key={current.id + (review ? '-review-' + review.pos : '') + ':' + (saved[current.id]?.updatedAt || 0)}
            c={current}
            initM={
              review
                ? review.m || 0
                : split && !roundOnly && morningDone(saved[current.id])
                  ? Number(saved[current.id].milkMorningL) || 0
                  : Number(saved[current.id]?.milkMorningL) || usualMorning(current)
            }
            initE={
              review
                ? review.e ?? null
                : split
                  ? Number(saved[current.id]?.half !== 'morning' && !saved[current.id]?.skip && saved[current.id]?.milkEveningL) || usualEvening(current)
                  : initEvening(saved[current.id], current)
            }
            morningSaved={!review && !!saved[current.id] && saved[current.id].half === 'morning' && twice(current) && !emptyHalf(saved[current.id])}
            initT={
              format === 'total'
                ? review
                  ? review.total || (review.m || 0) + (review.e || 0)
                  : totalInit(saved[current.id], current)
                : review && !((review.m || 0) + (review.e || 0))
                  ? review.total || 0
                  : 0
            }
            format={format}
            session={session}
            morningLocked={split && !roundOnly && !review && morningDone(saved[current.id])}
            twice={twice(current)}
            initPaneer={review ? review.p || 0 : Number(saved[current.id]?.paneerKg) || 0}
            onDelivered={guarded((raw, kind) => {
              playSound(kind || 'delivered');
              deliver(current, raw);
            })}
            onAbsent={guarded(() => {
              playSound('absent');
              markAbsent(current);
            })}
            onBack={guarded(goBack)}
            canGoBack={canGoBack}
            lastDay={prefillLastDay(current)}
          />
        )
      )}
      {remaining.length > 0 && !review && (
        <p className="muted small">
          {remaining.length} {t('deliveryLeft')}
        </p>
      )}
    </div>
  );
}
