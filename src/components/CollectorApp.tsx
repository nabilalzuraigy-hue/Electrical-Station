import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileText,
  MessageSquare,
  Receipt,
  RotateCcw,
  ScanLine,
  Search,
  Send,
  Share2,
  ShieldAlert,
  User,
  Wallet,
  X,
} from 'lucide-react';
import {
  computeSubscriber3MonthAvgKwh,
  dispatchReadingToCloudBackground,
  dispatchReceiptToCloudBackground,
  exportCollectorReadingsExcel,
  getSubscriberPreviousBaseline,
  sanitizeFirestoreId,
  saveStationLocalState,
  sendInstantManagerAlert,
  type StationLocalState,
} from '../lib/offlineDb';
import {
  enqueueSilentMeterMatch,
  processPendingMatchQueue,
} from '../lib/silentMatchQueue';
import {
  loadLocalMeterPhotos,
  markLocalMeterPhotosSent,
  saveLocalMeterPhoto,
  updateLocalMeterPhotoReading,
  type LocalMeterPhotoEntry,
} from '../lib/localMeterPhotos';
import {
  buildArabicInvoiceMessage,
  compressImageUnder150Kb,
  formatCompactYer,
  formatKwh,
  formatYer,
  getSmsInvoiceUrl,
  normalizeSmsPhone,
} from '../lib/formatters';
import {
  fetchStationAccountingInitial,
  mergeLedgerLists,
  mergePaymentLists,
  saveStationAccountingLocal,
  subscribeAccountingRealtime,
} from '../lib/accountant';
import {
  computeSubscriberArrearsBreakdown,
  filterConcreteAssignedZones,
  receiptBelongsToCollector,
  reconcileSubscribersWithFullLedger,
  subscriberBelongsToCollector,
} from '../lib/reconcileStation';
import {
  claimCanonicalReceiptSequence,
  compareChronologicalAsc,
  getRecordReceiptSeq,
  reserveLocalReceiptSequence,
} from '../lib/receiptSequence';
import {
  pushBackGuardSentinel,
  registerAppBackHandler,
} from '../lib/backNavigation';
import {
  applyCollectorPermissionMode,
  resolveCollectorPermissionMode,
  type AccessCodeRecord,
  type CollectorPermissions,
  type CollectorProfile,
  type LedgerEntry,
  type LowerReadingReason,
  type ManagerAlert,
  type MeterReading,
  type PaymentReceipt,
  type StationPaymentRecord,
  type Subscriber,
} from '../types/station';

interface CollectorAppProps {
  state: StationLocalState;
  staffToken: string;
  onUpdateState: (next: StationLocalState) => void;
  onTriggerSilentSync?: () => void;
  activeCollector?: CollectorProfile;
  collectorAccess?: AccessCodeRecord;
  isManagerPreview?: boolean;
}

const LOWER_REASON_LABELS: Record<LowerReadingReason, string> = {
  meter_replaced: 'تم تغيير العداد بعداد جديد',
  meter_reset: 'تم تصفير العداد',
  previous_error: 'خطأ في القراءة السابقة',
};

const NO_PHOTO_REASON_PRESETS = [
  'لا يوجد عداد',
  'عداد تالف',
  'المشترك غائب',
  'العداد مغلق',
];

function normalizeAsciiDigits(raw: string): string {
  return String(raw ?? '')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/٫/g, '.')
    .trim();
}

interface CollectorDraftPhoto {
  id: string;
  dataUrl: string;
  sizeKb: number;
  capturedAt: string;
}

function getDraftPhotoStorageKey(stationId: string, subscriberId: string): string {
  return `collector_draft_photo_${stationId}_${subscriberId}`;
}

function saveCollectorDraftPhoto(
  stationId: string,
  subscriberId: string,
  draft: CollectorDraftPhoto,
): void {
  if (typeof window === 'undefined' || !stationId || !subscriberId) return;
  try {
    window.localStorage.setItem(
      getDraftPhotoStorageKey(stationId, subscriberId),
      JSON.stringify(draft),
    );
  } catch {
    // Ignore storage quota errors; IndexedDB still preserves the photo
  }
}

function loadCollectorDraftPhoto(
  stationId: string,
  subscriberId: string,
): CollectorDraftPhoto | null {
  if (typeof window === 'undefined' || !stationId || !subscriberId) return null;
  try {
    const raw = window.localStorage.getItem(
      getDraftPhotoStorageKey(stationId, subscriberId),
    );
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CollectorDraftPhoto>;
    if (typeof parsed?.dataUrl === 'string' && parsed.dataUrl.startsWith('data:')) {
      return {
        id: typeof parsed.id === 'string' ? parsed.id : `ph_${Date.now()}`,
        dataUrl: parsed.dataUrl,
        sizeKb: typeof parsed.sizeKb === 'number' ? parsed.sizeKb : 0,
        capturedAt:
          typeof parsed.capturedAt === 'string'
            ? parsed.capturedAt
            : new Date().toISOString(),
      };
    }
  } catch {
    // Ignore malformed draft
  }
  return null;
}

function clearCollectorDraftPhoto(stationId: string, subscriberId: string): void {
  if (typeof window === 'undefined' || !stationId || !subscriberId) return;
  try {
    window.localStorage.removeItem(getDraftPhotoStorageKey(stationId, subscriberId));
  } catch {
    // Ignore storage errors
  }
}

function readFileAsDataUrlFallback(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result.startsWith('data:')) {
        resolve(reader.result);
      } else {
        reject(new Error('تعذرت قراءة ملف الصورة.'));
      }
    };
    reader.onerror = () => reject(new Error('تعذرت قراءة ملف الصورة.'));
    reader.readAsDataURL(file);
  });
}

export const CollectorApp: React.FC<CollectorAppProps> = ({
  state,
  staffToken,
  onUpdateState,
  onTriggerSilentSync,
  activeCollector,
  collectorAccess,
  isManagerPreview = false,
}) => {
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const newMeterCameraInputRef = useRef<HTMLInputElement>(null);

  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedZone, setSelectedZone] = useState('all');
  const [selectedSubscriberId, setSelectedSubscriberId] = useState<string>('');

  // Manual Reading Input State
  const [finalReadingInput, setFinalReadingInput] = useState('');

  // Proof photo (IndexedDB local memory) & Billing
  const [proofPhotoUrl, setProofPhotoUrl] = useState<string>('');
  const [proofSizeKb, setProofSizeKb] = useState<number>(0);
  const [currentPhotoEntryId, setCurrentPhotoEntryId] = useState<string | null>(
    null,
  );
  const [localPhotos, setLocalPhotos] = useState<LocalMeterPhotoEntry[]>([]);
  const [photoStatus, setPhotoStatus] = useState<string | null>(null);
  const [manualNoPhotoMode, setManualNoPhotoMode] = useState(false);
  const [noPhotoReasonInput, setNoPhotoReasonInput] = useState('');
  const [ocrHint, setOcrHint] = useState<string | null>(null);
  const [cashPaidInput, setCashPaidInput] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [selectedSmsType, setSelectedSmsType] = useState<'reading' | 'payment' | 'reminder'>('reading');
  const [smsDraftText, setSmsDraftText] = useState('');
  const [copiedInvoice, setCopiedInvoice] = useState(false);
  const [lastSavedSmsPrompt, setLastSavedSmsPrompt] = useState<{
    subscriberName: string;
    phone: string;
    message: string;
    kindLabel: string;
  } | null>(null);
  const [copiedSavedSms, setCopiedSavedSms] = useState(false);
  const [activeDetailTab, setActiveDetailTab] = useState<'reading' | 'invoice' | 'payment' | 'messages'>('reading');
  const [photoOptionsOpen, setPhotoOptionsOpen] = useState(false);
  const [receiptsAccordionOpen, setReceiptsAccordionOpen] = useState(false);
  const [visibleSubscribersLimit, setVisibleSubscribersLimit] = useState(60);
  const [approvedReadingSession, setApprovedReadingSession] = useState<{
    subscriberId: string;
    readingId: string;
    previousReading: number;
    currentReading: number;
    debtBeforeReadingYer: number;
    currentBillYer: number;
    consumptionKwh: number;
    kwhPriceYer: number;
    isClosedHouseZero: boolean;
  } | null>(null);

  const [collectorPayments, setCollectorPayments] = useState<StationPaymentRecord[]>([]);
  const [collectorLedger, setCollectorLedger] = useState<LedgerEntry[]>([]);

  const onUpdateStateRef = useRef(onUpdateState);
  onUpdateStateRef.current = onUpdateState;
  const rawStateRef = useRef(state);
  rawStateRef.current = state;
  const stateRef = useRef(state);
  stateRef.current = state;
  const onTriggerSilentSyncRef = useRef(onTriggerSilentSync);
  onTriggerSilentSyncRef.current = onTriggerSilentSync;

  const submittingActionRef = useRef(false);
  const recentSubmitGuardRef = useRef<{ sig: string; atMs: number } | null>(null);
  const [isSubmittingAction, setIsSubmittingAction] = useState(false);

  // Lower-than-previous modal state
  const [lowerModalOpen, setLowerModalOpen] = useState(false);
  const [lowerModalSubmitMode, setLowerModalSubmitMode] = useState<
    'approve_only' | 'save_and_close'
  >('save_and_close');
  const [lowerReason, setLowerReason] =
    useState<LowerReadingReason>('meter_replaced');
  const [newMeterNumberInput, setNewMeterNumberInput] = useState('');
  const [openingReadingInput, setOpeningReadingInput] = useState('');
  const [newMeterPhotoUrl, setNewMeterPhotoUrl] = useState('');
  const [newMeterPhotoKb, setNewMeterPhotoKb] = useState(0);
  const [lowerModalError, setLowerModalError] = useState<string | null>(null);

  const closeWorkspaceRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (selectedSubscriberId) {
      pushBackGuardSentinel(true);
    }
  }, [selectedSubscriberId]);

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Load saved local meter photos from IndexedDB on station mount
  useEffect(() => {
    let active = true;
    void loadLocalMeterPhotos(state.station.stationId).then((entries) => {
      if (active) setLocalPhotos(entries);
    });
    return () => {
      active = false;
    };
  }, [state.station.stationId]);

  // Silently retry queued pending_match verifications when online (e.g., next day after 429 quota)
  useEffect(() => {
    if (!isOnline || isManagerPreview || !state.station.stationId) return;
    void processPendingMatchQueue({
      stationId: state.station.stationId,
      staffToken,
    });
  }, [isOnline, isManagerPreview, state.station.stationId, staffToken]);

  useEffect(() => {
    let active = true;
    void fetchStationAccountingInitial(state.station.stationId, staffToken).then((res) => {
      if (!active) return;
      setCollectorPayments(res.payments);
      setCollectorLedger(res.ledger);
    });
    const unsubAcc = subscribeAccountingRealtime({
      stationId: state.station.stationId,
      onPayments: (next) => {
        if (active) setCollectorPayments(next);
      },
      onLedger: (next) => {
        if (active) setCollectorLedger(next);
      },
    });
    return () => {
      active = false;
      unsubAcc();
    };
  }, [state.station.stationId, staffToken, isOnline]);


  const resolvedCollectorName =
    activeCollector?.name ||
    collectorAccess?.name ||
    (isManagerPreview ? 'مدير المحطة' : 'المحصّل الميداني');
  const resolvedCollectorCode =
    collectorAccess?.code || activeCollector?.code || activeCollector?.id || '';

  const resolvedCollectorMode = isManagerPreview
    ? 'full'
    : resolveCollectorPermissionMode(
        activeCollector
          ? activeCollector.active
          : collectorAccess?.active !== false,
        activeCollector?.permissions ?? collectorAccess?.permissions,
        activeCollector?.permissionMode ?? collectorAccess?.permissionMode,
      );

  const permissions: CollectorPermissions = isManagerPreview
    ? {
        canRecordReadings: true,
        canCollectCash: true,
        canSendInvoices: true,
        canViewDebts: true,
      }
    : applyCollectorPermissionMode(resolvedCollectorMode).permissions;

  const collectorActive = isManagerPreview
    ? true
    : resolvedCollectorMode !== 'suspended';
  const assignedZones = isManagerPreview
    ? []
    : (activeCollector?.assignedZones ?? collectorAccess?.assignedZones ?? []);

  const mergedCollectorPayments = useMemo(
    () =>
      mergePaymentLists(collectorPayments, state.payments ?? []).filter(
        (p) => !p.isTest,
      ),
    [collectorPayments, state.payments],
  );

  const mergedCollectorLedger = useMemo(
    () =>
      mergeLedgerLists(collectorLedger, state.ledger ?? []).filter(
        (l) => !l.isTest,
      ),
    [collectorLedger, state.ledger],
  );

  const collectorClearCutoff = useMemo(() => {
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

  const effectiveSubscribers = useMemo(() => {
    const activeSubs = collectorClearCutoff
      ? state.subscribers.filter(
          (s) => Boolean(s.updatedAt) && String(s.updatedAt) > collectorClearCutoff,
        )
      : state.subscribers;
    if (mergedCollectorPayments.length === 0 && mergedCollectorLedger.length === 0) {
      return activeSubs;
    }
    return reconcileSubscribersWithFullLedger({
      subscribers: activeSubs,
      readings: state.readings,
      receipts: state.receipts,
      payments: mergedCollectorPayments,
      ledgerEntries: mergedCollectorLedger,
    });
  }, [
    state.subscribers,
    state.readings,
    state.receipts,
    mergedCollectorPayments,
    mergedCollectorLedger,
    collectorClearCutoff,
  ]);

  stateRef.current = {
    ...state,
    subscribers: effectiveSubscribers,
    payments: mergedCollectorPayments,
    ledger: mergedCollectorLedger,
  };

  const lastCollectorSyncSigRef = useRef<string>('');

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
      setCollectorPayments((prev) =>
        prev.filter((p) => Boolean(p.paidAt) && String(p.paidAt) > cutoff),
      );
      setCollectorLedger((prev) =>
        prev.filter((l) => {
          const ts = String(l.date || l.createdAt || '');
          return Boolean(ts) && ts > cutoff;
        }),
      );
      lastCollectorSyncSigRef.current = '';
      setLastSavedSmsPrompt(null);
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

  useEffect(() => {
    if (mergedCollectorPayments.length === 0 && mergedCollectorLedger.length === 0) return;
    const rawCurrent = rawStateRef.current;
    const origById = new Map(rawCurrent.subscribers.map((s) => [s.id, s]));
    const changedParts: string[] = [];
    for (let i = 0; i < effectiveSubscribers.length; i++) {
      const rec = effectiveSubscribers[i];
      const orig = origById.get(rec.id);
      if (!orig) continue;
      if (
        Math.abs((Number(rec.previousDebtYer) || 0) - (Number(orig.previousDebtYer) || 0)) > 0.5 ||
        Math.abs((Number(rec.creditBalanceYer) || 0) - (Number(orig.creditBalanceYer) || 0)) > 0.5
      ) {
        changedParts.push(`${rec.id}:${rec.previousDebtYer}:${rec.creditBalanceYer ?? 0}`);
      }
    }
    const payLenDiff =
      mergedCollectorPayments.length !== (rawCurrent.payments ?? []).length ||
      mergedCollectorLedger.length !== (rawCurrent.ledger ?? []).length;
    if (changedParts.length > 0 || payLenDiff) {
      const sig = `${rawCurrent.station.stationId}:${changedParts.join('|')}:${mergedCollectorPayments.length}:${mergedCollectorLedger.length}`;
      if (lastCollectorSyncSigRef.current === sig) return;
      lastCollectorSyncSigRef.current = sig;
      const next = {
        ...rawCurrent,
        subscribers: effectiveSubscribers,
        payments: mergedCollectorPayments,
        ledger: mergedCollectorLedger,
      };
      onUpdateStateRef.current(next);
    }
  }, [
    effectiveSubscribers,
    mergedCollectorPayments,
    mergedCollectorLedger,
    state.station.stationId,
  ]);

  const collectorOwnershipContext = useMemo(
    () => ({
      code: resolvedCollectorCode,
      id: activeCollector?.id,
      name: resolvedCollectorName,
      assignedZones,
    }),
    [resolvedCollectorCode, activeCollector?.id, resolvedCollectorName, assignedZones],
  );

  const myConcreteZones = useMemo(
    () => filterConcreteAssignedZones(assignedZones),
    [assignedZones],
  );

  const mySubscribers = useMemo(() => {
    if (isManagerPreview) return effectiveSubscribers;
    return effectiveSubscribers.filter((sub) =>
      subscriberBelongsToCollector(sub, collectorOwnershipContext),
    );
  }, [isManagerPreview, effectiveSubscribers, collectorOwnershipContext]);

  const mySubscriberIds = useMemo(
    () => new Set(mySubscribers.map((s) => s.id)),
    [mySubscribers],
  );

  const zones = useMemo(() => {
    const s = new Set<string>();
    mySubscribers.forEach((sub) => {
      if (sub.zoneStreet) s.add(sub.zoneStreet);
    });
    return Array.from(s);
  }, [mySubscribers]);

  const routeSubscribers = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return mySubscribers.filter((sub) => {
      if (selectedZone !== 'all' && sub.zoneStreet !== selectedZone)
        return false;
      if (!q) return true;
      const subNum = (sub.subscriberNumber || sub.id.replace(/^sub_/, '')).toLowerCase();
      return (
        subNum.includes(q) ||
        sub.meterNumber.toLowerCase().includes(q) ||
        sub.meterNumber.slice(-4).toLowerCase().includes(q) ||
        sub.subscriberName.toLowerCase().includes(q) ||
        sub.phone.includes(q)
      );
    });
  }, [mySubscribers, searchTerm, selectedZone]);

  const selectedSubscriber: Subscriber | undefined = useMemo(
    () => routeSubscribers.find((s) => s.id === selectedSubscriberId),
    [routeSubscribers, selectedSubscriberId],
  );

  const latestReadingBySub = useMemo(() => {
    const map = new Map<string, MeterReading>();
    const sorted = [...state.readings]
      .filter(
        (r) =>
          r.approvalStatus !== 'rejected' &&
          r.approvalStatus !== 'pending_manager' &&
          (isManagerPreview || mySubscriberIds.has(r.subscriberId)),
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
  }, [state.readings, isManagerPreview, mySubscriberIds]);

  const myCollectorReceipts = useMemo(() => {
    const seen = new Set<string>();
    const list: PaymentReceipt[] = [];
    const sorted = [...state.receipts].sort((a, b) =>
      compareChronologicalAsc(
        a.paidAt,
        b.paidAt,
        getRecordReceiptSeq(a),
        getRecordReceiptSeq(b),
        a.id,
        b.id,
      ),
    );
    for (const rc of sorted) {
      if (!rc?.id || seen.has(rc.id)) continue;
      if (!isManagerPreview) {
        if (
          !receiptBelongsToCollector(rc, collectorOwnershipContext) ||
          !mySubscriberIds.has(rc.subscriberId)
        ) {
          continue;
        }
      }
      seen.add(rc.id);
      list.push(rc);
    }
    return list;
  }, [state.receipts, isManagerPreview, collectorOwnershipContext, mySubscriberIds]);

  const reversedPaymentIds = useMemo(() => {
    const set = new Set<string>();
    for (const p of mergedCollectorPayments) {
      if (p.isReversal && p.reversedPaymentId) {
        set.add(p.reversedPaymentId);
      }
    }
    return set;
  }, [mergedCollectorPayments]);

  const myCollectorKpis = useMemo(() => {
    let totalBillsYer = 0;
    let totalOldArrearsYer = 0;
    let totalCurrentCycleArrearsYer = 0;

    for (const sub of mySubscribers) {
      const latestRd =
        latestReadingBySub.get(sub.id) ??
        (sub.meterNumber ? latestReadingBySub.get(`meter:${sub.meterNumber}`) : undefined);
      const breakdown = computeSubscriberArrearsBreakdown({
        subscriber: sub,
        latestApprovedReading: latestRd,
        receipts: state.receipts,
        payments: mergedCollectorPayments,
      });
      totalBillsYer += breakdown.immutableCurrentInvoiceYer;
      totalOldArrearsYer += breakdown.remainingOldArrearsYer;
      totalCurrentCycleArrearsYer += breakdown.remainingCurrentCycleArrearsYer;
    }

    const activeReceipts = myCollectorReceipts.filter(
      (rc) => !reversedPaymentIds.has(rc.id),
    );
    const totalReceiptsYer = activeReceipts.reduce(
      (sum, rc) => sum + Math.max(0, Math.round(Number(rc.amountPaidYer) || 0)),
      0,
    );

    return {
      subscribersCount: mySubscribers.length,
      totalBillsYer,
      totalOldArrearsYer,
      totalCurrentCycleArrearsYer,
      totalArrearsYer: totalOldArrearsYer + totalCurrentCycleArrearsYer,
      receiptsCount: activeReceipts.length,
      totalReceiptsYer,
    };
  }, [
    mySubscribers,
    latestReadingBySub,
    state.receipts,
    mergedCollectorPayments,
    myCollectorReceipts,
    reversedPaymentIds,
  ]);

  const paidSinceLatestReadingBySub = useMemo(() => {
    const map = new Map<string, number>();
    for (const sub of mySubscribers) {
      const latestRd =
        latestReadingBySub.get(sub.id) ??
        (sub.meterNumber ? latestReadingBySub.get(`meter:${sub.meterNumber}`) : undefined);
      if (!latestRd) continue;
      const rdTs = String(latestRd.recordedAt ?? '');
      const subNum = String(
        sub.subscriberNumber || sub.id.replace(/^sub_/, ''),
      ).trim();
      const seenIds = new Set<string>();
      let paid = 0;

      for (const rc of state.receipts) {
        if (reversedPaymentIds.has(rc.id)) continue;
        const matches =
          rc.subscriberId === sub.id ||
          (Boolean(sub.meterNumber) && rc.meterNumber === sub.meterNumber);
        if (!matches || seenIds.has(rc.id)) continue;
        if (rc.readingId === latestRd.id || String(rc.paidAt ?? '') >= rdTs) {
          seenIds.add(rc.id);
          paid += Math.max(0, Number(rc.amountPaidYer) || 0);
        }
      }

      for (const p of mergedCollectorPayments) {
        if (p.isReversal || p.isTest || seenIds.has(p.id) || reversedPaymentIds.has(p.id)) {
          continue;
        }
        const matches =
          p.subscriberId === sub.id ||
          (Boolean(subNum) && p.subscriberNumber === subNum);
        if (!matches) continue;
        if (String(p.paidAt ?? '') >= rdTs) {
          seenIds.add(p.id);
          paid += Math.max(0, Number(p.amountPaidYer) || 0);
        }
      }

      map.set(sub.id, Math.round(paid));
    }
    return map;
  }, [
    mySubscribers,
    latestReadingBySub,
    state.receipts,
    mergedCollectorPayments,
    reversedPaymentIds,
  ]);

  const pendingCount = useMemo(() => {
    const r = state.readings.filter(
      (x) =>
        (isManagerPreview || mySubscriberIds.has(x.subscriberId)) &&
        (x.syncStatus === 'pending' || x.firestoreSynced === false),
    ).length;
    const rc = myCollectorReceipts.filter(
      (x) => x.syncStatus === 'pending' || x.firestoreSynced === false,
    ).length;
    const s = mySubscribers.filter((x) => x.syncStatus === 'pending').length;
    const al = (state.alerts ?? []).filter(
      (x) =>
        (isManagerPreview || mySubscriberIds.has(x.subscriberId)) &&
        (x.syncStatus === 'pending' || x.firestoreSynced === false),
    ).length;
    return r + rc + s + al;
  }, [state.readings, state.alerts, myCollectorReceipts, mySubscribers, mySubscriberIds, isManagerPreview]);

  const currentLocalPhotoEntry = useMemo(() => {
    if (currentPhotoEntryId) {
      return localPhotos.find((p) => p.id === currentPhotoEntryId) ?? null;
    }
    return null;
  }, [currentPhotoEntryId, localPhotos]);

  const subscriberSavedPhotos = useMemo(() => {
    if (!selectedSubscriber) return [];
    return localPhotos.filter(
      (p) =>
        p.subscriberId === selectedSubscriber.id ||
        p.meterNumber === selectedSubscriber.meterNumber,
    );
  }, [localPhotos, selectedSubscriber]);

  const latestSubscriberLocalPhoto = subscriberSavedPhotos[0] ?? null;

  const latestSubscriberLocalPhotoReading = useMemo(() => {
    if (!selectedSubscriber) return null;
    return (
      state.readings
        .filter(
          (r) =>
            (r.subscriberId === selectedSubscriber.id ||
              r.meterNumber === selectedSubscriber.meterNumber) &&
            Boolean(r.photoUrl),
        )
        .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))[0] ?? null
    );
  }, [selectedSubscriber, state.readings]);

  const resetReadingWorkspace = () => {
    setFinalReadingInput('');
    setCashPaidInput('');
    setProofPhotoUrl('');
    setProofSizeKb(0);
    setCurrentPhotoEntryId(null);
    setPhotoStatus(null);
    setManualNoPhotoMode(false);
    setNoPhotoReasonInput('');
    setOcrHint(null);
    setValidationError(null);
    setSelectedSmsType('reading');
    setActiveDetailTab('reading');
    setPhotoOptionsOpen(false);
    setReceiptsAccordionOpen(false);
    setApprovedReadingSession(null);
    setLowerModalOpen(false);
    setNewMeterNumberInput('');
    setOpeningReadingInput('');
    setNewMeterPhotoUrl('');
    setNewMeterPhotoKb(0);
    setLowerModalError(null);
  };

  // Auto-bind captured draft photo or unlinked local phone photo to the open subscriber's reading
  useEffect(() => {
    if (!selectedSubscriber || proofPhotoUrl || manualNoPhotoMode) return;
    if (approvedReadingSession?.subscriberId === selectedSubscriber.id) return;

    const draft = loadCollectorDraftPhoto(
      state.station.stationId,
      selectedSubscriber.id,
    );
    if (draft) {
      setProofPhotoUrl(draft.dataUrl);
      setProofSizeKb(draft.sizeKb);
      setCurrentPhotoEntryId(draft.id);
      setValidationError(null);
      return;
    }

    if (
      latestSubscriberLocalPhoto &&
      latestSubscriberLocalPhoto.readingValue === undefined &&
      latestSubscriberLocalPhoto.dataUrl
    ) {
      setProofPhotoUrl(latestSubscriberLocalPhoto.dataUrl);
      setProofSizeKb(latestSubscriberLocalPhoto.sizeKb);
      setCurrentPhotoEntryId(latestSubscriberLocalPhoto.id);
      setValidationError(null);
    }
  }, [
    selectedSubscriber,
    proofPhotoUrl,
    manualNoPhotoMode,
    approvedReadingSession,
    state.station.stationId,
    latestSubscriberLocalPhoto,
  ]);

  if (!collectorActive) {
    return (
      <div className="bg-white border border-rose-200 rounded-xl p-8 text-center space-y-3">
        <ShieldAlert className="w-10 h-10 text-rose-700 mx-auto" />
        <h2 className="text-lg font-bold text-slate-900">
          تم إيقاف صلاحية حساب المحصّل مؤقتاً
        </h2>
        <p className="text-sm text-slate-600 max-w-md mx-auto">
          قام مدير المحطة ({state.station.stationName}) بتعطيل حسابك. تواصل مع
          مدير المحطة لإعادة التفعيل.
        </p>
      </div>
    );
  }

  const selectSubscriber = (sub: Subscriber) => {
    setSelectedSubscriberId(sub.id);
    setLastSavedSmsPrompt(null);
    resetReadingWorkspace();
  };

  const closeSubscriberWorkspace = () => {
    setSelectedSubscriberId('');
    resetReadingWorkspace();
  };
  closeWorkspaceRef.current = closeSubscriberWorkspace;

  const collectorBackHandlerRef = useRef<() => boolean>(() => false);
  collectorBackHandlerRef.current = () => {
    if (lowerModalOpen) {
      setLowerModalOpen(false);
      return true;
    }
    if (photoOptionsOpen) {
      setPhotoOptionsOpen(false);
      return true;
    }
    if (selectedSubscriber) {
      if (activeDetailTab !== 'reading') {
        setActiveDetailTab('reading');
        return true;
      }
      closeWorkspaceRef.current();
      return true;
    }
    if (receiptsAccordionOpen) {
      setReceiptsAccordionOpen(false);
      return true;
    }
    if (searchTerm.trim() !== '' || selectedZone !== 'all') {
      setSearchTerm('');
      setSelectedZone('all');
      return true;
    }
    return false;
  };

  useEffect(() => {
    registerAppBackHandler(() => collectorBackHandlerRef.current());
    return () => registerAppBackHandler(null);
  }, []);

  const handleRecapture = () => {
    if (selectedSubscriber) {
      clearCollectorDraftPhoto(state.station.stationId, selectedSubscriber.id);
    }
    setFinalReadingInput('');
    setProofPhotoUrl('');
    setProofSizeKb(0);
    setCurrentPhotoEntryId(null);
    setPhotoStatus(null);
    setManualNoPhotoMode(false);
    setNoPhotoReasonInput('');
    setOcrHint(null);
    setValidationError(null);
    setApprovedReadingSession(null);
    cameraInputRef.current?.click();
  };

  const avg3MonthsKwh = selectedSubscriber
    ? computeSubscriber3MonthAvgKwh(selectedSubscriber, state.readings)
    : 0;

  const handlePhotoUpload = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    if (!file || !selectedSubscriber) return;

    setValidationError(null);
    setOcrHint(null);
    setManualNoPhotoMode(false);
    setNoPhotoReasonInput('');
    setApprovedReadingSession(null);
    setPhotoStatus(null);

    try {
      let dataUrl = '';
      let sizeKb = 0;
      try {
        const compressed = await compressImageUnder150Kb(file);
        dataUrl = compressed.dataUrl;
        sizeKb = compressed.sizeKb;
      } catch {
        dataUrl = await readFileAsDataUrlFallback(file);
        sizeKb = Math.max(1, Math.round((dataUrl.length * 3) / 4 / 1024));
      }

      const photoId = `ph_${Date.now()}_${selectedSubscriber.meterNumber.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      const capturedAt = new Date().toISOString();

      // Immediately bind photo to the current active reading & clear any prior red error
      setProofPhotoUrl(dataUrl);
      setProofSizeKb(sizeKb);
      setCurrentPhotoEntryId(photoId);
      setValidationError(null);
      saveCollectorDraftPhoto(state.station.stationId, selectedSubscriber.id, {
        id: photoId,
        dataUrl,
        sizeKb,
        capturedAt,
      });

      try {
        const updatedPhotos = await saveLocalMeterPhoto({
          id: photoId,
          stationId: state.station.stationId,
          subscriberId: selectedSubscriber.id,
          subscriberName: selectedSubscriber.subscriberName,
          meterNumber: selectedSubscriber.meterNumber,
          collectorName: resolvedCollectorName,
          capturedAt,
          dataUrl,
          sizeKb,
          sentToManager: false,
        });
        setLocalPhotos(updatedPhotos);
      } catch {
        // Keep bound proofPhotoUrl even if IndexedDB storage fails
      }
    } catch {
      setPhotoStatus(null);
    } finally {
      event.target.value = '';
    }
  };

  const shareMeterPhotoToManager = async (
    photoDataUrl: string,
    readingValue?: number,
    photoEntryId?: string | null,
    meterNumOverride?: string,
    subNameOverride?: string,
  ) => {
    const targetMeter = meterNumOverride || selectedSubscriber?.meterNumber || 'photo';
    const targetName = subNameOverride || selectedSubscriber?.subscriberName || 'مشترك';
    if (!photoDataUrl) return;
    const safeMeter = targetMeter.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `meter_${safeMeter || 'photo'}.jpg`;
    const caption = [
      `صورة عداد المشترك: ${targetName}`,
      `رقم العداد: ${targetMeter}`,
      readingValue !== undefined ? `القراءة: ${readingValue}` : null,
      `المحصّل: ${resolvedCollectorName}`,
    ]
      .filter(Boolean)
      .join(' — ');

    try {
      const response = await fetch(photoDataUrl);
      const blob = await response.blob();
      const file = new File([blob], filename, {
        type: blob.type || 'image/jpeg',
      });

      if (
        typeof navigator !== 'undefined' &&
        typeof navigator.share === 'function' &&
        (!navigator.canShare || navigator.canShare({ files: [file] }))
      ) {
        try {
          await navigator.share({
            files: [file],
            title: 'صورة عداد الكهرباء',
            text: caption,
          });
          if (photoEntryId) {
            const updated = await markLocalMeterPhotosSent(
              state.station.stationId,
              [photoEntryId],
            );
            setLocalPhotos(updated);
          }
          setPhotoStatus('تم إرسال هذه الصورة لمدير المحطة.');
          return;
        } catch (shareErr) {
          if (
            shareErr instanceof Error &&
            shareErr.name === 'AbortError'
          ) {
            return;
          }
        }
      }
    } catch {
      // Fallback cleanly to local file download + clipboard caption
    }

    const link = document.createElement('a');
    link.href = photoDataUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(caption);
      } catch {
        // Clipboard access optional
      }
    }

    if (photoEntryId) {
      const updated = await markLocalMeterPhotosSent(state.station.stationId, [
        photoEntryId,
      ]);
      setLocalPhotos(updated);
    }

    setPhotoStatus(
      'تم تجهيز الصورة ونسخ بيانات المشترك لإرسالها للمدير عبر واتساب أو تيليجرام.',
    );
  };

  const shareAllSavedPhotosToManager = async () => {
    const unsent = localPhotos.filter((p) => !p.sentToManager);
    const targets = unsent.length > 0 ? unsent : localPhotos;
    if (targets.length === 0) {
      setPhotoStatus('لا توجد صور محفوظة في الهاتف حالياً.');
      return;
    }

    const files: File[] = [];
    for (const item of targets) {
      try {
        const res = await fetch(item.dataUrl);
        const blob = await res.blob();
        const safeMeter = item.meterNumber.replace(/[^a-zA-Z0-9_-]/g, '_');
        files.push(
          new File([blob], `meter_${safeMeter}_${item.id.slice(-4)}.jpg`, {
            type: blob.type || 'image/jpeg',
          }),
        );
      } catch {
        // Skip unreadable entry
      }
    }

    const summaryLines = targets
      .map(
        (t) =>
          `• ${t.subscriberName} (عداد ${t.meterNumber})${t.readingValue !== undefined ? `: ${t.readingValue}` : ''}`,
      )
      .join('\n');
    const summaryText = `صور العدادات المحفوظة (${targets.length} صورة) — المحصّل: ${resolvedCollectorName}\n${summaryLines}`;

    if (
      files.length > 0 &&
      typeof navigator !== 'undefined' &&
      typeof navigator.share === 'function' &&
      (!navigator.canShare || navigator.canShare({ files }))
    ) {
      try {
        await navigator.share({
          files,
          title: `صور العدادات (${files.length})`,
          text: summaryText,
        });
        const updated = await markLocalMeterPhotosSent(
          state.station.stationId,
          targets.map((t) => t.id),
        );
        setLocalPhotos(updated);
        setPhotoStatus(`تم إرسال ${targets.length} صورة محفوظة للمدير دفعة واحدة.`);
        return;
      } catch (shareErr) {
        if (shareErr instanceof Error && shareErr.name === 'AbortError') {
          return;
        }
      }
    }

    // Fallback: download each saved photo & copy batch summary
    for (let i = 0; i < targets.length; i++) {
      const item = targets[i];
      const safeMeter = item.meterNumber.replace(/[^a-zA-Z0-9_-]/g, '_');
      const link = document.createElement('a');
      link.href = item.dataUrl;
      link.download = `meter_${safeMeter}_${i + 1}.jpg`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    }

    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(summaryText);
      } catch {
        // Clipboard optional
      }
    }

    const updated = await markLocalMeterPhotosSent(
      state.station.stationId,
      targets.map((t) => t.id),
    );
    setLocalPhotos(updated);
    setPhotoStatus(
      `تم تجهيز ${targets.length} صورة محفوظة ونسخ الكشف لإرسالها للمدير دفعة واحدة.`,
    );
  };

  const handleNewMeterPhotoUpload = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressImageUnder150Kb(file);
      setNewMeterPhotoUrl(compressed.dataUrl);
      setNewMeterPhotoKb(compressed.sizeKb);
      setLowerModalError(null);
    } catch {
      setLowerModalError('تعذر ضغط صورة العداد الجديد.');
    } finally {
      event.target.value = '';
    }
  };

  const activeApprovedSession =
    selectedSubscriber &&
    approvedReadingSession?.subscriberId === selectedSubscriber.id
      ? approvedReadingSession
      : null;

  const latestApprovedForSelected = useMemo(() => {
    if (!selectedSubscriber) return null;
    return (
      latestReadingBySub.get(selectedSubscriber.id) ??
      (selectedSubscriber.meterNumber
        ? latestReadingBySub.get(`meter:${selectedSubscriber.meterNumber}`)
        : undefined) ??
      null
    );
  }, [selectedSubscriber, latestReadingBySub]);

  const alreadyPaidOnLatestYer = selectedSubscriber
    ? paidSinceLatestReadingBySub.get(selectedSubscriber.id) ?? 0
    : 0;

  const prevReading = activeApprovedSession
    ? activeApprovedSession.previousReading
    : selectedSubscriber
      ? getSubscriberPreviousBaseline(selectedSubscriber, state.readings)
      : 0;
  const normalizedFinalInput = normalizeAsciiDigits(finalReadingInput);
  const parsedFinalInput = Number(normalizedFinalInput);

  const activeFinalReading: number | null =
    normalizedFinalInput !== '' &&
    Number.isFinite(parsedFinalInput) &&
    parsedFinalInput >= 0
      ? Math.round(parsedFinalInput * 100) / 100
      : null;

  const trimmedNoPhotoReason = noPhotoReasonInput.trim();
  const isManualNoPhotoApproved = Boolean(!proofPhotoUrl && manualNoPhotoMode && trimmedNoPhotoReason);
  const hasPhotoOrManualReason = Boolean(proofPhotoUrl) || isManualNoPhotoApproved;

  const isClosedHouseZero = activeApprovedSession
    ? activeApprovedSession.isClosedHouseZero
    : activeFinalReading !== null && activeFinalReading === prevReading;
  const isLowerThanPrev =
    !activeApprovedSession &&
    activeFinalReading !== null &&
    activeFinalReading < prevReading;

  const consumptionKwh = activeApprovedSession
    ? activeApprovedSession.consumptionKwh
    : activeFinalReading !== null && activeFinalReading >= prevReading
      ? Math.max(0, Math.round((activeFinalReading - prevReading) * 100) / 100)
      : 0;
  const isHighConsumptionWarning =
    !activeApprovedSession &&
    avg3MonthsKwh > 0 &&
    consumptionKwh > avg3MonthsKwh * 3;

  const effectiveKwhPrice = activeApprovedSession
    ? activeApprovedSession.kwhPriceYer
    : state.station.kwhPriceYer;
  const rawBillYer = Math.round(consumptionKwh * effectiveKwhPrice);
  const currentBillYer = activeApprovedSession
    ? activeApprovedSession.currentBillYer
    : consumptionKwh > 0
      ? Math.max(rawBillYer, state.station.minimumFeeYer)
      : 0;
  const previousDebtYer = activeApprovedSession
    ? activeApprovedSession.debtBeforeReadingYer
    : selectedSubscriber?.previousDebtYer ?? 0;
  const previousCreditYer = !activeApprovedSession
    ? Math.max(0, Number(selectedSubscriber?.creditBalanceYer) || 0)
    : 0;
  const totalNetBeforeCashYer = currentBillYer + previousDebtYer - previousCreditYer;
  const totalBeforeCashYer = Math.max(0, totalNetBeforeCashYer);
  const cashPaidYer = permissions.canCollectCash
    ? Math.max(0, Number(cashPaidInput) || 0)
    : 0;
  const netTotalDueYer = Math.max(0, totalNetBeforeCashYer - cashPaidYer);

  const isViewingLatestSavedReading =
    !activeApprovedSession &&
    activeFinalReading === null &&
    Boolean(latestApprovedForSelected);

  const smsPrevReading = isViewingLatestSavedReading
    ? latestApprovedForSelected!.previousReading
    : prevReading;
  const smsCurrReading = isViewingLatestSavedReading
    ? latestApprovedForSelected!.currentReading
    : (activeApprovedSession?.currentReading ?? activeFinalReading ?? prevReading);
  const smsConsumptionKwh = isViewingLatestSavedReading
    ? latestApprovedForSelected!.consumptionKwh
    : consumptionKwh;
  const smsKwhPriceYer = isViewingLatestSavedReading
    ? latestApprovedForSelected!.kwhPriceYer
    : effectiveKwhPrice;
  const smsCurrentBillYer = isViewingLatestSavedReading
    ? latestApprovedForSelected!.currentBillYer
    : currentBillYer;
  const smsArrearsBeforeReadingYer = isViewingLatestSavedReading
    ? latestApprovedForSelected!.previousDebtYer
    : previousDebtYer;
  const smsReadingTotalDueYer = isViewingLatestSavedReading
    ? latestApprovedForSelected!.totalDueYer
    : totalBeforeCashYer;
  const smsTotalPaidYer = isViewingLatestSavedReading
    ? alreadyPaidOnLatestYer + cashPaidYer
    : cashPaidYer;
  const smsRemainingBalanceYer = netTotalDueYer;
  const smsMessageText = selectedSubscriber
    ? buildArabicInvoiceMessage({
        subscriberName: selectedSubscriber.subscriberName,
        meterNumber: selectedSubscriber.meterNumber,
        previousReading: smsPrevReading,
        currentReading: smsCurrReading,
        consumptionKwh: smsConsumptionKwh,
        currentBillYer: smsCurrentBillYer,
        previousDebtYer: smsArrearsBeforeReadingYer,
        totalDueYer:
          selectedSmsType === 'reminder'
            ? smsRemainingBalanceYer
            : smsReadingTotalDueYer,
        paidYer: selectedSmsType === 'payment' ? smsTotalPaidYer : undefined,
        remainingBalanceYer: smsRemainingBalanceYer,
        stationName: state.station.stationName,
        messageType: selectedSmsType,
      })
    : '';

  useEffect(() => {
    setSmsDraftText(smsMessageText);
  }, [smsMessageText, selectedSubscriberId, selectedSmsType]);

  const activeSmsText = smsDraftText.trim() || smsMessageText;

  const paymentTabSmsText = selectedSubscriber
    ? buildArabicInvoiceMessage({
        subscriberName: selectedSubscriber.subscriberName,
        meterNumber: selectedSubscriber.meterNumber,
        previousReading: smsPrevReading,
        currentReading: smsCurrReading,
        consumptionKwh: smsConsumptionKwh,
        currentBillYer: smsCurrentBillYer,
        previousDebtYer: smsArrearsBeforeReadingYer,
        totalDueYer: smsReadingTotalDueYer,
        paidYer: isViewingLatestSavedReading
          ? alreadyPaidOnLatestYer + cashPaidYer
          : cashPaidYer,
        remainingBalanceYer: smsRemainingBalanceYer,
        stationName: state.station.stationName,
        messageType: 'payment',
      })
    : '';

  const selectedSubscriberBreakdown = useMemo(() => {
    if (!selectedSubscriber) return null;
    return computeSubscriberArrearsBreakdown({
      subscriber: selectedSubscriber,
      latestApprovedReading: latestApprovedForSelected,
      receipts: state.receipts,
      payments: mergedCollectorPayments,
    });
  }, [selectedSubscriber, latestApprovedForSelected, state.receipts, mergedCollectorPayments]);

  const persistCashReceiptOnly = async (options?: {
    closeImmediately?: boolean;
    linkedReadingId?: string;
  }) => {
    if (
      isManagerPreview ||
      !selectedSubscriber ||
      !permissions.canCollectCash ||
      cashPaidYer <= 0
    ) {
      if (options?.closeImmediately) {
        closeSubscriberWorkspace();
      }
      return;
    }

    if (!subscriberBelongsToCollector(selectedSubscriber, collectorOwnershipContext)) {
      setValidationError('غير مسموح: هذا المشترك تابع لمحصّل آخر.');
      return;
    }

    const targetSub = selectedSubscriber;
    const targetSubId = targetSub.id;
    const paidAmount = Math.round(cashPaidYer);
    const guardSig = `cash:${targetSubId}:${paidAmount}`;
    const nowMs = Date.now();
    if (
      recentSubmitGuardRef.current &&
      recentSubmitGuardRef.current.sig === guardSig &&
      nowMs - recentSubmitGuardRef.current.atMs < 4000
    ) {
      if (options?.closeImmediately) {
        closeSubscriberWorkspace();
      }
      return;
    }

    const currentState = stateRef.current;
    const hasRecentSameReceipt = currentState.receipts.some(
      (rc) =>
        rc.subscriberId === targetSubId &&
        Math.abs(Math.round(Number(rc.amountPaidYer) || 0) - paidAmount) <= 0.5 &&
        Math.abs(nowMs - Date.parse(String(rc.paidAt ?? ''))) < 4000,
    );
    if (hasRecentSameReceipt) {
      if (options?.closeImmediately) {
        closeSubscriberWorkspace();
      }
      return;
    }

    recentSubmitGuardRef.current = { sig: guardSig, atMs: nowMs };

    const now = new Date(nowMs).toISOString();
    const collectorName = resolvedCollectorName;
    const collectorUid =
      (collectorAccess?.code || activeCollector?.code || resolvedCollectorCode || '')
        .trim()
        .toUpperCase() ||
      activeCollector?.id ||
      state.station.ownerUid;

    // Account for any credit balance before computing remaining debt & new credit
    const baseNet =
      Math.max(0, Number(targetSub.previousDebtYer) || 0) -
      Math.max(0, Number(targetSub.creditBalanceYer) || 0);
    const nextNet = baseNet - paidAmount;
    const nextBalance = Math.max(0, Math.round(nextNet));
    const nextCreditBalance = Math.max(0, Math.round(-nextNet));
    const receiptId = sanitizeFirestoreId(`rc_${nowMs}`);

    // Deduplicate against existing receipts
    if (currentState.receipts.some((rc) => rc.id === receiptId)) {
      if (options?.closeImmediately) {
        closeSubscriberWorkspace();
      }
      return;
    }

    const seqAlloc = isOnline
      ? await claimCanonicalReceiptSequence({
          stationId: currentState.station.stationId,
          staffToken,
          receipts: currentState.receipts,
          payments: currentState.payments ?? [],
          collectorCode: resolvedCollectorCode || undefined,
          updatedBy: collectorName,
        })
      : reserveLocalReceiptSequence({
          stationId: currentState.station.stationId,
          receipts: currentState.receipts,
          payments: currentState.payments ?? [],
        });

    const newReceipt: PaymentReceipt = {
      id: receiptId,
      receiptSeq: seqAlloc.receiptSeq,
      receiptNumber: seqAlloc.receiptNumber,
      ...(seqAlloc.receiptProvisional ? { receiptProvisional: true } : {}),
      subscriberId: targetSubId,
      meterNumber: targetSub.meterNumber,
      subscriberName: targetSub.subscriberName,
      readingId: options?.linkedReadingId || activeApprovedSession?.readingId || `cash_${nowMs}`,
      amountPaidYer: paidAmount,
      remainingBalanceYer: nextBalance,
      collectorUid,
      collectorName,
      paidAt: now,
      syncStatus: 'pending',
      serverSynced: false,
      firestoreSynced: false,
    };

    const latestAfterSeq = stateRef.current;
    const updatedSubscribers = latestAfterSeq.subscribers.map((s) =>
      s.id === targetSubId
        ? {
            ...s,
            previousDebtYer: nextBalance,
            creditBalanceYer: nextCreditBalance,
            appliedReceiptIds: Array.from(
              new Set([...(s.appliedReceiptIds ?? []), receiptId]),
            ),
            syncStatus: 'pending' as const,
            updatedAt: now,
          }
        : s,
    );

    const updatedSubRecord = updatedSubscribers.find((s) => s.id === targetSubId);
    const nextLocalState: StationLocalState = {
      ...latestAfterSeq,
      subscribers: updatedSubscribers,
      receipts: [...latestAfterSeq.receipts, newReceipt],
    };

    // Instant local state + UI update (debt drops & cash rises immediately)
    stateRef.current = nextLocalState;
    onUpdateStateRef.current(nextLocalState);

    if (options?.closeImmediately) {
      if (permissions.canSendInvoices) {
        const savedSmsMsg = buildArabicInvoiceMessage({
          subscriberName: targetSub.subscriberName,
          meterNumber: targetSub.meterNumber,
          previousReading: targetSub.previousReading,
          currentReading: targetSub.currentReading,
          consumptionKwh: Math.max(0, targetSub.currentReading - targetSub.previousReading),
          currentBillYer: latestApprovedForSelected?.currentBillYer ?? 0,
          previousDebtYer: latestApprovedForSelected?.previousDebtYer ?? targetSub.previousDebtYer,
          totalDueYer: latestApprovedForSelected?.totalDueYer ?? targetSub.previousDebtYer,
          paidYer: paidAmount,
          remainingBalanceYer: nextBalance,
          stationName: nextLocalState.station.stationName,
          messageType: 'payment',
        });
        setCopiedSavedSms(false);
        setLastSavedSmsPrompt({
          subscriberName: targetSub.subscriberName,
          phone: targetSub.phone || '',
          message: savedSmsMsg,
          kindLabel: `تم حفظ سند السداد (${formatCompactYer(paidAmount)})`,
        });
      }
      closeSubscriberWorkspace();
    } else {
      setCashPaidInput('');
      setValidationError(null);
    }

    // Persist locally first, then dispatch in background to prevent IndexedDB race
    void saveStationLocalState(nextLocalState)
      .then(() =>
        dispatchReceiptToCloudBackground({
          stationId: nextLocalState.station.stationId,
          staffToken,
          receipt: newReceipt,
          subscriber: updatedSubRecord,
        }),
      )
      .then(async (syncRes) => {
        if (!syncRes.synced && !syncRes.serverSynced && !syncRes.firestoreSynced) {
          onTriggerSilentSyncRef.current?.();
          return;
        }
        const latest = stateRef.current;
        const resolvedRc = syncRes.updatedReceipt;
        const syncedState: StationLocalState = {
          ...latest,
          subscribers: latest.subscribers.map((s) =>
            s.id === targetSubId
              ? { ...s, syncStatus: syncRes.synced ? ('synced' as const) : s.syncStatus }
              : s,
          ),
          receipts: latest.receipts.map((rc) =>
            rc.id === receiptId
              ? {
                  ...rc,
                  ...(resolvedRc
                    ? {
                        receiptSeq: resolvedRc.receiptSeq,
                        receiptNumber: resolvedRc.receiptNumber,
                        receiptProvisional: resolvedRc.receiptProvisional,
                      }
                    : {}),
                  syncStatus: syncRes.synced ? ('synced' as const) : rc.syncStatus,
                  serverSynced: syncRes.serverSynced,
                  firestoreSynced: syncRes.firestoreSynced,
                }
              : rc,
          ),
        };
        stateRef.current = syncedState;
        onUpdateStateRef.current(syncedState);
        await saveStationLocalState(syncedState);
        if (!syncRes.synced) {
          onTriggerSilentSyncRef.current?.();
        }
      })
      .catch(() => {
        onTriggerSilentSyncRef.current?.();
      });
  };

  const persistAndDispatchReading = async (options?: {
    lowerReason?: LowerReadingReason;
    newMeterNumber?: string;
    openingReading?: number;
    overridePhotoUrl?: string;
    overridePhotoKb?: number;
    keepOpen?: boolean;
    manualNoPhoto?: boolean;
    noPhotoReason?: string;
  }) => {
    if (isManagerPreview || !selectedSubscriber || activeFinalReading === null) {
      return;
    }

    if (!subscriberBelongsToCollector(selectedSubscriber, collectorOwnershipContext)) {
      setValidationError('غير مسموح: هذا المشترك تابع لمحصّل آخر.');
      return;
    }

    const targetSub = selectedSubscriber;
    const targetSubId = targetSub.id;
    const currentBaseline = getSubscriberPreviousBaseline(
      targetSub,
      stateRef.current.readings,
    );
    const computedConsumption =
      activeFinalReading >= currentBaseline
        ? Math.max(0, Math.round((activeFinalReading - currentBaseline) * 100) / 100)
        : 0;
    const priceYer = stateRef.current.station.kwhPriceYer;
    const rawBill = Math.round(computedConsumption * priceYer);
    const computedBill =
      computedConsumption > 0
        ? Math.max(rawBill, stateRef.current.station.minimumFeeYer)
        : 0;
    const debtBeforeReading = Math.max(0, Number(targetSub.previousDebtYer) || 0);
    const creditBeforeReading = Math.max(0, Number(targetSub.creditBalanceYer) || 0);
    const computedTotalDue = computedBill + debtBeforeReading;
    const netBeforeCash = debtBeforeReading - creditBeforeReading + computedBill;
    const includeCashNow = !options?.keepOpen && cashPaidYer > 0 && permissions.canCollectCash;
    const cashToApply = includeCashNow ? Math.round(cashPaidYer) : 0;
    const netAfterSave = netBeforeCash - cashToApply;
    const effectiveRemainingAfterSave = Math.max(0, Math.round(netAfterSave));
    const effectiveCreditAfterSave = Math.max(0, Math.round(-netAfterSave));

    const nowMs = Date.now();
    const enteredReadingVal = activeFinalReading;
    const readingGuardSig = `rd:${targetSubId}:${enteredReadingVal}:${cashToApply}`;
    if (
      recentSubmitGuardRef.current &&
      recentSubmitGuardRef.current.sig === readingGuardSig &&
      nowMs - recentSubmitGuardRef.current.atMs < 4000
    ) {
      if (!options?.keepOpen) {
        closeSubscriberWorkspace();
      }
      return;
    }
    recentSubmitGuardRef.current = { sig: readingGuardSig, atMs: nowMs };

    const now = new Date(nowMs).toISOString();
    const readingId = sanitizeFirestoreId(`rd_${nowMs}`);
    const collectorName = resolvedCollectorName;
    const collectorUid =
      (collectorAccess?.code || activeCollector?.code || resolvedCollectorCode || '')
        .trim()
        .toUpperCase() ||
      activeCollector?.id ||
      stateRef.current.station.ownerUid;

    const isManualNoPhoto = Boolean(options?.manualNoPhoto);
    const cleanNoPhotoReason = (options?.noPhotoReason ?? '').trim().slice(0, 300);
    const effectivePhoto = isManualNoPhoto
      ? ''
      : options?.overridePhotoUrl || proofPhotoUrl;
    const effectiveKb = isManualNoPhoto ? 0 : options?.overridePhotoKb || proofSizeKb;
    const photoEntryIdToUpdate = isManualNoPhoto ? null : currentPhotoEntryId;

    // Silent background match only (never shown or blocking on Collector)
    const aiVerificationStatus: MeterReading['aiVerificationStatus'] =
      !isManualNoPhoto && effectivePhoto ? 'pending_offline' : 'skipped';

    const requiresManagerApproval = Boolean(options?.lowerReason);

    const newReading: MeterReading = {
      id: readingId,
      subscriberId: targetSubId,
      meterNumber: targetSub.meterNumber,
      subscriberName: targetSub.subscriberName,
      previousReading: currentBaseline,
      currentReading: enteredReadingVal,
      consumptionKwh: computedConsumption,
      kwhPriceYer: priceYer,
      currentBillYer: computedBill,
      previousDebtYer: debtBeforeReading,
      totalDueYer: computedTotalDue,
      photoUrl: effectivePhoto,
      photoSizeKb: effectiveKb,
      hasLocalPhoto: Boolean(effectivePhoto),
      ...(isManualNoPhoto
        ? {
            manualNoPhoto: true,
            noPhotoReason: cleanNoPhotoReason,
            readingNote: `اعتماد يدوي بدون صورة: ${cleanNoPhotoReason}`,
          }
        : {}),
      readingSource: 'manual_override',
      ocrConfidence: 0,
      wasManuallyEdited: true,
      editedAt: now,
      approvalStatus: requiresManagerApproval ? 'pending_manager' : 'approved',
      ...(options?.lowerReason ? { lowerReadingReason: options.lowerReason } : {}),
      ...(options?.newMeterNumber ? { newMeterNumber: options.newMeterNumber } : {}),
      ...(typeof options?.openingReading === 'number'
        ? { openingReading: options.openingReading }
        : {}),
      isClosedHouseZero: enteredReadingVal === currentBaseline,
      ...(enteredReadingVal === currentBaseline
        ? { zeroConsumptionNote: 'استهلاك صفر - بيت مغلق' }
        : {}),
      highConsumptionWarning:
        avg3MonthsKwh > 0 && computedConsumption > avg3MonthsKwh * 3,
      aiVerificationStatus,
      collectorUid,
      collectorName,
      recordedAt: now,
      syncStatus: 'pending',
      serverSynced: false,
      firestoreSynced: false,
    };

    const alertsToQueue: ManagerAlert[] = [];
    if (isManualNoPhoto && cleanNoPhotoReason) {
      alertsToQueue.push({
        id: sanitizeFirestoreId(`al_nophoto_${Date.now() + 2}`),
        stationId: stateRef.current.station.stationId,
        alertType: 'manual_no_photo',
        severity: 'warning',
        status: 'pending',
        readingId,
        subscriberId: targetSubId,
        subscriberName: targetSub.subscriberName,
        meterNumber: targetSub.meterNumber,
        collectorName,
        collectorCode: resolvedCollectorCode || undefined,
        editedReading: enteredReadingVal,
        previousReading: currentBaseline,
        consumptionKwh: computedConsumption,
        noPhotoReason: cleanNoPhotoReason,
        photoUrl: '',
        createdAt: now,
        syncStatus: 'pending',
        serverSynced: false,
        firestoreSynced: false,
      });
    }

    if (options?.lowerReason) {
      alertsToQueue.push({
        id: sanitizeFirestoreId(`al_low_${Date.now()}`),
        stationId: stateRef.current.station.stationId,
        alertType: 'lower_reading',
        severity: 'critical',
        status: 'pending',
        readingId,
        subscriberId: targetSubId,
        subscriberName: targetSub.subscriberName,
        meterNumber: targetSub.meterNumber,
        collectorName,
        collectorCode: resolvedCollectorCode || undefined,
        editedReading: enteredReadingVal,
        previousReading: currentBaseline,
        difference: Math.round((enteredReadingVal - currentBaseline) * 100) / 100,
        lowerReadingReason: options.lowerReason,
        ...(options.newMeterNumber ? { newMeterNumber: options.newMeterNumber } : {}),
        ...(typeof options.openingReading === 'number'
          ? { openingReading: options.openingReading }
          : {}),
        photoUrl: '',
        createdAt: now,
        syncStatus: 'pending',
        serverSynced: false,
        firestoreSynced: false,
      });
    }

    if (avg3MonthsKwh > 0 && computedConsumption > avg3MonthsKwh * 3) {
      alertsToQueue.push({
        id: sanitizeFirestoreId(`al_high_${Date.now() + 1}`),
        stationId: stateRef.current.station.stationId,
        alertType: 'high_consumption',
        severity: 'warning',
        status: 'pending',
        readingId,
        subscriberId: targetSubId,
        subscriberName: targetSub.subscriberName,
        meterNumber: targetSub.meterNumber,
        collectorName,
        collectorCode: resolvedCollectorCode || undefined,
        editedReading: enteredReadingVal,
        previousReading: currentBaseline,
        consumptionKwh: computedConsumption,
        avg3MonthsKwh,
        photoUrl: '',
        createdAt: now,
        syncStatus: 'pending',
        serverSynced: false,
        firestoreSynced: false,
      });
    }

    const preSaveSnapshot = stateRef.current;
    const netAfterCashOnly = debtBeforeReading - creditBeforeReading - cashToApply;
    const debtAfterCashOnly = Math.max(0, Math.round(netAfterCashOnly));
    const creditAfterCashOnly = Math.max(0, Math.round(-netAfterCashOnly));
    let createdReceipt: PaymentReceipt | undefined;
    if (cashToApply > 0) {
      const rcId = sanitizeFirestoreId(`rc_${Date.now()}`);
      const hasRecentDupRc = preSaveSnapshot.receipts.some(
        (rc) =>
          rc.subscriberId === targetSubId &&
          Math.abs(Math.round(Number(rc.amountPaidYer) || 0) - cashToApply) <= 0.5 &&
          Math.abs(Date.now() - Date.parse(String(rc.paidAt ?? ''))) < 4000,
      );
      if (!preSaveSnapshot.receipts.some((rc) => rc.id === rcId) && !hasRecentDupRc) {
        const seqAlloc = isOnline
          ? await claimCanonicalReceiptSequence({
              stationId: preSaveSnapshot.station.stationId,
              staffToken,
              receipts: preSaveSnapshot.receipts,
              payments: preSaveSnapshot.payments ?? [],
              collectorCode: resolvedCollectorCode || undefined,
              updatedBy: collectorName,
            })
          : reserveLocalReceiptSequence({
              stationId: preSaveSnapshot.station.stationId,
              receipts: preSaveSnapshot.receipts,
              payments: preSaveSnapshot.payments ?? [],
            });
        createdReceipt = {
          id: rcId,
          receiptSeq: seqAlloc.receiptSeq,
          receiptNumber: seqAlloc.receiptNumber,
          ...(seqAlloc.receiptProvisional ? { receiptProvisional: true } : {}),
          subscriberId: targetSubId,
          meterNumber: targetSub.meterNumber,
          subscriberName: targetSub.subscriberName,
          readingId,
          amountPaidYer: cashToApply,
          remainingBalanceYer: requiresManagerApproval
            ? debtAfterCashOnly
            : effectiveRemainingAfterSave,
          collectorUid,
          collectorName,
          paidAt: now,
          syncStatus: 'pending',
          serverSynced: false,
          firestoreSynced: false,
        };
      }
    }

    const latestBeforeSave = stateRef.current;
    const nextReceipts =
      createdReceipt && !latestBeforeSave.receipts.some((rc) => rc.id === createdReceipt!.id)
        ? [...latestBeforeSave.receipts, createdReceipt]
        : [...latestBeforeSave.receipts];

    const updatedSubscribers = latestBeforeSave.subscribers.map((s) => {
      if (s.id !== targetSubId) return s;
      if (requiresManagerApproval) {
        if (createdReceipt) {
          return {
            ...s,
            previousDebtYer: debtAfterCashOnly,
            creditBalanceYer: creditAfterCashOnly,
            appliedReceiptIds: Array.from(
              new Set([...(s.appliedReceiptIds ?? []), createdReceipt.id]),
            ),
            syncStatus: 'pending' as const,
            updatedAt: now,
          };
        }
        return s;
      }
      const nextAppliedRd = Array.from(
        new Set([...(s.appliedReadingIds ?? []), readingId]),
      );
      const nextAppliedRc = createdReceipt
        ? Array.from(new Set([...(s.appliedReceiptIds ?? []), createdReceipt.id]))
        : s.appliedReceiptIds;
      return {
        ...s,
        previousReading: currentBaseline,
        currentReading: enteredReadingVal,
        previousReadingDate: now,
        previousDebtYer: effectiveRemainingAfterSave,
        creditBalanceYer: effectiveCreditAfterSave,
        appliedReadingIds: nextAppliedRd,
        ...(nextAppliedRc ? { appliedReceiptIds: nextAppliedRc } : {}),
        syncStatus: 'pending' as const,
        updatedAt: now,
      };
    });

    const updatedSubRecord = updatedSubscribers.find((s) => s.id === targetSubId);
    const localAlerts = alertsToQueue;

    const nextLocalState: StationLocalState = {
      ...latestBeforeSave,
      subscribers: updatedSubscribers,
      readings: [...latestBeforeSave.readings, newReading],
      receipts: nextReceipts,
      alerts: [...(latestBeforeSave.alerts ?? []), ...localAlerts],
    };

    // Instant local save + UI state update
    stateRef.current = nextLocalState;
    onUpdateStateRef.current(nextLocalState);
    clearCollectorDraftPhoto(nextLocalState.station.stationId, targetSubId);

    if (photoEntryIdToUpdate) {
      void updateLocalMeterPhotoReading(
        nextLocalState.station.stationId,
        photoEntryIdToUpdate,
        enteredReadingVal,
      ).then(setLocalPhotos);
    }

    if (options?.keepOpen) {
      setValidationError(null);
      setOcrHint(null);
      setApprovedReadingSession({
        subscriberId: targetSubId,
        readingId,
        previousReading: currentBaseline,
        currentReading: enteredReadingVal,
        debtBeforeReadingYer: debtBeforeReading,
        currentBillYer: computedBill,
        consumptionKwh: computedConsumption,
        kwhPriceYer: priceYer,
        isClosedHouseZero: enteredReadingVal === currentBaseline,
      });
      if (permissions.canSendInvoices) {
        setSelectedSmsType(cashToApply > 0 ? 'payment' : 'reading');
      }
    } else {
      if (permissions.canSendInvoices) {
        const msgType: 'reading' | 'payment' = cashToApply > 0 ? 'payment' : 'reading';
        const savedSmsMsg = buildArabicInvoiceMessage({
          subscriberName: targetSub.subscriberName,
          meterNumber: targetSub.meterNumber,
          previousReading: currentBaseline,
          currentReading: enteredReadingVal,
          consumptionKwh: computedConsumption,
          currentBillYer: computedBill,
          previousDebtYer: debtBeforeReading,
          totalDueYer: computedTotalDue,
          paidYer: cashToApply > 0 ? cashToApply : undefined,
          remainingBalanceYer: requiresManagerApproval
            ? debtAfterCashOnly
            : effectiveRemainingAfterSave,
          stationName: nextLocalState.station.stationName,
          messageType: msgType,
        });
        setCopiedSavedSms(false);
        setLastSavedSmsPrompt({
          subscriberName: targetSub.subscriberName,
          phone: targetSub.phone || '',
          message: savedSmsMsg,
          kindLabel:
            cashToApply > 0
              ? `تم اعتماد القراءة (${enteredReadingVal}) وحفظ السداد (${formatCompactYer(cashToApply)})`
              : `تم اعتماد القراءة (${enteredReadingVal}) بنجاح`,
        });
      }
      closeSubscriberWorkspace();
    }

    if (isOnline && staffToken && alertsToQueue.length > 0) {
      for (const al of alertsToQueue) {
        void sendInstantManagerAlert({
          staffToken,
          stationId: nextLocalState.station.stationId,
          alert: al,
          reading: newReading,
        }).catch(() => {});
      }
    }

    if (
      !isManualNoPhoto &&
      effectivePhoto &&
      !isManagerPreview &&
      nextLocalState.station.aiPhotoVerificationEnabled !== false
    ) {
      void enqueueSilentMeterMatch({
        stationId: nextLocalState.station.stationId,
        readingId,
        subscriberId: targetSubId,
        subscriberNumber:
          targetSub.subscriberNumber || targetSubId.replace(/^sub_/, ''),
        meterNumber: targetSub.meterNumber,
        subscriberName: targetSub.subscriberName,
        collectorCode: resolvedCollectorCode || collectorUid,
        collectorName,
        claimedReading: enteredReadingVal,
        photoDataUrl: effectivePhoto,
        capturedAt: now,
      }).then((enqueued) => {
        if (enqueued && isOnline) {
          void processPendingMatchQueue({
            stationId: nextLocalState.station.stationId,
            staffToken,
          });
        }
      });
    }

    // Persist locally first, then dispatch in background (text-only) + 10s -> 30s silent retry
    void saveStationLocalState(nextLocalState)
      .then(() =>
        dispatchReadingToCloudBackground({
          stationId: nextLocalState.station.stationId,
          staffToken,
          reading: newReading,
          subscriber: updatedSubRecord,
          receipt: createdReceipt,
          alerts: localAlerts,
        }),
      )
      .then(async (res) => {
        if (
          !res.synced &&
          !res.serverSynced &&
          !res.firestoreReadingSynced &&
          !res.firestoreReceiptSynced
        ) {
          onTriggerSilentSyncRef.current?.();
          return;
        }
        const latest = stateRef.current;
        const syncedState: StationLocalState = {
          ...latest,
          readings: latest.readings.map((r) =>
            r.id === readingId
              ? {
                  ...r,
                  syncStatus: res.synced ? ('synced' as const) : r.syncStatus,
                  serverSynced: res.serverSynced,
                  firestoreSynced: res.firestoreReadingSynced,
                }
              : r,
          ),
          subscribers: latest.subscribers.map((s) =>
            s.id === targetSubId
              ? {
                  ...s,
                  syncStatus: res.synced ? ('synced' as const) : s.syncStatus,
                }
              : s,
          ),
          receipts: createdReceipt
            ? latest.receipts.map((rc) =>
                rc.id === createdReceipt.id
                  ? {
                      ...rc,
                      ...(res.updatedReceipt
                        ? {
                            receiptSeq: res.updatedReceipt.receiptSeq,
                            receiptNumber: res.updatedReceipt.receiptNumber,
                            receiptProvisional: res.updatedReceipt.receiptProvisional,
                          }
                        : {}),
                      syncStatus:
                        res.serverSynced || res.firestoreReceiptSynced
                          ? ('synced' as const)
                          : rc.syncStatus,
                      serverSynced: res.serverSynced,
                      firestoreSynced: res.firestoreReceiptSynced,
                    }
                  : rc,
              )
            : latest.receipts,
        };
        stateRef.current = syncedState;
        onUpdateStateRef.current(syncedState);
        await saveStationLocalState(syncedState);
        if (!res.synced) {
          onTriggerSilentSyncRef.current?.();
        }
      })
      .catch(() => {
        onTriggerSilentSyncRef.current?.();
      });
  };

  const handleApproveReadingOnly = async () => {
    if (submittingActionRef.current) return;
    if (!selectedSubscriber || !permissions.canRecordReadings) return;
    if (!proofPhotoUrl && !manualNoPhotoMode) {
      setValidationError('يرجى التقاط صورة العداد أولاً أو اختيار الاعتماد اليدوي بدون صورة.');
      return;
    }
    if (!proofPhotoUrl && manualNoPhotoMode && !trimmedNoPhotoReason) {
      setValidationError('يرجى إدخال سبب عدم التصوير أولاً.');
      return;
    }
    if (activeFinalReading === null) {
      setValidationError('يرجى كتابة رقم القراءة الحالية أولاً.');
      return;
    }
    setValidationError(null);

    if (activeFinalReading < prevReading) {
      setLowerModalSubmitMode('approve_only');
      setOpeningReadingInput(String(activeFinalReading));
      setLowerModalError(null);
      setLowerModalOpen(true);
      return;
    }

    submittingActionRef.current = true;
    setIsSubmittingAction(true);
    try {
      await persistAndDispatchReading({
        keepOpen: true,
        manualNoPhoto: isManualNoPhotoApproved,
        noPhotoReason: isManualNoPhotoApproved ? trimmedNoPhotoReason : undefined,
      });
    } finally {
      submittingActionRef.current = false;
      setIsSubmittingAction(false);
    }
  };

  const handleSaveReceiptAndClose = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingActionRef.current) return;
    if (!selectedSubscriber) return;

    // 1. If reading is already approved OR collector only wants cash receipt
    if (activeApprovedSession) {
      if (permissions.canCollectCash && cashPaidYer > 0) {
        submittingActionRef.current = true;
        setIsSubmittingAction(true);
        try {
          await persistCashReceiptOnly({
            closeImmediately: true,
            linkedReadingId: activeApprovedSession.readingId,
          });
        } finally {
          submittingActionRef.current = false;
          setIsSubmittingAction(false);
        }
      } else {
        closeSubscriberWorkspace();
      }
      return;
    }

    if (
      permissions.canCollectCash &&
      cashPaidYer > 0 &&
      (!permissions.canRecordReadings ||
        (!hasPhotoOrManualReason && activeFinalReading === null))
    ) {
      submittingActionRef.current = true;
      setIsSubmittingAction(true);
      try {
        await persistCashReceiptOnly({
          closeImmediately: true,
          linkedReadingId: latestApprovedForSelected?.id,
        });
      } finally {
        submittingActionRef.current = false;
        setIsSubmittingAction(false);
      }
      return;
    }

    // 2. Reading not yet approved: validate reading + save reading & receipt once + close immediately
    if (!permissions.canRecordReadings) return;

    if (!proofPhotoUrl && !manualNoPhotoMode) {
      setActiveDetailTab('reading');
      setValidationError('يرجى التقاط صورة العداد أولاً أو إدخال مبلغ سند القبض.');
      return;
    }
    if (!proofPhotoUrl && manualNoPhotoMode && !trimmedNoPhotoReason) {
      setActiveDetailTab('reading');
      setPhotoOptionsOpen(true);
      setValidationError('يرجى إدخال سبب عدم التصوير أولاً.');
      return;
    }
    if (activeFinalReading === null) {
      setActiveDetailTab('reading');
      setValidationError('يرجى كتابة رقم القراءة الحالية أولاً.');
      return;
    }
    setValidationError(null);

    if (activeFinalReading < prevReading) {
      setLowerModalSubmitMode('save_and_close');
      setOpeningReadingInput(String(activeFinalReading));
      setLowerModalError(null);
      setLowerModalOpen(true);
      return;
    }

    submittingActionRef.current = true;
    setIsSubmittingAction(true);
    try {
      await persistAndDispatchReading({
        keepOpen: false,
        manualNoPhoto: isManualNoPhotoApproved,
        noPhotoReason: isManualNoPhotoApproved ? trimmedNoPhotoReason : undefined,
      });
    } finally {
      submittingActionRef.current = false;
      setIsSubmittingAction(false);
    }
  };

  const handleConfirmLowerReadingModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingActionRef.current) return;
    const keepOpen = lowerModalSubmitMode === 'approve_only';
    if (lowerReason === 'meter_replaced') {
      if (!newMeterNumberInput.trim()) {
        setLowerModalError('يرجى إدخال رقم العداد الجديد.');
        return;
      }
      const openVal = Number(normalizeAsciiDigits(openingReadingInput));
      if (openingReadingInput.trim() === '' || !Number.isFinite(openVal) || openVal < 0) {
        setLowerModalError('يرجى إدخال القراءة الافتتاحية للعداد الجديد.');
        return;
      }
      if (!newMeterPhotoUrl) {
        setLowerModalError('يرجى تصوير العداد الجديد وإرفاق صورته.');
        return;
      }
      setLowerModalError(null);
      setLowerModalOpen(false);
      submittingActionRef.current = true;
      setIsSubmittingAction(true);
      try {
        await persistAndDispatchReading({
          lowerReason,
          newMeterNumber: newMeterNumberInput.trim(),
          openingReading: openVal,
          overridePhotoUrl: newMeterPhotoUrl,
          overridePhotoKb: newMeterPhotoKb,
          keepOpen,
        });
      } finally {
        submittingActionRef.current = false;
        setIsSubmittingAction(false);
      }
      return;
    }

    setLowerModalError(null);
    setLowerModalOpen(false);
    submittingActionRef.current = true;
    setIsSubmittingAction(true);
    try {
      await persistAndDispatchReading({
        lowerReason,
        keepOpen,
        manualNoPhoto: isManualNoPhotoApproved,
        noPhotoReason: isManualNoPhotoApproved ? trimmedNoPhotoReason : undefined,
      });
    } finally {
      submittingActionRef.current = false;
      setIsSubmittingAction(false);
    }
  };

  const copyInvoice = async () => {
    if (!activeSmsText) return;
    await navigator.clipboard.writeText(activeSmsText);
    setCopiedInvoice(true);
    setTimeout(() => setCopiedInvoice(false), 2000);
  };

  const visibleRouteSubscribers = routeSubscribers.slice(0, visibleSubscribersLimit);
  const hasMoreRouteSubscribers = routeSubscribers.length > visibleRouteSubscribers.length;

  const invoiceTabCurrentInvoiceYer =
    isViewingLatestSavedReading && selectedSubscriberBreakdown
      ? selectedSubscriberBreakdown.immutableCurrentInvoiceYer
      : smsCurrentBillYer;
  const invoiceTabOldArrearsYer =
    isViewingLatestSavedReading && selectedSubscriberBreakdown
      ? selectedSubscriberBreakdown.remainingOldArrearsYer
      : Math.max(
          0,
          smsArrearsBeforeReadingYer - Math.min(smsArrearsBeforeReadingYer, cashPaidYer),
        );
  const invoiceTabCurrentCycleArrearsYer =
    isViewingLatestSavedReading && selectedSubscriberBreakdown
      ? selectedSubscriberBreakdown.remainingCurrentCycleArrearsYer
      : Math.max(
          0,
          smsCurrentBillYer - Math.max(0, cashPaidYer - smsArrearsBeforeReadingYer),
        );
  const invoiceTabAlreadyPaidYer = isViewingLatestSavedReading
    ? alreadyPaidOnLatestYer
    : 0;

  return (
    <div className="space-y-4">
      {/* 1. الشاشة الرئيسية — خط السير فقط (تختفي عند فتح تفاصيل مشترك) */}
      {!selectedSubscriber && (
        <>
          {/* رأس المحصل: الاسم · الكود · عدد المشتركين + تصدير USB */}
          <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 text-xs sm:text-sm text-slate-600 flex-wrap">
                  <User className="w-4 h-4 text-teal-700 shrink-0" />
                  <span className="font-extrabold text-slate-900">
                    {resolvedCollectorName}
                  </span>
                  {resolvedCollectorCode && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-nums font-bold text-slate-700">
                        كود: {resolvedCollectorCode}
                      </span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-nums font-bold text-teal-800">
                    المشتركين: {myCollectorKpis.subscribersCount}
                  </span>
                  <span
                    className={`w-2 h-2 rounded-full inline-block shrink-0 ${
                      isOnline && pendingCount === 0
                        ? 'bg-emerald-500'
                        : 'bg-slate-400'
                    }`}
                  />
                </div>
                <h1 className="text-base sm:text-lg font-extrabold text-slate-900">
                  خط السير الميداني · {state.station.stationName}
                </h1>
              </div>

              <button
                type="button"
                onClick={() =>
                  exportCollectorReadingsExcel(state, resolvedCollectorName, {
                    allowedSubscriberIds: isManagerPreview ? undefined : mySubscriberIds,
                    collectorCode: resolvedCollectorCode,
                    collectorId: activeCollector?.id,
                  })
                }
                className="min-h-[44px] px-3.5 py-2 text-xs font-bold rounded-xl bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 transition-colors inline-flex items-center justify-center gap-2 text-center leading-snug shrink-0 cursor-pointer"
              >
                <Download className="w-4 h-4 text-teal-700 shrink-0" />
                <span>حفظ القراءات للكمبيوتر (USB)</span>
              </button>
            </div>

            {/* 4 كروت ملخص صغيرة في شبكة 2x2 فقط */}
            <div className="grid grid-cols-2 gap-2.5 pt-2 border-t border-slate-100">
              <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2.5">
                <div className="text-[11px] font-medium text-slate-600 leading-snug">
                  المشتركين
                </div>
                <div className="text-lg sm:text-xl font-extrabold text-slate-900 font-mono-nums mt-0.5">
                  {myCollectorKpis.subscribersCount}
                </div>
              </div>

              <div className="rounded-xl bg-teal-50/70 border border-teal-200 px-3 py-2.5">
                <div className="text-[11px] font-medium text-teal-800 leading-snug">
                  فواتير (الدورة)
                </div>
                <div className="text-lg sm:text-xl font-extrabold text-teal-900 font-mono-nums mt-0.5 break-words">
                  {formatCompactYer(myCollectorKpis.totalBillsYer)}
                </div>
              </div>

              <div className="rounded-xl bg-rose-50/70 border border-rose-200 px-3 py-2.5">
                <div className="text-[11px] font-medium text-rose-800 leading-snug">
                  متأخرات
                </div>
                <div className="text-lg sm:text-xl font-extrabold text-rose-900 font-mono-nums mt-0.5 break-words">
                  {formatCompactYer(myCollectorKpis.totalArrearsYer)}
                </div>
                <div className="text-[10px] text-rose-700 font-mono-nums mt-0.5 leading-snug break-words">
                  قديمة: {formatCompactYer(myCollectorKpis.totalOldArrearsYer)} · حالية:{' '}
                  {formatCompactYer(myCollectorKpis.totalCurrentCycleArrearsYer)}
                </div>
              </div>

              <div className="rounded-xl bg-emerald-50/70 border border-emerald-200 px-3 py-2.5">
                <div className="text-[11px] font-medium text-emerald-800">
                  سندات القبض المسجلة
                </div>
                <div className="text-lg sm:text-xl font-extrabold text-emerald-900 font-mono-nums mt-0.5">
                  {formatCompactYer(myCollectorKpis.totalReceiptsYer)}
                </div>
                <div className="text-[10px] text-emerald-700 font-mono-nums mt-0.5">
                  العدد: {myCollectorKpis.receiptsCount}
                </div>
              </div>
            </div>
          </div>

          {/* تنبيه جاهز لإرسال رسالة SMS للمشترك مباشرة بعد الحفظ والإغلاق */}
          {lastSavedSmsPrompt && permissions.canSendInvoices && (
            <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 text-xs sm:text-sm font-extrabold text-emerald-950">
                  <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                  <span className="truncate">
                    {lastSavedSmsPrompt.kindLabel} — {lastSavedSmsPrompt.subscriberName}
                  </span>
                </div>
                <p className="text-xs text-emerald-900/90 leading-relaxed break-words">
                  {lastSavedSmsPrompt.message}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <a
                  href={getSmsInvoiceUrl(lastSavedSmsPrompt.phone, lastSavedSmsPrompt.message)}
                  className="min-h-[40px] px-3.5 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold rounded-xl inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <MessageSquare className="w-3.5 h-3.5" />
                  <span>إرسال SMS الآن</span>
                </a>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(lastSavedSmsPrompt.message);
                    setCopiedSavedSms(true);
                    setTimeout(() => setCopiedSavedSms(false), 2000);
                  }}
                  className="min-h-[40px] px-3 py-2 bg-white border border-emerald-300 hover:bg-emerald-100/60 text-emerald-900 text-xs font-bold rounded-xl inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>{copiedSavedSms ? 'تم النسخ' : 'نسخ'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setLastSavedSmsPrompt(null)}
                  className="p-2 text-emerald-800 hover:bg-emerald-100 rounded-xl cursor-pointer"
                  aria-label="إغلاق"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}

          {/* البحث + فلتر الشوارع + قائمة المشتركين فقط */}
          <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
            <div className="p-3.5 sm:p-4 border-b border-slate-200 space-y-2.5">
              <div className="flex items-center justify-between gap-2 text-xs text-slate-600">
                <span className="font-bold text-slate-900">
                  {myConcreteZones.length > 0
                    ? myConcreteZones.join('، ')
                    : isManagerPreview
                      ? 'جميع الحارات'
                      : 'المشتركين المخصصين'}
                </span>
                <span className="font-mono-nums shrink-0">
                  {routeSubscribers.length} مشترك
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={searchTerm}
                    onChange={(e) => {
                      setSearchTerm(e.target.value);
                      setVisibleSubscribersLimit(60);
                    }}
                    placeholder="بحث بالاسم أو آخر 3-4 أرقام..."
                    className="w-full min-h-[46px] pr-9 pl-3 py-2 text-sm sm:text-base font-bold placeholder:font-medium placeholder:text-xs border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-teal-600"
                  />
                </div>

                <select
                  value={selectedZone}
                  onChange={(e) => {
                    setSelectedZone(e.target.value);
                    setVisibleSubscribersLimit(60);
                  }}
                  className="w-full min-h-[46px] px-3 py-2 text-sm sm:text-base font-bold border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-teal-600"
                >
                  <option value="all">جميع الشوارع المخصصة</option>
                  {zones.map((z) => (
                    <option key={z} value={z}>
                      {z}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="divide-y divide-slate-100 max-h-[58dvh] overflow-y-auto">
              {visibleRouteSubscribers.map((sub) => {
                const latestRd =
                  latestReadingBySub.get(sub.id) ??
                  (sub.meterNumber
                    ? latestReadingBySub.get(`meter:${sub.meterNumber}`)
                    : undefined);
                const paidSinceRd = paidSinceLatestReadingBySub.get(sub.id) ?? 0;
                const remainingDebt = Math.max(0, Number(sub.previousDebtYer) || 0);
                const hasRecordedReading = Boolean(latestRd);
                const displayBill = latestRd ? latestRd.currentBillYer : 0;
                const subNum = sub.subscriberNumber || sub.id.replace(/^sub_/, '');
                const paymentStatusLabel = !hasRecordedReading
                  ? 'لم يُقرأ بعد'
                  : remainingDebt === 0
                    ? 'مسدد كلياً'
                    : paidSinceRd > 0
                      ? `سدد ${formatCompactYer(paidSinceRd)}`
                      : 'غير مسدد';

                return (
                  <button
                    key={sub.id}
                    type="button"
                    onClick={() => selectSubscriber(sub)}
                    className="w-full min-h-[68px] text-right px-3.5 sm:px-4 py-3 flex items-center justify-between gap-3 hover:bg-teal-50/50 active:bg-teal-50 transition-colors cursor-pointer"
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <div
                        className={`min-w-[2.75rem] h-10 px-2 rounded-xl flex items-center justify-center text-xs font-extrabold font-mono-nums shrink-0 ${
                          hasRecordedReading
                            ? 'bg-emerald-100 text-emerald-900'
                            : 'bg-slate-100 text-slate-800'
                        }`}
                      >
                        {subNum}
                      </div>
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="text-sm sm:text-base font-bold text-slate-900 leading-snug break-words">
                          {sub.subscriberName}
                        </div>
                        <div className="text-xs text-slate-500 flex items-center gap-1.5 flex-wrap">
                          <span className="leading-snug">{sub.zoneStreet}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono-nums text-slate-700">
                            الاستهلاك:{' '}
                            {hasRecordedReading ? formatCompactYer(displayBill) : '—'}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="text-left shrink-0 space-y-0.5">
                      <div className="text-xs sm:text-sm font-extrabold text-slate-900 font-mono-nums">
                        {permissions.canViewDebts
                          ? formatCompactYer(remainingDebt)
                          : '—'}
                      </div>
                      <div
                        className={`text-[11px] font-bold ${
                          !hasRecordedReading
                            ? 'text-slate-500'
                            : remainingDebt === 0
                              ? 'text-emerald-700'
                              : paidSinceRd > 0
                                ? 'text-sky-700'
                                : 'text-amber-700'
                        }`}
                      >
                        {paymentStatusLabel}
                      </div>
                    </div>
                  </button>
                );
              })}

              {hasMoreRouteSubscribers && (
                <div className="p-3 bg-slate-50 text-center">
                  <button
                    type="button"
                    onClick={() => setVisibleSubscribersLimit((prev) => prev + 60)}
                    className="min-h-[44px] px-4 py-2 text-xs font-bold text-teal-800 bg-white border border-slate-300 rounded-xl hover:bg-slate-100 cursor-pointer"
                  >
                    عرض المزيد ({routeSubscribers.length - visibleRouteSubscribers.length} مشترك متبقٍ)
                  </button>
                </div>
              )}

              {routeSubscribers.length === 0 && (
                <div className="p-8 text-center space-y-2">
                  <p className="text-sm font-bold text-slate-700">
                    لا يوجد مشتركين في نطاق حاراتك المخصصة حالياً.
                  </p>
                  {assignedZones.length > 0 && (
                    <p className="text-xs text-slate-500">
                      النطاق المخصص: {assignedZones.join('، ')}
                    </p>
                  )}
                </div>
              )}
            </div>
          </section>
        </>
      )}

      {/* 2. شاشة تفاصيل المشترك — 4 تابات ثابتة في الأعلى + شريط سفلي ثابت */}
      {selectedSubscriber && (
        <form
          onSubmit={handleSaveReceiptAndClose}
          className="fixed inset-0 h-[100dvh] z-40 bg-slate-50 flex flex-col"
        >
          {/* شريط أعلى مدمج + التابات الأربعة الثابتة */}
          <div className="shrink-0 bg-white border-b border-slate-200">
            <div className="max-w-4xl w-full mx-auto px-3 sm:px-6 min-h-14 py-1.5 flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={closeSubscriberWorkspace}
                className="min-h-[44px] px-2.5 text-xs sm:text-sm font-bold text-slate-700 hover:text-slate-950 hover:bg-slate-100 rounded-xl inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
              >
                <ArrowRight className="w-4 h-4" />
                <span>خط السير</span>
              </button>

              <div className="min-w-0 flex-1 text-center">
                <div className="text-sm sm:text-base font-extrabold text-slate-900 leading-snug break-words">
                  #{selectedSubscriber.subscriberNumber || selectedSubscriber.id.replace(/^sub_/, '')} ·{' '}
                  {selectedSubscriber.subscriberName}
                </div>
                <div className="text-[11px] text-slate-500 leading-snug font-mono-nums break-words">
                  {selectedSubscriber.zoneStreet} · عداد {selectedSubscriber.meterNumber || 'بدون عداد'}
                </div>
              </div>

              {permissions.canViewDebts ? (
                <div className="text-left shrink-0">
                  <div className="text-[10px] text-slate-500">المتبقي</div>
                  <div className="text-xs sm:text-sm font-extrabold text-rose-700 font-mono-nums">
                    {formatCompactYer(previousDebtYer)}
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={closeSubscriberWorkspace}
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center text-slate-400 hover:text-slate-700 rounded-xl shrink-0 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              )}
            </div>

            {/* التابات الأربعة الثابتة */}
            <div className="max-w-4xl w-full mx-auto grid grid-cols-4 border-t border-slate-100 bg-white">
              {(
                [
                  { id: 'reading', label: 'القراءة', icon: Camera },
                  { id: 'invoice', label: 'الفاتورة', icon: FileText },
                  { id: 'payment', label: 'السداد', icon: Wallet },
                  { id: 'messages', label: 'الرسائل والسندات', icon: Receipt },
                ] as const
              ).map((tab) => {
                const Icon = tab.icon;
                const active = activeDetailTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveDetailTab(tab.id)}
                    className={`min-h-[48px] px-1 sm:px-3 py-1.5 text-[11px] sm:text-sm font-bold flex flex-col sm:flex-row items-center justify-center gap-0.5 sm:gap-1.5 text-center leading-tight border-b-2 transition-colors cursor-pointer ${
                      active
                        ? 'border-teal-700 text-teal-800 bg-teal-50/50'
                        : 'border-transparent text-slate-600 hover:text-slate-900 hover:bg-slate-50'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* محتوى التاب النشط */}
          <div className="flex-1 min-h-0 overflow-y-auto">
            <div className="max-w-4xl w-full mx-auto px-3 sm:px-6 py-4 space-y-4">
              {!permissions.canRecordReadings && !permissions.canCollectCash ? (
                <div className="space-y-4">
                  <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-xs font-medium text-amber-900">
                    صلاحيتك الحالية هي قراءة البيانات فقط من قِبل مدير المحطة.
                  </div>
                  <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2.5 text-sm">
                    <div className="flex justify-between">
                      <span className="text-slate-600">القراءة السابقة</span>
                      <span className="font-mono-nums font-semibold text-slate-900">
                        {prevReading}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-600">التعرفة (قراءة فقط)</span>
                      <span className="font-mono-nums font-semibold text-slate-900">
                        {formatCompactYer(effectiveKwhPrice)} / ك.و.س
                      </span>
                    </div>
                    {permissions.canViewDebts && (
                      <div className="flex justify-between font-bold">
                        <span className="text-slate-700">المتأخرات</span>
                        <span className="font-mono-nums text-rose-700">
                          {formatYer(selectedSubscriber.previousDebtYer)}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  {/* تاب 1 — القراءة */}
                  {activeDetailTab === 'reading' && (
                    <div className="space-y-3.5">
                      {/* آخر قراءة مسجلة */}
                      <div className="bg-white border border-slate-200 rounded-xl px-4 py-3 text-xs sm:text-sm space-y-1">
                        {latestApprovedForSelected ? (
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-slate-600 font-medium">
                              آخر قراءة مسجلة:{' '}
                              <span className="font-mono-nums font-extrabold text-teal-800">
                                {latestApprovedForSelected.previousReading} ←{' '}
                                {latestApprovedForSelected.currentReading} (
                                {latestApprovedForSelected.consumptionKwh} ك.و)
                              </span>
                            </span>
                            <span className="text-slate-500 font-mono-nums text-xs">
                              السابقة للقادمة: {prevReading}
                              {avg3MonthsKwh > 0 ? ` · متوسط 3 أشهر: ${avg3MonthsKwh}` : ''}
                            </span>
                          </div>
                        ) : (
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-slate-600 font-medium">
                              القراءة السابقة:{' '}
                              <span className="font-mono-nums font-extrabold text-slate-900">
                                {prevReading}
                              </span>
                            </span>
                            {avg3MonthsKwh > 0 && (
                              <span className="text-slate-500 font-mono-nums text-xs">
                                متوسط 3 أشهر: {avg3MonthsKwh} ك.و.س
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      {permissions.canRecordReadings ? (
                        <>
                          {/* منطقة الكاميرا */}
                          <div className="bg-white border border-slate-200 rounded-xl p-3 space-y-2.5">
                            <div className="relative h-44 sm:h-52 rounded-xl bg-slate-900 overflow-hidden flex items-center justify-center border border-slate-800">
                              {proofPhotoUrl ? (
                                <img
                                  src={proofPhotoUrl}
                                  alt={`صورة العداد ${selectedSubscriber.meterNumber}`}
                                  referrerPolicy="no-referrer"
                                  className="w-full h-full object-cover"
                                />
                              ) : (
                                <div className="text-center px-4 space-y-2">
                                  <ScanLine className="w-8 h-8 text-teal-400 mx-auto" />
                                  <p className="text-xs text-slate-200 font-medium">
                                    التقط صورة العداد ثم أدخل القراءة يدوياً
                                  </p>
                                </div>
                              )}

                              {proofPhotoUrl && (
                                <div
                                  className={`absolute top-2.5 right-2.5 px-2.5 py-1 rounded-md text-[11px] font-bold shadow-sm ${
                                    currentLocalPhotoEntry?.sentToManager
                                      ? 'bg-emerald-600 text-white'
                                      : 'bg-amber-400 text-slate-950'
                                  }`}
                                >
                                  {currentLocalPhotoEntry?.sentToManager
                                    ? 'تم إرسالها للمدير'
                                    : 'محفوظة في الهاتف'}
                                </div>
                              )}
                            </div>

                            <input
                              ref={cameraInputRef}
                              type="file"
                              accept="image/*"
                              capture="environment"
                              onChange={handlePhotoUpload}
                              className="hidden"
                            />

                            {!proofPhotoUrl ? (
                              <button
                                type="button"
                                onClick={() => cameraInputRef.current?.click()}
                                className="w-full min-h-[48px] px-4 py-2.5 bg-slate-900 hover:bg-slate-800 text-white text-sm font-bold rounded-xl inline-flex items-center justify-center gap-2 cursor-pointer"
                              >
                                <Camera className="w-4 h-4" />
                                التقط صورة العداد
                              </button>
                            ) : (
                              <div className="text-[11px] font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
                                تم ربط الصورة بالقراءة الحالية — أدخل القراءة واضغط اعتماد القراءة.
                              </div>
                            )}

                            {/* Accordion مغلق افتراضياً للخيارات الثانوية (لا يوجد عداد / الصور المحفوظة / المشاركة) */}
                            <div className="border border-slate-200 rounded-xl overflow-hidden">
                              <button
                                type="button"
                                onClick={() => setPhotoOptionsOpen((prev) => !prev)}
                                className="w-full min-h-[44px] px-3 py-2 bg-slate-50 hover:bg-slate-100 flex items-center justify-between text-xs font-bold text-slate-700 cursor-pointer"
                              >
                                <span>
                                  {manualNoPhotoMode
                                    ? `اعتماد يدوي بدون صورة (${trimmedNoPhotoReason || 'حدد السبب'})`
                                    : 'خيارات إضافية (اعتماد بدون صورة / إرسال الصور للمدير)'}
                                </span>
                                {photoOptionsOpen || manualNoPhotoMode ? (
                                  <ChevronUp className="w-4 h-4 shrink-0" />
                                ) : (
                                  <ChevronDown className="w-4 h-4 shrink-0" />
                                )}
                              </button>

                              {(photoOptionsOpen || manualNoPhotoMode) && (
                                <div className="p-3 space-y-3 border-t border-slate-200 bg-white">
                                  {!proofPhotoUrl && (
                                    <div className="space-y-2">
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setManualNoPhotoMode((prev) => !prev);
                                          setValidationError(null);
                                        }}
                                        className={`w-full min-h-[42px] px-3 py-2 text-xs font-bold rounded-lg border inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                                          manualNoPhotoMode
                                            ? 'bg-amber-50 border-amber-400 text-amber-950'
                                            : 'bg-slate-50 hover:bg-slate-100 border-slate-300 text-slate-700'
                                        }`}
                                      >
                                        لا يوجد عداد للتصوير - اعتماد يدوي
                                      </button>

                                      {manualNoPhotoMode && (
                                        <div className="bg-amber-50/80 border border-amber-300 rounded-xl p-3 space-y-2.5">
                                          <div className="flex flex-wrap items-center justify-between gap-2">
                                            <label className="text-xs font-bold text-amber-950">
                                              سبب عدم التصوير
                                            </label>
                                            <span className="text-[11px] font-medium text-amber-800">
                                              يُرسل إشعار تلقائي لمدير المحطة
                                            </span>
                                          </div>
                                          <div className="flex flex-wrap gap-1.5">
                                            {NO_PHOTO_REASON_PRESETS.map((preset) => (
                                              <button
                                                key={preset}
                                                type="button"
                                                onClick={() => {
                                                  setNoPhotoReasonInput(preset);
                                                  setValidationError(null);
                                                }}
                                                className={`px-2.5 py-1.5 rounded-md text-[11px] font-bold border cursor-pointer transition-colors ${
                                                  noPhotoReasonInput.trim() === preset
                                                    ? 'bg-amber-600 text-white border-amber-600'
                                                    : 'bg-white text-amber-900 border-amber-300 hover:bg-amber-100'
                                                }`}
                                              >
                                                {preset}
                                              </button>
                                            ))}
                                          </div>
                                          <input
                                            type="text"
                                            value={noPhotoReasonInput}
                                            onChange={(e) => {
                                              setNoPhotoReasonInput(e.target.value);
                                              setValidationError(null);
                                            }}
                                            maxLength={250}
                                            placeholder="اكتب سبب عدم التصوير"
                                            className="w-full min-h-[44px] px-3 py-2 text-xs sm:text-sm font-bold bg-white border border-amber-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-500"
                                          />
                                        </div>
                                      )}
                                    </div>
                                  )}

                                  {proofPhotoUrl && (
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                      <button
                                        type="button"
                                        onClick={() =>
                                          void shareMeterPhotoToManager(
                                            proofPhotoUrl,
                                            activeFinalReading ?? undefined,
                                            currentPhotoEntryId,
                                          )
                                        }
                                        className="min-h-[44px] px-3 py-2 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold rounded-lg inline-flex items-center justify-center gap-1.5 cursor-pointer"
                                      >
                                        <Share2 className="w-4 h-4 shrink-0" />
                                        إرسال هذه الصورة للمدير
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => void shareAllSavedPhotosToManager()}
                                        className="min-h-[44px] px-3 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold rounded-lg inline-flex items-center justify-center gap-1.5 cursor-pointer"
                                      >
                                        <Send className="w-4 h-4 shrink-0" />
                                        إرسال كل الصور المحفوظة دفعة واحدة
                                      </button>
                                    </div>
                                  )}

                                  {!proofPhotoUrl && latestSubscriberLocalPhoto && (
                                    <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 space-y-2.5">
                                      <div className="flex items-center gap-3">
                                        <img
                                          src={latestSubscriberLocalPhoto.dataUrl}
                                          alt={`آخر صورة محفوظة للعداد ${selectedSubscriber.meterNumber}`}
                                          className="w-12 h-12 rounded-lg object-cover border border-slate-300 shrink-0"
                                        />
                                        <div className="space-y-0.5 min-w-0 flex-1">
                                          <div className="text-xs font-bold text-slate-800">
                                            {latestSubscriberLocalPhoto.sentToManager
                                              ? 'تم إرسالها للمدير'
                                              : 'محفوظة في الهاتف'}
                                            {latestSubscriberLocalPhoto.readingValue !== undefined &&
                                              ` · القراءة: ${latestSubscriberLocalPhoto.readingValue}`}
                                          </div>
                                          <div className="text-[11px] text-slate-500 leading-snug break-words">
                                            {new Date(
                                              latestSubscriberLocalPhoto.capturedAt,
                                            ).toLocaleString('ar-YE')}{' '}
                                            · {latestSubscriberLocalPhoto.collectorName}
                                          </div>
                                        </div>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setProofPhotoUrl(latestSubscriberLocalPhoto.dataUrl);
                                            setProofSizeKb(latestSubscriberLocalPhoto.sizeKb);
                                            setCurrentPhotoEntryId(latestSubscriberLocalPhoto.id);
                                            setManualNoPhotoMode(false);
                                            setNoPhotoReasonInput('');
                                            setValidationError(null);
                                          }}
                                          className="min-h-[38px] px-2.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-bold rounded-lg cursor-pointer shrink-0"
                                        >
                                          ربط بالقراءة
                                        </button>
                                      </div>
                                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void shareMeterPhotoToManager(
                                              latestSubscriberLocalPhoto.dataUrl,
                                              latestSubscriberLocalPhoto.readingValue,
                                              latestSubscriberLocalPhoto.id,
                                              latestSubscriberLocalPhoto.meterNumber,
                                              latestSubscriberLocalPhoto.subscriberName,
                                            )
                                          }
                                          className="min-h-[40px] px-3 py-2 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold rounded-lg inline-flex items-center justify-center gap-1.5 cursor-pointer"
                                        >
                                          <Share2 className="w-3.5 h-3.5 shrink-0" />
                                          إرسال هذه الصورة للمدير
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => void shareAllSavedPhotosToManager()}
                                          className="min-h-[40px] px-3 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold rounded-lg inline-flex items-center justify-center gap-1.5 cursor-pointer"
                                        >
                                          <Send className="w-3.5 h-3.5 shrink-0" />
                                          إرسال كل الصور المحفوظة دفعة واحدة
                                        </button>
                                      </div>
                                    </div>
                                  )}

                                  {!proofPhotoUrl &&
                                    !latestSubscriberLocalPhoto &&
                                    latestSubscriberLocalPhotoReading?.photoUrl && (
                                      <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 space-y-2.5">
                                        <div className="flex items-center gap-3">
                                          <img
                                            src={latestSubscriberLocalPhotoReading.photoUrl}
                                            alt={`آخر صورة محفوظة للعداد ${selectedSubscriber.meterNumber}`}
                                            className="w-12 h-12 rounded-lg object-cover border border-slate-300 shrink-0"
                                          />
                                          <div className="space-y-0.5 flex-1">
                                            <div className="text-xs font-bold text-slate-800">
                                              محفوظة في الهاتف · القراءة:{' '}
                                              {latestSubscriberLocalPhotoReading.currentReading}
                                            </div>
                                            <div className="text-[11px] text-slate-500">
                                              {new Date(
                                                latestSubscriberLocalPhotoReading.recordedAt,
                                              ).toLocaleString('ar-YE')}
                                            </div>
                                          </div>
                                        </div>
                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                          <button
                                            type="button"
                                            onClick={() =>
                                              void shareMeterPhotoToManager(
                                                latestSubscriberLocalPhotoReading.photoUrl,
                                                latestSubscriberLocalPhotoReading.currentReading,
                                              )
                                            }
                                            className="min-h-[40px] px-3 py-2 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold rounded-lg inline-flex items-center justify-center gap-1.5 cursor-pointer"
                                          >
                                            <Share2 className="w-3.5 h-3.5 shrink-0" />
                                            إرسال هذه الصورة للمدير
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => void shareAllSavedPhotosToManager()}
                                            className="min-h-[40px] px-3 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold rounded-lg inline-flex items-center justify-center gap-1.5 cursor-pointer"
                                          >
                                            <Send className="w-3.5 h-3.5 shrink-0" />
                                            إرسال كل الصور المحفوظة دفعة واحدة
                                          </button>
                                        </div>
                                      </div>
                                    )}

                                  {photoStatus && (
                                    <p className="text-xs text-teal-900 bg-teal-50 border border-teal-200 rounded-lg px-3 py-2 font-medium">
                                      {photoStatus}
                                    </p>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>

                          {/* حقل: القراءة النهائية المعتمدة */}
                          <div className="bg-white border border-slate-200 rounded-xl p-3.5 space-y-2">
                            <label className="block text-xs sm:text-sm font-bold text-slate-800">
                              القراءة النهائية المعتمدة
                            </label>
                            <input
                              type="number"
                              inputMode="numeric"
                              step="any"
                              min={0}
                              value={finalReadingInput}
                              onChange={(e) => {
                                setFinalReadingInput(e.target.value);
                                setValidationError(null);
                                setOcrHint(null);
                                if (activeApprovedSession) {
                                  setApprovedReadingSession(null);
                                }
                              }}
                              placeholder="أدخل القراءة يدوياً"
                              className="w-full min-h-[50px] px-4 py-2.5 text-xl font-extrabold font-mono-nums placeholder:font-medium placeholder:text-sm border border-slate-300 rounded-xl bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-600"
                            />
                            {ocrHint && (
                              <p className="text-[11px] text-amber-800 font-medium">
                                {ocrHint}
                              </p>
                            )}
                          </div>

                          {isClosedHouseZero && (
                            <div className="bg-sky-50 border border-sky-200 rounded-xl px-3.5 py-2.5 flex items-center justify-between text-xs text-sky-900">
                              <span className="font-bold">
                                حالة القراءة: استهلاك صفر - بيت مغلق
                              </span>
                              <span>تساوي السابقة ({prevReading})</span>
                            </div>
                          )}

                          {isLowerThanPrev && (
                            <div className="bg-amber-50 border border-amber-300 rounded-xl px-3.5 py-2.5 text-xs text-amber-950 flex items-center gap-2">
                              <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
                              <span>
                                القراءة ({activeFinalReading}) أقل من السابقة ({prevReading}) — عند الاعتماد سيُطلب تحديد السبب لموافقة المدير.
                              </span>
                            </div>
                          )}

                          {isHighConsumptionWarning && (
                            <div className="bg-amber-50 border border-amber-300 rounded-xl px-3.5 py-2.5 text-xs text-amber-950 flex items-center gap-2">
                              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                              <span>
                                تنبيه: الاستهلاك ({consumptionKwh} ك.و.س) أعلى من 3 أضعاف متوسط آخر 3 أشهر ({avg3MonthsKwh} ك.و.س).
                              </span>
                            </div>
                          )}

                          {activeApprovedSession && (
                            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-950">
                              <span className="inline-flex items-center gap-1.5 font-bold">
                                <CheckCircle2 className="w-4 h-4 text-emerald-700" />
                                تم اعتماد القراءة ({activeApprovedSession.currentReading}) وحساب الفاتورة.
                              </span>
                              <div className="flex flex-wrap items-center gap-2">
                                {permissions.canSendInvoices && (
                                  <a
                                    href={getSmsInvoiceUrl(
                                      selectedSubscriber.phone || '',
                                      activeSmsText,
                                    )}
                                    className="px-2.5 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-lg font-bold inline-flex items-center gap-1.5 cursor-pointer"
                                  >
                                    <MessageSquare className="w-3.5 h-3.5" />
                                    <span>إرسال SMS</span>
                                  </a>
                                )}
                                <button
                                  type="button"
                                  onClick={() => setActiveDetailTab('invoice')}
                                  className="px-2.5 py-1.5 bg-white border border-emerald-300 rounded-lg font-bold text-emerald-900 cursor-pointer"
                                >
                                  عرض الفاتورة
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setActiveDetailTab('payment')}
                                  className="px-2.5 py-1.5 bg-emerald-700 text-white rounded-lg font-bold cursor-pointer"
                                >
                                  تسجيل السداد
                                </button>
                              </div>
                            </div>
                          )}

                          {validationError && (
                            <p className="text-xs font-bold text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                              {validationError}
                            </p>
                          )}

                          {/* زر: إعادة التقاط + زر: اعتماد القراءة */}
                          <div className="grid grid-cols-2 gap-3">
                            <button
                              type="button"
                              onClick={handleRecapture}
                              className="min-h-[48px] py-3 px-4 bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 text-sm font-bold rounded-xl transition-colors inline-flex items-center justify-center gap-2 cursor-pointer"
                            >
                              <RotateCcw className="w-4 h-4" />
                              إعادة التقاط
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleApproveReadingOnly()}
                              disabled={
                                isSubmittingAction ||
                                !hasPhotoOrManualReason ||
                                activeFinalReading === null ||
                                Boolean(activeApprovedSession)
                              }
                              className="min-h-[48px] py-3 px-4 bg-blue-600 hover:bg-blue-700 disabled:bg-slate-200 disabled:text-slate-500 text-white text-sm font-bold rounded-xl transition-colors inline-flex items-center justify-center gap-2 cursor-pointer"
                            >
                              {isSubmittingAction ? 'جاري الاعتماد...' : 'اعتماد القراءة'}
                            </button>
                          </div>
                        </>
                      ) : (
                        <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-xs font-medium text-amber-900">
                          صلاحيتك الحالية مخصصة للتحصيل فقط بدون تسجيل قراءات. يمكنك الانتقال لتبويب «السداد».
                        </div>
                      )}
                    </div>
                  )}

                  {/* تاب 2 — الفاتورة */}
                  {activeDetailTab === 'invoice' && (
                    <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-3 text-sm">
                      {isViewingLatestSavedReading && latestApprovedForSelected && (
                        <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-200 text-xs font-bold text-teal-900">
                          <span className="font-mono-nums">
                            آخر قراءة محفوظة: {latestApprovedForSelected.previousReading} ←{' '}
                            {latestApprovedForSelected.currentReading}
                          </span>
                          <span className="text-slate-500 font-medium">
                            {new Date(latestApprovedForSelected.recordedAt).toLocaleString('ar-YE')}
                          </span>
                        </div>
                      )}

                      <div className="flex justify-between items-center py-1">
                        <span className="text-slate-600">الاستهلاك المحسوب</span>
                        <span className="font-mono-nums font-bold text-slate-900">
                          {isViewingLatestSavedReading
                            ? latestApprovedForSelected!.isClosedHouseZero
                              ? '0 ك.و.س (بيت مغلق)'
                              : formatKwh(smsConsumptionKwh)
                            : isClosedHouseZero
                              ? '0 ك.و.س (بيت مغلق)'
                              : formatKwh(smsConsumptionKwh)}
                        </span>
                      </div>

                      <div className="flex justify-between items-center py-1">
                        <span className="text-slate-600">
                          مبلغ الاستهلاك ({formatCompactYer(smsKwhPriceYer)} / ك.و.س)
                        </span>
                        <span className="font-mono-nums font-bold text-slate-900">
                          {formatYer(smsCurrentBillYer)}
                        </span>
                      </div>

                      <div className="flex justify-between items-center py-1">
                        <span className="text-slate-600">
                          الفاتورة الحالية (ثابتة لا تتغير بالسداد)
                        </span>
                        <span className="font-mono-nums font-bold text-teal-800">
                          {formatYer(invoiceTabCurrentInvoiceYer)}
                        </span>
                      </div>

                      {(permissions.canViewDebts || cashPaidYer > 0 || alreadyPaidOnLatestYer > 0) && (
                        <>
                          <div className="flex justify-between items-center py-1">
                            <span className="text-slate-600">المتأخرات القديمة المتبقية</span>
                            <span className="font-mono-nums font-semibold text-slate-900">
                              {formatYer(invoiceTabOldArrearsYer)}
                            </span>
                          </div>

                          <div className="flex justify-between items-center py-1">
                            <span className="text-slate-600">متأخرات الدورة الحالية المتبقية</span>
                            <span className="font-mono-nums font-semibold text-slate-900">
                              {formatYer(invoiceTabCurrentCycleArrearsYer)}
                            </span>
                          </div>

                          <div className="flex justify-between items-center py-1 text-emerald-700 font-semibold">
                            <span>المدفوع مسبقاً بعد القراءة</span>
                            <span className="font-mono-nums">
                              {formatYer(invoiceTabAlreadyPaidYer)}
                            </span>
                          </div>

                          {permissions.canCollectCash && cashPaidYer > 0 && (
                            <div className="flex justify-between items-center py-1 text-emerald-700 font-bold">
                              <span>المدفوع نقداً في السند الحالي</span>
                              <span className="font-mono-nums" dir="ltr">
                                - {formatYer(cashPaidYer)}
                              </span>
                            </div>
                          )}

                          <div className="border-t border-slate-200 pt-3 flex justify-between items-center text-base font-extrabold">
                            <span className="text-slate-900">المتبقي النهائي بعد السداد</span>
                            <span className="font-mono-nums text-teal-800 text-lg">
                              {formatYer(smsRemainingBalanceYer)}
                            </span>
                          </div>

                          {(selectedSubscriberBreakdown?.creditBalanceYer ?? 0) > 0 && (
                            <div className="flex justify-between items-center text-xs font-bold text-emerald-700 pt-1">
                              <span>رصيد دائن للمشترك</span>
                              <span className="font-mono-nums">
                                {formatYer(selectedSubscriberBreakdown!.creditBalanceYer)}
                              </span>
                            </div>
                          )}

                          {cashPaidYer > totalBeforeCashYer && (
                            <p className="text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                              تنبيه: المبلغ المدفوع ({formatYer(cashPaidYer)}) أكبر من الإجمالي ({formatYer(totalBeforeCashYer)}).
                            </p>
                          )}
                        </>
                      )}

                      {permissions.canSendInvoices && (
                        <div className="pt-2 border-t border-slate-100 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          <a
                            href={getSmsInvoiceUrl(
                              selectedSubscriber.phone || '',
                              activeSmsText,
                            )}
                            className="min-h-[44px] px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-bold rounded-xl inline-flex items-center justify-center gap-2 cursor-pointer"
                          >
                            <MessageSquare className="w-4 h-4" />
                            <span>إرسال الفاتورة SMS</span>
                          </a>
                          <button
                            type="button"
                            onClick={copyInvoice}
                            className="min-h-[44px] px-4 py-2 bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 text-xs sm:text-sm font-bold rounded-xl inline-flex items-center justify-center gap-2 cursor-pointer"
                          >
                            <Copy className="w-4 h-4" />
                            <span>{copiedInvoice ? 'تم النسخ' : 'نسخ نص الفاتورة'}</span>
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {/* تاب 3 — السداد */}
                  {activeDetailTab === 'payment' && (
                    <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
                      {permissions.canCollectCash ? (
                        <>
                          <div>
                            <label className="block text-sm font-bold text-slate-800 mb-2">
                              سند قبض فوري — المدفوع نقداً (ر.ي)
                            </label>
                            <input
                              type="number"
                              inputMode="numeric"
                              min={0}
                              value={cashPaidInput}
                              onChange={(e) => {
                                setCashPaidInput(e.target.value);
                                setValidationError(null);
                              }}
                              placeholder="0 (اختياري)"
                              className="w-full min-h-[54px] px-4 py-3 text-2xl font-extrabold font-mono-nums placeholder:font-medium placeholder:text-sm border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-teal-600"
                            />
                          </div>

                          <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-2.5 text-sm">
                            <div className="flex justify-between items-center">
                              <span className="text-slate-600">الإجمالي المستحق قبل السداد</span>
                              <span className="font-mono-nums font-bold text-slate-900">
                                {formatYer(totalBeforeCashYer)}
                              </span>
                            </div>
                            <div className="flex justify-between items-center text-emerald-700 font-bold">
                              <span>المدفوع نقداً</span>
                              <span className="font-mono-nums" dir="ltr">
                                - {formatYer(cashPaidYer)}
                              </span>
                            </div>
                            <div className="border-t border-slate-200 pt-2.5 flex justify-between items-center">
                              <span className="font-extrabold text-slate-900">
                                المتبقي بعد السداد مباشرة
                              </span>
                              <span className="text-xl font-extrabold font-mono-nums text-teal-800">
                                {formatYer(smsRemainingBalanceYer)}
                              </span>
                            </div>
                          </div>

                          {cashPaidYer > totalBeforeCashYer && (
                            <p className="text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                              ملاحظة: المبلغ المدفوع أكبر من المستحق بفارق{' '}
                              <span className="font-mono-nums font-bold">
                                {formatYer(cashPaidYer - totalBeforeCashYer)}
                              </span>
                              .
                            </p>
                          )}

                          {permissions.canSendInvoices && (
                            <div className="pt-1 flex flex-wrap items-center justify-between gap-2">
                              <span className="text-xs text-slate-500">
                                {normalizeSmsPhone(selectedSubscriber.phone)
                                  ? `رقم المشترك: ${normalizeSmsPhone(selectedSubscriber.phone)}`
                                  : 'لا يوجد رقم مسجل — يمكنك اختيار المستلم من تطبيق الرسائل'}
                              </span>
                              <a
                                href={getSmsInvoiceUrl(
                                  selectedSubscriber.phone || '',
                                  paymentTabSmsText,
                                )}
                                className="min-h-[42px] px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold rounded-xl inline-flex items-center gap-2 cursor-pointer"
                              >
                                <MessageSquare className="w-4 h-4" />
                                <span>إرسال رسالة السداد SMS</span>
                              </a>
                            </div>
                          )}
                        </>
                      ) : (
                        <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-xs font-medium text-amber-900">
                          صلاحيتك الحالية لا تشمل استلام المدفوعات النقدية.
                        </div>
                      )}
                    </div>
                  )}

                  {/* تاب 4 — الرسائل والسندات */}
                  {activeDetailTab === 'messages' && (
                    <div className="space-y-4">
                      {permissions.canSendInvoices ? (
                        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setSelectedSmsType('reading')}
                              className={`min-h-[40px] px-3 py-1.5 text-xs font-bold border rounded-lg leading-snug cursor-pointer ${
                                selectedSmsType === 'reading'
                                  ? 'bg-teal-700 border-teal-700 text-white'
                                  : 'bg-white border-slate-300 text-slate-800 hover:bg-slate-50'
                              }`}
                            >
                              رسالة القراءة
                            </button>
                            <button
                              type="button"
                              onClick={() => setSelectedSmsType('payment')}
                              className={`min-h-[40px] px-3 py-1.5 text-xs font-bold border rounded-lg leading-snug cursor-pointer ${
                                selectedSmsType === 'payment'
                                  ? 'bg-teal-700 border-teal-700 text-white'
                                  : 'bg-white border-slate-300 text-slate-800 hover:bg-slate-50'
                              }`}
                            >
                              رسالة السداد
                            </button>
                            <button
                              type="button"
                              onClick={() => setSelectedSmsType('reminder')}
                              className={`min-h-[40px] px-3 py-1.5 text-xs font-bold border rounded-lg leading-snug cursor-pointer ${
                                selectedSmsType === 'reminder'
                                  ? 'bg-amber-600 border-amber-600 text-white'
                                  : 'bg-white border-amber-300 text-amber-900 hover:bg-amber-50'
                              }`}
                            >
                              تنبيه السداد المتأخر
                            </button>
                          </div>

                          <textarea
                            rows={3}
                            value={smsDraftText}
                            onChange={(e) => setSmsDraftText(e.target.value)}
                            className="w-full text-xs sm:text-sm text-slate-800 leading-relaxed bg-slate-50 border border-slate-200 rounded-xl p-3 focus:outline-none focus:ring-2 focus:ring-teal-600"
                          />

                          {!normalizeSmsPhone(selectedSubscriber.phone) && (
                            <p className="text-[11px] font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-1.5">
                              لا يوجد رقم هاتف مسجل لهذا المشترك — سيفتح تطبيق الرسائل بالنص جاهزاً لتحديد الرقم يدوياً.
                            </p>
                          )}

                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                            <a
                              href={getSmsInvoiceUrl(
                                selectedSubscriber.phone || '',
                                activeSmsText,
                              )}
                              className="min-h-[46px] px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-bold rounded-xl inline-flex items-center justify-center gap-2 cursor-pointer"
                            >
                              <MessageSquare className="w-4 h-4" />
                              إرسال رسالة SMS
                            </a>
                            <button
                              type="button"
                              onClick={copyInvoice}
                              className="min-h-[46px] px-4 py-2 bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 text-xs sm:text-sm font-bold rounded-xl inline-flex items-center justify-center gap-2 cursor-pointer"
                            >
                              <Copy className="w-4 h-4" />
                              {copiedInvoice ? 'تم النسخ' : 'نسخ نص الفاتورة'}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-xs font-medium text-amber-900">
                          صلاحيتك الحالية لا تشمل إرسال رسائل الفواتير.
                        </div>
                      )}

                      {/* Accordion مغلق افتراضياً — جدول سندات القبض المسجلة */}
                      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                        <button
                          type="button"
                          onClick={() => setReceiptsAccordionOpen((prev) => !prev)}
                          className="w-full min-h-[48px] px-4 py-3 flex items-center justify-between gap-2 text-right hover:bg-slate-50 transition-colors cursor-pointer"
                        >
                          <div className="flex flex-wrap items-center gap-2 text-xs sm:text-sm font-bold text-slate-900">
                            <span>
                              سندات القبض المسجلة ({myCollectorReceipts.length})
                            </span>
                            <span aria-hidden="true" className="text-slate-400">
                              ·
                            </span>
                            <span className="font-mono-nums text-emerald-800">
                              الإجمالي: {formatYer(myCollectorKpis.totalReceiptsYer)}
                            </span>
                          </div>
                          {receiptsAccordionOpen ? (
                            <ChevronUp className="w-4 h-4 text-slate-600 shrink-0" />
                          ) : (
                            <ChevronDown className="w-4 h-4 text-slate-600 shrink-0" />
                          )}
                        </button>

                        {receiptsAccordionOpen && (
                          <div className="border-t border-slate-200 overflow-x-auto max-h-[280px] overflow-y-auto">
                            <table className="w-full text-xs sm:text-sm text-right">
                              <thead className="bg-slate-50 text-slate-600 text-xs border-b border-slate-200 sticky top-0">
                                <tr>
                                  <th className="py-2.5 px-3 font-bold">رقم السند</th>
                                  <th className="py-2.5 px-3 font-bold">المشترك</th>
                                  <th className="py-2.5 px-3 font-bold">العداد</th>
                                  <th className="py-2.5 px-3 font-bold">المبلغ المقبوض</th>
                                  <th className="py-2.5 px-3 font-bold">المتبقي بعد السداد</th>
                                  <th className="py-2.5 px-3 font-bold">المحصّل</th>
                                  {permissions.canSendInvoices && (
                                    <th className="py-2.5 px-3 font-bold">رسالة SMS</th>
                                  )}
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100">
                                {myCollectorReceipts.slice(-100).map((rc) => {
                                  const isReversed = reversedPaymentIds.has(rc.id);
                                  const rcSub = effectiveSubscribers.find(
                                    (s) => s.id === rc.subscriberId,
                                  );
                                  const rcSmsText = buildArabicInvoiceMessage({
                                    subscriberName: rc.subscriberName,
                                    meterNumber: rc.meterNumber,
                                    previousReading: rcSub?.previousReading ?? 0,
                                    currentReading: rcSub?.currentReading ?? 0,
                                    consumptionKwh: 0,
                                    currentBillYer: 0,
                                    previousDebtYer: rcSub?.previousDebtYer ?? rc.remainingBalanceYer,
                                    totalDueYer: rc.amountPaidYer + rc.remainingBalanceYer,
                                    paidYer: rc.amountPaidYer,
                                    remainingBalanceYer: rc.remainingBalanceYer,
                                    stationName: state.station.stationName,
                                    messageType: 'payment',
                                  });
                                  return (
                                    <tr
                                      key={rc.id}
                                      className={`hover:bg-slate-50/70 ${
                                        isReversed ? 'bg-amber-50/50 opacity-85' : ''
                                      }`}
                                    >
                                      <td className="py-2.5 px-3 font-mono-nums font-extrabold text-teal-800 whitespace-nowrap">
                                        {rc.receiptNumber || rc.id}
                                        {isReversed && (
                                          <div className="text-[10px] font-bold text-amber-800 mt-0.5">
                                            معكوس بقيد عكسي
                                          </div>
                                        )}
                                      </td>
                                      <td className="py-2.5 px-3">
                                        <div className="font-bold text-slate-900">
                                          #{rc.subscriberId.replace(/^sub_/, '')} · {rc.subscriberName}
                                        </div>
                                        <div className="text-[11px] font-mono-nums text-slate-500">
                                          {new Date(rc.paidAt).toLocaleString('ar-YE')}
                                        </div>
                                      </td>
                                      <td className="py-2.5 px-3 font-mono-nums text-slate-700">
                                        {rc.meterNumber || '—'}
                                      </td>
                                      <td
                                        className={`py-2.5 px-3 font-mono-nums font-extrabold ${
                                          isReversed
                                            ? 'text-amber-700 line-through'
                                            : 'text-emerald-700'
                                        }`}
                                      >
                                        {formatYer(rc.amountPaidYer)}
                                      </td>
                                      <td className="py-2.5 px-3 font-mono-nums text-slate-700">
                                        {formatYer(rc.remainingBalanceYer)}
                                      </td>
                                      <td className="py-2.5 px-3 text-xs font-semibold text-teal-800">
                                        {rc.collectorName || resolvedCollectorName}
                                      </td>
                                      {permissions.canSendInvoices && (
                                        <td className="py-2.5 px-3 whitespace-nowrap">
                                          {!isReversed ? (
                                            <a
                                              href={getSmsInvoiceUrl(rcSub?.phone || '', rcSmsText)}
                                              className="min-h-[34px] px-2.5 py-1 bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-bold rounded-lg inline-flex items-center gap-1 cursor-pointer"
                                            >
                                              <MessageSquare className="w-3 h-3" />
                                              <span>SMS</span>
                                            </a>
                                          ) : (
                                            <span className="text-[11px] text-slate-400">—</span>
                                          )}
                                        </td>
                                      )}
                                    </tr>
                                  );
                                })}
                                {myCollectorReceipts.length === 0 && (
                                  <tr>
                                    <td
                                      colSpan={permissions.canSendInvoices ? 7 : 6}
                                      className="py-6 text-center text-xs text-slate-500"
                                    >
                                      لم تسجّل أي سندات قبض نقدية لمشتركيك بعد.
                                    </td>
                                  </tr>
                                )}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {/* الشريط السفلي الثابت (يُخفى في تبويب القراءة ويظهر في الفاتورة والسداد والرسائل) */}
          {activeDetailTab !== 'reading' && (
            <div className="shrink-0 bg-white border-t border-slate-200 px-3 sm:px-6 py-2.5 safe-bottom">
              <div className="max-w-4xl w-full mx-auto space-y-2">
                {validationError && (
                  <p className="text-xs font-bold text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                    {validationError}
                  </p>
                )}
                {(permissions.canRecordReadings || permissions.canCollectCash) && (
                  <button
                    type="submit"
                    disabled={isSubmittingAction}
                    className="w-full min-h-[48px] py-3 px-4 bg-teal-700 hover:bg-teal-800 disabled:bg-teal-700/70 disabled:cursor-wait text-white text-sm sm:text-base font-extrabold rounded-xl transition-colors cursor-pointer"
                  >
                    {isSubmittingAction ? 'جاري حفظ السند...' : 'حفظ السند وإغلاق'}
                  </button>
                )}
              </div>
            </div>
          )}
        </form>
      )}

      {/* Lower-Than-Previous Reading Modal */}
      {lowerModalOpen && selectedSubscriber && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 max-w-lg w-full max-h-[90dvh] overflow-y-auto p-4 sm:p-6 space-y-5 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-lg font-bold text-slate-900">
                  القراءة أقل من السابقة، اختر السبب:
                </h3>
                <p className="text-xs text-slate-600 mt-1">
                  السابقة:{' '}
                  <span className="font-mono-nums font-bold">
                    {prevReading}
                  </span>{' '}
                  ← الجديدة:{' '}
                  <span className="font-mono-nums font-bold">
                    {activeFinalReading}
                  </span>{' '}
                  · لن تُعتمد إلا بعد موافقة مدير المحطة
                </p>
              </div>
              <button
                type="button"
                onClick={() => setLowerModalOpen(false)}
                className="p-1.5 text-slate-500 hover:text-slate-800 rounded-lg cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form
              onSubmit={handleConfirmLowerReadingModal}
              className="space-y-4"
            >
              <div className="space-y-2">
                {(
                  [
                    'meter_replaced',
                    'meter_reset',
                    'previous_error',
                  ] as LowerReadingReason[]
                ).map((key) => (
                  <label
                    key={key}
                    className={`flex items-center gap-3 p-3 rounded-xl border cursor-pointer transition-colors ${
                      lowerReason === key
                        ? 'border-teal-600 bg-teal-50/70'
                        : 'border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <input
                      type="radio"
                      name="lowerReason"
                      checked={lowerReason === key}
                      onChange={() => setLowerReason(key)}
                      className="accent-teal-700"
                    />
                    <span className="text-sm font-medium text-slate-900">
                      {LOWER_REASON_LABELS[key]}
                    </span>
                  </label>
                ))}
              </div>

              {lowerReason === 'meter_replaced' && (
                <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        رقم العداد الجديد
                      </label>
                      <input
                        type="text"
                        value={newMeterNumberInput}
                        onChange={(e) => setNewMeterNumberInput(e.target.value)}
                        placeholder="أدخل رقم العداد الجديد"
                        className="w-full min-h-[46px] px-3 py-2 text-base sm:text-lg font-bold font-mono-nums placeholder:font-medium placeholder:text-sm border border-slate-300 rounded-lg bg-white"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        القراءة الافتتاحية للعداد الجديد
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min={0}
                        value={openingReadingInput}
                        onChange={(e) => setOpeningReadingInput(e.target.value)}
                        className="w-full min-h-[46px] px-3 py-2 text-base sm:text-lg font-bold font-mono-nums border border-slate-300 rounded-lg bg-white"
                      />
                    </div>
                  </div>

                  <div>
                    <input
                      ref={newMeterCameraInputRef}
                      type="file"
                      accept="image/*"
                      capture="environment"
                      onChange={handleNewMeterPhotoUpload}
                      className="hidden"
                    />
                    <button
                      type="button"
                      onClick={() => newMeterCameraInputRef.current?.click()}
                      className="w-full min-h-[42px] px-3 py-2 text-xs font-bold bg-slate-900 hover:bg-slate-800 text-white rounded-lg inline-flex items-center justify-center gap-2 cursor-pointer"
                    >
                      <Camera className="w-4 h-4" />
                      {newMeterPhotoUrl
                        ? `تم تصوير العداد الجديد (${newMeterPhotoKb} KB) — تغيير`
                        : 'تصوير العداد الجديد (إلزامي)'}
                    </button>
                    {newMeterPhotoUrl && (
                      <img
                        src={newMeterPhotoUrl}
                        alt="صورة العداد الجديد"
                        referrerPolicy="no-referrer"
                        className="mt-2 h-28 w-full object-cover rounded-lg border border-slate-300"
                      />
                    )}
                  </div>
                </div>
              )}

              {lowerModalError && (
                <p className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                  {lowerModalError}
                </p>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setLowerModalOpen(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingAction}
                  className="px-5 py-2 text-xs font-bold text-white bg-teal-700 hover:bg-teal-800 disabled:bg-teal-700/70 rounded-lg cursor-pointer"
                >
                  {isSubmittingAction ? 'جاري الإرسال...' : 'إرسال للمدير وانتظار الموافقة'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
