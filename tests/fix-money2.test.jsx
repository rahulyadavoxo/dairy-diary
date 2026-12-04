// fix-money2: auto-bill double sends, quota burn after a fatal error, uncertain (timed out) sends,
// and the cron heartbeat.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';

vi.mock('../src/billImage.js', async (orig) => ({
  ...(await orig()),
  renderBillImage: vi.fn(async (row) => new Blob([row.customerId])),
}));
vi.mock('../src/billCache.js', () => ({ getCachedPhoto: vi.fn(async () => null), putCachedPhoto: vi.fn(async () => {}), deleteCachedPhoto: vi.fn() }));
vi.mock('../src/billPreGen.js', () => ({ preGenerateBillPhotos: vi.fn() }));
const sent = [];
vi.mock('../src/waShare.js', async (orig) => ({
  ...(await orig()),
  sendBillToWhatsApp: vi.fn(async ({ phone }) => {
    sent.push(phone);
    return 'direct';
  }),
}));
vi.mock('../src/db.js', async (orig) => ({ ...(await orig()), saveSettings: vi.fn(() => Promise.resolve()), markHandSent: vi.fn(() => Promise.resolve()) }));

import { LangContext, makeT, STRINGS } from '../src/i18n.js';
import BillSender, { shouldPromptBills, autoSentAsk, cronStale, autoSentIds, uncertainIds, CRON_STALE_MS } from '../src/screens/BillSender.jsx';
import Hisaab from '../src/screens/Hisaab.jsx';
import { addDays, addMonths, monthOf, todayISO } from '../src/format.js';

const en = STRINGS.en;
const wrap = (ui) => <LangContext.Provider value={{ lang: 'en', t: makeT('en'), setLang: () => {} }}>{ui}</LangContext.Provider>;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---- fake Firestore with read counters ----
const DEL = { __delete: true };
function fakeDb(docs) {
  const store = new Map(Object.entries(docs));
  const reads = { doc: [], coll: [] };
  const snap = (path) => ({ id: path.split('/').pop(), exists: store.has(path), data: () => (store.has(path) ? JSON.parse(JSON.stringify(store.get(path))) : undefined) });
  const merge = (a, b) => {
    const o = { ...(a || {}) };
    for (const [k, v] of Object.entries(b)) {
      if (v === DEL) delete o[k];
      else o[k] = v && typeof v === 'object' && !Array.isArray(v) && o[k] && typeof o[k] === 'object' ? merge(o[k], v) : v;
    }
    return o;
  };
  const writes = [];
  return {
    store,
    reads,
    writes,
    doc: (path) => ({
      get: async () => (reads.doc.push(path), snap(path)),
      set: async (v, opt) => (writes.push(path), store.set(path, opt && opt.merge ? merge(store.get(path), v) : v)),
    }),
    collection: (path) => ({
      get: async () => (reads.coll.push(path), { docs: [...store.keys()].filter((k) => k.startsWith(path + '/') && k.split('/').length === path.split('/').length + 1).map(snap) }),
    }),
    collectionGroup: (name) => ({
      get: async () => ({ docs: [...store.keys()].filter((k) => k.split('/').slice(-2)[0] === name).map((k) => ({ ...snap(k), ref: { parent: { parent: { id: k.split('/')[1] } } } })) }),
    }),
  };
}
const ok = (id) => ({ ok: true, json: async () => ({ messages: [{ id }] }) });
const err = (code, status = 400) => ({ ok: false, status, json: async () => ({ error: { code, message: 'x' } }) });
const toOf = (o) => (o && o.body ? JSON.parse(o.body).to : 'GET');
const timeoutErr = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });

const now = new Date('2026-12-01T04:00:00Z');
const H = 3600 * 1000;
const base = (extra = {}) => ({
  'farms/F/settings/main': { farmName: 'Yadav Dairy', autoBill: { enabled: true, day: 1, time: '09:00', connected: true } },
  'farms/F/waPrivate/main': { phoneNumberId: '111', accessToken: 'tok-xxxxxxxxxxxxxxxxxxxx', connectedAt: 1000 },
  'farms/F/customers/a': { name: 'Ramesh', phone: '9876543210' },
  'farms/F/customers/b': { name: 'Suresh', phone: '9876500001' },
  'farms/F/customers/c': { name: 'Mohan', phone: '9876500002' },
  'farms/F/days/2026-11-03': { entries: { a: { milkL: 2, milkRatePaise: 6000 }, b: { milkL: 1, milkRatePaise: 6000 }, c: { milkL: 1, milkRatePaise: 6000 } } },
  'farms/F/days/2026-11-30': { entries: { a: { milkL: 1, milkRatePaise: 6000 } } },
  ...extra,
});
const run = async (db, opts = {}) => {
  const { runAll } = await import('../functions/runner.js');
  return runAll(db, { now, log: () => {}, fieldDelete: () => DEL, ...opts });
};
const loaded = (db) => db.reads.coll.filter((p) => p.endsWith('/payments')).length; // one per full load

describe('B: a fatal error does not reload the dairy every 15 minutes', () => {
  beforeAll(() => execSync('bash scripts/sync-functions-shared.sh'));

  it('190 expired token: recorded with connectedAt, later ticks read nothing big and call nobody', async () => {
    const db = fakeDb(base());
    globalThis.fetch = vi.fn(async () => err(190, 401));
    await run(db);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const r = db.store.get('farms/F/waRuns/2026-11');
    expect(r).toMatchObject({ status: 'running', fatalAt: now.getTime(), fatalConn: 1000 });
    expect(db.store.get('farms/F/settings/main').autoBill.lastRun.error).toMatch(/^190/);
    expect(loaded(db)).toBe(1);
    // the next 23 ticks (~6 h): no full load, no Meta call
    for (let i = 1; i < 24; i++) await run(db, { now: new Date(now.getTime() + i * 15 * 60000) });
    expect(loaded(db)).toBe(1);
    expect(db.reads.coll.filter((p) => p.endsWith('/customers'))).toHaveLength(1);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('after ~6 h one cheap token check; still 190 -> no load, waits again', async () => {
    const db = fakeDb(base());
    globalThis.fetch = vi.fn(async () => err(190, 401));
    await run(db);
    const later = new Date(now.getTime() + 6 * H + 60000);
    await run(db, { now: later });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(toOf(globalThis.fetch.mock.calls[1][1])).toBe('GET');
    expect(globalThis.fetch.mock.calls[1][0]).toMatch(/\/111\?fields=id$/);
    expect(loaded(db)).toBe(1);
    expect(db.store.get('farms/F/waRuns/2026-11').fatalAt).toBe(later.getTime());
    await run(db, { now: new Date(later.getTime() + 15 * 60000) });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('token fixed after 6 h: check passes, bills go and the fatal mark is cleared', async () => {
    const db = fakeDb(base());
    globalThis.fetch = vi.fn(async () => err(190, 401));
    await run(db);
    globalThis.fetch = vi.fn(async () => ok('m'));
    await run(db, { now: new Date(now.getTime() + 7 * H) });
    expect(globalThis.fetch).toHaveBeenCalledTimes(4); // 1 check + 3 bills
    const r = db.store.get('farms/F/waRuns/2026-11');
    expect(r.status).toBe('done');
    expect(r.fatalAt).toBeFalsy();
  });

  it('owner reconnects (connectedAt changes): tried again on the next tick', async () => {
    const db = fakeDb(base());
    globalThis.fetch = vi.fn(async () => err(190, 401));
    await run(db);
    db.store.set('farms/F/waPrivate/main', { ...db.store.get('farms/F/waPrivate/main'), accessToken: 'new-token-xxxxxxxxxxxxxx', connectedAt: 2000 });
    globalThis.fetch = vi.fn(async () => ok('m'));
    await run(db, { now: new Date(now.getTime() + 15 * 60000) });
    expect(globalThis.fetch.mock.calls.map((c) => toOf(c[1]))).toEqual(['GET', '919876543210', '919876500001', '919876500002']);
    expect(db.store.get('farms/F/settings/main').autoBill.doneMonth).toBe('2026-11');
  });

  it('template error (132001) on send is fatal too and also waits', async () => {
    const db = fakeDb(base());
    globalThis.fetch = vi.fn(async () => err(132001));
    await run(db);
    await run(db, { now: new Date(now.getTime() + 30 * 60000) });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(loaded(db)).toBe(1);
  });

  it('"last day empty" wait: later ticks read only days/{lastDay}, nothing else', async () => {
    const docs = base();
    delete docs['farms/F/days/2026-11-30'];
    const db = fakeDb(docs);
    globalThis.fetch = vi.fn(async () => ok('m'));
    await run(db);
    expect(db.store.get('farms/F/settings/main').autoBill.lastRun).toMatchObject({ waiting: 'lastDayEmpty', month: '2026-11' });
    expect(loaded(db)).toBe(0);
    db.reads.doc.length = 0;
    db.reads.coll.length = 0;
    const w0 = db.writes.length;
    await run(db, { now: new Date(now.getTime() + 15 * 60000) });
    expect(db.reads.coll).toEqual([]);
    expect(db.reads.doc).toEqual(['farms/F/settings/main', 'farms/F/waRuns/2026-11', 'farms/F/days/2026-11-30']);
    expect(db.writes.length).toBe(w0); // no write while still waiting
    // the day gets filled -> bills go on the next tick
    db.store.set('farms/F/days/2026-11-30', { entries: { a: { milkL: 1, milkRatePaise: 6000 } } });
    await run(db, { now: new Date(now.getTime() + 30 * 60000) });
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
  });
});

describe('C: a send that timed out is "uncertain", never sent again automatically', () => {
  beforeAll(() => execSync('bash scripts/sync-functions-shared.sh'));

  it('timeout on one customer: marked uncertain, others sent, not retried later', async () => {
    const db = fakeDb(base());
    globalThis.fetch = vi.fn(async (u, o) => {
      if (toOf(o) === '919876500001') throw timeoutErr();
      return ok('m');
    });
    await run(db);
    const r = db.store.get('farms/F/waRuns/2026-11');
    expect(Object.keys(r.sent).sort()).toEqual(['a', 'c']);
    expect(r.uncertain.b).toMatch(/^uncertain:/);
    expect(r.failed.b).toBeUndefined();
    const s = db.store.get('farms/F/settings/main');
    expect(s.autoBill.lastRun).toMatchObject({ uncertain: 1, failed: 0, done: true });
    expect(s.autoBill.doneMonth).toBe('2026-11');
    expect(s.billsSentForMonth).toBeUndefined(); // the owner checks that one by hand
    expect(r.status).toBe('done');
    // even if the run were open again, b is not sent a second time
    delete db.store.get('farms/F/settings/main').autoBill.doneMonth;
    db.store.get('farms/F/waRuns/2026-11').status = 'running';
    globalThis.fetch = vi.fn(async () => ok('m'));
    await run(db);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('connection reset after sending = uncertain; refused / DNS before sending = retried', async () => {
    const { classifyFetchError, UNCERTAIN, TEMPORARY } = await import('../functions/runner.js');
    const net = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
    expect(UNCERTAIN.test(classifyFetchError(timeoutErr(), true).message)).toBe(true);
    expect(UNCERTAIN.test(classifyFetchError(Object.assign(new Error('x'), { name: 'AbortError' }), true).message)).toBe(true);
    expect(UNCERTAIN.test(classifyFetchError(net('ECONNRESET'), true).message)).toBe(true);
    for (const c of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']) {
      const m = classifyFetchError(net(c), true).message;
      expect(UNCERTAIN.test(m)).toBe(false);
      expect(TEMPORARY.test(m)).toBe(true);
    }
    // a GET (token check) is never "uncertain"
    expect(UNCERTAIN.test(classifyFetchError(timeoutErr(), false).message)).toBe(false);
  });

  it('refused connection: no customer marked, everyone sent on the next run', async () => {
    const db = fakeDb(base());
    globalThis.fetch = vi.fn(async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    });
    await run(db);
    expect(db.store.get('farms/F/waRuns/2026-11').uncertain).toEqual({});
    globalThis.fetch = vi.fn(async () => ok('m'));
    await run(db);
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
  });

  it('1st-of-month banner comes back when some sends are uncertain', () => {
    const s = { autoBill: { enabled: true, connected: true, lastRun: { month: '2026-11', done: true, error: '', uncertain: 1 } } };
    expect(shouldPromptBills(s, '2026-12-01', Date.parse('2026-12-01'))).toBe(true);
    expect(uncertainIds({ uncertain: { b: 'x', a: 'y' }, sent: { a: 'm' } })).toEqual(new Set(['b']));
  });
});

describe('D: cron heartbeat', () => {
  beforeAll(() => execSync('bash scripts/sync-functions-shared.sh'));

  it('writes autoBill.cronAt at most once an hour, only while auto-bill is on', async () => {
    const quiet = new Date('2026-12-10T04:00:00Z'); // nothing due (done)
    const db = fakeDb(base({ 'farms/F/settings/main': { autoBill: { enabled: true, day: 1, time: '09:00', connected: true, doneMonth: '2026-11' } } }));
    globalThis.fetch = vi.fn(async () => ok('m'));
    await run(db, { now: quiet });
    expect(db.store.get('farms/F/settings/main').autoBill.cronAt).toBe(quiet.getTime());
    const w = db.writes.length;
    await run(db, { now: new Date(quiet.getTime() + 45 * 60000) });
    expect(db.writes.length).toBe(w);
    await run(db, { now: new Date(quiet.getTime() + 61 * 60000) });
    expect(db.store.get('farms/F/settings/main').autoBill.cronAt).toBe(quiet.getTime() + 61 * 60000);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    const off = fakeDb(base({ 'farms/F/settings/main': { autoBill: { enabled: false } } }));
    await run(off, { now: quiet });
    expect(off.store.get('farms/F/settings/main').autoBill.cronAt).toBeUndefined();
  });

  it('app: cron older than a day -> stale warning + hand banner on the 1st', () => {
    const t0 = Date.parse('2026-12-01T04:00:00Z');
    const s = (cronAt) => ({ autoBill: { enabled: true, connected: true, cronAt } });
    expect(cronStale(s(t0 - 2 * H), t0)).toBe(false);
    expect(cronStale(s(t0 - CRON_STALE_MS - H), t0)).toBe(true);
    expect(cronStale(s(undefined), t0)).toBe(false); // unknown (older server) is not stale
    expect(cronStale({ autoBill: { enabled: false, connected: true, cronAt: 1 } }, t0)).toBe(false);
    expect(shouldPromptBills(s(t0 - 2 * H), '2026-12-01', t0)).toBe(false);
    expect(shouldPromptBills(s(t0 - 3 * 24 * H), '2026-12-01', t0)).toBe(true);
  });

  it('Hisaab shows the stale-cron warning', () => {
    const settings = { milkRatePaise: 6000, autoBill: { enabled: true, connected: true, cronAt: Date.now() - 3 * 24 * H } };
    render(wrap(<Hisaab fb={{ farmId: 'F', fsMod: {} }} customers={[]} days={{}} payments={[]} settings={settings} month={monthOf(todayISO())} setMonth={() => {}} openCustomer={() => {}} />));
    expect(screen.getByTestId('autobill-cron-stale').textContent).toMatch(/has not run since/);
  });

  it('workflow re-enables itself through the API (keepalive) with actions: write', () => {
    const wf = readFileSync('.github/workflows/autobill.yml', 'utf8');
    expect(wf).toMatch(/actions: write/);
    expect(wf).toMatch(/actions\/workflows\/autobill\.yml\/enable/);
    expect(wf).toMatch(/continue-on-error: true/);
  });

  it('cron and functions entry still pass FieldValue.delete', () => {
    expect(readFileSync('functions/cron.mjs', 'utf8')).toContain('FieldValue.delete()');
  });

  it('new texts exist in Hindi and English', () => {
    for (const k of ['waAutoSentSkipped', 'waAutoSentAll', 'waAutoSentAsk', 'waAutoCheckFailed', 'waUncertainCount', 'waUncertainOne', 'autoBillCronStale']) {
      expect(STRINGS.hi[k]).toBeTruthy();
      expect(STRINGS.en[k]).toBeTruthy();
    }
  });
});

describe('A: the hand sender skips bills the server already sent', () => {
  const bm = addMonths(monthOf(todayISO()), -1);
  const customers = [
    { id: 'a', name: 'Asha', phone: '9876543210', order: 10 },
    { id: 'b', name: 'Bina', phone: '9876500001', order: 20 },
    { id: 'c', name: 'Chetan', phone: '9876500002', order: 30 },
  ];
  const days = {
    [`${bm}-05`]: { entries: { a: { milkL: 1 }, b: { milkL: 1 }, c: { milkL: 1 } } },
    [addDays(`${monthOf(todayISO())}-01`, -1)]: { entries: { a: { milkL: 1 } } },
  };
  const settings = { milkRatePaise: 6000, autoBill: { enabled: true, connected: true, lastRun: { month: bm, sent: 2, done: false, error: '190: token' } } };
  const fbWith = (runDoc) => {
    const onSnapshot = vi.fn((ref, cb) => {
      cb({ exists: () => !!runDoc, data: () => runDoc });
      return () => {};
    });
    return { farmId: 'F', db: {}, fsMod: { doc: (_d, ...p) => p.join('/'), onSnapshot } };
  };
  const flush = async () => {
    for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  };
  beforeEach(() => {
    sent.length = 0;
    localStorage.clear();
    globalThis.URL.createObjectURL = () => 'blob:x';
    globalThis.URL.revokeObjectURL = () => {};
  });

  it('reads waRuns/{billMonth} and leaves out customers in `sent`', async () => {
    const fb = fbWith({ sent: { a: 'm1', c: 'm3' }, status: 'running' });
    render(wrap(<BillSender fb={fb} customers={customers} days={days} payments={[]} settings={settings} month={bm} onClose={() => {}} />));
    await flush();
    expect(fb.fsMod.onSnapshot.mock.calls[0][0]).toBe(`farms/F/waRuns/${bm}`);
    expect(screen.getByTestId('wa-auto-sent').textContent).toBe(en.waAutoSentSkipped.replace('{n}', 2));
    expect(screen.getByText('Bina')).toBeTruthy();
    expect(screen.getByText(/\(1\/1\)/)).toBeTruthy();
    fireEvent.click(screen.getByText(new RegExp(en.waChainStart)));
    await flush();
    expect(sent).toEqual(['919876500001']);
  });

  it('everybody sent by the server: nothing to send, says so', async () => {
    render(wrap(<BillSender fb={fbWith({ sent: { a: 1, b: 2, c: 3 } })} customers={customers} days={days} payments={[]} settings={settings} month={bm} onClose={() => {}} />));
    await flush();
    expect(screen.getByTestId('wa-auto-sent-all')).toBeTruthy();
  });

  it('uncertain sends stay in the list with a "check the chat first" warning', async () => {
    render(wrap(<BillSender fb={fbWith({ sent: { a: 1 }, uncertain: { b: 'uncertain: TimeoutError' } })} customers={customers} days={days} payments={[]} settings={settings} month={bm} onClose={() => {}} />));
    await flush();
    expect(screen.getByTestId('wa-uncertain').textContent).toBe(en.waUncertainCount.replace('{n}', 1));
    expect(screen.getByText('Bina')).toBeTruthy();
    expect(screen.getByTestId('wa-uncertain-one')).toBeTruthy();
  });

  it('waits for the run log before offering anyone', async () => {
    const fb = { farmId: 'F', db: {}, fsMod: { doc: (_d, ...p) => p.join('/'), onSnapshot: vi.fn(() => () => {}) } };
    render(wrap(<BillSender fb={fb} customers={customers} days={days} payments={[]} settings={settings} month={bm} onClose={() => {}} />));
    await flush();
    expect(screen.getByTestId('wa-run-loading')).toBeTruthy();
    expect(screen.queryByText(new RegExp(en.waChainStart))).toBeNull();
  });

  it('run log read fails: everyone offered, with a warning', async () => {
    const fb = { farmId: 'F', db: {}, fsMod: { doc: (_d, ...p) => p.join('/'), onSnapshot: vi.fn((r, cb, onErr) => (onErr(new Error('offline')), () => {})) } };
    render(wrap(<BillSender fb={fb} customers={customers} days={days} payments={[]} settings={settings} month={bm} onClose={() => {}} />));
    await flush();
    expect(screen.getByTestId('wa-run-err')).toBeTruthy();
    expect(screen.getByText(/\(1\/3\)/)).toBeTruthy();
  });

  it('auto-bill never used: no read, sender opens at once', async () => {
    const fb = fbWith(null);
    render(wrap(<BillSender fb={fb} customers={customers} days={days} payments={[]} settings={{ milkRatePaise: 6000 }} month={bm} onClose={() => {}} />));
    await flush();
    expect(fb.fsMod.onSnapshot).not.toHaveBeenCalled();
    expect(screen.getByText(/\(1\/3\)/)).toBeTruthy();
  });

  it('autoSentIds / autoSentAsk', () => {
    expect(autoSentIds({ sent: { a: 1 } })).toEqual(new Set(['a']));
    expect(autoSentIds(null).size).toBe(0);
    const today = '2026-12-05';
    expect(autoSentAsk({ autoBill: { enabled: true, doneMonth: '2026-11' } }, '2026-11', today)).toBe(true);
    expect(autoSentAsk({ autoBill: { enabled: true, doneMonth: '2026-11' } }, '2026-10', today)).toBe(true);
    expect(autoSentAsk({ autoBill: { enabled: true, doneMonth: '2026-10' } }, '2026-11', today)).toBe(false);
    expect(autoSentAsk({ autoBill: { enabled: true, lastRun: { month: '2026-11', sent: 3 } } }, '2026-11', today)).toBe(true);
    expect(autoSentAsk({ autoBill: { enabled: true, lastRun: { month: '2026-11', sent: 0 } } }, '2026-11', today)).toBe(false);
    expect(autoSentAsk({ autoBill: { enabled: true, doneMonth: '2026-12' } }, '2026-12', today)).toBe(false); // running month
    expect(autoSentAsk({ autoBill: { enabled: false, doneMonth: '2026-11' } }, '2026-11', today)).toBe(false);
    expect(autoSentAsk({}, '2026-11', today)).toBe(false);
  });

  it('Hisaab WhatsApp icon asks first when auto-bill already sent that month', async () => {
    const s = { milkRatePaise: 6000, autoBill: { enabled: true, connected: true, doneMonth: bm } };
    const conf = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(wrap(<Hisaab fb={{ farmId: 'F', fsMod: {} }} customers={customers} days={days} payments={[]} settings={s} month={bm} setMonth={() => {}} openCustomer={() => {}} />));
    fireEvent.click(screen.getByTestId('wa-bills-icon'));
    expect(conf).toHaveBeenCalledWith(en.waAutoSentAsk);
    expect(screen.queryByText(new RegExp(en.waChainStart))).toBeNull();
    conf.mockReturnValue(true);
    fireEvent.click(screen.getByTestId('wa-bills-icon'));
    await flush();
    expect(screen.getByText(en.waBillsTitle, { exact: false })).toBeTruthy();
    expect(screen.queryByTestId('wa-bills-icon')).toBeNull(); // the sender is open
  });

  it('Hisaab icon: no question without auto-bill', () => {
    const conf = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(wrap(<Hisaab fb={{ farmId: 'F', fsMod: {} }} customers={customers} days={days} payments={[]} settings={{ milkRatePaise: 6000 }} month={bm} setMonth={() => {}} openCustomer={() => {}} />));
    fireEvent.click(screen.getByTestId('wa-bills-icon'));
    expect(conf).not.toHaveBeenCalled();
    expect(screen.queryByTestId('wa-bills-icon')).toBeNull();
  });
});
