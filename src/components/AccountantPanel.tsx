import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Banknote,
  BookOpen,
  CheckCircle2,
  Download,
  KeyRound,
  Printer,
  RotateCcw,
  Search,
  UserPlus,
  Users,
  Wallet,
  Wrench,
  X,
} from 'lucide-react';
import {
  computeDailyReconciliation,
  computeSubscriberStatement,
  createRealSubscriberAsStaff,
  createReversingPaymentEntry,
  exportDailyReconciliationExcel,
  exportSubscriberLedgerExcel,
  mergeLedgerLists,
  mergePaymentLists,
  syncCorrectedSubscriberBalance,
  fetchStationAccountingInitial,
  getSubscriberNumber,
  matchesSubscriberSearch,
  recordManualPayment,
  setAccountantPasswordBySelf,
  sortSubscribersByRule0,
  subscribeAccountingRealtime,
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
  isHameedAdadCollectorName,
} from '../lib/reconcileStation';
import { formatCompactYer, formatKwh, formatYer } from '../lib/formatters';
import { formatFirestoreUserMessage } from '../lib/firebase';
import {
  PAYMENT_METHOD_LABELS,
  type AccountantProfile,
  type LedgerEntry,
  type MeterReading,
  type PaymentMethod,
  type StationPaymentRecord,
  type Subscriber,
  type TestSubscriberRecord,
} from '../types/station';
import type { StationLocalState } from '../lib/offlineDb';

type AccountantTab = 'subscribers_payments' | 'ledger_statements';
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

interface AccountantPanelProps {
  state: StationLocalState;
  staffToken: string;
  accountant: AccountantProfile;
  onUpdateState: (next: StationLocalState) => void;
  onTriggerSilentSync?: () => void;
  cloudSyncTick?: number;
  isOnline?: boolean;
}

export const AccountantPanel: React.FC<AccountantPanelProps> = ({
  state,
  staffToken,
  accountant,
  onUpdateState,
  onTriggerSilentSync,
  cloudSyncTick = 0,
  isOnline = true,
}) => {
  const [activeTab, setActiveTab] = useState<AccountantTab>('subscribers_payments');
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

  // Payment entry modal state
  const [payingSubscriber, setPayingSubscriber] = useState<
    Subscriber | TestSubscriberRecord | null
  >(null);
  const [payAmount, setPayAmount] = useState('');
  const [payMethod, setPayMethod] = useState<PaymentMethod>('cash');
  const [payRef, setPayRef] = useState('');
  const [payNotes, setPayNotes] = useState('');
  const [submittingPayment, setSubmittingPayment] = useState(false);

  // Meter replacement modal state (Rule 0: changes meterNumber ONLY)
  const [editingMeterSub, setEditingMeterSub] = useState<Subscriber | null>(null);
  const [newMeterDraft, setNewMeterDraft] = useState('');
  const [savingMeter, setSavingMeter] = useState(false);

  // Ledger Tab state
  const [selectedLedgerSubId, setSelectedLedgerSubId] = useState<string>('');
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

  const isCloudOnly = staffToken.startsWith('cloud_');
  const pendingQueueCount = useMemo(() => {
    const subPending = state.subscribers.filter((s) => s.syncStatus === 'pending').length;
    const payPending = payments.filter(
      (p) =>
        p.syncStatus === 'pending' ||
        (!isCloudOnly && p.serverSynced === false) ||
        p.firestoreSynced === false,
    ).length;
    return subPending + payPending;
  }, [state.subscribers, payments, isCloudOnly]);

  const computedSubscribers = useMemo(
    () => sortSubscribersByRule0(withComputedMeterFlags(state.subscribers)),
    [state.subscribers],
  );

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

  useEffect(() => {
    if (useTestLedger && !officialStarted) return;
    let changedLocally = false;
    const nextSubscribers = state.subscribers.map((sub) => {
      const bal = subscriberBalanceMap.get(sub.id);
      if (!bal || !bal.hasMovements) return sub;
      const debtDiff = Math.abs(bal.debtYer - (Number(sub.previousDebtYer) || 0));
      const creditDiff = Math.abs(bal.creditYer - (Number(sub.creditBalanceYer) || 0));
      if (debtDiff <= 0.5 && creditDiff <= 0.5) return sub;
      changedLocally = true;
      const repairedSub: Subscriber = {
        ...sub,
        previousDebtYer: bal.debtYer,
        creditBalanceYer: bal.creditYer,
      };
      const syncKey = `${sub.id}:${bal.debtYer}:${bal.creditYer}`;
      if (
        isOnline &&
        !repairedBalancesRef.current.has(syncKey) &&
        !inFlightBalanceSyncRef.current.has(syncKey)
      ) {
        inFlightBalanceSyncRef.current.add(syncKey);
        void syncCorrectedSubscriberBalance({
          stationId: state.station.stationId,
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

    if (changedLocally) {
      onUpdateState({
        ...state,
        subscribers: nextSubscribers,
        payments: mergePaymentLists(
          payments.filter((p) => !p.isTest),
          state.payments ?? [],
        ),
        ledger: mergeLedgerLists(
          ledgerEntries.filter((l) => !l.isTest),
          state.ledger ?? [],
        ),
      });
    }
  }, [
    subscriberBalanceMap,
    payments,
    ledgerEntries,
    state,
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
      useTestLedger,
      officialStarted,
    ],
  );

  const selectedLedgerSubscriber = useMemo(() => {
    if (activeSubscribersSource.length === 0) return null;
    return (
      activeSubscribersSource.find((s) => s.id === selectedLedgerSubId) ??
      activeSubscribersSource[0]
    );
  }, [activeSubscribersSource, selectedLedgerSubId]);

  const selectedSubscriberStatement = useMemo(() => {
    if (!selectedLedgerSubscriber) return null;
    const subNum = getSubscriberNumber(selectedLedgerSubscriber);
    return computeSubscriberStatement({
      subscriber: selectedLedgerSubscriber,
      subscriberNumber: subNum,
      subscriberId: selectedLedgerSubscriber.id,
      ledgerEntries,
      readings: state.readings,
      receipts: state.receipts,
      payments,
      isTest: useTestLedger && !officialStarted,
    });
  }, [
    selectedLedgerSubscriber,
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

  const todayPaymentsList = useMemo(
    () =>
      payments.filter(
        (p) =>
          Boolean(p.isTest) === Boolean(useTestLedger && !officialStarted) &&
          p.paidAt.startsWith(selectedDate) &&
          (ledgerMethodFilter === 'all' || p.method === ledgerMethodFilter),
      ),
    [payments, useTestLedger, officialStarted, selectedDate, ledgerMethodFilter],
  );

  const handleOpenPayModal = (sub: Subscriber | TestSubscriberRecord) => {
    const bal = subscriberBalanceMap.get(sub.id);
    const effectiveDebt = bal ? bal.debtYer : sub.previousDebtYer;
    setPayingSubscriber(sub);
    setPayAmount(effectiveDebt > 0 ? String(effectiveDebt) : '');
    setPayMethod('cash');
    setPayRef('');
    setPayNotes('');
    setFeedback(null);
  };

  const handleSubmitManualPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!payingSubscriber) return;
    setSubmittingPayment(true);
    setFeedback(null);
    const isTest = Boolean(useTestLedger && !officialStarted);

    try {
      const result = await recordManualPayment({
        stationId: state.station.stationId,
        subscriber: payingSubscriber,
        amountPaidYer: Number(payAmount),
        method: payMethod,
        transactionRef: payRef,
        notes: payNotes,
        recordedByRole: 'accountant',
        recordedByName: accountant.name,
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

      setPayments((prev) => [result.payment, ...prev]);
      setLedgerEntries((prev) => [result.ledgerEntry, ...prev]);

      if (isTest) {
        const nextTest = testSubscribers.map((s) =>
          s.id === payingSubscriber.id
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
          payments: [result.payment, ...payments],
          ledger: [result.ledgerEntry, ...ledgerEntries],
        });
      } else {
        const nextSubs = state.subscribers.map((s) =>
          s.id === payingSubscriber.id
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
          payments: mergePaymentLists([result.payment], state.payments ?? []),
          ledger: mergeLedgerLists([result.ledgerEntry], state.ledger ?? []),
        });
        if (result.payment.syncStatus === 'pending' && isOnline) {
          onTriggerSilentSync?.();
        }
      }

      setPayingSubscriber(null);
      setFeedback({
        kind: 'ok',
        text:
          result.payment.syncStatus === 'pending'
            ? `تم تسجيل السداد (${formatYer(result.payment.amountPaidYer)}) للمشترك رقم ${result.payment.subscriberNumber} محلياً وسيتم ترحيله تلقائياً عند توفر الاتصال.`
            : `تم تسجيل السداد (${formatYer(result.payment.amountPaidYer)}) للمشترك رقم ${result.payment.subscriberNumber}.`,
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
            ? `تم تحديث رقم العداد محلياً للمشترك رقم ${getSubscriberNumber(editingMeterSub)} مع بقاء المتأخرات كما هي، وسيتم ترحيله تلقائياً عند توفر الاتصال.`
            : `تم تحديث رقم العداد للمشترك رقم ${getSubscriberNumber(editingMeterSub)} مع بقاء المتأخرات كما هي.`,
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
        recordedByName: accountant.name,
        accountantId: accountant.id,
        accountantCode: accountant.activationCode,
        managerCode: state.station.licenseCode,
        staffToken,
        existingPayments: payments,
        existingLedger: ledgerEntries,
        readings: state.readings,
        receipts: state.receipts,
      });
      setPayments((prev) => [res.reversalPayment, ...prev]);
      setLedgerEntries((prev) => [res.ledgerEntry, ...prev]);

      if (reversingPayment.isTest) {
        const nextTest = testSubscribers.map((s) =>
          s.id === targetSub.id
            ? {
                ...s,
                previousDebtYer: res.updatedDebtYer,
                creditBalanceYer: res.updatedCreditBalanceYer,
              }
            : s,
        );
        setTestSubscribers(nextTest);
        await saveLocalTestModeBundle(state.station.stationId, {
          subscribers: nextTest,
          payments: [res.reversalPayment, ...payments],
          ledger: [res.ledgerEntry, ...ledgerEntries],
        });
      } else {
        const nextSubs = state.subscribers.map((s) =>
          s.id === targetSub.id
            ? {
                ...s,
                previousDebtYer: res.updatedDebtYer,
                creditBalanceYer: res.updatedCreditBalanceYer,
              }
            : s,
        );
        onUpdateState({
          ...state,
          subscribers: nextSubs,
          payments: mergePaymentLists([res.reversalPayment], state.payments ?? []),
          ledger: mergeLedgerLists([res.ledgerEntry], state.ledger ?? []),
        });
        if (res.reversalPayment.syncStatus === 'pending' && isOnline) {
          onTriggerSilentSync?.();
        }
      }
      setReversingPayment(null);
      setReversalReason('');
      setFeedback({
        kind: 'ok',
        text:
          res.reversalPayment.syncStatus === 'pending'
            ? `تم إنشاء القيد العكسي للسند ${reversingPayment.id} محلياً وسيتم ترحيله تلقائياً عند توفر الاتصال.`
            : `تم إنشاء قيد عكسي للسند ${reversingPayment.id} دون حذف السجل المحاسبي.`,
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
      setFeedback({
        kind: 'ok',
        text:
          res.subscriber.syncStatus === 'pending'
            ? `تم حفظ المشترك #${res.subscriber.subscriberNumber} «${res.subscriber.subscriberName}» محلياً وسيتم ترحيله تلقائياً عند توفر الاتصال.`
            : `تم حفظ المشترك #${res.subscriber.subscriberNumber} «${res.subscriber.subscriberName}» كما هو.`,
      });
    } catch (err) {
      setAddSubError(
        err instanceof Error ? err.message : 'تعذر إضافة المشترك.',
      );
    } finally {
      setSavingNewSub(false);
    }
  };

  return (
    <div dir="rtl" className="space-y-5">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-extrabold text-slate-900 flex items-center gap-2.5">
            <span>لوحة المحاسب · {state.station.stationName}</span>
            {useTestLedger && !officialStarted && (
              <span className="px-2.5 py-0.5 text-xs font-extrabold rounded bg-amber-100 text-amber-900 border border-amber-300">
                وضع التجربة (9001–9020)
              </span>
            )}
          </h1>
          <p className="text-xs text-slate-600 mt-1">
            المحاسب: <strong>{accProfile.name}</strong>{' '}
            {accProfile.phone ? `(${accProfile.phone})` : ''}
            {accProfile.activationCode ? ` · كود: ${accProfile.activationCode}` : ''} · الربط المرجعي: رقم المشترك
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {pendingQueueCount > 0 && (
            <button
              type="button"
              onClick={() => {
                if (isOnline) onTriggerSilentSync?.();
              }}
              className="px-2.5 py-1 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-xs font-bold cursor-pointer"
            >
              بانتظار المزامنة ({pendingQueueCount})
            </button>
          )}
          <span
            aria-label={isOnline ? 'synced' : 'offline'}
            className={`w-2.5 h-2.5 rounded-full ${
              isOnline ? 'bg-emerald-500' : 'bg-slate-400'
            }`}
          />
          <button
            type="button"
            onClick={() => {
              setPwError(null);
              setPwPhoneDraft(accProfile.phone || '');
              setPwNewDraft('');
              setPwConfirmDraft('');
              setPasswordModalOpen(true);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold rounded-lg bg-slate-900 hover:bg-slate-800 text-white cursor-pointer"
          >
            <KeyRound className="w-3.5 h-3.5" />
            {accProfile.phone
              ? 'تعديل الهاتف وكلمة المرور'
              : 'تفعيل الهاتف وكلمة المرور'}
          </button>
          {!officialStarted && (
            <button
              type="button"
              onClick={() => setUseTestLedger((v) => !v)}
              className={`px-3 py-2 text-xs font-bold rounded-lg border cursor-pointer ${
                useTestLedger
                  ? 'bg-amber-600 border-amber-700 text-white'
                  : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
              }`}
            >
              {useTestLedger ? 'عرض الدفتر الحقيقي' : 'عرض سجل التجربة (9001–9020)'}
            </button>
          )}
        </div>
      </div>

      {/* Daily Reconciliation Summary Bar (7 Collection Cards + Arrears Separation) */}
      <section className="rounded-2xl bg-gradient-to-br from-[#062738] via-[#083545] to-[#0F766E] text-white p-4 sm:p-5 shadow-lg space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 text-sm sm:text-base font-extrabold">
            <Wallet className="w-5 h-5 text-emerald-300 shrink-0" />
            <span>مطابقة التحصيل ({showAllDatesSummary ? 'تراكمي كل الأيام' : 'اليوم'})</span>
            <input
              type="date"
              value={selectedDate}
              disabled={showAllDatesSummary}
              onChange={(e) => {
                setShowAllDatesSummary(false);
                setSelectedDate(e.target.value);
              }}
              className="px-2.5 py-1.5 text-base sm:text-sm font-mono-nums font-bold rounded-lg bg-white/15 border border-white/25 text-white focus:outline-none disabled:opacity-50"
            />
            <button
              type="button"
              onClick={() => setShowAllDatesSummary((v) => !v)}
              className={`px-3 py-1.5 text-xs font-bold rounded-lg border cursor-pointer ${
                showAllDatesSummary
                  ? 'bg-emerald-400 text-slate-950 border-emerald-300'
                  : 'bg-white/10 text-white border-white/25 hover:bg-white/20'
              }`}
            >
              {showAllDatesSummary ? 'الرجوع لليوم المحدد' : 'عرض كل الأيام'}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2 print:hidden">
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
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold bg-white text-slate-900 hover:bg-slate-100 rounded-lg cursor-pointer"
            >
              <Download className="w-4 h-4 text-teal-700" />
              طباعة كشف التحصيل (Excel)
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold bg-emerald-500 hover:bg-emerald-600 text-slate-950 rounded-lg cursor-pointer"
            >
              <Printer className="w-4 h-4" />
              طباعة PDF
            </button>
          </div>
        </div>

        {/* 7 Collection Cards: Collectors 1..5 + Accountant Cash + Grand Total */}
        <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-2.5">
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
                <div className="text-[11px] font-bold text-emerald-100 truncate" title={title}>
                  {title}
                </div>
                <div className="text-base sm:text-lg font-extrabold font-mono-nums text-white">
                  {formatCompactYer(slot.totalYer)}
                </div>
                <div className="text-[10px] text-emerald-100/75 font-mono-nums truncate">
                  سندات: {slot.receiptsCount} · دورة: {formatCompactYer(slot.currentCycleYer)}
                </div>
              </div>
            );
          })}

          <div className="rounded-xl bg-white/10 border border-white/20 p-3 space-y-1">
            <div className="text-[11px] font-bold text-emerald-100 truncate">
              6. نقد المحاسب (المكتب)
            </div>
            <div className="text-base sm:text-lg font-extrabold font-mono-nums text-white">
              {formatCompactYer(dailySummary.accountantCashTodayYer)}
            </div>
            <div className="text-[10px] text-emerald-100/75 font-mono-nums truncate">
              محافظ وحوالات: {formatCompactYer(dailySummary.walletsTodayYer)}
            </div>
          </div>

          <div className="rounded-xl bg-emerald-400/20 border border-emerald-300/50 p-3 space-y-1 col-span-2 md:col-span-1">
            <div className="text-[11px] text-emerald-100 font-extrabold truncate">
              7. الإجمالي الكلي
            </div>
            <div className="text-base sm:text-xl font-extrabold text-emerald-200 font-mono-nums">
              {formatCompactYer(dailySummary.sevenCardTotalYer)}
            </div>
            <div className="text-[10px] text-emerald-100/90 font-mono-nums truncate">
              5 محصلين + نقد المحاسب
            </div>
          </div>
        </div>

        {/* Arrears & Cycle Separation Strip */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 text-xs">
          <div className="rounded-lg bg-white/10 border border-white/15 px-3 py-2 flex items-center justify-between gap-2">
            <span className="text-emerald-100/90">تحصيل نفس الدورة</span>
            <span className="font-mono-nums font-extrabold text-emerald-200">
              {formatCompactYer(dailySummary.currentCycleCollectedYer)}
            </span>
          </div>
          <div className="rounded-lg bg-white/10 border border-white/15 px-3 py-2 flex items-center justify-between gap-2">
            <span className="text-emerald-100/90">تحصيل المتأخرات القديمة</span>
            <span className="font-mono-nums font-extrabold text-amber-200">
              {formatCompactYer(dailySummary.oldArrearsCollectedYer)}
            </span>
          </div>
          <div className="rounded-lg bg-white/10 border border-white/15 px-3 py-2 flex items-center justify-between gap-2">
            <span className="text-emerald-100/90">متأخرات الدورة الحالية</span>
            <span className="font-mono-nums font-extrabold text-rose-200">
              {formatCompactYer(stationArrearsSplit.totalCurrentCycleArrearsYer)}
            </span>
          </div>
          <div className="rounded-lg bg-white/10 border border-white/15 px-3 py-2 flex items-center justify-between gap-2">
            <span className="text-emerald-100/90">المتأخرات القديمة المتبقية</span>
            <span className="font-mono-nums font-extrabold text-rose-200">
              {formatCompactYer(stationArrearsSplit.totalOldArrearsYer)}
            </span>
          </div>
        </div>

        {/* 6 Payment Methods Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-xs">
          {ALL_PAYMENT_METHODS.map((m) => (
            <div
              key={m}
              className="rounded-lg bg-white/10 border border-white/10 px-2.5 py-1.5 flex items-center justify-between gap-2"
            >
              <span className="text-emerald-100/85 truncate">{PAYMENT_METHOD_LABELS[m]}</span>
              <span className="font-mono-nums font-bold text-white shrink-0">
                {formatCompactYer(dailySummary.byMethod[m] ?? 0)}
              </span>
            </div>
          ))}
        </div>
      </section>

      {feedback && (
        <div
          className={`flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-xs sm:text-sm font-bold max-w-full overflow-hidden ${
            feedback.kind === 'ok'
              ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
              : 'bg-rose-50 border-rose-300 text-rose-900'
          }`}
        >
          <span className="flex items-start gap-2 min-w-0 flex-1">
            {feedback.kind === 'ok' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            )}
            <span className="min-w-0 break-words whitespace-normal leading-relaxed">
              {feedback.text}
            </span>
          </span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-xs opacity-70 hover:opacity-100 cursor-pointer shrink-0 p-0.5"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Strictly 2 Tabs ONLY */}
      <nav className="grid grid-cols-2 gap-3 max-w-2xl print:hidden">
        <button
          type="button"
          onClick={() => setActiveTab('subscribers_payments')}
          className={`min-h-[54px] flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border text-xs sm:text-sm font-extrabold cursor-pointer transition-colors ${
            activeTab === 'subscribers_payments'
              ? 'bg-[#0F766E] border-[#0F766E] text-white shadow-sm'
              : 'bg-white border-slate-200 text-slate-800 hover:bg-slate-50'
          }`}
        >
          <Users className="w-4 h-4 shrink-0" />
          <span>المشتركون + تسجيل المدفوعات يدوياً</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('ledger_statements')}
          className={`min-h-[54px] flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border text-xs sm:text-sm font-extrabold cursor-pointer transition-colors ${
            activeTab === 'ledger_statements'
              ? 'bg-[#0F766E] border-[#0F766E] text-white shadow-sm'
              : 'bg-white border-slate-200 text-slate-800 hover:bg-slate-50'
          }`}
        >
          <BookOpen className="w-4 h-4 shrink-0" />
          <span>الحسابات / كشف حساب</span>
        </button>
      </nav>

      {/* TAB 1: Subscribers + Manual Payment Recording */}
      {activeTab === 'subscribers_payments' && (
        <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
          <div className="p-4 sm:p-5 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div>
              <h2 className="text-base sm:text-lg font-extrabold text-slate-900">
                دليل المشتركين وتسجيل السداد اليدوي ({filteredSubscribers.length})
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                التسديد اليدوي متاح في أي وقت وبأي مبلغ جزئي أو كلي · الفائض يُرحّل كرصيد دائن تلقائياً
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 w-full lg:w-auto">
              <div className="relative w-full sm:w-auto">
                <Search className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="بحث برقم المشترك، العداد، الاسم أو الهاتف..."
                  className="w-full sm:w-72 min-h-[44px] pr-9 pl-3 py-2 text-base sm:text-sm font-bold border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                />
              </div>

              <select
                value={zoneFilter}
                onChange={(e) => setZoneFilter(e.target.value)}
                className="w-full sm:w-auto min-h-[44px] px-3 py-2 text-base sm:text-sm font-bold border border-slate-300 rounded-lg bg-white"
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
                className="w-full sm:w-auto min-h-[44px] px-3 py-2 text-base sm:text-sm font-bold border border-slate-300 rounded-lg bg-white"
              >
                <option value="all">كل المشتركين</option>
                <option value="has_debt">عليهم متأخرات</option>
                <option value="has_credit">لديهم رصيد دائن</option>
                <option value="needs_meter">يحتاج إكمال رقم العداد</option>
                <option value="duplicate_meter">عداد مكرر (يحتاج مراجعة)</option>
              </select>

              {!useTestLedger && (
                <button
                  type="button"
                  onClick={() => {
                    setAddSubError(null);
                    setAddSubModalOpen(true);
                  }}
                  className="min-h-[42px] px-3.5 py-1.5 text-xs font-extrabold rounded-lg bg-teal-700 hover:bg-teal-800 text-white inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <UserPlus className="w-4 h-4" />
                  إضافة مشترك (1–8999)
                </button>
              )}
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-sm text-right">
              <thead className="bg-slate-50 text-slate-700 text-xs border-b border-slate-200">
                <tr>
                  <th className="py-3 px-3 font-bold">رقم المشترك</th>
                  <th className="py-3 px-3 font-bold">رقم العداد</th>
                  <th className="py-3 px-3 font-bold">اسم المشترك والهاتف</th>
                  <th className="py-3 px-3 font-bold">الحارة / الترتيب</th>
                  <th className="py-3 px-3 font-bold">القراءة (س/ح)</th>
                  <th className="py-3 px-3 font-bold">المتأخرات</th>
                  <th className="py-3 px-3 font-bold">رصيد دائن</th>
                  <th className="py-3 px-3 font-bold text-center print:hidden">إجراءات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredSubscribers.slice(0, 300).map((sub) => {
                  const subNum = getSubscriberNumber(sub);
                  const meterEmpty = !sub.meterNumber?.trim();
                  return (
                    <tr key={sub.id} className="hover:bg-slate-50/80">
                      <td className="py-3 px-3 font-mono-nums font-extrabold text-teal-800">
                        #{subNum}
                      </td>
                      <td className="py-3 px-3 font-mono-nums">
                        {meterEmpty ? (
                          <span className="inline-block px-2 py-0.5 text-[11px] font-bold bg-amber-100 text-amber-900 border border-amber-300 rounded">
                            يحتاج إكمال رقم العداد
                          </span>
                        ) : (
                          <div className="flex flex-col gap-1">
                            <span className="font-bold text-slate-900">{sub.meterNumber}</span>
                            {sub.needsMeterReview && (
                              <span className="inline-block px-1.5 py-0.5 text-[10px] font-bold bg-rose-100 text-rose-800 border border-rose-300 rounded w-fit">
                                يحتاج مراجعة (مكرر)
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-3">
                        <div className="font-bold text-slate-900">
                          {sub.subscriberName?.trim() || `مشترك #${subNum}`}
                        </div>
                        <div className="text-xs text-slate-500 font-mono-nums">
                          {sub.phone || '—'}
                        </div>
                      </td>
                      <td className="py-3 px-3 text-xs text-slate-700">
                        <div>{sub.zoneStreet}</div>
                        <div className="text-slate-400 font-mono-nums">ترتيب {sub.sequenceOrder}</div>
                      </td>
                      <td className="py-3 px-3 font-mono-nums text-xs">
                        {(() => {
                          const latestRd =
                            latestApprovedReadingBySub.get(sub.id) ??
                            (sub.meterNumber
                              ? latestApprovedReadingBySub.get(`meter:${sub.meterNumber}`)
                              : undefined);
                          const useLatestRd =
                            Boolean(latestRd) &&
                            (!sub.updatedAt ||
                              String(latestRd!.recordedAt ?? '') >= String(sub.updatedAt) ||
                              Math.abs(
                                (Number(sub.currentReading) || 0) -
                                  (Number(latestRd!.currentReading) || 0),
                              ) < 0.01);
                          const displayPrev = useLatestRd
                            ? latestRd!.previousReading
                            : sub.previousReading;
                          const displayCurr = useLatestRd
                            ? latestRd!.currentReading
                            : sub.currentReading;
                          const displayConsumption = useLatestRd
                            ? latestRd!.consumptionKwh
                            : Math.max(
                                0,
                                Math.round((displayCurr - displayPrev) * 100) / 100,
                              );
                          const displayDate = useLatestRd
                            ? latestRd!.recordedAt
                            : (sub as Subscriber).previousReadingDate || '';
                          return (
                            <div className="space-y-0.5">
                              <div>
                                {displayPrev} ← <strong>{displayCurr}</strong>
                              </div>
                              {displayConsumption > 0 && (
                                <div className="text-[11px] font-sans font-semibold text-teal-800">
                                  استهلاك: {formatKwh(displayConsumption)}
                                </div>
                              )}
                              {displayDate && (
                                <div className="text-[10px] font-sans text-slate-500">
                                  {new Date(displayDate).toLocaleDateString('ar-YE')}
                                </div>
                              )}
                            </div>
                          );
                        })()}
                      </td>
                      <td className="py-3 px-3 font-mono-nums">
                        {(() => {
                          const totalDebt =
                            subscriberBalanceMap.get(sub.id)?.debtYer ?? sub.previousDebtYer;
                          const latestRd =
                            latestApprovedReadingBySub.get(sub.id) ??
                            (sub.meterNumber
                              ? latestApprovedReadingBySub.get(`meter:${sub.meterNumber}`)
                              : undefined);
                          const breakdown = computeSubscriberArrearsBreakdown({
                            subscriber: {
                              ...sub,
                              previousDebtYer: totalDebt,
                            },
                            latestApprovedReading: latestRd,
                            receipts: useTestLedger && !officialStarted ? [] : state.receipts,
                            payments,
                            isTest: useTestLedger && !officialStarted,
                          });
                          return (
                            <div className="space-y-0.5">
                              <div className="font-extrabold text-rose-700">
                                {formatYer(totalDebt)}
                              </div>
                              {(breakdown.remainingOldArrearsYer > 0 ||
                                breakdown.remainingCurrentCycleArrearsYer > 0) && (
                                <div className="text-[10px] font-sans text-slate-600">
                                  قديمة: {formatCompactYer(breakdown.remainingOldArrearsYer)} · حالية:{' '}
                                  {formatCompactYer(breakdown.remainingCurrentCycleArrearsYer)}
                                </div>
                              )}
                              {breakdown.immutableCurrentInvoiceYer > 0 && (
                                <div className="text-[10px] font-sans text-teal-800 font-semibold">
                                  الفاتورة (ثابتة): {formatCompactYer(breakdown.immutableCurrentInvoiceYer)}
                                </div>
                              )}
                            </div>
                          );
                        })()}
                      </td>
                      <td className="py-3 px-3 font-mono-nums font-bold text-emerald-700">
                        {formatYer(subscriberBalanceMap.get(sub.id)?.creditYer ?? (sub.creditBalanceYer ?? 0))}
                      </td>
                      <td className="py-3 px-3 print:hidden">
                        <div className="flex items-center justify-center gap-1.5 flex-wrap">
                          <button
                            type="button"
                            onClick={() => handleOpenPayModal(sub)}
                            className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg cursor-pointer whitespace-nowrap"
                          >
                            <Banknote className="w-3.5 h-3.5" />
                            تسجيل سداد
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedLedgerSubId(sub.id);
                              setActiveTab('ledger_statements');
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-lg cursor-pointer whitespace-nowrap"
                          >
                            <BookOpen className="w-3.5 h-3.5" />
                            الدفتر
                          </button>
                          {!useTestLedger && (
                            <button
                              type="button"
                              onClick={() => {
                                setEditingMeterSub(sub as Subscriber);
                                setNewMeterDraft(sub.meterNumber || '');
                              }}
                              title="تغيير / إكمال رقم العداد فقط"
                              className="inline-flex items-center gap-1 px-2 py-1.5 text-xs font-bold bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-200 rounded-lg cursor-pointer whitespace-nowrap"
                            >
                              <Wrench className="w-3.5 h-3.5" />
                              العداد
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {filteredSubscribers.length === 0 && (
                  <tr>
                    <td colSpan={8} className="py-10 text-center text-xs text-slate-500">
                      لا توجد نتائج مطابقة للبحث.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* Unified Real-Time Deduped Receipts Log (Collectors + Accountant) */}
          <div className="border-t border-slate-200 p-4 sm:p-5 space-y-3 bg-slate-50/40">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm sm:text-base font-extrabold text-slate-900">
                  سجل سندات التحصيل الموحّد ({dailySummary.dedupedReceipts.length})
                </h3>
                <p className="text-xs text-slate-500">
                  تظهر سندات المحصلين الخمسة والمحاسب لحظياً باسم المسجّل وتاريخ السداد دون تكرار، مع فصل سداد الدورة عن المتأخرات القديمة
                </p>
              </div>
              <span className="text-xs font-bold text-teal-800 font-mono-nums">
                {showAllDatesSummary ? 'كل الأيام' : selectedDate}
              </span>
            </div>

            <div className="overflow-x-auto bg-white border border-slate-200 rounded-xl">
              <table className="w-full text-xs text-right">
                <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="py-2.5 px-3 font-bold">التاريخ والوقت</th>
                    <th className="py-2.5 px-3 font-bold">المشترك</th>
                    <th className="py-2.5 px-3 font-bold">المبلغ</th>
                    <th className="py-2.5 px-3 font-bold">نفس الدورة</th>
                    <th className="py-2.5 px-3 font-bold">متأخرات قديمة</th>
                    <th className="py-2.5 px-3 font-bold">الوسيلة</th>
                    <th className="py-2.5 px-3 font-bold">المسجّل</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {dailySummary.dedupedReceipts.slice(0, 120).map((rc) => (
                    <tr key={rc.id} className="hover:bg-slate-50/70">
                      <td className="py-2 px-3 font-mono-nums text-slate-600 whitespace-nowrap">
                        {new Date(rc.paidAt).toLocaleString('ar-YE')}
                      </td>
                      <td className="py-2 px-3 font-bold text-slate-900">
                        #{rc.subscriberNumber} · {rc.subscriberName || '—'}
                      </td>
                      <td
                        className={`py-2 px-3 font-mono-nums font-extrabold ${
                          rc.isReversal ? 'text-amber-700' : 'text-emerald-700'
                        }`}
                      >
                        {rc.amountPaidYer < 0
                          ? `-${formatYer(Math.abs(rc.amountPaidYer))}`
                          : formatYer(rc.amountPaidYer)}
                      </td>
                      <td className="py-2 px-3 font-mono-nums text-teal-800">
                        {formatCompactYer(rc.appliedToCurrentCycleYer)}
                      </td>
                      <td className="py-2 px-3 font-mono-nums text-amber-800">
                        {formatCompactYer(rc.appliedToOldArrearsYer)}
                      </td>
                      <td className="py-2 px-3 text-slate-700">
                        {PAYMENT_METHOD_LABELS[rc.method]}
                      </td>
                      <td className="py-2 px-3 font-bold text-slate-800">
                        {rc.recorderName}
                      </td>
                    </tr>
                  ))}
                  {dailySummary.dedupedReceipts.length === 0 && (
                    <tr>
                      <td colSpan={7} className="py-6 text-center text-slate-500">
                        لا توجد سندات تحصيل مسجلة في هذا النطاق الزمني.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      {/* TAB 2: Ledger / Account Statements + Reversing Entries */}
      {activeTab === 'ledger_statements' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
          {/* Subscriber Account Statement (Keyed by subscriberNumber) */}
          <section className="xl:col-span-8 bg-white border border-slate-200 rounded-2xl overflow-hidden">
            <div className="p-4 sm:p-5 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-1">
                <h2 className="text-base sm:text-lg font-extrabold text-slate-900">
                  كشف حساب المشترك (الدفتر المحاسبي)
                </h2>
                {selectedLedgerSubscriber && (
                  <p className="text-xs text-slate-600">
                    مشترك #{getSubscriberNumber(selectedLedgerSubscriber)} ·{' '}
                    <strong>
                      {selectedLedgerSubscriber.subscriberName?.trim() ||
                        `مشترك #${getSubscriberNumber(selectedLedgerSubscriber)}`}
                    </strong>{' '}
                    · عداد:{' '}
                    <span className="font-mono-nums">
                      {selectedLedgerSubscriber.meterNumber || 'بدون عداد'}
                    </span>{' '}
                    · المتبقي:{' '}
                    <strong className="text-rose-700 font-mono-nums">
                      {formatYer(
                        selectedSubscriberStatement?.finalDebtYer ??
                          selectedLedgerSubscriber.previousDebtYer,
                      )}
                    </strong>
                    {(selectedSubscriberStatement?.finalCreditBalanceYer ??
                      selectedLedgerSubscriber.creditBalanceYer ??
                      0) > 0 && (
                      <span className="mr-2 text-emerald-700 font-bold">
                        · رصيد دائن:{' '}
                        {formatYer(
                          selectedSubscriberStatement?.finalCreditBalanceYer ??
                            selectedLedgerSubscriber.creditBalanceYer ??
                            0,
                        )}
                      </span>
                    )}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2 print:hidden w-full sm:w-auto">
                <select
                  value={selectedLedgerSubscriber?.id ?? ''}
                  onChange={(e) => setSelectedLedgerSubId(e.target.value)}
                  className="w-full sm:w-auto sm:max-w-[240px] min-h-[44px] px-3 py-2 text-base sm:text-sm font-bold border border-slate-300 rounded-lg bg-white"
                >
                  {activeSubscribersSource.map((s) => {
                    const num = getSubscriberNumber(s);
                    const displayName = s.subscriberName?.trim() || `مشترك ${num}`;
                    return (
                      <option key={s.id} value={s.id}>
                        #{num} — {displayName}
                      </option>
                    );
                  })}
                </select>

                <select
                  value={ledgerMethodFilter}
                  onChange={(e) =>
                    setLedgerMethodFilter(e.target.value as 'all' | PaymentMethod)
                  }
                  className="w-full sm:w-auto min-h-[44px] px-2.5 py-2 text-base sm:text-sm font-bold border border-slate-300 rounded-lg bg-white"
                >
                  <option value="all">كل الوسائل</option>
                  {ALL_PAYMENT_METHODS.map((m) => (
                    <option key={m} value={m}>
                      {PAYMENT_METHOD_LABELS[m]}
                    </option>
                  ))}
                </select>

                {selectedLedgerSubscriber && (
                  <button
                    type="button"
                    onClick={() =>
                      exportSubscriberLedgerExcel({
                        stationName: state.station.stationName,
                        subscriberNumber: getSubscriberNumber(selectedLedgerSubscriber),
                        subscriberName: selectedLedgerSubscriber.subscriberName,
                        entries: selectedSubscriberLedger,
                      })
                    }
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold bg-slate-900 hover:bg-slate-800 text-white rounded-lg cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    تصدير كشف الحساب
                  </button>
                )}
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-xs sm:text-sm text-right">
                <thead className="bg-slate-50 text-slate-700 text-xs border-b border-slate-200">
                  <tr>
                    <th className="py-3 px-3 font-bold">التاريخ</th>
                    <th className="py-3 px-3 font-bold">الوصف</th>
                    <th className="py-3 px-3 font-bold">مدين</th>
                    <th className="py-3 px-3 font-bold">دائن</th>
                    <th className="py-3 px-3 font-bold">الرصيد بعد</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {selectedSubscriberLedger.map((entry) => (
                    <tr key={entry.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-3 font-mono-nums text-xs text-slate-600 whitespace-nowrap">
                        {new Date(entry.date).toLocaleString('ar-YE')}
                      </td>
                      <td className="py-3 px-3 text-slate-900 font-medium">
                        <div>{entry.description}</div>
                        <div className="text-[11px] text-slate-500">
                          بواسطة: {entry.createdBy}
                        </div>
                      </td>
                      <td className="py-3 px-3 font-mono-nums font-bold text-rose-700">
                        {entry.debitYer > 0
                          ? formatYer(entry.debitYer)
                          : '—'}
                      </td>
                      <td className="py-3 px-3 font-mono-nums font-bold text-emerald-700">
                        {entry.creditYer > 0 ? formatYer(entry.creditYer) : '—'}
                      </td>
                      <td className="py-3 px-3 font-mono-nums font-extrabold text-slate-900">
                        <div>{formatYer(entry.balanceAfterYer)}</div>
                        {(entry.creditBalanceAfterYer ?? 0) > 0 && (
                          <div className="text-[11px] text-emerald-700 font-semibold">
                            رصيد دائن: {formatYer(entry.creditBalanceAfterYer ?? 0)}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                  {selectedSubscriberLedger.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-10 text-center text-xs text-slate-500">
                        لا توجد قيود محاسبية مسجلة لهذا المشترك بعد.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* Daily Recorded Payments Log + Reversing Entry (No Delete in Production) */}
          <section className="xl:col-span-4 bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-4">
            <div>
              <h3 className="text-base font-extrabold text-slate-900">
                سندات المحاسب ليوم {selectedDate} ({todayPaymentsList.length})
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                ممنوع الحذف في الوضع الرسمي — التصحيح يتم عبر القيد العكسي فقط
              </p>
            </div>

            <div className="space-y-2.5 max-h-[520px] overflow-y-auto">
              {todayPaymentsList.map((p) => {
                const alreadyReversed = payments.some(
                  (x) => x.isReversal && x.reversedPaymentId === p.id,
                );
                return (
                  <div
                    key={p.id}
                    className={`rounded-xl border p-3 text-xs space-y-1.5 ${
                      p.isReversal
                        ? 'bg-amber-50/80 border-amber-300'
                        : 'bg-slate-50 border-slate-200'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-extrabold text-slate-900">
                        #{p.subscriberNumber} · {p.subscriberName?.trim() || `مشترك ${p.subscriberNumber}`}
                      </span>
                      <span
                        className={`font-mono-nums font-extrabold ${
                          p.isReversal ? 'text-amber-800' : 'text-emerald-700'
                        }`}
                      >
                        {p.amountPaidYer < 0
                          ? `-${formatYer(Math.abs(p.amountPaidYer))}`
                          : formatYer(p.amountPaidYer)}
                      </span>
                    </div>
                    <div className="text-slate-600 flex flex-wrap gap-2">
                      <span>{PAYMENT_METHOD_LABELS[p.method]}</span>
                      {p.transactionRef && (
                        <span className="font-mono-nums">· مرجع: {p.transactionRef}</span>
                      )}
                    </div>
                    <div className="flex items-center justify-between pt-1">
                      <span className="text-[11px] text-slate-500 font-mono-nums">
                        {new Date(p.paidAt).toLocaleTimeString('ar-YE')}
                      </span>
                      {!p.isReversal && !alreadyReversed && (
                        <button
                          type="button"
                          onClick={() => {
                            setReversingPayment(p);
                            setReversalReason('');
                          }}
                          className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-bold bg-white hover:bg-amber-50 text-amber-900 border border-amber-300 rounded cursor-pointer print:hidden"
                        >
                          <RotateCcw className="w-3 h-3" />
                          قيد عكسي
                        </button>
                      )}
                      {alreadyReversed && (
                        <span className="text-[11px] font-bold text-amber-800">
                          تم عكس القيد
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
              {todayPaymentsList.length === 0 && (
                <div className="py-8 text-center text-xs text-slate-500">
                  لا توجد مدفوعات يدوية مسجلة في هذا اليوم.
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {/* Manual Payment Entry Modal */}
      {payingSubscriber && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4"
          onClick={() => setPayingSubscriber(null)}
        >
          <div
            className="bg-white rounded-2xl max-w-md w-full max-h-[90dvh] overflow-y-auto p-5 sm:p-6 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div>
                <h3 className="text-base font-extrabold text-slate-900">
                  تسجيل سداد يدوي
                </h3>
                <p className="text-xs text-slate-600 mt-0.5">
                  مشترك #{getSubscriberNumber(payingSubscriber)} ·{' '}
                  {payingSubscriber.subscriberName?.trim() ||
                    `مشترك #${getSubscriberNumber(payingSubscriber)}`}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPayingSubscriber(null)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSubmitManualPayment} className="space-y-3.5">
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 flex items-center justify-between text-xs">
                <span className="text-slate-600 font-bold">المتأخرات الحالية:</span>
                <span className="font-mono-nums font-extrabold text-rose-700 text-sm">
                  {formatYer(
                    subscriberBalanceMap.get(payingSubscriber.id)?.debtYer ??
                      payingSubscriber.previousDebtYer,
                  )}
                </span>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  المبلغ المدفوع (ر.ي) — يقبل السداد الجزئي في أي وقت
                </label>
                <input
                  type="number"
                  min={1}
                  step="any"
                  required
                  value={payAmount}
                  onChange={(e) => setPayAmount(e.target.value)}
                  className="w-full min-h-[44px] px-3 py-2 text-base font-extrabold font-mono-nums border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-600"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  طريقة السداد (6 وسائل معتمدة)
                </label>
                <select
                  value={payMethod}
                  onChange={(e) => setPayMethod(e.target.value as PaymentMethod)}
                  className="w-full min-h-[44px] px-3 py-2 text-base sm:text-sm font-bold border border-slate-300 rounded-xl bg-white"
                >
                  {ALL_PAYMENT_METHODS.map((m) => (
                    <option key={m} value={m}>
                      {PAYMENT_METHOD_LABELS[m]}
                    </option>
                  ))}
                </select>
              </div>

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
                    className="w-full min-h-[44px] px-3 py-2 text-base sm:text-sm font-bold font-mono-nums border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-600"
                  />
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  ملاحظة اختيارية
                </label>
                <input
                  type="text"
                  value={payNotes}
                  onChange={(e) => setPayNotes(e.target.value)}
                  placeholder="مثال: سداد جزئي / تحصيل مكتب"
                  className="w-full min-h-[44px] px-3 py-2 text-base sm:text-sm font-medium border border-slate-300 rounded-xl"
                />
              </div>

              <div className="flex items-center gap-2 pt-2">
                <button
                  type="submit"
                  disabled={submittingPayment}
                  className="flex-1 min-h-[44px] py-2.5 px-4 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white text-sm font-extrabold rounded-xl cursor-pointer"
                >
                  {submittingPayment ? 'جاري الحفظ...' : 'تأكيد وحفظ السداد'}
                </button>
                <button
                  type="button"
                  onClick={() => setPayingSubscriber(null)}
                  className="min-h-[44px] px-4 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-800 text-sm font-bold rounded-xl cursor-pointer"
                >
                  إلغاء
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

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
                className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-bold font-mono-nums border border-slate-300 rounded-xl"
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
              إنشاء قيد عكسي للسند ({formatYer(reversingPayment.amountPaidYer)})
            </h3>
            <p className="text-xs text-slate-600">
              للمشترك #{reversingPayment.subscriberNumber} ({reversingPayment.subscriberName}).
              يتم عكس المبلغ بقيد محاسبي معاكس دون حذف السند الأصلي.
            </p>
            <form onSubmit={handleConfirmReversal} className="space-y-3">
              <input
                type="text"
                required
                value={reversalReason}
                onChange={(e) => setReversalReason(e.target.value)}
                placeholder="سبب القيد العكسي (مثال: إدخال مبلغ خاطئ)"
                className="w-full min-h-[44px] px-3.5 py-2.5 text-base sm:text-sm font-bold border border-slate-300 rounded-xl"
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
