import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Banknote,
  BookOpen,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  Printer,
  Receipt,
  RotateCcw,
  Search,
  UserPlus,
  Users,
  Wallet,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import {
  computeDailyReconciliation,
  computeSubscriberStatement,
  createRealSubscriberAsStaff,
  createReversingPaymentEntry,
  exportDailyReconciliationExcel,
  exportSubscriberLedgerExcel,
  fetchStationAccountingInitial,
  getSubscriberNumber,
  matchesSubscriberSearch,
  mergeLedgerLists,
  mergePaymentLists,
  recordManualPayment,
  saveStationAccountingLocal,
  setAccountantPasswordBySelf,
  sortSubscribersByRule0,
  subscribeAccountingRealtime,
  syncCorrectedSubscriberBalance,
  updateSubscriberMeterOnly,
  withComputedMeterFlags,
} from '../lib/accountant';
import {
  loadLocalTestModeBundle,
  saveLocalTestModeBundle,
  subscribeTestSubscribersRealtime,
} from '../lib/testMode';
import {
  allocatePaymentCycleSplits,
  computeSubscriberArrearsBreakdown,
  formatOfficeAccountantDisplayName,
  isHameedAdadCollectorName,
  stripOfficeRoleSuffix,
} from '../lib/reconcileStation';
import { formatCompactYer, formatKwh, formatYer } from '../lib/formatters';
import { formatFirestoreUserMessage } from '../lib/firebase';
import { compareChronologicalAsc, getRecordReceiptSeq } from '../lib/receiptSequence';
import {
  pushBackGuardSentinel,
  registerAppBackHandler,
} from '../lib/backNavigation';
import {
  PAYMENT_METHOD_LABELS,
  type AccountantProfile,
  type LedgerEntry,
  type MeterReading,
  type PaymentMethod,
  type StationPaymentRecord,
  type Subscriber,
  type TestSubscriberRecord,
  type UnifiedDailyReceiptRow,
} from '../types/station';
import type { StationLocalState } from '../lib/offlineDb';

type DesktopScreen = 'home' | 'manual_payment' | 'collection' | 'receipts_log';
type ManualDetailView = 'pay' | 'subscribers' | 'accounts' | 'statement';
type SubFilterMode =
  | 'all'
  | 'has_debt'
  | 'has_credit'
  | 'needs_meter'
  | 'duplicate_meter';

const ALL_PAYMENT_METHODS: PaymentMethod[] = [
  'cash',
  'jeeb',
  'floosak',
  'jawali',
  'one_cash',
  'hawala',
];

function buildReversiblePaymentFromReceiptRow(
  rc: UnifiedDailyReceiptRow,
  sub: Subscriber | TestSubscriberRecord | undefined,
  stationId: string,
  isTest: boolean,
): StationPaymentRecord {
  const rawCode = String(rc.collectorCode ?? '').trim().toUpperCase();
  const validCollectorCode = /^[A-Z0-9-]{4,40}$/.test(rawCode) ? rawCode : undefined;
  const subNumber =
    String(rc.subscriberNumber ?? '').trim() ||
    (sub ? getSubscriberNumber(sub) : '') ||
    rc.subscriberId.replace(/^sub_/, '');
  return {
    id: rc.id,
    ...(typeof rc.receiptSeq === 'number' && rc.receiptSeq >= 1
      ? { receiptSeq: rc.receiptSeq }
      : {}),
    ...(rc.receiptNumber ? { receiptNumber: rc.receiptNumber } : {}),
    stationId,
    subscriberId: rc.subscriberId,
    subscriberNumber: subNumber,
    meterNumber: String(rc.meterNumber || sub?.meterNumber || '').trim(),
    subscriberName: String(rc.subscriberName || sub?.subscriberName || '').trim(),
    amountPaidYer: Math.round(Number(rc.amountPaidYer) || 0),
    method: rc.method || 'cash',
    transactionRef: rc.receiptNumber ? `سند-${rc.receiptNumber}` : '',
    notes: '',
    ...(validCollectorCode ? { collectorCode: validCollectorCode } : {}),
    recordedByRole: rc.recorderRole || 'collector',
    recordedByName: rc.recorderName || 'المحصّل',
    paidAt: rc.paidAt,
    balanceBeforeYer: 0,
    balanceAfterYer: 0,
    isReversal: Boolean(rc.isReversal),
    isTest,
    syncStatus: 'synced',
  };
}

interface AccountantPanelProps {
  state: StationLocalState;
  staffToken: string;
  accountant: AccountantProfile;
  onUpdateState: (next: StationLocalState) => void;
  onTriggerSilentSync?: () => void;
  cloudSyncTick?: number;
  isOnline?: boolean;
  onOpenGuide?: () => void;
  onLogout?: () => void;
}

export const AccountantPanel: React.FC<AccountantPanelProps> = ({
  state,
  staffToken,
  accountant,
  onUpdateState,
  onTriggerSilentSync,
  cloudSyncTick = 0,
  isOnline = true,
  onOpenGuide,
  onLogout,
}) => {
  const [activeScreen, setActiveScreen] = useState<DesktopScreen>('home');
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [drawerDragX, setDrawerDragX] = useState(0);
  const touchGestureRef = useRef<{
    startX: number;
    startY: number;
    mode: 'open' | 'close' | null;
  }>({ startX: 0, startY: 0, mode: null });
  const manualDetailsRef = useRef<HTMLElement | null>(null);
  const [selectedDate, setSelectedDate] = useState<string>(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [showAllDatesSummary, setShowAllDatesSummary] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [zoneFilter, setZoneFilter] = useState<string>('all');
  const [subFilter, setSubFilter] = useState<SubFilterMode>('all');
  const [useTestLedger, setUseTestLedger] = useState<boolean>(false);

  const [payments, setPayments] = useState<StationPaymentRecord[]>([]);
  const [ledgerEntries, setLedgerEntries] = useState<LedgerEntry[]>([]);
  const [testSubscribers, setTestSubscribers] = useState<TestSubscriberRecord[]>([]);
  const [feedback, setFeedback] = useState<{
    kind: 'ok' | 'err';
    text: string;
  } | null>(null);

  // Manual payment screen selection + inline form state
  const [selectedManualSubId, setSelectedManualSubId] = useState<string>('');
  const [manualDetailView, setManualDetailView] = useState<ManualDetailView>('pay');
  const [payAmount, setPayAmount] = useState('');
  const [payMethod, setPayMethod] = useState<PaymentMethod>('cash');
  const [payRef, setPayRef] = useState('');
  const [payNotes, setPayNotes] = useState('');
  const [submittingPayment, setSubmittingPayment] = useState(false);

  // Meter replacement modal state (Rule 0: changes meterNumber ONLY)
  const [editingMeterSub, setEditingMeterSub] = useState<Subscriber | null>(null);
  const [newMeterDraft, setNewMeterDraft] = useState('');
  const [savingMeter, setSavingMeter] = useState(false);

  // Ledger & Reversal state
  const [ledgerMethodFilter, setLedgerMethodFilter] = useState<'all' | PaymentMethod>('all');
  const [reversingPayment, setReversingPayment] =
    useState<StationPaymentRecord | null>(null);
  const [reversalReason, setReversalReason] = useState('');
  const [submittingReversal, setSubmittingReversal] = useState(false);

  // Self password setup/update modal
  const [accProfile, setAccProfile] = useState<AccountantProfile>(accountant);
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [pwPhoneDraft, setPwPhoneDraft] = useState(accountant.phone || '');
  const [pwNewDraft, setPwNewDraft] = useState('');
  const [pwConfirmDraft, setPwConfirmDraft] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);
  const [pwError, setPwError] = useState<string | null>(null);

  // Add real subscriber modal (1 - 8999 saved as-is without sorting or renumbering)
  const [addSubModalOpen, setAddSubModalOpen] = useState(false);
  const [newSubNumber, setNewSubNumber] = useState('');
  const [newSubName, setNewSubName] = useState('');
  const [newSubMeter, setNewSubMeter] = useState('');
  const [newSubPhone, setNewSubPhone] = useState('');
  const [newSubZone, setNewSubZone] = useState('شارع عام');
  const [newSubPrevReading, setNewSubPrevReading] = useState('0');
  const [newSubPrevDebt, setNewSubPrevDebt] = useState('0');
  const [savingNewSub, setSavingNewSub] = useState(false);
  const [addSubError, setAddSubError] = useState<string | null>(null);
  const [manualSyncing, setManualSyncing] = useState(false);

  useEffect(() => {
    setAccProfile(accountant);
    setPwPhoneDraft((prev) => prev || accountant.phone || '');
  }, [accountant]);

  const officialStarted = Boolean(state.station.officialModeStarted);

  useEffect(() => {
    if (officialStarted && useTestLedger) {
      setUseTestLedger(false);
    }
  }, [officialStarted, useTestLedger]);

  const accNavHistoryRef = useRef<
    Array<{ screen: DesktopScreen; detail: ManualDetailView }>
  >([]);
  const accPrevNavRef = useRef<{ screen: DesktopScreen; detail: ManualDetailView }>({
    screen: 'home',
    detail: 'pay',
  });
  const accRestoringNavRef = useRef(false);

  useEffect(() => {
    const curr = { screen: activeScreen, detail: manualDetailView };
    const prev = accPrevNavRef.current;
    if (accRestoringNavRef.current) {
      accRestoringNavRef.current = false;
      accPrevNavRef.current = curr;
      return;
    }
    if (curr.screen !== prev.screen || curr.detail !== prev.detail) {
      accNavHistoryRef.current = [...accNavHistoryRef.current.slice(-14), prev];
      accPrevNavRef.current = curr;
      pushBackGuardSentinel(true);
    }
  }, [activeScreen, manualDetailView]);

  const accBackHandlerRef = useRef<() => boolean>(() => false);
  accBackHandlerRef.current = () => {
    if (addSubModalOpen) {
      setAddSubModalOpen(false);
      return true;
    }
    if (passwordModalOpen) {
      setPasswordModalOpen(false);
      return true;
    }
    if (editingMeterSub) {
      setEditingMeterSub(null);
      return true;
    }
    if (reversingPayment) {
      setReversingPayment(null);
      return true;
    }
    if (mobileDrawerOpen) {
      setMobileDrawerOpen(false);
      return true;
    }
    const prev = accNavHistoryRef.current.pop();
    if (prev) {
      accRestoringNavRef.current = true;
      setActiveScreen(prev.screen);
      setManualDetailView(prev.detail);
      return true;
    }
    if (activeScreen === 'manual_payment' && manualDetailView !== 'pay') {
      accRestoringNavRef.current = true;
      setManualDetailView('pay');
      return true;
    }
    if (activeScreen !== 'home') {
      accRestoringNavRef.current = true;
      setActiveScreen('home');
      return true;
    }
    return false;
  };

  useEffect(() => {
    registerAppBackHandler(() => accBackHandlerRef.current());
    return () => registerAppBackHandler(null);
  }, []);

  // Refresh initial accounting data on mount, reconnect, or background sync completion
  useEffect(() => {
    let active = true;
    void fetchStationAccountingInitial(state.station.stationId, staffToken).then((res) => {
      if (!active) return;
      setPayments(res.payments);
      setLedgerEntries(res.ledger);
    });
    void loadLocalTestModeBundle(state.station.stationId).then((b) => {
      if (!active) return;
      setTestSubscribers(b.subscribers);
    });
    return () => {
      active = false;
    };
  }, [state.station.stationId, staffToken, cloudSyncTick, isOnline]);

  // Realtime listeners (always merge preserving pending local mutations)
  useEffect(() => {
    let active = true;
    const unsubAcc = subscribeAccountingRealtime({
      stationId: state.station.stationId,
      onPayments: (next) => {
        if (active) setPayments(next);
      },
      onLedger: (next) => {
        if (active) setLedgerEntries(next);
      },
    });
    const unsubTest = subscribeTestSubscribersRealtime(
      state.station.stationId,
      (next) => {
        if (active) setTestSubscribers(next);
      },
    );

    return () => {
      active = false;
      unsubAcc();
      unsubTest();
    };
  }, [state.station.stationId]);

  useEffect(() => {
    if (
      state.station.foundationalExcelUploaded === false &&
      state.station.foundationalClearedAt
    ) {
      const cutoff = String(state.station.foundationalClearedAt);
      const upAt = String(state.station.foundationalExcelUploadedAt ?? '');
      if (upAt && upAt > cutoff) return;
      const filteredPayments = (state.payments ?? []).filter(
        (p) => Boolean(p.paidAt) && String(p.paidAt) > cutoff,
      );
      const filteredLedger = (state.ledger ?? []).filter((l) => {
        const ts = String(l.date || l.createdAt || '');
        return Boolean(ts) && ts > cutoff;
      });
      setPayments((prev) =>
        prev.filter((p) => Boolean(p.paidAt) && String(p.paidAt) > cutoff),
      );
      setLedgerEntries((prev) =>
        prev.filter((l) => {
          const ts = String(l.date || l.createdAt || '');
          return Boolean(ts) && ts > cutoff;
        }),
      );
      lastAccSyncSigRef.current = '';
      void saveStationAccountingLocal(state.station.stationId, {
        payments: filteredPayments,
        ledger: filteredLedger,
      });
    }
  }, [
    state.station.stationId,
    state.station.foundationalClearedAt,
    state.station.foundationalExcelUploaded,
    state.station.foundationalExcelUploadedAt,
    state.payments,
    state.ledger,
  ]);

  const accShortName =
    stripOfficeRoleSuffix(accProfile.name) || 'حامد الردمي';
  const accOfficeFullTitle = formatOfficeAccountantDisplayName(accShortName);

  const pendingQueueCount = useMemo(() => {
    const subPending = state.subscribers.filter((s) => s.syncStatus === 'pending').length;
    const payPending = payments.filter(
      (p) => p.syncStatus === 'pending' || p.firestoreSynced === false,
    ).length;
    return subPending + payPending;
  }, [state.subscribers, payments]);

  useEffect(() => {
    if (pendingQueueCount === 0) {
      setManualSyncing(false);
    }
  }, [pendingQueueCount, cloudSyncTick]);

  useEffect(() => {
    if (!manualSyncing) return;
    const t = setTimeout(() => setManualSyncing(false), 3000);
    return () => clearTimeout(t);
  }, [manualSyncing]);

  const handleManualSyncClick = () => {
    if (!isOnline || manualSyncing) return;
    setManualSyncing(true);
    onTriggerSilentSync?.();
  };

  const clearCutoff = useMemo(() => {
    const st = state.station;
    if (st.foundationalExcelUploaded !== false || !st.foundationalClearedAt) return '';
    const clr = String(st.foundationalClearedAt);
    const up = String(st.foundationalExcelUploadedAt ?? '');
    if (up && up > clr) return '';
    return clr;
  }, [
    state.station.foundationalExcelUploaded,
    state.station.foundationalClearedAt,
    state.station.foundationalExcelUploadedAt,
  ]);

  const computedSubscribers = useMemo(() => {
    const active = clearCutoff
      ? state.subscribers.filter((s) => Boolean(s.updatedAt) && String(s.updatedAt) > clearCutoff)
      : state.subscribers;
    return sortSubscribersByRule0(withComputedMeterFlags(active));
  }, [state.subscribers, clearCutoff]);

  const activeSubscribersSource = useMemo<(Subscriber | TestSubscriberRecord)[]>(() => {
    if (useTestLedger && !officialStarted) {
      return sortSubscribersByRule0(testSubscribers);
    }
    return computedSubscribers;
  }, [useTestLedger, officialStarted, testSubscribers, computedSubscribers]);

  const zones = useMemo(() => {
    const set = new Set<string>();
    activeSubscribersSource.forEach((s) => {
      if (s.zoneStreet) set.add(s.zoneStreet);
    });
    return Array.from(set);
  }, [activeSubscribersSource]);

  const subscriberBalanceMap = useMemo(() => {
    const isTest = Boolean(useTestLedger && !officialStarted);
    const ledgerByKey = new Map<string, LedgerEntry[]>();
    const paymentsByKey = new Map<string, StationPaymentRecord[]>();
    const readingsBySubId = new Map<string, typeof state.readings>();
    const receiptsBySubId = new Map<string, typeof state.receipts>();

    for (const e of ledgerEntries) {
      if (Boolean(e.isTest) !== isTest) continue;
      if (e.subscriberId) {
        const arr = ledgerByKey.get(`id:${e.subscriberId}`) ?? [];
        arr.push(e);
        ledgerByKey.set(`id:${e.subscriberId}`, arr);
      }
      if (e.subscriberNumber) {
        const arr = ledgerByKey.get(`num:${e.subscriberNumber}`) ?? [];
        arr.push(e);
        ledgerByKey.set(`num:${e.subscriberNumber}`, arr);
      }
    }

    for (const p of payments) {
      if (Boolean(p.isTest) !== isTest) continue;
      if (p.subscriberId) {
        const arr = paymentsByKey.get(`id:${p.subscriberId}`) ?? [];
        arr.push(p);
        paymentsByKey.set(`id:${p.subscriberId}`, arr);
      }
      if (p.subscriberNumber) {
        const arr = paymentsByKey.get(`num:${p.subscriberNumber}`) ?? [];
        arr.push(p);
        paymentsByKey.set(`num:${p.subscriberNumber}`, arr);
      }
    }

    if (!isTest) {
      for (const rd of state.readings) {
        const arr = readingsBySubId.get(rd.subscriberId) ?? [];
        arr.push(rd);
        readingsBySubId.set(rd.subscriberId, arr);
      }
      for (const rc of state.receipts) {
        const arr = receiptsBySubId.get(rc.subscriberId) ?? [];
        arr.push(rc);
        receiptsBySubId.set(rc.subscriberId, arr);
      }
    }

    const map = new Map<
      string,
      {
        debtYer: number;
        creditYer: number;
        hasMovements: boolean;
        hasReversal: boolean;
      }
    >();

    for (const sub of activeSubscribersSource) {
      const subNum = getSubscriberNumber(sub);
      const subLedgerMap = new Map<string, LedgerEntry>();
      (ledgerByKey.get(`id:${sub.id}`) ?? []).forEach((e) => subLedgerMap.set(e.id, e));
      (ledgerByKey.get(`num:${subNum}`) ?? []).forEach((e) => subLedgerMap.set(e.id, e));

      const subPayMap = new Map<string, StationPaymentRecord>();
      (paymentsByKey.get(`id:${sub.id}`) ?? []).forEach((p) => subPayMap.set(p.id, p));
      (paymentsByKey.get(`num:${subNum}`) ?? []).forEach((p) => subPayMap.set(p.id, p));

      const subLedger = Array.from(subLedgerMap.values());
      const subPayments = Array.from(subPayMap.values());
      const hasReversal =
        subPayments.some((p) => Boolean(p.isReversal)) ||
        subLedger.some((e) => e.entryType === 'reversal');

      try {
        const stmt = computeSubscriberStatement({
          subscriber: sub,
          subscriberNumber: subNum,
          subscriberId: sub.id,
          ledgerEntries: subLedger,
          readings: isTest ? [] : (readingsBySubId.get(sub.id) ?? []),
          receipts: isTest ? [] : (receiptsBySubId.get(sub.id) ?? []),
          payments: subPayments,
          isTest,
        });

        map.set(sub.id, {
          debtYer: stmt.finalDebtYer,
          creditYer: stmt.finalCreditBalanceYer,
          hasMovements: stmt.hasMovements,
          hasReversal,
        });
      } catch {
        map.set(sub.id, {
          debtYer: Math.max(0, Math.round(Number(sub.previousDebtYer) || 0)),
          creditYer: Math.max(0, Math.round(Number(sub.creditBalanceYer) || 0)),
          hasMovements: false,
          hasReversal,
        });
      }
    }
    return map;
  }, [
    activeSubscribersSource,
    ledgerEntries,
    payments,
    state.readings,
    state.receipts,
    useTestLedger,
    officialStarted,
  ]);

  const repairedBalancesRef = useRef<Set<string>>(new Set());
  const inFlightBalanceSyncRef = useRef<Set<string>>(new Set());
  const lastAccSyncSigRef = useRef<string>('');
  const accStateRef = useRef(state);
  accStateRef.current = state;

  useEffect(() => {
    if (useTestLedger && !officialStarted) return;
    if (clearCutoff) return;
    const current = accStateRef.current;
    const changedParts: string[] = [];
    const nextSubscribers = current.subscribers.map((sub) => {
      const bal = subscriberBalanceMap.get(sub.id);
      if (!bal || !bal.hasMovements) return sub;
      const debtDiff = Math.abs(bal.debtYer - (Number(sub.previousDebtYer) || 0));
      const creditDiff = Math.abs(bal.creditYer - (Number(sub.creditBalanceYer) || 0));
      if (debtDiff <= 0.5 && creditDiff <= 0.5) return sub;
      const syncKey = `${sub.id}:${bal.debtYer}:${bal.creditYer}`;
      changedParts.push(syncKey);
      const repairedSub: Subscriber = {
        ...sub,
        previousDebtYer: bal.debtYer,
        creditBalanceYer: bal.creditYer,
      };
      if (
        isOnline &&
        !repairedBalancesRef.current.has(syncKey) &&
        !inFlightBalanceSyncRef.current.has(syncKey)
      ) {
        inFlightBalanceSyncRef.current.add(syncKey);
        void syncCorrectedSubscriberBalance({
          stationId: current.station.stationId,
          subscriber: repairedSub,
          previousDebtYer: bal.debtYer,
          creditBalanceYer: bal.creditYer,
          accountantId: accountant.id,
          accountantCode: accountant.activationCode,
          staffToken,
        })
          .then((ok) => {
            if (ok) {
              repairedBalancesRef.current.add(syncKey);
            }
          })
          .finally(() => {
            inFlightBalanceSyncRef.current.delete(syncKey);
          });
      }
      return repairedSub;
    });

    if (changedParts.length > 0) {
      const pushSig = `${current.station.stationId}:${changedParts.join('|')}`;
      if (lastAccSyncSigRef.current === pushSig) return;
      lastAccSyncSigRef.current = pushSig;
      onUpdateState({
        ...current,
        subscribers: nextSubscribers,
        payments: mergePaymentLists(
          payments.filter((p) => !p.isTest),
          current.payments ?? [],
        ),
        ledger: mergeLedgerLists(
          ledgerEntries.filter((l) => !l.isTest),
          current.ledger ?? [],
        ),
      });
    }
  }, [
    subscriberBalanceMap,
    payments,
    ledgerEntries,
    state.station.stationId,
    state.subscribers,
    useTestLedger,
    officialStarted,
    isOnline,
    accountant.id,
    accountant.activationCode,
    staffToken,
    onUpdateState,
  ]);

  const latestApprovedReadingBySub = useMemo(() => {
    const map = new Map<string, MeterReading>();
    if (useTestLedger && !officialStarted) return map;
    const sorted = [...state.readings]
      .filter(
        (r) =>
          r.approvalStatus !== 'rejected' &&
          r.approvalStatus !== 'pending_manager',
      )
      .sort((a, b) =>
        String(b.recordedAt ?? '').localeCompare(String(a.recordedAt ?? '')),
      );
    for (const r of sorted) {
      if (r.subscriberId && !map.has(r.subscriberId)) {
        map.set(r.subscriberId, r);
      }
      if (r.meterNumber && !map.has(`meter:${r.meterNumber}`)) {
        map.set(`meter:${r.meterNumber}`, r);
      }
    }
    return map;
  }, [state.readings, useTestLedger, officialStarted]);

  const filteredSubscribers = useMemo(() => {
    return activeSubscribersSource.filter((sub) => {
      const bal = subscriberBalanceMap.get(sub.id);
      const effectiveDebt = bal ? bal.debtYer : sub.previousDebtYer;
      const effectiveCredit = bal ? bal.creditYer : (sub.creditBalanceYer ?? 0);
      if (zoneFilter !== 'all' && sub.zoneStreet !== zoneFilter) return false;
      if (subFilter === 'has_debt' && !(effectiveDebt > 0)) return false;
      if (subFilter === 'has_credit' && !(effectiveCredit > 0)) return false;
      if (subFilter === 'needs_meter' && !sub.needsMeterNumberCompletion) return false;
      if (subFilter === 'duplicate_meter' && !sub.needsMeterReview) return false;
      return matchesSubscriberSearch(sub, searchQuery);
    });
  }, [activeSubscribersSource, subscriberBalanceMap, zoneFilter, subFilter, searchQuery]);

  const stationArrearsSplit = useMemo(
    () =>
      allocatePaymentCycleSplits({
        subscribers: activeSubscribersSource as Subscriber[],
        readings: useTestLedger && !officialStarted ? [] : state.readings,
        receipts: useTestLedger && !officialStarted ? [] : state.receipts,
        payments,
        isTest: useTestLedger && !officialStarted,
      }),
    [
      activeSubscribersSource,
      state.readings,
      state.receipts,
      payments,
      useTestLedger,
      officialStarted,
    ],
  );

  const dailySummary = useMemo(
    () =>
      computeDailyReconciliation({
        targetDate: showAllDatesSummary ? 'all' : selectedDate,
        receipts: state.receipts,
        payments,
        collectors: state.collectors,
        subscribers: activeSubscribersSource as Subscriber[],
        readings: state.readings,
        accountantName: accShortName,
        isTestMode: useTestLedger && !officialStarted,
      }),
    [
      showAllDatesSummary,
      selectedDate,
      state.receipts,
      payments,
      state.collectors,
      activeSubscribersSource,
      state.readings,
      accShortName,
      useTestLedger,
      officialStarted,
    ],
  );

  const selectedManualSub = useMemo(() => {
    if (!selectedManualSubId) return null;
    return activeSubscribersSource.find((s) => s.id === selectedManualSubId) ?? null;
  }, [activeSubscribersSource, selectedManualSubId]);

  const getSubscriberDisplayReading = (sub: Subscriber | TestSubscriberRecord) => {
    const latestRd =
      latestApprovedReadingBySub.get(sub.id) ??
      (sub.meterNumber ? latestApprovedReadingBySub.get(`meter:${sub.meterNumber}`) : undefined);
    const useLatestRd =
      Boolean(latestRd) &&
      (!sub.updatedAt ||
        String(latestRd!.recordedAt ?? '') >= String(sub.updatedAt) ||
        Math.abs(
          (Number(sub.currentReading) || 0) - (Number(latestRd!.currentReading) || 0),
        ) < 0.01);
    const prev = useLatestRd ? latestRd!.previousReading : sub.previousReading;
    const curr = useLatestRd ? latestRd!.currentReading : sub.currentReading;
    const consumption = useLatestRd
      ? latestRd!.consumptionKwh
      : Math.max(0, Math.round((curr - prev) * 100) / 100);
    const date = useLatestRd
      ? latestRd!.recordedAt
      : (sub as Subscriber).previousReadingDate || '';
    return { latestRd, prev, curr, consumption, date };
  };

  const selectedManualBreakdown = useMemo(() => {
    if (!selectedManualSub) return null;
    const bal = subscriberBalanceMap.get(selectedManualSub.id);
    const totalDebt = bal ? bal.debtYer : selectedManualSub.previousDebtYer;
    const latestRd =
      latestApprovedReadingBySub.get(selectedManualSub.id) ??
      (selectedManualSub.meterNumber
        ? latestApprovedReadingBySub.get(`meter:${selectedManualSub.meterNumber}`)
        : undefined);
    return computeSubscriberArrearsBreakdown({
      subscriber: {
        ...selectedManualSub,
        previousDebtYer: totalDebt,
      },
      latestApprovedReading: latestRd,
      receipts: useTestLedger && !officialStarted ? [] : state.receipts,
      payments,
      isTest: useTestLedger && !officialStarted,
    });
  }, [
    selectedManualSub,
    subscriberBalanceMap,
    latestApprovedReadingBySub,
    useTestLedger,
    officialStarted,
    state.receipts,
    payments,
  ]);

  const selectedSubscriberStatement = useMemo(() => {
    if (!selectedManualSub) return null;
    const subNum = getSubscriberNumber(selectedManualSub);
    return computeSubscriberStatement({
      subscriber: selectedManualSub,
      subscriberNumber: subNum,
      subscriberId: selectedManualSub.id,
      ledgerEntries,
      readings: state.readings,
      receipts: state.receipts,
      payments,
      isTest: useTestLedger && !officialStarted,
    });
  }, [
    selectedManualSub,
    ledgerEntries,
    state.readings,
    state.receipts,
    payments,
    useTestLedger,
    officialStarted,
  ]);

  const selectedSubscriberLedger = useMemo(() => {
    if (!selectedSubscriberStatement) return [];
    if (ledgerMethodFilter === 'all') return selectedSubscriberStatement.entries;
    return selectedSubscriberStatement.entries.filter(
      (e) => e.method === ledgerMethodFilter,
    );
  }, [selectedSubscriberStatement, ledgerMethodFilter]);

  const selectedSubscriberPayments = useMemo(() => {
    if (!selectedManualSub) return [];
    const subNum = getSubscriberNumber(selectedManualSub);
    const isTest = Boolean(useTestLedger && !officialStarted);
    const matchedPayments = payments.filter(
      (p) =>
        Boolean(p.isTest) === isTest &&
        (p.subscriberId === selectedManualSub.id || p.subscriberNumber === subNum),
    );
    const combined: StationPaymentRecord[] = [...matchedPayments];
    if (!isTest) {
      const seenIds = new Set(matchedPayments.map((p) => p.id));
      const seenSeqs = new Set<number>();
      for (const p of matchedPayments) {
        if (!p.isReversal && typeof p.receiptSeq === 'number' && p.receiptSeq >= 1) {
          seenSeqs.add(p.receiptSeq);
        }
      }
      for (const rc of state.receipts) {
        if (!rc?.id || seenIds.has(rc.id)) continue;
        const rcSubNum = rc.subscriberId.replace(/^sub_/, '');
        if (rc.subscriberId !== selectedManualSub.id && rcSubNum !== subNum) {
          continue;
        }
        if (typeof rc.receiptSeq === 'number' && rc.receiptSeq >= 1 && seenSeqs.has(rc.receiptSeq)) {
          continue;
        }
        seenIds.add(rc.id);
        combined.push(
          buildReversiblePaymentFromReceiptRow(
            {
              id: rc.id,
              receiptSeq: rc.receiptSeq,
              receiptNumber: rc.receiptNumber,
              subscriberId: rc.subscriberId,
              subscriberNumber: rcSubNum || subNum,
              meterNumber: rc.meterNumber,
              subscriberName: rc.subscriberName,
              amountPaidYer: rc.amountPaidYer,
              paidAt: rc.paidAt,
              recorderRole: 'collector',
              collectorCode: rc.collectorUid,
              recorderName: rc.collectorName,
              method: 'cash',
              appliedToCurrentCycleYer: 0,
              appliedToOldArrearsYer: 0,
            },
            selectedManualSub,
            state.station.stationId,
            false,
          ),
        );
      }
    }
    return combined.sort((a, b) =>
      compareChronologicalAsc(
        a.paidAt,
        b.paidAt,
        getRecordReceiptSeq(a),
        getRecordReceiptSeq(b),
        a.id,
        b.id,
      ),
    );
  }, [
    selectedManualSub,
    payments,
    state.receipts,
    state.station.stationId,
    useTestLedger,
    officialStarted,
  ]);

  const paymentsById = useMemo(() => {
    const map = new Map<string, StationPaymentRecord>();
    for (const p of payments) {
      if (p?.id) map.set(p.id, p);
    }
    return map;
  }, [payments]);

  const reversedPaymentIds = useMemo(() => {
    const set = new Set<string>();
    for (const p of payments) {
      if (p.isReversal && p.reversedPaymentId) {
        set.add(p.reversedPaymentId);
      }
    }
    return set;
  }, [payments]);

  const receiptsLogRows = useMemo(() => {
    if (ledgerMethodFilter === 'all') return dailySummary.dedupedReceipts;
    return dailySummary.dedupedReceipts.filter((r) => r.method === ledgerMethodFilter);
  }, [dailySummary.dedupedReceipts, ledgerMethodFilter]);

  const handleSelectManualSubscriber = (sub: Subscriber | TestSubscriberRecord) => {
    const bal = subscriberBalanceMap.get(sub.id);
    const effectiveDebt = bal ? bal.debtYer : sub.previousDebtYer;
    setSelectedManualSubId(sub.id);
    setPayAmount(effectiveDebt > 0 ? String(effectiveDebt) : '');
    setPayMethod('cash');
    setPayRef('');
    setPayNotes('');
    setFeedback(null);
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
      requestAnimationFrame(() => {
        manualDetailsRef.current?.scrollIntoView({
          behavior: 'smooth',
          block: 'start',
        });
      });
    }
  };

  const handleSubmitManualPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedManualSub) return;
    setSubmittingPayment(true);
    setFeedback(null);
    const isTest = Boolean(useTestLedger && !officialStarted);

    try {
      const result = await recordManualPayment({
        stationId: state.station.stationId,
        subscriber: selectedManualSub,
        amountPaidYer: Number(payAmount),
        method: payMethod,
        transactionRef: payRef,
        notes: payNotes,
        recordedByRole: 'accountant',
        recordedByName: accOfficeFullTitle,
        accountantId: accountant.id,
        accountantCode: accountant.activationCode,
        managerCode: state.station.licenseCode,
        staffToken,
        isTest,
        existingPayments: payments,
        existingLedger: ledgerEntries,
        readings: state.readings,
        receipts: state.receipts,
      });

      setPayments((prev) => mergePaymentLists(prev, [result.payment]));
      setLedgerEntries((prev) => mergeLedgerLists(prev, [result.ledgerEntry]));

      if (isTest) {
        const nextTest = testSubscribers.map((s) =>
          s.id === selectedManualSub.id
            ? {
                ...s,
                previousDebtYer: result.updatedDebtYer,
                creditBalanceYer: result.updatedCreditBalanceYer,
                updatedAt: result.payment.paidAt,
              }
            : s,
        );
        setTestSubscribers(nextTest);
        await saveLocalTestModeBundle(state.station.stationId, {
          subscribers: nextTest,
          payments: mergePaymentLists(payments, [result.payment]),
          ledger: mergeLedgerLists(ledgerEntries, [result.ledgerEntry]),
        });
      } else {
        const nextSubs = state.subscribers.map((s) =>
          s.id === selectedManualSub.id
            ? {
                ...s,
                previousDebtYer: result.updatedDebtYer,
                creditBalanceYer: result.updatedCreditBalanceYer,
                updatedAt: result.payment.paidAt,
              }
            : s,
        );
        onUpdateState({
          ...state,
          subscribers: nextSubs,
          payments: mergePaymentLists(state.payments ?? [], [result.payment]),
          ledger: mergeLedgerLists(state.ledger ?? [], [result.ledgerEntry]),
        });
        if (result.payment.syncStatus === 'pending' && isOnline) {
          onTriggerSilentSync?.();
        }
      }

      setPayAmount(result.updatedDebtYer > 0 ? String(result.updatedDebtYer) : '');
      setPayRef('');
      setPayNotes('');
      const receiptLabel = result.payment.receiptNumber
        ? `سند #${result.payment.receiptNumber} — `
        : '';
      setFeedback({
        kind: 'ok',
        text:
          result.payment.syncStatus === 'pending'
            ? `تم تسجيل السداد (${receiptLabel}${formatYer(result.payment.amountPaidYer)}) للمشترك #${result.payment.subscriberNumber} باسم ${accOfficeFullTitle} محلياً وسيتم ترحيله تلقائياً عند توفر الاتصال.`
            : `تم تسجيل السداد (${receiptLabel}${formatYer(result.payment.amountPaidYer)}) للمشترك #${result.payment.subscriberNumber} باسم ${accOfficeFullTitle}.`,
      });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: formatFirestoreUserMessage(err, 'تعذر تسجيل السداد.'),
      });
    } finally {
      setSubmittingPayment(false);
    }
  };

  const handleSaveMeterReplacement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingMeterSub) return;
    setSavingMeter(true);
    setFeedback(null);
    try {
      const nextSubs = await updateSubscriberMeterOnly({
        stationId: state.station.stationId,
        subscriber: editingMeterSub,
        newMeterNumber: newMeterDraft,
        allSubscribers: state.subscribers,
        accountantId: accountant.id,
        accountantCode: accountant.activationCode,
        managerCode: state.station.licenseCode,
        staffToken,
      });
      onUpdateState({ ...state, subscribers: nextSubs });
      const updatedTarget = nextSubs.find((s) => s.id === editingMeterSub.id);
      if (updatedTarget?.syncStatus === 'pending' && isOnline) {
        onTriggerSilentSync?.();
      }
      setEditingMeterSub(null);
      setFeedback({
        kind: 'ok',
        text:
          updatedTarget?.syncStatus === 'pending'
            ? `تم تحديث رقم العداد محلياً للمشترك #${getSubscriberNumber(editingMeterSub)} مع بقاء المتأخرات كما هي.`
            : `تم تحديث رقم العداد للمشترك #${getSubscriberNumber(editingMeterSub)} مع بقاء المتأخرات كما هي.`,
      });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: formatFirestoreUserMessage(err, 'تعذر تحديث رقم العداد.'),
      });
    } finally {
      setSavingMeter(false);
    }
  };

  const handleConfirmReversal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reversingPayment) return;
    const targetSub = activeSubscribersSource.find(
      (s) =>
        s.id === reversingPayment.subscriberId ||
        getSubscriberNumber(s) === reversingPayment.subscriberNumber,
    );
    if (!targetSub) {
      setFeedback({ kind: 'err', text: 'لم يتم العثور على سجل المشترك لعكس القيد.' });
      return;
    }
    setSubmittingReversal(true);
    setFeedback(null);
    try {
      const res = await createReversingPaymentEntry({
        stationId: state.station.stationId,
        originalPayment: reversingPayment,
        subscriber: targetSub,
        reason: reversalReason || 'قيد عكسي لتصحيح عملية سداد',
        recordedByRole: 'accountant',
        recordedByName: accOfficeFullTitle,
        accountantId: accountant.id,
        accountantCode: accountant.activationCode,
        managerCode: state.station.licenseCode,
        staffToken,
        existingPayments: payments,
        existingLedger: ledgerEntries,
        readings: state.readings,
        receipts: state.receipts,
      });
      setPayments((prev) => mergePaymentLists(prev, [res.reversalPayment]));
      setLedgerEntries((prev) => mergeLedgerLists(prev, [res.ledgerEntry]));

      if (reversingPayment.isTest) {
        const nextTest = testSubscribers.map((s) =>
          s.id === targetSub.id
            ? {
                ...s,
                previousDebtYer: res.updatedDebtYer,
                creditBalanceYer: res.updatedCreditBalanceYer,
                updatedAt: res.reversalPayment.paidAt,
              }
            : s,
        );
        setTestSubscribers(nextTest);
        await saveLocalTestModeBundle(state.station.stationId, {
          subscribers: nextTest,
          payments: mergePaymentLists(payments, [res.reversalPayment]),
          ledger: mergeLedgerLists(ledgerEntries, [res.ledgerEntry]),
        });
      } else {
        const nextSubs = state.subscribers.map((s) =>
          s.id === targetSub.id
            ? {
                ...s,
                previousDebtYer: res.updatedDebtYer,
                creditBalanceYer: res.updatedCreditBalanceYer,
                updatedAt: res.reversalPayment.paidAt,
              }
            : s,
        );
        onUpdateState({
          ...state,
          subscribers: nextSubs,
          payments: mergePaymentLists(state.payments ?? [], [res.reversalPayment]),
          ledger: mergeLedgerLists(state.ledger ?? [], [res.ledgerEntry]),
        });
        if (res.reversalPayment.syncStatus === 'pending' && isOnline) {
          onTriggerSilentSync?.();
        }
      }
      const origLabel = reversingPayment.receiptNumber
        ? `سند #${reversingPayment.receiptNumber}`
        : reversingPayment.id;
      setReversingPayment(null);
      setReversalReason('');
      setFeedback({
        kind: 'ok',
        text: `تم إنشاء قيد عكسي وتسوية للـ ${origLabel} باسم ${accOfficeFullTitle} وتحديث الرصيد دون حذف السجل المحاسبي.`,
      });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: formatFirestoreUserMessage(err, 'تعذر تنفيذ القيد العكسي.'),
      });
    } finally {
      setSubmittingReversal(false);
    }
  };

  const handleSaveSelfPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwError(null);
    if (pwNewDraft.length < 4) {
      setPwError('كلمة المرور يجب أن تكون 4 أحرف أو أرقام على الأقل.');
      return;
    }
    if (pwNewDraft !== pwConfirmDraft) {
      setPwError('كلمتا المرور غير متطابقتين.');
      return;
    }
    setSavingPassword(true);
    try {
      const updated = await setAccountantPasswordBySelf({
        stationId: state.station.stationId,
        stationName: state.station.stationName,
        accountant: accProfile,
        phone: pwPhoneDraft,
        password: pwNewDraft,
        staffToken,
      });
      setAccProfile(updated);
      setPasswordModalOpen(false);
      setPwNewDraft('');
      setPwConfirmDraft('');
      setFeedback({
        kind: 'ok',
        text: `تم حفظ رقم الهاتف (${updated.phone}) وكلمة المرور بنجاح للدخول في المرات القادمة.`,
      });
    } catch (err) {
      setPwError(formatFirestoreUserMessage(err, 'تعذر حفظ كلمة المرور.'));
    } finally {
      setSavingPassword(false);
    }
  };

  const handleAddRealSubscriber = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddSubError(null);
    setSavingNewSub(true);
    try {
      const res = await createRealSubscriberAsStaff({
        stationId: state.station.stationId,
        subscriberNumber: newSubNumber,
        subscriberName: newSubName,
        meterNumber: newSubMeter,
        phone: newSubPhone,
        zoneStreet: newSubZone,
        previousReading: Number(newSubPrevReading) || 0,
        previousDebtYer: Number(newSubPrevDebt) || 0,
        allSubscribers: state.subscribers,
        accountantId: accountant.id,
        accountantCode: accountant.activationCode,
        managerCode: state.station.licenseCode,
        staffToken,
      });
      onUpdateState({ ...state, subscribers: res.updatedList });
      if (res.subscriber.syncStatus === 'pending' && isOnline) {
        onTriggerSilentSync?.();
      }
      setAddSubModalOpen(false);
      setNewSubNumber('');
      setNewSubName('');
      setNewSubMeter('');
      setNewSubPhone('');
      setNewSubPrevReading('0');
      setNewSubPrevDebt('0');
      setSelectedManualSubId(res.subscriber.id);
      setFeedback({
        kind: 'ok',
        text: `تم حفظ المشترك #${res.subscriber.subscriberNumber} «${res.subscriber.subscriberName}».`,
      });
    } catch (err) {
      setAddSubError(
        err instanceof Error ? err.message : 'تعذر إضافة المشترك.',
      );
    } finally {
      setSavingNewSub(false);
    }
  };

  const sidebarItems: Array<{
    id: DesktopScreen;
    label: string;
    icon: React.ReactNode;
    meta?: string;
  }> = [
    {
      id: 'home',
      label: 'الرئيسية',
      icon: <LayoutDashboard className="w-4 h-4 shrink-0" />,
    },
    {
      id: 'manual_payment',
      label: 'سداد يدوي',
      icon: <Banknote className="w-4 h-4 shrink-0" />,
      meta: `${filteredSubscribers.length}`,
    },
    {
      id: 'collection',
      label: 'التحصيل',
      icon: <Wallet className="w-4 h-4 shrink-0" />,
    },
    {
      id: 'receipts_log',
      label: 'سجل السندات',
      icon: <Receipt className="w-4 h-4 shrink-0" />,
      meta: `${dailySummary.dedupedReceipts.length}`,
    },
  ];

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (typeof window === 'undefined' || window.innerWidth >= 768) return;
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    if (mobileDrawerOpen) {
      touchGestureRef.current = {
        startX: t.clientX,
        startY: t.clientY,
        mode: 'close',
      };
      setDrawerDragX(0);
    } else {
      const distFromRight = window.innerWidth - t.clientX;
      if (distFromRight <= 36) {
        touchGestureRef.current = {
          startX: t.clientX,
          startY: t.clientY,
          mode: 'open',
        };
      } else {
        touchGestureRef.current.mode = null;
      }
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const g = touchGestureRef.current;
    if (!g.mode || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - g.startX;
    const dy = t.clientY - g.startY;
    if (g.mode === 'open') {
      if (dx < -45 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        setMobileDrawerOpen(true);
        g.mode = null;
      }
    } else if (g.mode === 'close') {
      if (dx > 8 && Math.abs(dx) > Math.abs(dy)) {
        setDrawerDragX(Math.min(dx, 320));
      }
    }
  };

  const handleTouchEnd = () => {
    const g = touchGestureRef.current;
    if (g.mode === 'close' && drawerDragX > 60) {
      setMobileDrawerOpen(false);
    }
    setDrawerDragX(0);
    touchGestureRef.current.mode = null;
  };

  return (
    <div
      dir="rtl"
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      className="min-h-[100dvh] md:h-[100dvh] w-full flex flex-col overflow-x-clip md:overflow-hidden bg-slate-50 text-slate-900"
    >
      {/* Mobile Compact Fixed Top Bar (< 768px) */}
      <header className="sticky top-0 min-h-14 py-1.5 shrink-0 bg-white border-b border-slate-200 px-3 flex md:hidden items-center justify-between gap-2 z-30 safe-top print:hidden">
        <button
          type="button"
          onClick={() => setMobileDrawerOpen(true)}
          aria-label="فتح القائمة الجانبية"
          className="min-w-[44px] min-h-[44px] -mr-1 rounded-xl inline-flex items-center justify-center text-slate-800 hover:bg-slate-100 active:bg-slate-200 cursor-pointer shrink-0"
        >
          <Menu className="w-6 h-6" />
        </button>

        <div className="min-w-0 flex-1 text-center">
          <span className="text-xs sm:text-sm font-extrabold text-slate-900 leading-snug break-words block">
            لوحة المحاسب - {state.station.stationName}
          </span>
        </div>

        {onLogout ? (
          <button
            type="button"
            onClick={onLogout}
            className="min-h-[40px] px-3 py-1.5 text-xs font-bold text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>خروج</span>
          </button>
        ) : (
          <div className="w-11 shrink-0" />
        )}
      </header>

      {/* Mobile Slide-Out Drawer (< 768px, covers 80% width) */}
      <div
        aria-hidden={!mobileDrawerOpen}
        className={`fixed inset-0 z-50 md:hidden transition-opacity duration-200 print:hidden ${
          mobileDrawerOpen
            ? 'opacity-100 pointer-events-auto'
            : 'opacity-0 pointer-events-none'
        }`}
      >
        {/* Dark Semi-Transparent Backdrop (20% remaining area) */}
        <div
          onClick={() => setMobileDrawerOpen(false)}
          className="absolute inset-0 bg-slate-950/60"
        />

        {/* 80% Width Sliding RTL Drawer */}
        <aside
          style={
            drawerDragX > 0
              ? { transform: `translateX(${drawerDragX}px)` }
              : undefined
          }
          className={`relative mr-0 ml-auto w-[80vw] max-w-[340px] h-full bg-[#062738] text-white shadow-2xl flex flex-col justify-between overflow-y-auto ${
            drawerDragX > 0
              ? 'transition-none'
              : 'transition-transform duration-200 ease-out'
          } ${mobileDrawerOpen ? 'translate-x-0' : 'translate-x-full'}`}
        >
          <div className="p-4 space-y-4">
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-white/10">
              <div className="flex items-center gap-2 min-w-0">
                <span className="w-7 h-7 rounded-lg bg-emerald-500 text-slate-950 inline-flex items-center justify-center shrink-0">
                  <Zap className="w-4 h-4" />
                </span>
                <span className="text-xs font-extrabold text-white leading-snug">
                  نظام إدارة الكهرباء التجارية
                </span>
              </div>
              <button
                type="button"
                onClick={() => setMobileDrawerOpen(false)}
                aria-label="إغلاق القائمة"
                className="min-w-[40px] min-h-[40px] rounded-xl inline-flex items-center justify-center text-slate-200 hover:bg-white/10 cursor-pointer shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Accountant & Station Identity */}
            <div className="rounded-xl bg-white/10 border border-white/15 p-3.5 space-y-1.5">
              <div className="text-sm font-extrabold text-white leading-snug break-words">
                لوحة المحاسب - {state.station.stationName}
              </div>
              <div className="text-xs font-bold text-emerald-200 leading-snug break-words">
                المحاسب: {accShortName}
              </div>
              <div className="text-[11px] text-emerald-100/80">
                محاسب + محصل مكتبي
              </div>
              <div className="text-[11px] text-slate-200 font-mono-nums pt-1 border-t border-white/10 flex flex-wrap items-center gap-x-2">
                {accProfile.activationCode && (
                  <span>كود: {accProfile.activationCode}</span>
                )}
                {accProfile.phone && <span>· {accProfile.phone}</span>}
              </div>
            </div>

            {/* 4 Mobile Drawer Navigation Links */}
            <nav aria-label="أقسام لوحة المحاسب" className="space-y-1.5">
              {sidebarItems.map((item) => {
                const isActive = activeScreen === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveScreen(item.id);
                      setMobileDrawerOpen(false);
                    }}
                    className={`w-full min-h-[46px] px-3.5 py-2.5 rounded-xl flex items-center justify-between gap-2 text-sm font-bold transition-colors cursor-pointer ${
                      isActive
                        ? 'bg-emerald-500 text-slate-950 shadow-sm'
                        : 'text-slate-100 hover:bg-white/10'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 whitespace-nowrap">
                      {item.icon}
                      <span>{item.label}</span>
                    </span>
                    {item.meta !== undefined && (
                      <span
                        className={`text-xs font-mono-nums ${
                          isActive ? 'text-slate-900 font-extrabold' : 'text-emerald-200/80'
                        }`}
                      >
                        ({item.meta})
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>

            {/* Mobile Utility Controls */}
            <div className="pt-2 border-t border-white/10 space-y-2">
              {pendingQueueCount > 0 && (
                <button
                  type="button"
                  disabled={!isOnline || manualSyncing}
                  onClick={handleManualSyncClick}
                  className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-amber-400/20 border border-amber-300/40 text-amber-200 text-xs font-bold flex items-center justify-center cursor-pointer disabled:opacity-70"
                >
                  {manualSyncing
                    ? 'جاري المزامنة...'
                    : `بانتظار المزامنة (${pendingQueueCount})`}
                </button>
              )}
              {!officialStarted && (
                <button
                  type="button"
                  onClick={() => {
                    setUseTestLedger((v) => !v);
                    setMobileDrawerOpen(false);
                  }}
                  className={`w-full min-h-[42px] px-3 py-2 rounded-xl text-xs font-bold border cursor-pointer ${
                    useTestLedger
                      ? 'bg-amber-600 border-amber-500 text-white'
                      : 'bg-white/5 border-white/15 text-slate-100 hover:bg-white/10'
                  }`}
                >
                  {useTestLedger ? 'عرض الدفتر الحقيقي' : 'سجل التجربة (9001–9020)'}
                </button>
              )}
              {onOpenGuide && (
                <button
                  type="button"
                  onClick={() => {
                    setMobileDrawerOpen(false);
                    onOpenGuide();
                  }}
                  className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-emerald-100 text-xs font-bold inline-flex items-center justify-center gap-2 cursor-pointer"
                >
                  <BookOpen className="w-4 h-4" />
                  <span>دليل المستخدم</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setMobileDrawerOpen(false);
                  setPwError(null);
                  setPwPhoneDraft(accProfile.phone || '');
                  setPwNewDraft('');
                  setPwConfirmDraft('');
                  setPasswordModalOpen(true);
                }}
                className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-white text-xs font-bold inline-flex items-center justify-center gap-2 cursor-pointer"
              >
                <KeyRound className="w-4 h-4" />
                <span>
                  {accProfile.phone ? 'تعديل الهاتف وكلمة المرور' : 'تفعيل الهاتف وكلمة المرور'}
                </span>
              </button>
            </div>
          </div>

          <div className="p-4 border-t border-white/10 space-y-1">
            <div className="text-[11px] text-emerald-100/80">
              الإجمالي الكلي ({showAllDatesSummary ? 'كل الأيام' : selectedDate})
            </div>
            <div className="text-lg font-extrabold font-mono-nums text-emerald-300">
              {formatYer(dailySummary.sevenCardTotalYer)}
            </div>
            <div className="text-[10px] text-slate-300">
              5 محصلين ميدانيين + {dailySummary.accountantName} (مكتب)
            </div>
          </div>
        </aside>
      </div>

      {/* Fixed Desktop Top Bar (>= 768px) */}
      <header className="h-14 shrink-0 bg-white border-b border-slate-200 px-5 hidden md:flex items-center justify-between gap-6 z-30 print:hidden">
        <div className="flex items-center gap-3 min-w-0">
          <span className="w-8 h-8 rounded-lg bg-teal-700 text-white inline-flex items-center justify-center shrink-0">
            <Zap className="w-4 h-4" />
          </span>
          <span className="text-base font-extrabold tracking-tight text-slate-900 whitespace-nowrap shrink-0">
            نظام إدارة الكهرباء التجارية
          </span>
          <span className="text-xs text-slate-400">·</span>
          <span className="text-xs font-bold text-slate-600 leading-snug">
            {state.station.stationName}
          </span>
          {useTestLedger && !officialStarted && (
            <span className="px-2 py-0.5 text-[11px] font-extrabold rounded bg-amber-100 text-amber-900 border border-amber-300 whitespace-nowrap shrink-0">
              وضع التجربة (9001–9020)
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {pendingQueueCount > 0 && (
            <button
              type="button"
              disabled={!isOnline || manualSyncing}
              onClick={handleManualSyncClick}
              className="px-2.5 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-xs font-bold whitespace-nowrap cursor-pointer disabled:opacity-70"
            >
              {manualSyncing
                ? 'جاري المزامنة...'
                : `بانتظار المزامنة (${pendingQueueCount})`}
            </button>
          )}
          {!officialStarted && (
            <button
              type="button"
              onClick={() => setUseTestLedger((v) => !v)}
              className={`px-3 py-1.5 text-xs font-bold rounded-lg border whitespace-nowrap cursor-pointer ${
                useTestLedger
                  ? 'bg-amber-600 border-amber-700 text-white'
                  : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
              }`}
            >
              {useTestLedger ? 'عرض الدفتر الحقيقي' : 'سجل التجربة'}
            </button>
          )}
          {onOpenGuide && (
            <button
              type="button"
              onClick={onOpenGuide}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
            >
              <BookOpen className="w-3.5 h-3.5" />
              <span>الدليل</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setPwError(null);
              setPwPhoneDraft(accProfile.phone || '');
              setPwNewDraft('');
              setPwConfirmDraft('');
              setPasswordModalOpen(true);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold rounded-lg bg-slate-900 hover:bg-slate-800 text-white whitespace-nowrap shrink-0 cursor-pointer"
          >
            <KeyRound className="w-3.5 h-3.5" />
            <span>
              {accProfile.phone ? 'تعديل الهاتف وكلمة المرور' : 'تفعيل الهاتف وكلمة المرور'}
            </span>
          </button>
          {onLogout && (
            <button
              type="button"
              onClick={onLogout}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>خروج</span>
            </button>
          )}
        </div>
      </header>

      {/* Body: Fixed Right Sidebar (>=768px) + Responsive Full-Width Main Content */}
      <div className="flex-1 md:min-h-0 flex flex-col md:flex-row md:overflow-hidden">
        {/* Fixed Desktop Sidebar (Completely Hidden on Mobile < 768px) */}
        <aside className="hidden md:flex md:w-64 xl:w-72 shrink-0 bg-[#062738] text-white flex-col justify-between border-l border-slate-800/40 overflow-y-auto print:hidden">
          <div className="p-4 space-y-5">
            {/* Accountant & Station Identity */}
            <div className="rounded-xl bg-white/10 border border-white/15 p-3.5 space-y-1.5">
              <div className="text-sm font-extrabold text-white leading-snug break-words">
                لوحة المحاسب - {state.station.stationName}
              </div>
              <div className="text-xs font-bold text-emerald-200 leading-snug break-words">
                المحاسب: {accShortName}
              </div>
              <div className="text-[11px] text-emerald-100/80">
                محاسب + محصل مكتبي
              </div>
              <div className="text-[11px] text-slate-200 font-mono-nums pt-1 border-t border-white/10 flex flex-wrap items-center gap-x-2">
                {accProfile.activationCode && (
                  <span>كود: {accProfile.activationCode}</span>
                )}
                {accProfile.phone && <span>· {accProfile.phone}</span>}
              </div>
            </div>

            {/* 4 Desktop Sidebar Navigation Links */}
            <nav aria-label="أقسام لوحة المحاسب" className="space-y-1.5">
              {sidebarItems.map((item) => {
                const isActive = activeScreen === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setActiveScreen(item.id)}
                    className={`w-full min-h-[44px] px-3.5 py-2.5 rounded-xl flex items-center justify-between gap-2 text-sm font-bold transition-colors cursor-pointer ${
                      isActive
                        ? 'bg-emerald-500 text-slate-950 shadow-sm'
                        : 'text-slate-100 hover:bg-white/10'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 whitespace-nowrap">
                      {item.icon}
                      <span>{item.label}</span>
                    </span>
                    {item.meta !== undefined && (
                      <span
                        className={`text-xs font-mono-nums ${
                          isActive ? 'text-slate-900 font-extrabold' : 'text-emerald-200/80'
                        }`}
                      >
                        {item.meta}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
          </div>

          {/* Bottom Sidebar Compact Financial Snapshot */}
          <div className="p-4 border-t border-white/10 space-y-1.5">
            <div className="text-[11px] text-emerald-100/80">
              الإجمالي الكلي ({showAllDatesSummary ? 'كل الأيام' : selectedDate})
            </div>
            <div className="text-lg font-extrabold font-mono-nums text-emerald-300">
              {formatYer(dailySummary.sevenCardTotalYer)}
            </div>
            <div className="text-[10px] text-slate-300">
              5 محصلين ميدانيين + {dailySummary.accountantName} (مكتب)
            </div>
          </div>
        </aside>

        {/* Main Wide Content Area (Full Width Single-Col on Mobile, Non-Scrolling 2-Col on Desktop) */}
        <main className="flex-1 min-w-0 md:min-h-0 flex flex-col md:overflow-hidden p-3 sm:p-4 xl:p-5">
          {feedback && (
            <div
              className={`shrink-0 mb-3 flex items-center justify-between gap-3 rounded-xl border px-4 py-2.5 text-xs font-bold ${
                feedback.kind === 'ok'
                  ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
                  : 'bg-rose-50 border-rose-300 text-rose-900'
              }`}
            >
              <span className="flex items-center gap-2 min-w-0">
                {feedback.kind === 'ok' ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                ) : (
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                )}
                <span>{feedback.text}</span>
              </span>
              <button
                type="button"
                onClick={() => setFeedback(null)}
                className="p-0.5 opacity-75 hover:opacity-100 cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* ============================================================== */}
          {/* SCREEN 1: الرئيسية — 1 Col Mobile / 2 Cols Side-by-Side Desktop */}
          {/* ============================================================== */}
          {activeScreen === 'home' && (
            <div className="md:flex-1 md:min-h-0 grid grid-cols-1 md:grid-cols-12 gap-4 md:overflow-hidden">
              {/* Right Column (Desktop) / Top Card (Mobile): Daily Collection Reconciliation & Print/Export */}
              <section className="md:col-span-4 bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 flex flex-col justify-between gap-4 md:min-h-0">
                <div className="space-y-4">
                  <div>
                    <h1 className="text-base sm:text-lg font-extrabold text-slate-900 flex items-center gap-2">
                      <Wallet className="w-5 h-5 text-teal-700 shrink-0" />
                      <span>
                        مطابقة التحصيل ({showAllDatesSummary ? 'كل الأيام' : 'اليوم'})
                      </span>
                    </h1>
                    <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                      تجميع فوري للتحصيل الميداني ومقبوضات المكتب بدون تكرار
                    </p>
                  </div>

                  <div className="space-y-2.5 pt-2 border-t border-slate-100">
                    <label className="block text-xs font-bold text-slate-700">
                      تاريخ المطابقة
                    </label>
                    <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                      <input
                        type="date"
                        value={selectedDate}
                        disabled={showAllDatesSummary}
                        onChange={(e) => {
                          setShowAllDatesSummary(false);
                          setSelectedDate(e.target.value);
                        }}
                        className="flex-1 min-h-[40px] px-3 py-1.5 text-sm font-mono-nums font-bold rounded-xl border border-slate-300 bg-slate-50 focus:bg-white focus:outline-none disabled:opacity-50"
                      />
                      <button
                        type="button"
                        onClick={() => setShowAllDatesSummary((v) => !v)}
                        className={`min-h-[40px] px-3 py-1.5 text-xs font-bold rounded-xl border whitespace-nowrap cursor-pointer ${
                          showAllDatesSummary
                            ? 'bg-teal-700 text-white border-teal-700'
                            : 'bg-white text-slate-800 border-slate-300 hover:bg-slate-50'
                        }`}
                      >
                        {showAllDatesSummary ? 'اليوم المحدد' : 'عرض كل الأيام'}
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-2.5 pt-2 print:hidden">
                    <button
                      type="button"
                      onClick={() =>
                        exportDailyReconciliationExcel({
                          stationName: state.station.stationName,
                          summary: dailySummary,
                          payments,
                          receipts: state.receipts,
                          isTest: useTestLedger && !officialStarted,
                        })
                      }
                      className="min-h-[44px] w-full inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-extrabold bg-slate-900 hover:bg-slate-800 text-white rounded-xl cursor-pointer"
                    >
                      <Download className="w-4 h-4 text-emerald-400" />
                      <span>طباعة كشف التحصيل (Excel)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => window.print()}
                      className="min-h-[44px] w-full inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-extrabold bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl cursor-pointer"
                    >
                      <Printer className="w-4 h-4" />
                      <span>طباعة PDF</span>
                    </button>
                  </div>
                </div>

                {/* Compact Operational Snapshot */}
                <div className="border-t border-slate-200 pt-3 space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-600">تحصيل 5 محصلين ميدانيين</span>
                    <span className="font-mono-nums font-extrabold text-slate-900">
                      {formatYer(dailySummary.collectorCashTodayYer)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-600">
                      {dailySummary.accountantName} (محاسب / مكتب)
                    </span>
                    <span className="font-mono-nums font-extrabold text-teal-800">
                      {formatYer(dailySummary.accountantCashTodayYer)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-600">محافظ وحوالات</span>
                    <span className="font-mono-nums font-bold text-slate-800">
                      {formatYer(dailySummary.walletsTodayYer)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between pt-1 border-t border-slate-100">
                    <span className="text-slate-600">إجمالي السندات المزامنة</span>
                    <span className="font-mono-nums font-extrabold text-slate-900">
                      {dailySummary.entriesCount} سند
                    </span>
                  </div>
                </div>
              </section>

              {/* Left Column (Desktop) / Bottom Card (Mobile): Unified Grand Total Card */}
              <section className="md:col-span-8 rounded-2xl bg-gradient-to-br from-[#062738] via-[#083545] to-[#0F766E] text-white p-4 sm:p-5 flex flex-col justify-between gap-3 md:min-h-0">
                {/* Hero Grand Total Row */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 border-b border-white/15 pb-3 shrink-0">
                  <div>
                    <div className="text-xs font-bold text-emerald-200">
                      الإجمالي الكلي ({showAllDatesSummary ? 'كل الأيام' : selectedDate})
                    </div>
                    <div className="text-2xl xl:text-3xl font-extrabold font-mono-nums text-white mt-0.5">
                      {formatYer(dailySummary.sevenCardTotalYer)}
                    </div>
                  </div>
                  <div className="sm:text-left text-xs text-emerald-100/90">
                    <div className="font-bold">
                      5 محصلين ميدانيين + {dailySummary.accountantName} (محاسب / مكتب)
                    </div>
                    <div className="text-[11px] opacity-85 mt-0.5">
                      محافظ وحوالات: {formatCompactYer(dailySummary.walletsTodayYer)}
                    </div>
                  </div>
                </div>

                {/* 5 Field Collectors + 1 Single Office Accountant Card (1 Col Mobile / 3x2 Desktop) */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                  {dailySummary.collectorSlots.map((slot) => {
                    const isSlot1 = slot.slotNumber === 1;
                    const title =
                      isSlot1 && isHameedAdadCollectorName(slot.collectorName)
                        ? '1. تحصيل محصل حميد عداعد'
                        : `${slot.slotNumber}. تحصيل ${slot.collectorName}`;
                    return (
                      <div
                        key={slot.slotNumber}
                        className={`rounded-xl border p-3 space-y-1 ${
                          isSlot1
                            ? 'bg-teal-400/15 border-teal-300/40'
                            : 'bg-white/10 border-white/15'
                        }`}
                      >
                        <div className="text-xs font-bold text-emerald-100 leading-snug break-words">
                          {title}
                        </div>
                        <div className="text-lg font-extrabold font-mono-nums text-white">
                          {formatCompactYer(slot.totalYer)}
                        </div>
                        <div className="text-[11px] text-emerald-100/80 font-mono-nums leading-snug">
                          سندات: {slot.receiptsCount} · دورة: {formatCompactYer(slot.currentCycleYer)}
                        </div>
                      </div>
                    );
                  })}

                  {/* ONE Merged Card for Hamed Al-Radami (Accountant + Office Collector) */}
                  <div className="rounded-xl bg-emerald-400/20 border border-emerald-300/50 p-3 space-y-0.5">
                    <div className="text-xs font-extrabold text-white leading-snug break-words">
                      تحصيل {dailySummary.accountantName} - محاسب / مكتب
                    </div>
                    <div className="text-[10px] font-semibold text-emerald-200 leading-snug">
                      محاسب + محصل مكتبي
                    </div>
                    <div className="text-lg font-extrabold font-mono-nums text-emerald-200">
                      {formatCompactYer(dailySummary.accountantCashTodayYer)}
                    </div>
                    <div className="text-[11px] text-emerald-100/90 font-mono-nums leading-snug">
                      سندات المكتب: {dailySummary.accountantReceiptsCount} · دورة:{' '}
                      {formatCompactYer(dailySummary.accountantCurrentCycleYer)}
                    </div>
                  </div>
                </div>

                {/* 4 Cycle & Arrears Split Metrics */}
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-2 text-xs shrink-0">
                  <div className="rounded-xl bg-white/10 border border-white/15 px-3 py-2 flex flex-col justify-between gap-1">
                    <span className="text-[11px] text-emerald-100/90 leading-snug">
                      تحصيل نفس الدورة
                    </span>
                    <span className="font-mono-nums font-extrabold text-emerald-200 text-sm">
                      {formatCompactYer(dailySummary.currentCycleCollectedYer)}
                    </span>
                  </div>
                  <div className="rounded-xl bg-white/10 border border-white/15 px-3 py-2 flex flex-col justify-between gap-1">
                    <span className="text-[11px] text-emerald-100/90 leading-snug">
                      تحصيل المتأخرات القديمة
                    </span>
                    <span className="font-mono-nums font-extrabold text-amber-200 text-sm">
                      {formatCompactYer(dailySummary.oldArrearsCollectedYer)}
                    </span>
                  </div>
                  <div className="rounded-xl bg-white/10 border border-white/15 px-3 py-2 flex flex-col justify-between gap-1">
                    <span className="text-[11px] text-emerald-100/90 leading-snug">
                      متأخرات الدورة الحالية
                    </span>
                    <span className="font-mono-nums font-extrabold text-rose-200 text-sm">
                      {formatCompactYer(stationArrearsSplit.totalCurrentCycleArrearsYer)}
                    </span>
                  </div>
                  <div className="rounded-xl bg-white/10 border border-white/15 px-3 py-2 flex flex-col justify-between gap-1">
                    <span className="text-[11px] text-emerald-100/90 leading-snug">
                      المتأخرات القديمة المتبقية
                    </span>
                    <span className="font-mono-nums font-extrabold text-rose-200 text-sm">
                      {formatCompactYer(stationArrearsSplit.totalOldArrearsYer)}
                    </span>
                  </div>
                </div>

                {/* 6 Payment Methods Strip */}
                <div className="grid grid-cols-2 md:grid-cols-6 gap-2 text-xs shrink-0">
                  {ALL_PAYMENT_METHODS.map((m) => (
                    <div
                      key={m}
                      className="rounded-lg bg-white/10 border border-white/10 px-2.5 py-2 flex flex-col gap-0.5"
                    >
                      <span className="text-[11px] text-emerald-100/85 leading-snug">
                        {PAYMENT_METHOD_LABELS[m]}
                      </span>
                      <span className="font-mono-nums font-bold text-white break-words">
                        {formatCompactYer(dailySummary.byMethod[m] ?? 0)}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            </div>
          )}

          {/* ============================================================== */}
          {/* SCREEN 2: سداد يدوي — List Top / Details Below on Mobile       */}
          {/* ============================================================== */}
          {activeScreen === 'manual_payment' && (
            <div className="md:flex-1 md:min-h-0 grid grid-cols-1 md:grid-cols-12 gap-4 md:overflow-hidden">
              {/* Top (Mobile) / Right Column (Desktop): Subscribers List */}
              <section className="md:col-span-5 bg-white border border-slate-200 rounded-2xl flex flex-col md:min-h-0 overflow-hidden max-h-[48dvh] md:max-h-none">
                <div className="shrink-0 p-3.5 border-b border-slate-200 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h1 className="text-sm xl:text-base font-extrabold text-slate-900">
                      دليل المشتركين وتسجيل السداد اليدوي ({filteredSubscribers.length})
                    </h1>
                    {!useTestLedger && (
                      <button
                        type="button"
                        onClick={() => {
                          setAddSubError(null);
                          setAddSubModalOpen(true);
                        }}
                        className="min-h-[36px] px-3 py-1.5 text-xs font-extrabold rounded-lg bg-teal-700 hover:bg-teal-800 text-white inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <UserPlus className="w-3.5 h-3.5" />
                        <span>إضافة مشترك (1-8999)</span>
                      </button>
                    )}
                  </div>

                  <div className="relative">
                    <Search className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="بحث برقم المشترك، العداد، الاسم أو الهاتف..."
                      className="w-full min-h-[38px] pr-9 pl-3 py-1.5 text-xs font-bold border border-slate-300 rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-teal-600"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <select
                      value={zoneFilter}
                      onChange={(e) => setZoneFilter(e.target.value)}
                      className="min-h-[38px] px-2.5 py-1.5 text-xs font-bold border border-slate-300 rounded-xl bg-white"
                    >
                      <option value="all">كل الحارات</option>
                      {zones.map((z) => (
                        <option key={z} value={z}>
                          {z}
                        </option>
                      ))}
                    </select>

                    <select
                      value={subFilter}
                      onChange={(e) => setSubFilter(e.target.value as SubFilterMode)}
                      className="min-h-[38px] px-2.5 py-1.5 text-xs font-bold border border-slate-300 rounded-xl bg-white"
                    >
                      <option value="all">كل المشتركين</option>
                      <option value="has_debt">عليهم متأخرات</option>
                      <option value="has_credit">لديهم رصيد دائن</option>
                      <option value="needs_meter">يحتاج إكمال رقم العداد</option>
                      <option value="duplicate_meter">عداد مكرر (يحتاج مراجعة)</option>
                    </select>
                  </div>
                </div>

                {/* Internal Scrollable Subscriber Cards */}
                <div className="flex-1 min-h-0 overflow-y-auto p-2.5 space-y-2">
                  {filteredSubscribers.slice(0, 500).map((sub) => {
                    const subNum = getSubscriberNumber(sub);
                    const bal = subscriberBalanceMap.get(sub.id);
                    const effectiveDebt = bal ? bal.debtYer : sub.previousDebtYer;
                    const effectiveCredit = bal ? bal.creditYer : (sub.creditBalanceYer ?? 0);
                    const rd = getSubscriberDisplayReading(sub);
                    const isSelected = selectedManualSub?.id === sub.id;

                    return (
                      <button
                        key={sub.id}
                        type="button"
                        onClick={() => handleSelectManualSubscriber(sub)}
                        className={`w-full text-right rounded-xl border p-3 transition-colors space-y-1.5 cursor-pointer ${
                          isSelected
                            ? 'bg-teal-50/90 border-teal-600 ring-1 ring-teal-600'
                            : 'bg-white border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="font-mono-nums font-extrabold text-sm text-teal-800 shrink-0">
                              #{subNum}
                            </span>
                            <span className="text-sm font-extrabold text-slate-900 leading-snug break-words">
                              {sub.subscriberName?.trim() || `مشترك #${subNum}`}
                            </span>
                          </div>
                          <span className="text-xs font-mono-nums font-bold text-slate-600 shrink-0">
                            {sub.phone || 'بدون هاتف'}
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600">
                          <span className="leading-snug">
                            {sub.zoneStreet} · ترتيب{' '}
                            <span className="font-mono-nums">{sub.sequenceOrder}</span>
                          </span>
                          <span className="font-mono-nums shrink-0">
                            {rd.prev} ← <strong>{rd.curr}</strong> (استهلاك:{' '}
                            {formatKwh(rd.consumption)})
                          </span>
                        </div>

                        <div className="flex items-center justify-between gap-2 text-[11px] pt-1 border-t border-slate-100">
                          <span className="font-mono-nums text-slate-500">
                            عداد: {sub.meterNumber?.trim() || 'يحتاج إكمال'}
                          </span>
                          <div className="flex items-center gap-2 font-mono-nums">
                            {effectiveCredit > 0 && (
                              <span className="font-bold text-emerald-700">
                                دائن: {formatCompactYer(effectiveCredit)}
                              </span>
                            )}
                            <span
                              className={`font-extrabold ${
                                effectiveDebt > 0 ? 'text-rose-700' : 'text-slate-600'
                              }`}
                            >
                              المتبقي: {formatCompactYer(effectiveDebt)}
                            </span>
                          </div>
                        </div>
                      </button>
                    );
                  })}

                  {filteredSubscribers.length === 0 && (
                    <div className="py-12 text-center text-xs text-slate-500">
                      لا توجد نتائج مطابقة للبحث.
                    </div>
                  )}
                </div>
              </section>

              {/* Below (Mobile) / Left Column (Desktop): Selected Subscriber Details, Payment & Statement */}
              <section
                ref={manualDetailsRef}
                className="md:col-span-7 bg-white border border-slate-200 rounded-2xl flex flex-col md:min-h-0 md:overflow-hidden"
              >
                {!selectedManualSub ? (
                  <div className="flex-1 flex flex-col items-center justify-center p-6 sm:p-8 text-center space-y-2">
                    <div className="w-12 h-12 rounded-2xl bg-slate-100 text-teal-700 inline-flex items-center justify-center mb-1">
                      <Banknote className="w-6 h-6" />
                    </div>
                    <h2 className="text-base font-extrabold text-slate-900">
                      اختر مشترك من القائمة للبدء بالسداد
                    </h2>
                    <p className="text-xs text-slate-500 max-w-sm">
                      اضغط على أي مشترك من القائمة لعرض الفاتورة والمتأخرات وتسجيل السداد اليدوي أو مراجعة كشف الحساب مباشرة.
                    </p>
                  </div>
                ) : (
                  (() => {
                    const subNum = getSubscriberNumber(selectedManualSub);
                    const bal = subscriberBalanceMap.get(selectedManualSub.id);
                    const effectiveDebt = bal ? bal.debtYer : selectedManualSub.previousDebtYer;
                    const effectiveCredit = bal
                      ? bal.creditYer
                      : (selectedManualSub.creditBalanceYer ?? 0);
                    const rd = getSubscriberDisplayReading(selectedManualSub);

                    return (
                      <>
                        {/* Selected Subscriber Top Bar + 4 Sub-view Buttons */}
                        <div className="shrink-0 p-4 border-b border-slate-200 bg-slate-50/70 space-y-3">
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="text-base font-extrabold font-mono-nums text-teal-800">
                                  #{subNum}
                                </span>
                                <h2 className="text-base font-extrabold text-slate-900 leading-snug break-words">
                                  {selectedManualSub.subscriberName?.trim() || `مشترك #${subNum}`}
                                </h2>
                                <span className="text-xs text-slate-500 font-mono-nums">
                                  · {selectedManualSub.phone || 'بدون هاتف'}
                                </span>
                              </div>
                              <div className="text-xs text-slate-600 mt-0.5">
                                {selectedManualSub.zoneStreet} · ترتيب{' '}
                                <span className="font-mono-nums">
                                  {selectedManualSub.sequenceOrder}
                                </span>{' '}
                                · عداد:{' '}
                                <span className="font-mono-nums font-bold">
                                  {selectedManualSub.meterNumber?.trim() || 'بدون عداد'}
                                </span>
                              </div>
                            </div>

                            {!useTestLedger && (
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingMeterSub(selectedManualSub as Subscriber);
                                  setNewMeterDraft(selectedManualSub.meterNumber || '');
                                }}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-200 rounded-lg shrink-0 cursor-pointer"
                              >
                                <Wrench className="w-3.5 h-3.5" />
                                <span>تغيير العداد</span>
                              </button>
                            )}
                          </div>

                          {/* 4 Action/View Buttons: المشتركون / تسجيل المدفوعات يدوياً / الحسابات / كشف حساب */}
                          <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                            <button
                              type="button"
                              onClick={() => setManualDetailView('subscribers')}
                              className={`min-h-[42px] px-2 py-1.5 rounded-xl text-[11px] sm:text-xs font-extrabold inline-flex items-center justify-center gap-1.5 border text-center leading-snug cursor-pointer transition-colors ${
                                manualDetailView === 'subscribers'
                                  ? 'bg-teal-700 border-teal-700 text-white'
                                  : 'bg-white border-slate-200 text-slate-800 hover:bg-slate-100'
                              }`}
                            >
                              <Users className="w-3.5 h-3.5 shrink-0" />
                              <span>المشتركون</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => setManualDetailView('pay')}
                              className={`min-h-[42px] px-2 py-1.5 rounded-xl text-[11px] sm:text-xs font-extrabold inline-flex items-center justify-center gap-1.5 border text-center leading-snug cursor-pointer transition-colors ${
                                manualDetailView === 'pay'
                                  ? 'bg-teal-700 border-teal-700 text-white'
                                  : 'bg-white border-slate-200 text-slate-800 hover:bg-slate-100'
                              }`}
                            >
                              <Banknote className="w-3.5 h-3.5 shrink-0" />
                              <span>تسجيل المدفوعات يدوياً</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => setManualDetailView('accounts')}
                              className={`min-h-[42px] px-2 py-1.5 rounded-xl text-[11px] sm:text-xs font-extrabold inline-flex items-center justify-center gap-1.5 border text-center leading-snug cursor-pointer transition-colors ${
                                manualDetailView === 'accounts'
                                  ? 'bg-teal-700 border-teal-700 text-white'
                                  : 'bg-white border-slate-200 text-slate-800 hover:bg-slate-100'
                              }`}
                            >
                              <Wallet className="w-3.5 h-3.5 shrink-0" />
                              <span>الحسابات</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => setManualDetailView('statement')}
                              className={`min-h-[42px] px-2 py-1.5 rounded-xl text-[11px] sm:text-xs font-extrabold inline-flex items-center justify-center gap-1.5 border text-center leading-snug cursor-pointer transition-colors ${
                                manualDetailView === 'statement'
                                  ? 'bg-teal-700 border-teal-700 text-white'
                                  : 'bg-white border-slate-200 text-slate-800 hover:bg-slate-100'
                              }`}
                            >
                              <BookOpen className="w-3.5 h-3.5 shrink-0" />
                              <span>كشف حساب</span>
                            </button>
                          </div>
                        </div>

                        {/* Internal Scrollable Details Body */}
                        <div className="md:flex-1 md:min-h-0 md:overflow-y-auto p-3.5 sm:p-4 space-y-4">
                          {/* Sub-view 1: تسجيل المدفوعات يدوياً (Invoice + Arrears + Payment Field + Save) */}
                          {manualDetailView === 'pay' && (
                            <>
                              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-2.5 text-xs">
                                <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 space-y-0.5">
                                  <div className="text-[11px] text-slate-500 font-bold">
                                    الفاتورة الحالية (ثابتة)
                                  </div>
                                  <div className="text-sm font-extrabold font-mono-nums text-teal-800">
                                    {formatYer(
                                      selectedManualBreakdown?.immutableCurrentInvoiceYer ?? 0,
                                    )}
                                  </div>
                                  <div className="text-[10px] text-slate-500">لا تتغير بالسداد</div>
                                </div>

                                <div className="rounded-xl bg-rose-50/70 border border-rose-200 p-3 space-y-0.5">
                                  <div className="text-[11px] text-rose-800 font-bold">
                                    إجمالي المتأخرات
                                  </div>
                                  <div className="text-sm font-extrabold font-mono-nums text-rose-700">
                                    {formatYer(effectiveDebt)}
                                  </div>
                                  <div className="text-[10px] text-rose-800/80 font-mono-nums leading-snug break-words">
                                    قديمة:{' '}
                                    {formatCompactYer(
                                      selectedManualBreakdown?.remainingOldArrearsYer ?? 0,
                                    )}{' '}
                                    · حالية:{' '}
                                    {formatCompactYer(
                                      selectedManualBreakdown?.remainingCurrentCycleArrearsYer ?? 0,
                                    )}
                                  </div>
                                </div>

                                <div className="rounded-xl bg-emerald-50/70 border border-emerald-200 p-3 space-y-0.5">
                                  <div className="text-[11px] text-emerald-800 font-bold">
                                    رصيد دائن
                                  </div>
                                  <div className="text-sm font-extrabold font-mono-nums text-emerald-700">
                                    {formatYer(effectiveCredit)}
                                  </div>
                                  <div className="text-[10px] text-emerald-700">
                                    يُرحّل للفواتير القادمة
                                  </div>
                                </div>

                                <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 space-y-0.5">
                                  <div className="text-[11px] text-slate-500 font-bold">
                                    آخر قراءة (س/ح)
                                  </div>
                                  <div className="text-sm font-extrabold font-mono-nums text-slate-900">
                                    {rd.prev} ← {rd.curr}
                                  </div>
                                  <div className="text-[10px] text-teal-800 font-semibold">
                                    استهلاك: {formatKwh(rd.consumption)}
                                  </div>
                                </div>
                              </div>

                              <form
                                onSubmit={handleSubmitManualPayment}
                                className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 space-y-3"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2">
                                  <span className="text-xs font-extrabold text-slate-900">
                                    نموذج السداد اليدوي (حقل السداد)
                                  </span>
                                  <span className="text-[11px] font-bold text-teal-800">
                                    المسجّل: {accOfficeFullTitle}
                                  </span>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                  <div>
                                    <div className="flex items-center justify-between mb-1">
                                      <label className="text-xs font-bold text-slate-700">
                                        المبلغ المدفوع (ر.ي) *
                                      </label>
                                      {effectiveDebt > 0 && (
                                        <button
                                          type="button"
                                          onClick={() => setPayAmount(String(effectiveDebt))}
                                          className="text-[11px] font-bold text-teal-700 hover:underline cursor-pointer"
                                        >
                                          كامل المتأخرات
                                        </button>
                                      )}
                                    </div>
                                    <input
                                      type="number"
                                      min={1}
                                      step="any"
                                      required
                                      value={payAmount}
                                      onChange={(e) => setPayAmount(e.target.value)}
                                      placeholder="أدخل المبلغ الجزئي أو الكلي"
                                      className="w-full min-h-[42px] px-3 py-2 text-base font-extrabold font-mono-nums bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-600"
                                    />
                                  </div>

                                  <div>
                                    <label className="block text-xs font-bold text-slate-700 mb-1">
                                      طريقة السداد (6 وسائل معتمدة)
                                    </label>
                                    <select
                                      value={payMethod}
                                      onChange={(e) =>
                                        setPayMethod(e.target.value as PaymentMethod)
                                      }
                                      className="w-full min-h-[42px] px-3 py-2 text-xs font-bold border border-slate-300 rounded-xl bg-white"
                                    >
                                      {ALL_PAYMENT_METHODS.map((m) => (
                                        <option key={m} value={m}>
                                          {PAYMENT_METHOD_LABELS[m]}
                                        </option>
                                      ))}
                                    </select>
                                  </div>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                  {payMethod !== 'cash' && (
                                    <div>
                                      <label className="block text-xs font-bold text-slate-700 mb-1">
                                        رقم العملية / السند (إلزامي لغير النقد)
                                      </label>
                                      <input
                                        type="text"
                                        required
                                        dir="ltr"
                                        value={payRef}
                                        onChange={(e) => setPayRef(e.target.value)}
                                        placeholder="مثال: TXN-984512"
                                        className="w-full min-h-[40px] px-3 py-1.5 text-xs font-bold font-mono-nums bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-600"
                                      />
                                    </div>
                                  )}
                                  <div className={payMethod === 'cash' ? 'sm:col-span-2' : ''}>
                                    <label className="block text-xs font-bold text-slate-700 mb-1">
                                      ملاحظة اختيارية
                                    </label>
                                    <input
                                      type="text"
                                      value={payNotes}
                                      onChange={(e) => setPayNotes(e.target.value)}
                                      placeholder="مثال: سداد جزئي / تحصيل مكتب"
                                      className="w-full min-h-[40px] px-3 py-1.5 text-xs font-medium bg-white border border-slate-300 rounded-xl"
                                    />
                                  </div>
                                </div>

                                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pt-1">
                                  <span className="text-[11px] text-slate-500">
                                    يقبل السداد الجزئي أو الكلي · أي مبلغ فائض يُرحّل كرصيد دائن تلقائياً
                                  </span>
                                  <button
                                    type="submit"
                                    disabled={submittingPayment}
                                    className="w-full sm:w-auto min-h-[44px] px-6 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white text-sm font-extrabold rounded-xl cursor-pointer whitespace-nowrap shrink-0"
                                  >
                                    {submittingPayment ? 'جاري الحفظ...' : 'حفظ السداد'}
                                  </button>
                                </div>
                              </form>
                            </>
                          )}

                          {/* Sub-view 2: المشتركون */}
                          {manualDetailView === 'subscribers' && (
                            <div className="space-y-4">
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                                <div className="rounded-xl border border-slate-200 p-3.5 space-y-1">
                                  <div className="text-slate-500">رقم المشترك الثابت</div>
                                  <div className="font-mono-nums font-extrabold text-base text-teal-800">
                                    #{subNum}
                                  </div>
                                </div>
                                <div className="rounded-xl border border-slate-200 p-3.5 space-y-1">
                                  <div className="text-slate-500">رقم العداد</div>
                                  <div className="font-mono-nums font-extrabold text-base text-slate-900">
                                    {selectedManualSub.meterNumber?.trim() || 'يحتاج إكمال'}
                                  </div>
                                </div>
                                <div className="rounded-xl border border-slate-200 p-3.5 space-y-1">
                                  <div className="text-slate-500">الحارة / الشارع والترتيب</div>
                                  <div className="font-bold text-slate-900">
                                    {selectedManualSub.zoneStreet} · ترتيب{' '}
                                    {selectedManualSub.sequenceOrder}
                                  </div>
                                </div>
                                <div className="rounded-xl border border-slate-200 p-3.5 space-y-1">
                                  <div className="text-slate-500">القراءة السابقة والحالية</div>
                                  <div className="font-mono-nums font-bold text-slate-900">
                                    {rd.prev} ← {rd.curr} (استهلاك: {formatKwh(rd.consumption)})
                                  </div>
                                </div>
                              </div>

                              <div className="flex items-center gap-2">
                                {!useTestLedger && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingMeterSub(selectedManualSub as Subscriber);
                                      setNewMeterDraft(selectedManualSub.meterNumber || '');
                                    }}
                                    className="min-h-[40px] px-4 py-2 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-200 text-xs font-extrabold inline-flex items-center gap-1.5 cursor-pointer"
                                  >
                                    <Wrench className="w-4 h-4" />
                                    <span>تغيير / إكمال رقم العداد</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => setManualDetailView('pay')}
                                  className="min-h-[40px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer"
                                >
                                  العودة لتسجيل السداد
                                </button>
                              </div>
                            </div>
                          )}

                          {/* Sub-view 3: الحسابات (Summary & Subscriber Payments + Reversal) */}
                          {manualDetailView === 'accounts' && (
                            <div className="space-y-4">
                              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                                <div className="rounded-xl border border-slate-200 p-3">
                                  <div className="text-slate-500">الرصيد الافتتاحي</div>
                                  <div className="font-mono-nums font-extrabold text-sm text-slate-900 mt-1">
                                    {formatYer(selectedSubscriberStatement?.openingBalanceYer ?? 0)}
                                  </div>
                                </div>
                                <div className="rounded-xl border border-rose-200 bg-rose-50/50 p-3">
                                  <div className="text-rose-800">المتبقي الحالي</div>
                                  <div className="font-mono-nums font-extrabold text-sm text-rose-700 mt-1">
                                    {formatYer(effectiveDebt)}
                                  </div>
                                </div>
                                <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-3">
                                  <div className="text-emerald-800">رصيد دائن</div>
                                  <div className="font-mono-nums font-extrabold text-sm text-emerald-700 mt-1">
                                    {formatYer(effectiveCredit)}
                                  </div>
                                </div>
                              </div>

                              <div className="space-y-2">
                                <div className="flex items-center justify-between">
                                  <h3 className="text-xs font-extrabold text-slate-900">
                                    سندات ومدفوعات المشترك ({selectedSubscriberPayments.length})
                                  </h3>
                                  <span className="text-[11px] text-slate-500">
                                    ممنوع الحذف — التصحيح بالقيد العكسي فقط
                                  </span>
                                </div>

                                {selectedSubscriberPayments.length === 0 ? (
                                  <div className="py-6 text-center text-xs text-slate-500 border border-slate-200 rounded-xl">
                                    لا توجد سندات أو مدفوعات مسجلة لهذا المشترك بعد.
                                  </div>
                                ) : (
                                  <div className="space-y-2">
                                    {selectedSubscriberPayments.map((p) => {
                                      const alreadyReversed = reversedPaymentIds.has(p.id);
                                      const displayRecorder =
                                        p.recordedByRole === 'accountant'
                                          ? accOfficeFullTitle
                                          : p.recordedByName;
                                      return (
                                        <div
                                          key={p.id}
                                          className={`rounded-xl border p-3 text-xs flex items-center justify-between gap-3 ${
                                            p.isReversal
                                              ? 'bg-amber-50/70 border-amber-300'
                                              : 'bg-slate-50 border-slate-200'
                                          }`}
                                        >
                                          <div className="space-y-0.5 min-w-0">
                                            <div className="font-bold text-slate-900">
                                              {p.receiptNumber && !p.isReversal && (
                                                <span className="font-mono-nums font-extrabold text-teal-800 ml-1.5">
                                                  سند #{p.receiptNumber} ·
                                                </span>
                                              )}
                                              {PAYMENT_METHOD_LABELS[p.method]} ·{' '}
                                              <span className="text-teal-800">{displayRecorder}</span>
                                            </div>
                                            <div className="text-[11px] text-slate-500 font-mono-nums">
                                              {new Date(p.paidAt).toLocaleString('ar-YE')}
                                              {p.transactionRef ? ` · مرجع: ${p.transactionRef}` : ''}
                                            </div>
                                          </div>
                                          <div className="flex items-center gap-2.5 shrink-0">
                                            <span
                                              className={`font-mono-nums font-extrabold ${
                                                p.isReversal ? 'text-amber-800' : 'text-emerald-700'
                                              }`}
                                            >
                                              {p.amountPaidYer < 0
                                                ? `-${formatYer(Math.abs(p.amountPaidYer))}`
                                                : formatYer(p.amountPaidYer)}
                                            </span>
                                            {!p.isReversal && !alreadyReversed && (
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  setReversingPayment(p);
                                                  setReversalReason('');
                                                }}
                                                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold bg-white hover:bg-amber-50 text-amber-900 border border-amber-300 rounded-lg cursor-pointer"
                                              >
                                                <RotateCcw className="w-3 h-3" />
                                                قيد عكسي
                                              </button>
                                            )}
                                            {alreadyReversed && (
                                              <span className="text-[11px] font-bold text-amber-800">
                                                معكوس
                                              </span>
                                            )}
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            </div>
                          )}

                          {/* Sub-view 4: كشف حساب (الدفتر المحاسبي) */}
                          {manualDetailView === 'statement' && (
                            <div className="space-y-3">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="text-xs font-extrabold text-slate-900">
                                  كشف حساب المشترك (الدفتر المحاسبي)
                                </div>
                                <div className="flex items-center gap-2">
                                  <select
                                    value={ledgerMethodFilter}
                                    onChange={(e) =>
                                      setLedgerMethodFilter(
                                        e.target.value as 'all' | PaymentMethod,
                                      )
                                    }
                                    className="min-h-[34px] px-2.5 py-1 text-xs font-bold border border-slate-300 rounded-lg bg-white"
                                  >
                                    <option value="all">كل الوسائل</option>
                                    {ALL_PAYMENT_METHODS.map((m) => (
                                      <option key={m} value={m}>
                                        {PAYMENT_METHOD_LABELS[m]}
                                      </option>
                                    ))}
                                  </select>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      exportSubscriberLedgerExcel({
                                        stationName: state.station.stationName,
                                        subscriberNumber: subNum,
                                        subscriberName: selectedManualSub.subscriberName,
                                        entries: selectedSubscriberLedger,
                                      })
                                    }
                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold bg-slate-900 hover:bg-slate-800 text-white rounded-lg cursor-pointer"
                                  >
                                    <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-400" />
                                    <span>تصدير كشف الحساب</span>
                                  </button>
                                </div>
                              </div>

                              <div className="border border-slate-200 rounded-xl overflow-x-auto">
                                <table className="w-full min-w-[540px] text-xs text-right">
                                  <thead className="bg-slate-50 text-slate-700 border-b border-slate-200">
                                    <tr>
                                      <th className="py-2.5 px-3 font-bold">التاريخ</th>
                                      <th className="py-2.5 px-3 font-bold">الوصف</th>
                                      <th className="py-2.5 px-3 font-bold">مدين</th>
                                      <th className="py-2.5 px-3 font-bold">دائن</th>
                                      <th className="py-2.5 px-3 font-bold">الرصيد بعد</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-slate-100">
                                    {selectedSubscriberLedger.map((entry) => (
                                      <tr key={entry.id} className="hover:bg-slate-50/70">
                                        <td className="py-2.5 px-3 font-mono-nums text-slate-600 whitespace-nowrap">
                                          {new Date(entry.date).toLocaleString('ar-YE')}
                                        </td>
                                        <td className="py-2.5 px-3 text-slate-900">
                                          <div className="font-semibold">{entry.description}</div>
                                          <div className="text-[11px] text-slate-500">
                                            بواسطة: {entry.createdBy}
                                          </div>
                                        </td>
                                        <td className="py-2.5 px-3 font-mono-nums font-bold text-rose-700">
                                          {entry.debitYer > 0 ? formatYer(entry.debitYer) : '—'}
                                        </td>
                                        <td className="py-2.5 px-3 font-mono-nums font-bold text-emerald-700">
                                          {entry.creditYer > 0 ? formatYer(entry.creditYer) : '—'}
                                        </td>
                                        <td className="py-2.5 px-3 font-mono-nums font-extrabold text-slate-900">
                                          <div>{formatYer(entry.balanceAfterYer)}</div>
                                          {(entry.creditBalanceAfterYer ?? 0) > 0 && (
                                            <div className="text-[11px] text-emerald-700 font-semibold">
                                              رصيد دائن:{' '}
                                              {formatYer(entry.creditBalanceAfterYer ?? 0)}
                                            </div>
                                          )}
                                        </td>
                                      </tr>
                                    ))}
                                    {selectedSubscriberLedger.length === 0 && (
                                      <tr>
                                        <td
                                          colSpan={5}
                                          className="py-8 text-center text-xs text-slate-500"
                                        >
                                          لا توجد قيود محاسبية مسجلة لهذا المشترك بعد.
                                        </td>
                                      </tr>
                                    )}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          )}
                        </div>
                      </>
                    );
                  })()
                )}
              </section>
            </div>
          )}

          {/* ============================================================== */}
          {/* SCREEN 3: التحصيل — 1 Col Mobile / 3-Col Grid Desktop         */}
          {/* ============================================================== */}
          {activeScreen === 'collection' && (
            <section className="md:flex-1 md:min-h-0 bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 flex flex-col justify-between gap-4 md:overflow-hidden">
              <div className="shrink-0 flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-slate-200 pb-3">
                <div>
                  <h1 className="text-base xl:text-lg font-extrabold text-slate-900">
                    متابعة تحصيل المحصلين الـ 5 الميدانيين + المحاسب / المحصل المكتبي
                  </h1>
                  <p className="text-xs text-slate-500 mt-0.5">
                    كل محصل ميداني في بطاقة مستقلة، والمحاسب {dailySummary.accountantName} في بطاقة واحدة للمكتب بدون تكرار
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <input
                    type="date"
                    value={selectedDate}
                    disabled={showAllDatesSummary}
                    onChange={(e) => {
                      setShowAllDatesSummary(false);
                      setSelectedDate(e.target.value);
                    }}
                    className="min-h-[38px] px-2.5 py-1 text-xs font-mono-nums font-bold border border-slate-300 rounded-xl bg-white disabled:opacity-50"
                  />
                  <button
                    type="button"
                    onClick={() => setShowAllDatesSummary((v) => !v)}
                    className={`min-h-[38px] px-3 py-1.5 text-xs font-bold rounded-xl border whitespace-nowrap cursor-pointer ${
                      showAllDatesSummary
                        ? 'bg-teal-700 text-white border-teal-700'
                        : 'bg-slate-50 text-slate-800 border-slate-300 hover:bg-slate-100'
                    }`}
                  >
                    {showAllDatesSummary ? 'اليوم المحدد' : 'عرض كل الأيام'}
                  </button>
                </div>
              </div>

              {/* 1-Column Mobile / 3-Column Desktop Grid: 5 Field Collectors + 1 Single Office Accountant Card */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 md:gap-4 md:flex-1 md:min-h-0 content-start">
                {dailySummary.collectorSlots.map((slot) => {
                  const isSlot1 = slot.slotNumber === 1;
                  const title =
                    isSlot1 && isHameedAdadCollectorName(slot.collectorName)
                      ? '1. تحصيل محصل حميد عداعد'
                      : `${slot.slotNumber}. تحصيل ${slot.collectorName}`;
                  return (
                    <div
                      key={slot.slotNumber}
                      className={`rounded-2xl border p-4 flex flex-col justify-between gap-3 ${
                        isSlot1
                          ? 'bg-teal-50/70 border-teal-300'
                          : 'bg-slate-50/80 border-slate-200'
                      }`}
                    >
                      <div>
                        <div className="text-sm font-extrabold text-slate-900 leading-snug break-words">
                          {title}
                        </div>
                        <div className="text-xs text-slate-500 mt-0.5">محصّل ميداني</div>
                      </div>

                      <div className="text-2xl font-extrabold font-mono-nums text-slate-900">
                        {formatYer(slot.totalYer)}
                      </div>

                      <div className="pt-2 border-t border-slate-200/80 flex items-center justify-between text-xs font-mono-nums">
                        <span className="text-slate-700 font-bold">
                          سندات: {slot.receiptsCount}
                        </span>
                        <span className="text-teal-800 font-bold">
                          الدورة: {formatCompactYer(slot.currentCycleYer)}
                        </span>
                      </div>
                    </div>
                  );
                })}

                {/* Single Merged Card for Hamed Al-Radami (Accountant + Office Collector) */}
                <div className="rounded-2xl bg-[#062738] text-white border border-[#083545] p-4 flex flex-col justify-between gap-3">
                  <div>
                    <div className="text-sm font-extrabold text-white leading-snug break-words">
                      تحصيل {dailySummary.accountantName} - محاسب / مكتب
                    </div>
                    <div className="text-xs text-emerald-200 mt-0.5">
                      محاسب + محصل مكتبي
                    </div>
                  </div>

                  <div>
                    <div className="text-2xl font-extrabold font-mono-nums text-emerald-300">
                      {formatYer(dailySummary.accountantCashTodayYer)}
                    </div>
                    {dailySummary.walletsTodayYer > 0 && (
                      <div className="text-[11px] text-emerald-100/85 font-mono-nums mt-0.5">
                        محافظ وحوالات: {formatCompactYer(dailySummary.walletsTodayYer)}
                      </div>
                    )}
                  </div>

                  <div className="pt-2 border-t border-white/15 flex items-center justify-between text-xs font-mono-nums">
                    <span className="text-emerald-100 font-bold">
                      سندات المكتب: {dailySummary.accountantReceiptsCount}
                    </span>
                    <span className="text-emerald-300 font-bold">
                      الدورة: {formatCompactYer(dailySummary.accountantCurrentCycleYer)}
                    </span>
                  </div>
                </div>
              </div>

              {/* Bottom Summary Strip */}
              <div className="shrink-0 grid grid-cols-1 md:grid-cols-3 gap-2.5 md:gap-3 pt-3 border-t border-slate-200 text-xs">
                <div className="rounded-xl bg-emerald-700 text-white px-4 py-3 flex items-center justify-between gap-2">
                  <span className="font-bold">
                    الإجمالي الكلي (5 محصلين + {dailySummary.accountantName} مكتب)
                  </span>
                  <span className="text-base font-extrabold font-mono-nums">
                    {formatYer(dailySummary.sevenCardTotalYer)}
                  </span>
                </div>
                <div className="rounded-xl bg-slate-50 border border-slate-200 px-4 py-3 flex items-center justify-between gap-2">
                  <span className="text-slate-700 font-bold">تحصيل نفس الدورة</span>
                  <span className="text-sm font-extrabold font-mono-nums text-teal-800">
                    {formatYer(dailySummary.currentCycleCollectedYer)}
                  </span>
                </div>
                <div className="rounded-xl bg-slate-50 border border-slate-200 px-4 py-3 flex items-center justify-between gap-2">
                  <span className="text-slate-700 font-bold">تحصيل المتأخرات القديمة</span>
                  <span className="text-sm font-extrabold font-mono-nums text-amber-800">
                    {formatYer(dailySummary.oldArrearsCollectedYer)}
                  </span>
                </div>
              </div>
            </section>
          )}

          {/* ============================================================== */}
          {/* SCREEN 4: سجل السندات — Full-Width Table with Internal Scroll  */}
          {/* ============================================================== */}
          {activeScreen === 'receipts_log' && (
            <section className="md:flex-1 md:min-h-0 bg-white border border-slate-200 rounded-2xl flex flex-col md:overflow-hidden">
              <div className="shrink-0 p-3.5 sm:p-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div className="min-w-0">
                  <h1 className="text-base xl:text-lg font-extrabold text-slate-900">
                    سجل سندات التحصيل الموحد ({receiptsLogRows.length})
                  </h1>
                  <p className="text-xs text-slate-500 mt-0.5">
                    تظهر سندات المحصلين الخمسة والمحاسب لحظياً باسم المسجل وتاريخ السداد، مع فصل سداد الدورة عن المتأخرات القديمة.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <input
                    type="date"
                    value={selectedDate}
                    disabled={showAllDatesSummary}
                    onChange={(e) => {
                      setShowAllDatesSummary(false);
                      setSelectedDate(e.target.value);
                    }}
                    className="min-h-[38px] px-2.5 py-1 text-xs font-mono-nums font-bold border border-slate-300 rounded-xl bg-white disabled:opacity-50"
                  />
                  <button
                    type="button"
                    onClick={() => setShowAllDatesSummary((v) => !v)}
                    className={`min-h-[38px] px-3 py-1.5 text-xs font-bold rounded-xl border whitespace-nowrap cursor-pointer ${
                      showAllDatesSummary
                        ? 'bg-teal-700 text-white border-teal-700'
                        : 'bg-slate-50 text-slate-800 border-slate-300 hover:bg-slate-100'
                    }`}
                  >
                    {showAllDatesSummary ? 'اليوم المحدد' : 'عرض كل الأيام'}
                  </button>
                  <select
                    value={ledgerMethodFilter}
                    onChange={(e) =>
                      setLedgerMethodFilter(e.target.value as 'all' | PaymentMethod)
                    }
                    className="min-h-[38px] px-2.5 py-1 text-xs font-bold border border-slate-300 rounded-xl bg-white"
                  >
                    <option value="all">كل الوسائل</option>
                    {ALL_PAYMENT_METHODS.map((m) => (
                      <option key={m} value={m}>
                        {PAYMENT_METHOD_LABELS[m]}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Internal Scrollable Full-Width Receipts Table */}
              <div className="md:flex-1 md:min-h-0 overflow-x-auto md:overflow-auto">
                <table className="w-full min-w-[660px] text-xs sm:text-sm text-right">
                  <thead className="sticky top-0 z-10 bg-slate-50 text-slate-700 text-xs border-b border-slate-200">
                    <tr>
                      <th className="py-3 px-4 font-bold">رقم السند</th>
                      <th className="py-3 px-4 font-bold">التاريخ والوقت</th>
                      <th className="py-3 px-4 font-bold">المشترك</th>
                      <th className="py-3 px-4 font-bold">المبلغ</th>
                      <th className="py-3 px-4 font-bold">نفس الدورة</th>
                      <th className="py-3 px-4 font-bold">المتأخرات</th>
                      <th className="py-3 px-4 font-bold">المحصل</th>
                      <th className="py-3 px-4 font-bold text-center print:hidden">إجراء</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {receiptsLogRows.map((rc) => {
                      const paymentMatch = paymentsById.get(rc.id);
                      const alreadyReversed = reversedPaymentIds.has(rc.id);
                      const canReverse = !rc.isReversal && !alreadyReversed;
                      const collectorDisplay =
                        rc.recorderRole === 'accountant'
                          ? accOfficeFullTitle
                          : rc.recorderName;

                      return (
                        <tr
                          key={rc.id}
                          className={`hover:bg-slate-50/80 ${
                            rc.isReversal || alreadyReversed ? 'bg-amber-50/50' : ''
                          }`}
                        >
                          <td className="py-2.5 px-4 font-mono-nums font-extrabold text-teal-800 whitespace-nowrap">
                            {rc.receiptNumber || rc.id}
                          </td>
                          <td className="py-2.5 px-4 font-mono-nums text-xs text-slate-600 whitespace-nowrap">
                            {new Date(rc.paidAt).toLocaleString('ar-YE')}
                          </td>
                          <td className="py-2.5 px-4 font-bold text-slate-900">
                            <span className="font-mono-nums text-teal-800 ml-1">
                              #{rc.subscriberNumber}
                            </span>
                            <span>{rc.subscriberName || '—'}</span>
                          </td>
                          <td className="py-2.5 px-4 font-mono-nums">
                            <div
                              className={`font-extrabold ${
                                rc.isReversal
                                  ? 'text-amber-700'
                                  : alreadyReversed
                                    ? 'text-amber-700 line-through'
                                    : 'text-emerald-700'
                              }`}
                            >
                              {rc.amountPaidYer < 0
                                ? `-${formatYer(Math.abs(rc.amountPaidYer))}`
                                : formatYer(rc.amountPaidYer)}
                            </div>
                            <div className="text-[11px] font-sans text-slate-500">
                              {PAYMENT_METHOD_LABELS[rc.method]}
                            </div>
                          </td>
                          <td className="py-2.5 px-4 font-mono-nums font-bold text-teal-800">
                            {formatCompactYer(rc.appliedToCurrentCycleYer)}
                          </td>
                          <td className="py-2.5 px-4 font-mono-nums font-bold text-amber-800">
                            {formatCompactYer(rc.appliedToOldArrearsYer)}
                          </td>
                          <td className="py-2.5 px-4 font-bold text-slate-800 whitespace-nowrap">
                            {collectorDisplay}
                          </td>
                          <td className="py-2.5 px-4 text-center print:hidden">
                            {rc.isReversal ? (
                              <span className="text-[11px] font-bold text-amber-800">
                                قيد عكسي
                              </span>
                            ) : alreadyReversed ? (
                              <span className="text-[11px] font-bold text-amber-800">
                                معكوس
                              </span>
                            ) : canReverse ? (
                              <button
                                type="button"
                                onClick={() => {
                                  const targetSub = activeSubscribersSource.find(
                                    (s) =>
                                      s.id === rc.subscriberId ||
                                      getSubscriberNumber(s) === rc.subscriberNumber,
                                  );
                                  const reversibleTarget =
                                    paymentMatch ??
                                    buildReversiblePaymentFromReceiptRow(
                                      rc,
                                      targetSub,
                                      state.station.stationId,
                                      Boolean(useTestLedger && !officialStarted),
                                    );
                                  setReversingPayment(reversibleTarget);
                                  setReversalReason('');
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold bg-white hover:bg-amber-50 text-amber-900 border border-amber-300 rounded-lg cursor-pointer whitespace-nowrap"
                              >
                                <RotateCcw className="w-3 h-3" />
                                قيد عكسي / تسوية
                              </button>
                            ) : (
                              <span className="text-xs text-slate-400">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                    {receiptsLogRows.length === 0 && (
                      <tr>
                        <td colSpan={8} className="py-12 text-center text-xs text-slate-500">
                          لا توجد سندات تحصيل مسجلة في هذا النطاق الزمني.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </main>
      </div>

      {/* Meter Replacement Modal (Rule 0: Meter Number Only) */}
      {editingMeterSub && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4"
          onClick={() => setEditingMeterSub(null)}
        >
          <div
            className="bg-white rounded-2xl max-w-md w-full p-5 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-extrabold text-slate-900">
              تغيير / إكمال رقم العداد للمشترك #{getSubscriberNumber(editingMeterSub)}
            </h3>
            <p className="text-xs text-slate-600">
              المشترك: <strong>{editingMeterSub.subscriberName}</strong> · تبقى المتأخرات (
              {formatYer(
                subscriberBalanceMap.get(editingMeterSub.id)?.debtYer ??
                  editingMeterSub.previousDebtYer,
              )}) ورقم المشترك كما هما.
            </p>
            <form onSubmit={handleSaveMeterReplacement} className="space-y-3">
              <input
                type="text"
                dir="ltr"
                value={newMeterDraft}
                onChange={(e) => setNewMeterDraft(e.target.value)}
                placeholder="أدخل رقم العداد الجديد (أو اتركه فارغاً)"
                className="w-full min-h-[44px] px-3.5 py-2.5 text-sm font-bold font-mono-nums border border-slate-300 rounded-xl"
              />
              <div className="flex items-center gap-2">
                <button
                  type="submit"
                  disabled={savingMeter}
                  className="flex-1 min-h-[42px] bg-teal-700 hover:bg-teal-800 text-white text-xs font-extrabold rounded-xl cursor-pointer"
                >
                  {savingMeter ? 'جاري التحديث...' : 'حفظ رقم العداد'}
                </button>
                <button
                  type="button"
                  onClick={() => setEditingMeterSub(null)}
                  className="min-h-[42px] px-4 bg-slate-100 text-slate-800 text-xs font-bold rounded-xl cursor-pointer"
                >
                  إلغاء
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Reversing Entry Modal */}
      {reversingPayment && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4"
          onClick={() => setReversingPayment(null)}
        >
          <div
            className="bg-white rounded-2xl max-w-md w-full p-5 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-extrabold text-slate-900">
              إنشاء قيد عكسي وتسوية{' '}
              {reversingPayment.receiptNumber
                ? `(سند #${reversingPayment.receiptNumber})`
                : ''}{' '}
              ({formatYer(reversingPayment.amountPaidYer)})
            </h3>
            <p className="text-xs text-slate-600">
              للمشترك #{reversingPayment.subscriberNumber} ({reversingPayment.subscriberName}) ·
              المسجّل: <strong>{reversingPayment.recordedByName}</strong>. يتم عكس المبلغ وتعديل
              رصيد المشترك وصندوق المسجّل بقيد محاسبي معاكس دون حذف السند الأصلي.
            </p>
            <form onSubmit={handleConfirmReversal} className="space-y-3">
              <input
                type="text"
                required
                value={reversalReason}
                onChange={(e) => setReversalReason(e.target.value)}
                placeholder="سبب القيد العكسي (مثال: إدخال مبلغ خاطئ)"
                className="w-full min-h-[44px] px-3.5 py-2.5 text-sm font-bold border border-slate-300 rounded-xl"
              />
              <div className="flex items-center gap-2">
                <button
                  type="submit"
                  disabled={submittingReversal}
                  className="flex-1 min-h-[42px] bg-amber-600 hover:bg-amber-700 text-white text-xs font-extrabold rounded-xl cursor-pointer"
                >
                  {submittingReversal ? 'جاري التنفيذ...' : 'اعتماد القيد العكسي'}
                </button>
                <button
                  type="button"
                  onClick={() => setReversingPayment(null)}
                  className="min-h-[42px] px-4 bg-slate-100 text-slate-800 text-xs font-bold rounded-xl cursor-pointer"
                >
                  إلغاء
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Self Password Setup / Change Modal */}
      {passwordModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4"
          onClick={() => setPasswordModalOpen(false)}
        >
          <div
            className="bg-white rounded-2xl max-w-md w-full max-h-[90dvh] overflow-y-auto p-5 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-base font-extrabold text-slate-900 flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-teal-700" />
                تفعيل الهاتف وكلمة مرور المحاسب
              </h3>
              <button
                type="button"
                onClick={() => setPasswordModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-600">
              أدخل رقم الهاتف اليمني (9 أرقام) وكلمة المرور لتفعيل بيانات هاتفك وحسابك.
            </p>
            <form onSubmit={handleSaveSelfPassword} className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  رقم الهاتف اليمني (9 أرقام بدون +967)
                </label>
                <input
                  type="tel"
                  dir="ltr"
                  maxLength={9}
                  value={pwPhoneDraft}
                  onChange={(e) =>
                    setPwPhoneDraft(e.target.value.replace(/\D/g, '').slice(0, 9))
                  }
                  placeholder="77xxxxxxx"
                  className="w-full min-h-[44px] px-3 py-2 text-base font-bold font-mono-nums border border-slate-300 rounded-xl"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  كلمة المرور الجديدة (4 أحرف/أرقام على الأقل)
                </label>
                <input
                  type="password"
                  value={pwNewDraft}
                  onChange={(e) => setPwNewDraft(e.target.value)}
                  placeholder="••••••"
                  className="w-full min-h-[44px] px-3 py-2 text-base font-bold border border-slate-300 rounded-xl"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  تأكيد كلمة المرور
                </label>
                <input
                  type="password"
                  value={pwConfirmDraft}
                  onChange={(e) => setPwConfirmDraft(e.target.value)}
                  placeholder="••••••"
                  className="w-full min-h-[44px] px-3 py-2 text-base font-bold border border-slate-300 rounded-xl"
                />
              </div>
              {pwError && (
                <p className="text-xs font-bold text-rose-700 bg-rose-50 border border-rose-200 rounded-lg p-2">
                  {pwError}
                </p>
              )}
              <div className="flex items-center gap-2 pt-1">
                <button
                  type="submit"
                  disabled={savingPassword}
                  className="flex-1 min-h-[44px] bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white text-xs sm:text-sm font-extrabold rounded-xl cursor-pointer"
                >
                  {savingPassword ? 'جاري الحفظ...' : 'حفظ بيانات الدخول'}
                </button>
                <button
                  type="button"
                  onClick={() => setPasswordModalOpen(false)}
                  className="min-h-[44px] px-4 bg-slate-100 text-slate-800 text-xs sm:text-sm font-bold rounded-xl cursor-pointer"
                >
                  إلغاء
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Add Real Subscriber Modal (1 - 8999 saved as-is) */}
      {addSubModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4"
          onClick={() => setAddSubModalOpen(false)}
        >
          <div
            className="bg-white rounded-2xl max-w-lg w-full max-h-[90dvh] overflow-y-auto p-5 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-base font-extrabold text-slate-900 flex items-center gap-2">
                <UserPlus className="w-4 h-4 text-teal-700" />
                إضافة مشترك برقم ثابت (1 إلى 8999)
              </h3>
              <button
                type="button"
                onClick={() => setAddSubModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-600">
              يُحفظ رقم المشترك كما تدخله تماماً بدون فرز أو إعادة ترقيم. رقم العداد اختياري وثانوي.
            </p>
            <form onSubmit={handleAddRealSubscriber} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    رقم المشترك (1 إلى 8999) *
                  </label>
                  <input
                    type="text"
                    dir="ltr"
                    inputMode="numeric"
                    value={newSubNumber}
                    onChange={(e) => setNewSubNumber(e.target.value)}
                    placeholder="مثال: 1123 أو 45"
                    className="w-full min-h-[44px] px-3 py-2 text-base font-bold font-mono-nums border border-slate-300 rounded-xl"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    رقم العداد (اختياري / ثانوي)
                  </label>
                  <input
                    type="text"
                    dir="ltr"
                    value={newSubMeter}
                    onChange={(e) => setNewSubMeter(e.target.value)}
                    placeholder="اختياري"
                    className="w-full min-h-[44px] px-3 py-2 text-base font-bold font-mono-nums border border-slate-300 rounded-xl"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  اسم المشترك الكامل *
                </label>
                <input
                  type="text"
                  value={newSubName}
                  onChange={(e) => setNewSubName(e.target.value)}
                  placeholder="الاسم الثلاثي"
                  className="w-full min-h-[44px] px-3 py-2 text-base font-bold border border-slate-300 rounded-xl"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    رقم الهاتف (اختياري)
                  </label>
                  <input
                    type="tel"
                    dir="ltr"
                    maxLength={9}
                    value={newSubPhone}
                    onChange={(e) =>
                      setNewSubPhone(e.target.value.replace(/\D/g, '').slice(0, 9))
                    }
                    placeholder="77xxxxxxx"
                    className="w-full min-h-[44px] px-3 py-2 text-base font-bold font-mono-nums border border-slate-300 rounded-xl"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    الحارة / الشارع
                  </label>
                  <input
                    type="text"
                    value={newSubZone}
                    onChange={(e) => setNewSubZone(e.target.value)}
                    placeholder="شارع عام"
                    className="w-full min-h-[44px] px-3 py-2 text-base font-bold border border-slate-300 rounded-xl"
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    القراءة السابقة (ك.و.س)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={newSubPrevReading}
                    onChange={(e) => setNewSubPrevReading(e.target.value)}
                    className="w-full min-h-[44px] px-3 py-2 text-base font-bold font-mono-nums border border-slate-300 rounded-xl"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    المتأخرات السابقة (ر.ي)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={newSubPrevDebt}
                    onChange={(e) => setNewSubPrevDebt(e.target.value)}
                    className="w-full min-h-[44px] px-3 py-2 text-base font-bold font-mono-nums border border-slate-300 rounded-xl"
                  />
                </div>
              </div>
              {addSubError && (
                <p className="text-xs font-bold text-rose-700 bg-rose-50 border border-rose-200 rounded-lg p-2">
                  {addSubError}
                </p>
              )}
              <div className="flex items-center gap-2 pt-1">
                <button
                  type="submit"
                  disabled={savingNewSub}
                  className="flex-1 min-h-[44px] bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white text-xs sm:text-sm font-extrabold rounded-xl cursor-pointer"
                >
                  {savingNewSub ? 'جاري الحفظ...' : 'حفظ المشترك'}
                </button>
                <button
                  type="button"
                  onClick={() => setAddSubModalOpen(false)}
                  className="min-h-[44px] px-4 bg-slate-100 text-slate-800 text-xs sm:text-sm font-bold rounded-xl cursor-pointer"
                >
                  إلغاء
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
