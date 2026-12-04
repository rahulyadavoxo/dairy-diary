import { useEffect, useMemo, useState } from 'react';
import { firstDeliveryMonth } from '../firstMonth.js';
import { WhatsAppIcon, BillIcon } from '../components/Icons.jsx';
import { pushBackHandler } from '../backStack.js';
import { useLang } from '../i18n.js';
import { computeMonth, sortByDue, isPaidRow, withLaterPayments, leftOf } from '../billing.js';
import { getPinHash, verifyPin, pinWaitSeconds } from '../pinLock.js';
import { preGenerateBillPhotos } from '../billPreGen.js';
import { fmtQty, monthDates, rupees, todayISO, monthOf, addMonths, dmy } from '../format.js';
import BillSender, { shouldPromptBills, autoSentAsk, cronStale } from './BillSender.jsx';
import BillPhotos from './BillPhotos.jsx';
import MonthNav from '../components/MonthNav.jsx';
import { matchesQuery } from './Register.jsx';
import { useScrollKeep } from '../scrollKeep.js';
import StickySearch from '../components/StickySearch.jsx';
import { shareMonthExcel } from '../exportExcel.js';
import { isShareCancel } from '../waShare.js';

export { MonthNav };

const hisaabView = { query: '', payFilter: 'all' };
/** Clear the remembered search/filter (tests, sign-out). */
export function resetHisaabView() {
  hisaabView.query = '';
  hisaabView.payFilter = 'all';
}

export default function Hisaab({ fb, customers, days, payments, settings, month, setMonth, openCustomer, histOk = true }) {
  const { t, lang } = useLang();
  const [exporting, setExporting] = useState(false);
  const [exportErr, setExportErr] = useState('');
  const exportExcel = async () => {
    if (exporting) return;
    setExporting(true);
    setExportErr('');
    try {
      await shareMonthExcel({ customers, days, payments, settings, month, lang });
    } catch (e) {
      if (!isShareCancel(e)) {
        console.error('[export]', e);
        setExportErr(t('exportFailed'));
      }
    } finally {
      setExporting(false);
    }
  };
  const [sending, setSending] = useState(false);
  const [photos, setPhotos] = useState(false);
  useScrollKeep(sending || photos);
  // Search + filter survive opening a customer (the screen unmounts), so Back returns to the same list.
  const [query, setQueryState] = useState(() => hisaabView.query);
  // 'all' | 'unpaid' (everything not paid) | 'paid' (isPaidRow: payment marked and nothing due, or advance)
  const [payFilter, setPayFilterState] = useState(() => hisaabView.payFilter);
  const setQuery = (v) => {
    hisaabView.query = v;
    setQueryState(v);
  };
  const setPayFilter = (v) => {
    hisaabView.payFilter = v;
    setPayFilterState(v);
  };
  // Phone Back while a search is typed clears the search first (instead of leaving the tab).
  const hasQuery = String(query || '').trim() !== '';
  useEffect(() => (hasQuery ? pushBackHandler(() => setQuery('')) : undefined), [hasQuery]); // eslint-disable-line react-hooks/exhaustive-deps
  const [showTotals, setShowTotals] = useState(() => {
    // With a PIN set, totals must be hidden on the very first paint. The effect below runs
    // after paint, so starting from the saved '1' flashed the totals for a moment.
    if (getPinHash()) return false;
    try {
      return localStorage.getItem('dd_show_totals') !== '0';
    } catch {
      return true;
    }
  });
  const [pinOpen, setPinOpen] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const [pinErr, setPinErr] = useState('');
  // Check lock fresh from storage on every render (Settings may have changed it)
  const pinLocked = !!getPinHash();
  // With a PIN, "hidden" hides every amount on this screen, not only the three total tiles.
  const masked = pinLocked && !showTotals;
  const money = (p) => (masked ? '₹ ••••' : rupees(p));

  // Hardware back closes the bill sender / bill photos instead of jumping to the Register tab.
  useEffect(() => (sending ? pushBackHandler(() => setSending(false)) : undefined), [sending]);
  useEffect(() => (photos ? pushBackHandler(() => setPhotos(false)) : undefined), [photos]);

  const doHideShow = (v) => {
    setShowTotals(v);
    try {
      localStorage.setItem('dd_show_totals', v ? '1' : '0');
    } catch {}
  };

  // Lock enforcement: whenever this screen mounts/shows with a PIN set, totals start hidden.
  // Also re-runs when the lock appears while the screen is open (old synced PIN copied to this
  // phone after settings load), which the mount-only [] version missed.
  useEffect(() => {
    if (pinLocked) {
      doHideShow(false);
      setPinOpen(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinLocked]);

  const toggleTotals = () => {
    if (showTotals) {
      // Hiding never needs PIN
      doHideShow(false);
    } else if (getPinHash()) {
      // Showing needs PIN
      setPinInput('');
      setPinErr('');
      setPinOpen(true);
    } else {
      doHideShow(true);
    }
  };

  const submitPin = async (e) => {
    e.preventDefault();
    const ok = await verifyPin(pinInput.trim());
    if (ok) {
      setPinOpen(false);
      doHideShow(true);
    } else {
      const w = pinWaitSeconds();
      setPinErr(w > 0 ? t('pinWait').replace('{s}', w) : t('pinWrong'));
    }
  };
  const res = useMemo(() => computeMonth({ customers, days, payments, settings, month }), [customers, days, payments, settings, month]);
  // Past month: payments made after it count toward Paid / the header (user, 3 Nov 2026).
  const isPastMonth = month < monthOf(todayISO());
  const allRows = res.rows
    .filter((r) => r.customer.active !== false || r.hasActivity || r.balancePaise !== 0)
    // money #3: suppliers stay on their closing balance (no paid-later rule), so their sort order
    // matches the amount shown on the card and the "We owe" tile.
    .map((r) => (isPastMonth && !r.customer.isSupplier ? withLaterPayments(r, payments, month, todayISO()) : r));

  // Pre-generate bill photos in the background so sharing is instant later.
  // Re-run when the data arrives / changes (it was [month] only, so on app start it ran with an
  // empty list and never again). Cached photos are fingerprinted, so unchanged bills are skipped.
  useEffect(() => {
    preGenerateBillPhotos(allRows.filter((r) => !r.customer.isSupplier), month, settings);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [month, res]);
  // Customers (they owe us) and suppliers (we owe them) are listed separately.
  const customerRows = sortByDue(allRows.filter((r) => !r.customer.isSupplier));
  const unpaidCount = customerRows.filter((r) => !isPaidRow(r)).length;
  // Past month: Pending = what is still unpaid today (later payments counted), like the rows.
  const pendingNow = isPastMonth ? customerRows.reduce((s, r) => s + Math.max(0, leftOf(r)), 0) : res.totals.pendingPaise;
  const paidCount = customerRows.length - unpaidCount;
  const rows = customerRows.filter(
    (r) =>
      matchesQuery(r.customer, query) &&
      (payFilter === 'all' || (payFilter === 'unpaid' ? !isPaidRow(r) : isPaidRow(r))),
  );
  const supplierRows = sortByDue(allRows.filter((r) => r.customer.isSupplier && matchesQuery(r.customer, query)));
  const sTotals = res.supplierTotals || { billedPaise: 0, collectedPaise: 0, pendingPaise: 0, advancePaise: 0 };
  const hasSuppliers = supplierRows.length > 0;
  const md = monthDates(monthOf(todayISO()));
  const isLastDay = todayISO() === md[md.length - 1];

  if (sending) {
    return <BillSender fb={fb} customers={customers} days={days} payments={payments} settings={settings} month={sending} histOk={histOk} onClose={() => setSending(false)} />;
  }
  if (photos) {
    return <BillPhotos customers={customers} days={days} payments={payments} settings={settings} month={month} histOk={histOk} onClose={() => setPhotos(false)} />;
  }

  return (
    <div className="screen">
      <header className="screen-head">
        <h1>{t('hisaabTitle')}</h1>
        <MonthNav month={month} setMonth={setMonth} minMonth={firstDeliveryMonth(days)} />
        {/* fix-money2 D: the auto-bill cron stopped (GitHub switched it off) -> say so every day */}
        {cronStale(settings) && (
          <p className="card warn small" data-testid="autobill-cron-stale">
            {t('autoBillCronStale').replace('{d}', dmy(new Date(Number(settings.autoBill.cronAt) + 330 * 60000).toISOString().slice(0, 10), lang))}
          </p>
        )}
        {shouldPromptBills(settings) && (
          <div className="card warn">
            <p><b>{t('waBillsTitle')}</b></p>
            <p className="small">{t('waBillsIntro')}</p>
            {/* fix-money2 A: some went already from the server; the sender skips them */}
            {settings.autoBill && settings.autoBill.lastRun && settings.autoBill.lastRun.month === addMonths(monthOf(todayISO()), -1) && Number(settings.autoBill.lastRun.sent) > 0 && (
              <p className="small" data-testid="banner-auto-sent">{t('waAutoSentSkipped').replace('{n}', settings.autoBill.lastRun.sent)}</p>
            )}
            <button type="button" className="btn whatsapp big" onClick={() => setSending(addMonths(monthOf(todayISO()), -1))}>
              {t('sendBills')}
            </button>
          </div>
        )}
        <div className="tool-row">
          <button
            type="button"
            className="btn small icon-only"
            data-testid="wa-bills-icon"
            onClick={() => {
              // fix-money2 A: auto-bill already sent this month -> ask first (the sender skips them)
              if (autoSentAsk(settings, month) && !window.confirm(t('waAutoSentAsk'))) return;
              setSending(month);
            }}
            aria-label={t('waBillsShort')}
            title={t('waBillsShort')}
          >
            <WhatsAppIcon />
          </button>
          <button type="button" className={'btn small icon-btn' + (isLastDay ? ' on' : '')} onClick={() => setPhotos(true)}>
            <BillIcon /> {t('billPhotosShort')}
          </button>
          {/* always shown so the row keeps the same size and no gap; while amounts are hidden a tap
              asks for the PIN (or shows the amounts) first, it never exports hidden money */}
          <button
            type="button"
            className="btn small icon-only"
            data-testid="export-excel"
            onClick={showTotals ? exportExcel : toggleTotals}
            disabled={exporting}
            aria-label={t('exportExcel')}
            title={t('exportExcel')}
          >
            📊
          </button>
          <button type="button" className="btn small ghost" onClick={toggleTotals}>
            {showTotals ? '👁️' : pinLocked ? '🔒' : '👁️‍🗨️'} {showTotals ? t('hide') : t('show')}
          </button>
        </div>
        {exportErr && <p className="error small">{exportErr}</p>}
        {pinOpen && (
          <div className="card" style={{ marginBottom: '0.6rem' }}>
            <form onSubmit={submitPin} className="form-inline">
              <input
                type="password"
                inputMode="numeric"
                placeholder={t('pinEnter')}
                value={pinInput}
                onChange={(e) => setPinInput(e.target.value)}
                maxLength={12}
                autoFocus
              />
              <button type="submit" className="btn small primary">
                {t('pinUnlock')}
              </button>
              <button type="button" className="btn small ghost" onClick={() => setPinOpen(false)}>
                ✕
              </button>
            </form>
            {pinErr && <p className="error small">{pinErr}</p>}
          </div>
        )}
        {showTotals && (
          <div className="totals">
            <div className="total">
              <span>{t('billed')}</span>
              <b>{rupees(res.totals.billedPaise)}</b>
            </div>
            <div className="total good">
              <span>{t('collected')}</span>
              <b>{rupees(res.totals.collectedPaise)}</b>
            </div>
            <div className="total bad">
              <span>{t('pending')}</span>
              <b>{rupees(pendingNow)}</b>
            </div>
          </div>
        )}
        {showTotals && res.totals.advancePaise > 0 && (
          <p className="muted small">
            {t('advance')}: {rupees(res.totals.advancePaise)}
          </p>
        )}
        {!histOk && <p className="card warn small" data-testid="old-history-loading">{t('oldHistoryLoading')}</p>}
      </header>
      <StickySearch>
        <input className="search" type="search" placeholder={t('search')} aria-label={t('search')} value={query} onChange={(e) => setQuery(e.target.value)} />
      </StickySearch>
      <div className="screen-head">
        <div className="chips filter-chips" role="group">
          {[
            ['all', t('filterAll'), customerRows.length],
            ['unpaid', t('filterUnpaid'), unpaidCount],
            ['paid', t('filterPaid'), paidCount],
          ].map(([k, label, n]) => (
            <button key={k} type="button" className={'btn chip small' + (payFilter === k ? ' on' : '')} aria-pressed={payFilter === k} onClick={() => setPayFilter(k)}>
              {label} ({n})
            </button>
          ))}
        </div>
        <p className="muted small">{t('sortedByDue')}</p>
      </div>
      {customerRows.length === 0 && <p className="empty">{t('noActivity')}</p>}
      {customerRows.length > 0 && rows.length === 0 && <p className="empty">{t('noMatch')}</p>}
      <ul className="rows">
        {rows.map((r) => (
          <li key={r.customerId}>
            <button className={`row hisaab-row${isPaidRow(r) ? ' is-paid' : ''}`} onClick={() => openCustomer(r.customerId)}>
              {isPaidRow(r) && (
                <span className="paid-stamp" aria-hidden="true" data-testid="paid-stamp">
                  ✓ {t('paidStamp')}
                </span>
              )}
              <div className="row-top">
                <b>{r.customer.name}</b>
                {(() => {
                  // Header shows only this month's unpaid amount. Payments clear old dues first, so
                  // this month's part = min(month bill, total balance). Old dues stay in "Balance due".
                  const left = leftOf(r) || 0;
                  const monthDue = Math.max(0, Math.min(r.billedPaise || 0, left));
                  // Paid customers: header shows the amount paid this month (green), not ₹0.
                  if (isPaidRow(r)) {
                    return (
                      <b className={masked ? 'muted' : 'clear'} data-testid="row-balance">
                        {money(r.paidPaise + Math.min(r.paidAfterPaise || 0, Math.max(0, r.balancePaise)) || r.billedPaise)}
                      </b>
                    );
                  }
                  return (
                    <b className={masked ? 'muted' : left < 0 || monthDue === 0 ? 'clear' : 'due'} data-testid="row-balance">
                      {left < 0 ? `${t('advance')} ${money(-left)}` : money(monthDue)}
                    </b>
                  );
                })()}
              </div>
              <div className="grid-4 small">
                <span>
                  {t('totalLitres')}
                  <br />
                  <b>
                    {fmtQty(r.milkMl / 1000)} {t('litre')}
                  </b>
                </span>
                <span>
                  {t('milkAmount')}
                  <br />
                  <b>{money(r.milkPaise)}</b>
                </span>
                <span>
                  {t('paneer')}
                  <br />
                  <b>
                    {r.paneerG} {t('gram')} · {money(r.paneerPaise)}
                  </b>
                </span>
                <span>
                  {r.previousDuePaise < 0 ? t('previousAdvance') : t('previousDue')}
                  <br />
                  <b>{money(Math.abs(r.previousDuePaise))}</b>
                </span>
                <span>
                  {t('paidThisMonth')}
                  <br />
                  <b>{money(r.paidPaise)}</b>
                </span>
                <span>
                  {r.balancePaise < 0 ? t('advance') : t('balanceDue')}
                  <br />
                  <b className={r.balancePaise < 0 ? 'clear' : ''}>{money(Math.abs(r.balancePaise))}</b>
                </span>
              </div>
            </button>
          </li>
        ))}
      </ul>
      {hasSuppliers && (
        <h2>🏷️ {t('supplierHisaab')}</h2>
      )}
      {hasSuppliers && showTotals && (
        <div className="card" style={{ marginBottom: '0.8rem' }}>
          <p className="muted small" style={{ margin: '0 0 0.6rem 0' }}>{t('supplierHisaabHint')}</p>
          <div className="totals">
            <div className="total">
              <span>{t('purchased')}</span>
              <b>{rupees(sTotals.billedPaise)}</b>
            </div>
            <div className="total good">
              <span>{t('paidToSupplier')}</span>
              <b>{rupees(sTotals.collectedPaise)}</b>
            </div>
            <div className="total bad">
              <span>{t('weOwe')}</span>
              <b>{rupees(sTotals.pendingPaise)}</b>
            </div>
          </div>
        </div>
      )}
      {hasSuppliers && (
        <ul className="rows" data-testid="supplier-rows">
          {supplierRows.map((r) => (
            <li key={r.customerId}>
              <button className="row hisaab-row" onClick={() => openCustomer(r.customerId)}>
                <div className="row-top">
                  <b>
                    {r.customer.name}
                    <span className="tag supplier-tag"> 🏷️ {t('supplier')}</span>
                  </b>
                  <b>{money(Math.abs(r.balancePaise))}</b>
                </div>
                <div className="grid-4 small">
                  <span>
                    {t('totalLitres')}
                    <br />
                    <b>
                      {fmtQty(r.milkMl / 1000)} {t('litre')}
                    </b>
                  </span>
                  <span>
                    {t('purchased')}
                    <br />
                    <b>{money(r.billedPaise)}</b>
                  </span>
                  <span>
                    {t('paidToSupplier')}
                    <br />
                    <b>{money(r.paidPaise)}</b>
                  </span>
                  <span>
                    {r.balancePaise >= 0 ? t('weOwe') : t('advance')}
                    <br />
                    <b>{money(Math.abs(r.balancePaise))}</b>
                  </span>
                </div>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
