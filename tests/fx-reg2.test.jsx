// fx-reg2: Absent keeps paneer, old pause doesn't block saves, one-round writes never wipe the
// other round (two phones, one offline), past-day rates, withLastDay for usualL-only profiles.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
vi.mock('@capacitor/app', () => ({ App: { addListener: () => Promise.resolve({ remove: () => {} }), minimizeApp: async () => {} } }));
vi.mock('../src/feedback.js', () => ({ playSound: () => {}, vibrateFail: () => {}, saveFeedback: (ok) => ok }));
vi.mock('../src/billCache.js', () => ({ getCachedPhoto: vi.fn(async () => null), putCachedPhoto: vi.fn(), deleteCachedPhoto: vi.fn() }));
vi.mock('../src/octoberImport.js', () => ({
  OCT_IMPORT: { '2026-10-01': { Asha: 2 }, '2026-10-02': { Asha: 2 } },
  IMPORT_DATES: ['2026-10-01', '2026-10-02'],
  parseImportValue: (v) => (v == null || v === 'X' ? null : { milkL: Number(v) }),
}));
const fmt = vi.hoisted(() => ({ today: null }));
vi.mock('../src/format.js', async (orig) => {
  const m = await orig();
  return { ...m, todayISO: () => fmt.today || m.todayISO() };
});

import { LangContext, makeT, STRINGS } from '../src/i18n.js';
import { todayISO } from '../src/format.js';
import { entryChanges, fixHalf } from '../src/db.js';
import { entryCharge } from '../src/billing.js';
import { withLastDay, pastRateSnapshot, entryComplete, eveningLeft } from '../src/entry.js';
import Delivery, { TAP_GUARD_MS, dayComplete } from '../src/screens/Delivery.jsx';
import DayEditor from '../src/screens/Register.jsx';
import ImportReview from '../src/screens/ImportReview.jsx';
import { CustomerForm, resetCustomersView } from '../src/screens/Customers.jsx';

const en = STRINGS.en;
const settings = { milkRatePaise: 6000, paneerRatePaise: 40000 };
const wrap = (ui) => <LangContext.Provider value={{ lang: 'en', t: makeT('en'), setLang: () => {} }}>{ui}</LangContext.Provider>;
function mkFb() {
  const writes = [];
  const ref = (...parts) => ({ path: parts.filter((p) => typeof p === 'string').join('/'), id: parts[parts.length - 1] });
  return {
    writes, farmId: 'f', db: {}, auth: { currentUser: {} }, authMod: { updateProfile: vi.fn(async () => {}) },
    fsMod: {
      doc: (...a) => (a.length === 1 ? { path: a[0].path + '/new', id: 'new' } : ref(...a.slice(1))),
      collection: (...a) => ref(...a.slice(1)),
      setDoc: vi.fn(async (r, data) => writes.push({ path: r.path, data })),
      updateDoc: vi.fn(async (r, data) => writes.push({ path: r.path, data, update: true })),
      deleteField: () => 'DEL',
      writeBatch: () => ({ update: () => {}, set: () => {}, commit: async () => {} }),
      increment: (n) => n,
    },
  };
}
const dayWrites = (fb) => fb.writes.filter((w) => w.path.includes('/days/'));
const lastEntry = (fb, id) => dayWrites(fb).at(-1).data.entries[id];
const twice = { id: 'c1', name: 'Asha', order: 10, usualMorningL: 1, usualEveningL: 1.5 };
let now = 1_000_000;
let errSpy;
beforeEach(() => {
  cleanup(); localStorage.clear(); resetCustomersView(); now = 1_000_000; fmt.today = null;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });
const tap = (el) => { now += TAP_GUARD_MS + 1; fireEvent.click(el); };
const dprops = (fb, customers, extra = {}, days = {}) => ({ fb, customers, days, settings: { ...settings, ...extra }, displayName: 'x', onBack: () => {} });

describe('1: Absent keeps the paneer already recorded that day', () => {
  it('whole-day Absent: paneer (and its rate) stay', () => {
    const T = todayISO();
    const fb = mkFb();
    const base = { milkL: 0, milkMorningL: 0, milkEveningL: 0, paneerKg: 0.5, paneerRatePaise: 38000, skip: false, half: null };
    render(wrap(<Delivery {...dprops(fb, [twice], {}, { [T]: { entries: { c1: base } } })} />));
    tap(screen.getByText(en.absent));
    const w = lastEntry(fb, 'c1');
    expect(w.skip).toBe(true);
    expect(w.paneerKg === undefined || w.paneerKg === 0.5).toBe(true); // never 0
    const server = { ...base, ...w };
    expect(server).toMatchObject({ skip: true, paneerKg: 0.5, paneerRatePaise: 38000 });
    expect(entryCharge(server, twice, settings)).toMatchObject({ milkMl: 0, paneerG: 500, paneerPaise: 19000 });
  });
  it('split morning round Absent: paneer stays', () => {
    const T = todayISO();
    const fb = mkFb();
    const base = { milkL: 0, milkMorningL: 0, milkEveningL: 0, paneerKg: 0.25, paneerRatePaise: 40000, skip: false, half: null };
    render(wrap(<Delivery {...dprops(fb, [twice], { deliveryFormat: 'split', morningUntil: '23:59' }, { [T]: { entries: { c1: base } } })} />));
    tap(screen.getByText(en.absent));
    const w = lastEntry(fb, 'c1');
    expect(w.paneerKg === undefined || w.paneerKg === 0.25).toBe(true);
    expect({ ...base, ...w }).toMatchObject({ paneerKg: 0.25, paneerRatePaise: 40000, milkMorningL: 0, half: 'morning' });
  });
});

const cform = (fb, initial) => wrap(<CustomerForm fb={fb} initial={initial} nextOrder={90} settings={settings} days={{}} customers={[initial]} histOk onDone={() => {}} />);
const custWrites = (fb) => fb.writes.filter((w) => w.path.includes('/customers/'));
describe('2: an old, finished pause does not block other edits', () => {
  const c = { id: 'c1', name: 'Asha', usualMorningL: 0.5, usualEveningL: 0.5, order: 10, active: true, pauseFrom: '2026-10-01', pauseTo: '2026-10-05' };
  it('new phone number saves', () => {
    fmt.today = '2026-11-04';
    const fb = mkFb();
    render(cform(fb, c));
    fireEvent.change(document.querySelector('input[type="tel"]'), { target: { value: '9876543210' } });
    fireEvent.click(screen.getByText(en.save));
    expect(screen.queryByText(en.pausePast)).toBeNull();
    const w = custWrites(fb).at(-1);
    expect(w.data.phone).toBe('9876543210');
    expect(w.data.pauseFrom).toBeUndefined(); // untouched pause not re-sent
  });
  it('editing the pause start into the past is still refused', () => {
    fmt.today = '2026-11-04';
    const fb = mkFb();
    render(cform(fb, c));
    fireEvent.change(screen.getByTestId('pause-to'), { target: { value: '2026-11-10' } });
    fireEvent.click(screen.getByText(en.save));
    expect(screen.getByText(en.pausePast)).toBeTruthy();
  });
});

describe('3: one round never wipes the other round (two phones, one offline)', () => {
  it('new entry, morning round: evening is not written as 0', () => {
    const w = entryChanges(undefined, { milkL: 2, milkMorningL: 2, milkEveningL: 0, paneerKg: 0, half: 'morning', skip: false, note: '', milkRatePaise: 6000, paneerRatePaise: null }, 'morning');
    expect(w).toEqual({ milkL: 2, milkMorningL: 2, half: 'morning', skip: false, milkRatePaise: 6000 });
  });
  it('morning phone offline lands after the evening phone: both rounds kept, billed m + e, day complete', () => {
    const evening = entryChanges(undefined, { milkL: 3.5, milkMorningL: 2, milkEveningL: 1.5, half: null, skip: false, milkRatePaise: 6000 });
    const morning = entryChanges(undefined, { milkL: 1, milkMorningL: 1, milkEveningL: 0, half: 'morning', skip: false, milkRatePaise: 6000 }, 'morning');
    const server = { ...evening, ...morning };
    expect(server.milkEveningL).toBe(1.5);
    expect(server.milkMorningL).toBe(1);
    expect(entryCharge(server, twice, settings).milkMl).toBe(2500);
    // the stale "evening left" flag loses against a recorded evening
    expect(fixHalf(server).half).toBeNull();
    expect(entryComplete(server, twice)).toBe(true);
    expect(eveningLeft(server, twice)).toBe(false);
    expect(dayComplete(server, twice)).toBe(true);
  });
  it('evening-only save on a known base does not re-send the morning', () => {
    const base = { milkL: 2, milkMorningL: 2, milkEveningL: 0, half: 'morning', skip: false };
    const w = entryChanges(base, { ...base, milkEveningL: 1.5, milkL: 3.5, half: null }, 'evening');
    expect(w).toEqual({ milkEveningL: 1.5, milkL: 3.5, half: null, skip: false });
    // a newer morning from the other phone survives
    expect({ ...base, milkMorningL: 2.5, ...w }.milkMorningL).toBe(2.5);
  });
  it('Delivery split morning round on a new day writes no evening field', () => {
    const fb = mkFb();
    render(wrap(<Delivery {...dprops(fb, [twice], { deliveryFormat: 'split', morningUntil: '23:59' }, {})} />));
    tap(screen.getByText(en.delivered));
    const w = lastEntry(fb, 'c1');
    expect(w.milkMorningL).toBe(1);
    expect('milkEveningL' in w).toBe(false);
    expect(w.half).toBe('morning');
    expect(w.milkL).toBe(1);
  });
  it('Register Save all on a new row does not write an empty note / paneer / rate over the server', () => {
    const old = '2026-09-10';
    fmt.today = '2026-11-04';
    const fb = mkFb();
    render(wrap(<DayEditor fb={fb} customers={[twice]} days={{}} settings={settings} displayName="x" date={old} customerId="c1" lockDate onClose={() => {}} />));
    fireEvent.click(screen.getByText(en.save));
    const w = lastEntry(fb, 'c1');
    expect('paneerKg' in w).toBe(false);
    expect('note' in w).toBe(false);
    expect('paneerRatePaise' in w).toBe(false);
  });
  it('the old whole-entry tests still hold: Total on a new entry writes the whole milk', () => {
    const b = entryChanges(undefined, { milkL: 3, milkMorningL: 0, milkEveningL: 0, half: null, skip: false });
    expect(b).toEqual({ milkL: 3, milkMorningL: 0, milkEveningL: 0, half: null, skip: false });
  });
});

describe('4: a new entry on a past date takes the rate of that time', () => {
  const c = { ...twice, rateOverridePaise: 7000 }; // today's special rate
  const days = {
    '2026-09-05': { entries: { c1: { milkL: 2, milkRatePaise: 5000 } } },
    '2026-09-08': { entries: { c1: { milkL: 2, milkRatePaise: 5500, paneerKg: 0.5, paneerRatePaise: 35000 } } },
    '2026-09-20': { entries: { c1: { milkL: 2, milkRatePaise: 6500 } } },
  };
  it('nearest earlier entry', () => {
    expect(pastRateSnapshot(c, days, '2026-09-10', '2026-11-04')).toEqual({ milkRatePaise: 5500, paneerRatePaise: 35000 });
  });
  it('else nearest in the same month, else rate history, else null (current rate)', () => {
    expect(pastRateSnapshot(c, days, '2026-09-01', '2026-11-04').milkRatePaise).toBe(5000);
    expect(pastRateSnapshot(c, days, '2026-08-01', '2026-11-04').milkRatePaise).toBeNull();
    const h = { ...c, rateHistory: [{ from: '2026-07-01', milkRatePaise: 4800 }, { from: '2026-10-01', milkRatePaise: 7000 }] };
    expect(pastRateSnapshot(h, days, '2026-08-01', '2026-11-04').milkRatePaise).toBe(4800);
    expect(pastRateSnapshot(c, days, '2026-11-04', '2026-11-04').milkRatePaise).toBeNull(); // today
  });
  it('Register (calendar / Edit old records) saves the old rate on a new past entry', () => {
    fmt.today = '2026-11-04';
    const fb = mkFb();
    render(wrap(<DayEditor fb={fb} customers={[c]} days={days} settings={settings} displayName="x" date="2026-09-10" customerId="c1" lockDate onClose={() => {}} />));
    fireEvent.click(screen.getByText(en.save));
    expect(lastEntry(fb, 'c1').milkRatePaise).toBe(5500);
  });
  it('an existing entry keeps its own rate', () => {
    fmt.today = '2026-11-04';
    const fb = mkFb();
    render(wrap(<DayEditor fb={fb} customers={[c]} days={days} settings={settings} displayName="x" date="2026-09-20" customerId="c1" lockDate onClose={() => {}} />));
    fireEvent.click(screen.getByText(en.save));
    const ws = dayWrites(fb);
    if (ws.length) expect(ws.at(-1).data.entries.c1.milkRatePaise ?? 6500).toBe(6500);
  });
  it('Import review: a new day takes the rate of the earlier day', () => {
    fmt.today = '2026-10-05';
    const fb = mkFb();
    const asha = { id: 'c1', name: 'Asha', usualMorningL: 1, usualEveningL: 1, order: 10, active: true, rateOverridePaise: 7000 };
    render(wrap(<ImportReview fb={fb} customers={[asha]} days={{ '2026-10-01': { entries: { c1: { milkL: 2, milkRatePaise: 5000 } } } }} settings={settings} displayName="x" onDone={() => {}} />));
    fireEvent.click(screen.getByText(/Asha/));
    fireEvent.change(document.querySelectorAll('.full-overlay input.qty')[1], { target: { value: '1' } });
    fireEvent.click(screen.getByText(en.saveAllDays));
    const w = dayWrites(fb).find((x) => x.path.endsWith('2026-10-02')).data.entries.c1;
    expect(w.milkL).toBe(1);
    expect(w.milkRatePaise).toBe(5000);
  });
});

describe('5: withLastDay with an old usualL-only profile', () => {
  const old = { id: 'c1', name: 'Asha', usualL: 2 };
  it('morning-only last day keeps the profile evening (half of usualL), not 0', () => {
    const days = { '2026-11-01': { entries: { c1: { milkL: 1.2, milkMorningL: 1.2, milkEveningL: 0, half: 'morning' } } } };
    const r = withLastDay(old, days, '2026-11-02');
    expect(r.usualMorningL).toBe(1.2);
    expect(r.usualEveningL).toBe(1);
  });
  it('total-only last day is split like the profile (half / half), evening not 0', () => {
    const days = { '2026-11-01': { entries: { c1: { milkL: 3, milkMorningL: 0, milkEveningL: 0 } } } };
    const r = withLastDay(old, days, '2026-11-02');
    expect(r.usualMorningL).toBe(1.5);
    expect(r.usualEveningL).toBe(1.5);
  });
});
