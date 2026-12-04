// sec2 security fixes (app side): owner-only money settings + Add phone, pairing code deleted on
// join, wrong-PIN lock counted in real time, exact alarms on Android 12/12L.
// The Firestore side is in tests/rules/firestore.rules.test.js (needs the emulator).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';

vi.mock('@capacitor/app', () => ({ App: { addListener: () => Promise.resolve({ remove: () => {} }) } }));
vi.mock('../src/feedback.js', () => ({ playSound: () => {}, vibrateFail: () => {}, saveFeedback: (ok) => ok }));
vi.mock('../src/reminders.js', async (orig) => ({
  ...(await orig()),
  batteryExempt: vi.fn(async () => true),
  ringPermission: vi.fn(async () => 'granted'),
}));

import { LangContext, makeT, STRINGS } from '../src/i18n.js';
import Settings, { AutoBillCard } from '../src/screens/Settings.jsx';
import DevicesCard from '../src/components/DevicesCard.jsx';
import { joinFarm } from '../src/devices.js';

const en = STRINGS.en;
const hi = STRINGS.hi;
const wrap = (ui, lang = 'en') => <LangContext.Provider value={{ lang, t: makeT(lang), setLang: () => {} }}>{ui}</LangContext.Provider>;

let errSpy;
beforeEach(() => {
  cleanup();
  localStorage.clear();
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  errSpy.mockRestore();
  vi.restoreAllMocks();
});

function mkFb() {
  const writes = [];
  const ref = (...parts) => ({ path: parts.filter((p) => typeof p === 'string').join('/'), id: parts[parts.length - 1] });
  const fb = {
    writes,
    farmId: 'f',
    db: {},
    auth: { currentUser: {} },
    authMod: { updateProfile: vi.fn(async () => {}) },
    fsMod: {
      doc: (...a) => ref(...a.slice(1)),
      collection: (...a) => ref(...a.slice(1)),
      setDoc: vi.fn(async (r, data) => writes.push({ op: 'set', path: r.path, data })),
      getDoc: vi.fn(async () => ({ exists: () => false, data: () => null })),
      deleteDoc: vi.fn(async (r) => writes.push({ op: 'delete', path: r.path })),
      updateDoc: vi.fn(async (r, data) => writes.push({ op: 'update', path: r.path, data })),
      serverTimestamp: () => 'TS',
      deleteField: () => 'DEL',
      writeBatch: () => ({ update: () => {}, delete: () => {}, commit: async () => {} }),
    },
  };
  return fb;
}
const settings = { milkRatePaise: 6000, paneerRatePaise: 40000, farmName: 'Yadav Dairy', phone: '1', upiId: 'papa@okaxis', autoBill: { enabled: false, day: 1, time: '09:00' } };
const S = (fb, uid, lang = 'en') =>
  wrap(<Settings fb={fb} user={{ uid }} settings={settings} displayName="Bhai" setDisplayName={() => {}} online={false} farm={null} farmId="f" />, lang);
const settingsWrites = (fb) => fb.writes.filter((w) => w.path === 'farms/f/settings/main').map((w) => w.data);

// ---------------------------------------------------------------- #1 money settings
describe('sec2 #1: rates / UPI / auto-bill only on the owner phone', () => {
  it('helper phone: rate and UPI boxes are locked with a note (Hindi default)', () => {
    render(S(mkFb(), 'helper', 'hi'));
    expect(screen.getByTestId('milk-rate').disabled).toBe(true);
    expect(screen.getByTestId('paneer-rate').disabled).toBe(true);
    expect(screen.getByTestId('upi-id').disabled).toBe(true);
    expect(screen.getByTestId('rates-owner-only').textContent).toContain(hi.ownerOnlyChange);
    expect(screen.getByTestId('upi-owner-only').textContent).toContain(hi.ownerOnlyChange);
  });
  it('helper phone: saving the dairy name never sends money keys', async () => {
    const fb = mkFb();
    render(S(fb, 'helper'));
    fireEvent.change(screen.getByLabelText(en.farmName), { target: { value: 'Yadav Dairy 2' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() => expect(settingsWrites(fb)).toEqual([{ farmName: 'Yadav Dairy 2' }]));
  });
  it('helper phone: a changed (forced) rate box value is not saved', async () => {
    const fb = mkFb();
    render(S(fb, 'helper'));
    fireEvent.change(screen.getByTestId('milk-rate'), { target: { value: '1' } });
    fireEvent.change(screen.getByTestId('upi-id'), { target: { value: 'thief@ybl' } });
    fireEvent.change(screen.getByLabelText(en.farmPhone), { target: { value: '22' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() => expect(settingsWrites(fb)).toEqual([{ phone: '22' }]));
  });
  it('owner phone: boxes are open and the UPI change is saved', async () => {
    const fb = mkFb();
    render(S(fb, 'f'));
    expect(screen.getByTestId('upi-id').disabled).toBe(false);
    expect(screen.queryByTestId('upi-owner-only')).toBeNull();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.change(screen.getByTestId('upi-id'), { target: { value: 'new@okaxis' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() => expect(settingsWrites(fb)).toEqual([{ upiId: 'new@okaxis' }]));
  });
  it('auto-bill card: helper sees it locked with no Save; owner can save', () => {
    const fb = mkFb();
    render(wrap(<AutoBillCard fb={fb} settings={settings} isOwner={false} />));
    expect(screen.getByTestId('autobill-on').disabled).toBe(true);
    expect(screen.getByTestId('autobill-day').disabled).toBe(true);
    expect(screen.getByTestId('autobill-time').disabled).toBe(true);
    expect(screen.queryByTestId('autobill-save')).toBeNull();
    expect(screen.getByTestId('autobill-owner-only').textContent).toContain(en.ownerOnlyChange);
    cleanup();
    render(wrap(<AutoBillCard fb={fb} settings={settings} isOwner />));
    fireEvent.click(screen.getByTestId('autobill-on'));
    fireEvent.click(screen.getByTestId('autobill-save'));
    expect(settingsWrites(fb)).toHaveLength(1);
    expect(settingsWrites(fb)[0].autoBill.enabled).toBe(true);
  });
  it('the note exists in Hindi and English', () => {
    expect(hi.ownerOnlyChange).toMatch(/मालिक/);
    expect(en.ownerOnlyChange).toMatch(/owner/);
  });
});

// ---------------------------------------------------------------- #2 Add phone
describe('sec2 #2: only the owner phone can add phones', () => {
  const farm = { ownerUid: 'own', devices: { own: { name: 'Papa', addedAt: 1 }, p2: { name: 'Bhai', addedAt: 2 } } };
  it('helper phone: no Add phone button, a short note instead', () => {
    render(wrap(<DevicesCard fb={mkFb()} farm={farm} farmId="own" uid="p2" online now={1} />));
    expect(screen.queryByText('➕ ' + en.addPhone)).toBeNull();
    expect(screen.getByTestId('add-phone-owner-only').textContent).toContain(en.ownerOnlyChange);
    expect(screen.getByText(en.leaveFarm)).toBeTruthy();
  });
  it('owner phone: Add phone is shown', () => {
    render(wrap(<DevicesCard fb={mkFb()} farm={farm} farmId="own" uid="own" online now={1} />));
    expect(screen.getByText('➕ ' + en.addPhone)).toBeTruthy();
    expect(screen.queryByTestId('add-phone-owner-only')).toBeNull();
  });
  it('closing an expired, unused code deletes it (no old codes left in Firestore)', async () => {
    const fb = mkFb();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const view = render(wrap(<DevicesCard fb={fb} farm={farm} farmId="own" uid="own" online />));
    fireEvent.click(screen.getByText('➕ ' + en.addPhone));
    const code = (await screen.findByTestId('pairing-code')).textContent.replace(' ', '');
    view.rerender(wrap(<DevicesCard fb={fb} farm={farm} farmId="own" uid="own" online now={Date.now() + 11 * 60e3} />));
    expect(screen.getByText(en.codeExpired)).toBeTruthy();
    fireEvent.click(screen.getByText(en.close));
    expect(fb.writes).toContainEqual({ op: 'delete', path: 'pairingCodes/' + code });
  });
});

// ---------------------------------------------------------------- #6 join deletes the code
describe('sec2 #6: joining deletes the code in the same batch', () => {
  function joinFb(getDocImpl) {
    const ops = [];
    const fb = mkFb();
    fb.fsMod.getDoc = getDocImpl;
    fb.fsMod.writeBatch = () => ({
      update: (r, d) => ops.push(['update', r.path, d]),
      delete: (r) => ops.push(['delete', r.path]),
      commit: async () => {},
    });
    return { fb, ops };
  }
  it('one atomic batch: delete pairingCodes/{code} + add itself', async () => {
    const now = Date.now();
    const { fb, ops } = joinFb(async () => ({ exists: () => true, data: () => ({ farmId: 'own', createdBy: 'own', createdAt: now - 1000, used: false }) }));
    await expect(joinFarm(fb, 'u9', '123456', 'Naya', now)).resolves.toBe('own');
    expect(ops).toEqual([
      ['delete', 'pairingCodes/123456'],
      ['update', 'farms/own', { 'devices.u9': { name: 'Naya', addedAt: 'TS', addedBy: 'own', code: '123456' } }],
    ]);
  });
  it('a denied read (code used or expired) says "expired"; a network error says "network"', async () => {
    const denied = joinFb(async () => {
      throw Object.assign(new Error('x'), { code: 'permission-denied' });
    });
    await expect(joinFarm(denied.fb, 'u9', '123456', 'Naya')).rejects.toMatchObject({ reason: 'expired' });
    const offline = joinFb(async () => {
      throw Object.assign(new Error('x'), { code: 'unavailable' });
    });
    await expect(joinFarm(offline.fb, 'u9', '123456', 'Naya')).rejects.toMatchObject({ reason: 'network' });
    expect(denied.ops).toEqual([]);
  });
});

// ---------------------------------------------------------------- #5 PIN lock in real time
describe('sec2 #5: wrong-PIN lock cannot be skipped by changing the clock', () => {
  async function lockOut(mod) {
    mod.savePinHash(await mod.hashPin('4321'));
    for (let i = 0; i < 6; i++) await mod.verifyPin('0000');
  }
  it('moving the clock forward does not shorten the wait', async () => {
    const mod = await import('../src/pinLock.js');
    await lockOut(mod);
    const w = mod.pinWaitSeconds();
    expect(w).toBeGreaterThan(25);
    const realNow = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(realNow + 24 * 3600e3); // clock +1 day
    expect(mod.pinWaitSeconds()).toBeGreaterThan(25);
    expect(await mod.verifyPin('4321')).toBe(false); // even the right PIN waits
    spy.mockRestore();
  });
  it('moving the clock back does not lengthen it past what is left', async () => {
    const mod = await import('../src/pinLock.js');
    await lockOut(mod);
    const spy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 365 * 86400e3);
    const w = mod.pinWaitSeconds();
    expect(w).toBeGreaterThan(25);
    expect(w).toBeLessThanOrEqual(30);
    spy.mockRestore();
  });
  it('counts down with real (monotonic) time', async () => {
    const mod = await import('../src/pinLock.js');
    localStorage.setItem('dd_pin_fails', JSON.stringify({ n: 7, left: 120e3, seen: 0, id: 'x' }));
    const wall = Date.now();
    expect(mod.pinWaitSeconds(wall, 1000)).toBe(120); // first sight in this session: resumes
    expect(mod.pinWaitSeconds(wall + 999e6, 1000 + 30e3)).toBe(90); // wall jump ignored
    expect(mod.pinWaitSeconds(wall - 999e6, 1000 + 60e3)).toBe(60); // wall back ignored
    expect(JSON.parse(localStorage.getItem('dd_pin_fails'))).toMatchObject({ n: 7, left: 60e3 });
    expect(mod.pinWaitSeconds(wall, 1000 + 121e3)).toBe(0);
  });
  it('after an app restart the saved wait carries on (clock jump while closed does not help)', async () => {
    vi.resetModules();
    let mod = await import('../src/pinLock.js');
    localStorage.setItem('dd_pin_fails', JSON.stringify({ n: 7, left: 120e3, seen: 0, id: 'x' }));
    expect(mod.pinWaitSeconds(Date.now(), 0)).toBe(120);
    expect(mod.pinWaitSeconds(Date.now(), 50e3)).toBe(70);
    vi.resetModules(); // app restarted (performance.now starts again)
    mod = await import('../src/pinLock.js');
    expect(mod.pinWaitSeconds(Date.now() + 86400e3, 5)).toBe(70);
    expect(mod.pinWaitSeconds(Date.now() + 86400e3, 5 + 70e3)).toBe(0);
  });
  it('the wait never exceeds 15 minutes (tampered storage)', async () => {
    const mod = await import('../src/pinLock.js');
    localStorage.setItem('dd_pin_fails', JSON.stringify({ n: 30, left: 99 * 3600e3, seen: 0, id: 'y' }));
    expect(mod.pinWaitSeconds(Date.now(), 0)).toBe(900);
  });
});

// ---------------------------------------------------------------- #3 exact alarms on Android 12/12L
describe('sec2 #3: Android 12/12L can schedule exact rings', () => {
  it('manifest asks SCHEDULE_EXACT_ALARM up to API 32 and keeps USE_EXACT_ALARM', () => {
    const m = readFileSync('android/app/src/main/AndroidManifest.xml', 'utf8');
    expect(m).toMatch(/<uses-permission android:name="android\.permission\.SCHEDULE_EXACT_ALARM" android:maxSdkVersion="32" \/>/);
    expect(m).toMatch(/android\.permission\.USE_EXACT_ALARM"/);
  });
});
