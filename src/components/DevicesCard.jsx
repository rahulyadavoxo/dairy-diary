import { useEffect, useRef, useState } from 'react';
import { saveFeedback } from '../feedback.js';
import { usePinGate } from './PinGate.jsx';
import { useLang } from '../i18n.js';
import {
  listDevices,
  canRemove,
  isOwner,
  createPairingCode,
  cancelPairingCode,
  removeDevice,
  renameDevice,
  secondsLeft,
  PairingError,
  cleanDeviceName,
} from '../devices.js';

function fmtDate(ms, lang) {
  if (ms == null) return null;
  try {
    return new Date(ms).toLocaleDateString(lang === 'hi' ? 'hi-IN' : 'en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

/** Settings → Phones: list, add (pairing code), remove (owner only), rename/leave (self). */
export default function DevicesCard({ fb, farm, farmId, uid, online, now: nowProp }) {
  const { t, lang } = useLang();
  const [pairing, setPairing] = useState(null); // { code, createdAtMs }
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(Date.now());
  const [renaming, setRenaming] = useState(false);
  const devices = listDevices(farm);
  const owner = isOwner(farm, uid);
  const me = farm && farm.devices ? farm.devices[uid] : null;
  const [newName, setNewName] = useState(me ? me.name : '');

  useEffect(() => {
    if (!pairing) return undefined;
    const id = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [pairing]);

  const now = nowProp ?? tick;
  // A code is "used" once a device whose entry carries it shows up in the farm doc.
  const usedBy = pairing ? devices.find((d) => d.code === pairing.code) : null;
  const left = pairing ? secondsLeft({ createdAt: pairing.createdAtMs }, now) : 0;

  const gate = usePinGate();
  // Adding or removing a phone needs the PIN (user, 15 Oct 2026). A new code ("New code") too.
  const addPhone = () => gate.ask(t('pinForAddPhone'), addPhoneNow);
  const inFlight = useRef(false); // double tap: one code only (busy state updates a render later)
  const addPhoneNow = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setErr('');
    setBusy(true);
    try {
      if (pairing && !usedBy) cancelPairingCode(fb, pairing.code);
      const code = await createPairingCode(fb, farmId, uid);
      setPairing({ code, createdAtMs: Date.now() });
      setTick(Date.now());
    } catch (e) {
      console.error(e);
      setErr(t(e instanceof PairingError && e.reason === 'network' ? 'errNetwork' : 'codeFailed'));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const closeCode = () => {
    // Unused codes (also expired ones) are deleted: nothing stays behind in pairingCodes.
    if (pairing && !usedBy) cancelPairingCode(fb, pairing.code);
    setPairing(null);
  };

  const remove = (d) => {
    const self = d.uid === uid;
    gate.ask(t(self ? 'confirmLeave' : 'confirmRemoveDevice') + ` — ${d.name}`, async () => {
      setBusy(true);
      try {
        // Leaving: let this phone's own entries reach the server before it loses access.
        if (self && fb.fsMod.waitForPendingWrites) await fb.fsMod.waitForPendingWrites(fb.db).catch(() => {});
        await removeDevice(fb, farmId, d.uid).catch((e) => {
          console.error(e);
          setErr(t('errDenied'));
        });
      } finally {
        setBusy(false);
      }
    });
  };

  const saveName = (e) => {
    e.preventDefault();
    // A blank name keeps the form open with the error; a good name clears any old error.
    if (!cleanDeviceName(newName)) return saveFeedback(false), setErr(t('errInvalidName'));
    setErr('');
    renameDevice(fb, farmId, uid, newName).catch(() => {
      saveFeedback(false);
      setErr(t('errInvalidName'));
    });
    saveFeedback(true);
    setRenaming(false);
  };

  return (
    <div className="card devices" data-testid="devices">
      {gate.element}
      <h2>{t('devicesTitle')}</h2>
      <p className="muted small">{t('devicesHint')}</p>
      <ul className="device-list">
        {devices.map((d) => (
          <li key={d.uid} className="device-row" data-testid="device-row">
            <div className="device-info">
              <b>📱 {d.name}</b>
              <div className="small muted">
                {d.isOwner && <span className="badge">{t('ownerBadge')}</span>}
                {d.uid === uid && <span className="badge me">{t('thisPhone')}</span>}
                {t('addedOn')}: {fmtDate(d.addedAtMs, lang) || t('unknownDate')}
              </div>
            </div>
            {owner && canRemove(farm, uid, d.uid) && d.uid !== uid && (
              <button type="button" className="btn small danger" onClick={() => remove(d)} disabled={!online}>
                {t('removeDevice')}
              </button>
            )}
          </li>
        ))}
      </ul>

      {renaming ? (
        <form className="rename" onSubmit={saveName}>
          <label>
            {t('deviceName')}
            <input value={newName} maxLength={40} onChange={(e) => setNewName(e.target.value)} />
          </label>
          <div className="chips">
            <button type="button" className="btn small" onClick={() => { setErr(''); setRenaming(false); }}>
              {t('cancel')}
            </button>
            <button type="submit" className="btn small primary">
              {t('save')}
            </button>
          </div>
        </form>
      ) : (
        <button type="button" className="btn small ghost" onClick={() => { setNewName(me ? me.name : ''); setRenaming(true); }}>
          ✏️ {t('rename')}
        </button>
      )}

      {!owner ? (
        // Only the owner's phone can add phones (the rules refuse codes from other phones).
        <p className="muted small" data-testid="add-phone-owner-only">
          🔒 {t('ownerOnlyChange')}
        </p>
      ) : pairing ? (
        <div className="pairing" data-testid="pairing">
          {usedBy ? (
            <p className="ok">
              {t('codeUsed')} — {usedBy.name}
            </p>
          ) : left > 0 ? (
            <>
              <p className="small">{t('codeTitle')}</p>
              <div className="code-big" data-testid="pairing-code">
                {pairing.code.slice(0, 3)} {pairing.code.slice(3)}
              </div>
              <p className="small">
                {t('codeExpiresIn')}: <b>{Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}</b>
              </p>
              <p className="muted small">{t('codeSteps')}</p>
            </>
          ) : (
            <p className="error">{t('codeExpired')}</p>
          )}
          <div className="chips">
            <button type="button" className="btn small" onClick={closeCode}>
              {t('close')}
            </button>
            <button type="button" className="btn small primary" onClick={addPhone} disabled={busy || !online}>
              {t('newCode')}
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="btn primary big" onClick={addPhone} disabled={busy || !online}>
          {busy ? t('loading') : '➕ ' + t('addPhone')}
        </button>
      )}
      {owner && !online && <p className="muted small">{t('joinNeedsInternet')}</p>}
      {err && <p className="error" role="alert">{err}</p>}

      {!owner && me && (
        <button type="button" className="btn danger big leave" onClick={() => remove({ uid, name: me.name })} disabled={!online || busy}>
          {t('leaveFarm')}
        </button>
      )}
    </div>
  );
}
