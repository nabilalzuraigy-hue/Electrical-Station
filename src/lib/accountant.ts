import * as XLSX from 'xlsx';
import {
  collection,
  doc,
  getDoc,
  getDocFromCache,
  getDocFromServer,
  getDocs,
  getDocsFromCache,
  getDocsFromServer,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  db,
  formatFirestoreUserMessage,
  normalizeCodeForHash,
} from './firebase';
import {
  allocatePaymentCycleSplits,
  computeSubscriberStatement,
  formatOfficeAccountantDisplayName,
  isHamedAlRadamiName,
  isHameedAdadCollectorName,
  normalizeArabicMatchText,
  normalizeCollectorIdentityCode,
  orderStationCollectorsFiveSlots,
  reconcileSubscribersWithFullLedger,
  stripOfficeRoleSuffix,
} from './reconcileStation';
import { idbGet, idbSet } from './indexedDbCache';
import { cloudAdminRegisterIssuedCode } from './cloudAdminStore';
import {
  claimCanonicalReceiptSequence,
  compareChronologicalAsc,
  getRecordReceiptSeq,
  reserveLocalReceiptSequence,
  resolveReceiptSequenceForSync,
  setLocalReceiptCounterFloor,
} from './receiptSequence';

import {
  normalizeDigits,
  normalizeYemeniPhone,
  isValidYemeni9DigitPhone,
} from './testMode';
import {
  PAYMENT_METHOD_LABELS,
  type AccountantProfile,
  type CollectorCollectionSlot,
  type CollectorProfile,
  type DailyReconciliationSummary,
  type LedgerEntry,
  type MeterReading,
  type PaymentMethod,
  type PaymentReceipt,
  type StationPaymentRecord,
  type Subscriber,
  type TestSubscriberRecord,
  type UnifiedDailyReceiptRow,
} from '../types/station';

const IDB_PAYMENTS_PREFIX = 'station_payments_v1_';
const IDB_LEDGER_PREFIX = 'station_ledger_v1_';
const IDB_ACCOUNTANTS_PREFIX = 'station_accountants_v1_';

function getSafeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120) || `id_${Date.now()}`;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, ms);
    promise
      .then((val) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(val);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      });
  });
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 8000,
): Promise<Response> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await fetch(url, {
      ...init,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function getDocServerWithFallback(
  ref: ReturnType<typeof doc>,
  timeoutMs = 2000,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      getDocFromServer(ref),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('server_timeout')), timeoutMs);
      }),
    ]);
  } catch {
    return withTimeout(
      getDocFromCache(ref).catch(() => null),
      1000,
      null,
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function ensureStationExistsForManagerInFirestore(params: {
  stationId: string;
  stationName: string;
  managerCode?: string;
}): Promise<void> {
  const mgrCode = params.managerCode ? normalizeCodeForHash(params.managerCode) : '';
  if (!mgrCode) return;
  const safeStationId = getSafeId(params.stationId);
  try {
    const stRef = doc(db, 'stations', safeStationId);
    const snap = await getDocServerWithFallback(stRef);
    if (snap && snap.exists()) return;
    await setDoc(stRef, {
      stationName: (params.stationName || 'المحطة').trim().slice(0, 120) || 'المحطة',
      kwhPriceYer: 0,
      minimumFeeYer: 0,
      mainGeneratorKwh: 0,
      licenseCode: mgrCode,
      licenseStatus: 'active',
      maxCollectors: 25,
      maxSubscribers: 10000,
      ownerUid: 'developer_admin',
      aiPhotoVerificationEnabled: true,
      managerCode: mgrCode,
      updatedAt: serverTimestamp(),
    });
  } catch {
    // Non-blocking fallback
  }
}

async function syncSubscriberAccountingDocToFirestore(params: {
  stationId: string;
  subscriber: Subscriber | TestSubscriberRecord;
  isTest?: boolean;
  updateFields: Record<string, unknown>;
  fullOverrides?: Record<string, unknown>;
  managerCode?: string;
  accountantId?: string;
  accountantCode?: string;
}): Promise<void> {
  const safeStationId = getSafeId(params.stationId);
  const subNum = getSubscriberNumber(params.subscriber);
  const targetColl = params.isTest ? 'test_subscribers' : 'subscribers';
  const subRef = doc(db, 'stations', safeStationId, targetColl, params.subscriber.id);
  const mgrCode = params.managerCode ? normalizeCodeForHash(params.managerCode) : '';
  const accCode = params.accountantCode ? normalizeCodeForHash(params.accountantCode) : '';
  const nowIso = new Date().toISOString();

  if (params.isTest) {
    const fullTestPayload: Record<string, unknown> = {
      id: params.subscriber.id,
      subscriberNumber: subNum,
      meterNumber: String(params.subscriber.meterNumber ?? '').trim().slice(0, 40),
      subscriberName:
        String(params.subscriber.subscriberName ?? '').trim().slice(0, 120) ||
        `تجربة ${subNum}`,
      phone: String(params.subscriber.phone ?? '').trim().slice(0, 25),
      previousReading: Math.max(0, Number(params.subscriber.previousReading) || 0),
      currentReading: Math.max(0, Number(params.subscriber.currentReading) || 0),
      previousDebtYer: Math.max(0, Number(params.subscriber.previousDebtYer) || 0),
      creditBalanceYer: Math.max(0, Number(params.subscriber.creditBalanceYer) || 0),
      zoneStreet: String(params.subscriber.zoneStreet ?? '').trim().slice(0, 120) || 'حارة التجربة',
      sequenceOrder: Math.max(1, Math.round(Number(params.subscriber.sequenceOrder) || 1)),
      updatedAt: nowIso,
      ...params.updateFields,
      ...(params.fullOverrides ?? {}),
      ...(mgrCode ? { managerCode: mgrCode } : {}),
      ...(params.accountantId ? { accountantId: params.accountantId } : {}),
      ...(accCode ? { accountantCode: accCode } : {}),
    };
    await setDoc(subRef, fullTestPayload, { merge: true });
    return;
  }

  const snap = await getDocServerWithFallback(subRef);
  const existingData = snap && snap.exists() ? (snap.data() as Record<string, unknown>) : null;
  const hasValidExisting = Boolean(
    existingData && String(existingData.subscriberName ?? '').trim().length >= 2,
  );

  const authFields: Record<string, unknown> =
    params.accountantId || accCode
      ? {
          ...(params.accountantId ? { accountantId: params.accountantId } : {}),
          ...(accCode ? { accountantCode: accCode } : {}),
        }
      : mgrCode
        ? { managerCode: mgrCode }
        : {};

  if (hasValidExisting) {
    await updateDoc(subRef, {
      ...params.updateFields,
      ...authFields,
      updatedAt: serverTimestamp(),
    });
    return;
  }

  const prevRd = Math.max(0, Number(params.subscriber.previousReading) || 0);
  const curRd = Math.max(prevRd, Number(params.subscriber.currentReading) || prevRd);
  const cleanName =
    String(params.subscriber.subscriberName ?? '').trim().slice(0, 120) ||
    `مشترك ${subNum}`;
  const cleanMeter = String(params.subscriber.meterNumber ?? '').trim().slice(0, 40);

  const fullRealPayload: Record<string, unknown> = {
    subscriberNumber: subNum,
    meterNumber: cleanMeter,
    needsMeterNumberCompletion: Boolean(!cleanMeter),
    needsMeterReview: Boolean(params.subscriber.needsMeterReview),
    subscriberName: cleanName.length >= 2 ? cleanName : `مشترك ${subNum}`,
    phone: String(params.subscriber.phone ?? '').trim().slice(0, 25),
    previousReading: prevRd,
    currentReading: curRd,
    previousDebtYer: Math.max(0, Number(params.subscriber.previousDebtYer) || 0),
    creditBalanceYer: Math.max(0, Number(params.subscriber.creditBalanceYer) || 0),
    zoneStreet: String(params.subscriber.zoneStreet ?? '').trim().slice(0, 120) || 'شارع عام',
    sequenceOrder: Math.max(1, Math.min(100000, Math.round(Number(params.subscriber.sequenceOrder) || 1))),
    ...params.updateFields,
    ...(params.fullOverrides ?? {}),
    ...authFields,
    updatedAt: serverTimestamp(),
  };
  await setDoc(subRef, fullRealPayload);
}

async function sha256Hex(raw: string): Promise<string> {
  const data = new TextEncoder().encode(raw);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function computeAccountantPhoneHash(phone: string): Promise<string> {
  return sha256Hex(`acc_phone:${normalizeYemeniPhone(phone)}`);
}

export async function computeAccountantPasswordVerifier(
  salt: string,
  password: string,
): Promise<string> {
  return sha256Hex(`acc_pw:${salt}:${password}`);
}

export function getSubscriberNumber(sub: Pick<Subscriber, 'id' | 'subscriberNumber'>): string {
  if (sub.subscriberNumber && sub.subscriberNumber.trim()) {
    return sub.subscriberNumber.trim();
  }
  return sub.id.replace(/^sub_/, '').replace(/^test_/, '');
}

export function sortSubscribersByRule0<T>(list: T[]): T[] {
  return [...list];
}

export function withComputedMeterFlags(subscribers: Subscriber[]): Subscriber[] {
  const meterCounts = new Map<string, number>();
  for (const s of subscribers) {
    const m = (s.meterNumber || '').trim();
    if (m) meterCounts.set(m, (meterCounts.get(m) ?? 0) + 1);
  }
  return subscribers.map((s) => {
    const m = (s.meterNumber || '').trim();
    const needsMeterNumberCompletion = !m;
    const needsMeterReview = Boolean(m && (meterCounts.get(m) ?? 0) > 1);
    if (
      s.needsMeterNumberCompletion === needsMeterNumberCompletion &&
      s.needsMeterReview === needsMeterReview
    ) {
      return s;
    }
    return {
      ...s,
      needsMeterNumberCompletion,
      needsMeterReview,
    };
  });
}

export function matchesSubscriberSearch(
  sub: Pick<Subscriber, 'id' | 'subscriberNumber' | 'meterNumber' | 'subscriberName' | 'phone' | 'zoneStreet'>,
  rawQuery: string,
): boolean {
  const q = normalizeDigits(rawQuery).toLowerCase();
  if (!q) return true;
  const subNum = getSubscriberNumber(sub).toLowerCase();
  const meter = (sub.meterNumber || '').toLowerCase();
  const name = (sub.subscriberName || '').toLowerCase();
  const phone = normalizeYemeniPhone(sub.phone || '').toLowerCase();
  const zone = (sub.zoneStreet || '').toLowerCase();
  return (
    subNum.includes(q) ||
    meter.includes(q) ||
    name.includes(q) ||
    phone.includes(q) ||
    zone.includes(q)
  );
}

function isPendingAccountingItem(item: {
  syncStatus?: 'synced' | 'pending';
  serverSynced?: boolean;
  firestoreSynced?: boolean;
}): boolean {
  return item.syncStatus === 'pending' || item.firestoreSynced === false;
}

export function mergePaymentLists(
  remote: StationPaymentRecord[],
  local: StationPaymentRecord[],
): StationPaymentRecord[] {
  const map = new Map<string, StationPaymentRecord>();
  remote.forEach((p) => {
    map.set(p.id, { ...p, firestoreSynced: p.firestoreSynced ?? true });
  });
  local.forEach((p) => {
    const existing = map.get(p.id);
    if (!existing || isPendingAccountingItem(p)) {
      map.set(
        p.id,
        existing
          ? {
              ...existing,
              ...p,
              syncStatus:
                p.syncStatus === 'pending' ? 'pending' : existing.syncStatus,
              serverSynced: existing.serverSynced ?? p.serverSynced,
              firestoreSynced: existing.firestoreSynced ?? p.firestoreSynced,
            }
          : p,
      );
    }
  });
  return Array.from(map.values()).sort((a, b) =>
    compareChronologicalAsc(a.paidAt, b.paidAt, getRecordReceiptSeq(a), getRecordReceiptSeq(b), a.id, b.id),
  );
}

export function mergeLedgerLists(
  remote: LedgerEntry[],
  local: LedgerEntry[],
): LedgerEntry[] {
  const map = new Map<string, LedgerEntry>();
  remote.forEach((l) => {
    map.set(l.id, { ...l, firestoreSynced: l.firestoreSynced ?? true });
  });
  local.forEach((l) => {
    const existing = map.get(l.id);
    if (!existing || isPendingAccountingItem(l)) {
      map.set(
        l.id,
        existing
          ? {
              ...existing,
              ...l,
              syncStatus:
                l.syncStatus === 'pending' ? 'pending' : existing.syncStatus,
              serverSynced: existing.serverSynced ?? l.serverSynced,
              firestoreSynced: existing.firestoreSynced ?? l.firestoreSynced,
            }
          : l,
      );
    }
  });
  return Array.from(map.values()).sort((a, b) =>
    compareChronologicalAsc(a.date || a.createdAt, b.date || b.createdAt, undefined, undefined, a.id, b.id),
  );
}

async function loadStationClearCutoffFromIdb(safeId: string): Promise<string> {
  try {
    const st = await idbGet<{
      station?: {
        foundationalExcelUploaded?: boolean;
        foundationalClearedAt?: string;
        foundationalExcelUploadedAt?: string;
      };
    }>(`station_state_v3_${safeId}`);
    const station = st?.station;
    if (!station || station.foundationalExcelUploaded !== false || !station.foundationalClearedAt) {
      return '';
    }
    const clr = String(station.foundationalClearedAt);
    const up = String(station.foundationalExcelUploadedAt ?? '');
    if (up && up > clr) return '';
    return clr;
  } catch {
    return '';
  }
}

export async function loadStationAccountingLocal(stationId: string): Promise<{
  payments: StationPaymentRecord[];
  ledger: LedgerEntry[];
  accountants: AccountantProfile[];
}> {
  const safeId = getSafeId(stationId);
  const [payments, ledger, accountants, clearCutoff] = await Promise.all([
    idbGet<StationPaymentRecord[]>(`${IDB_PAYMENTS_PREFIX}${safeId}`),
    idbGet<LedgerEntry[]>(`${IDB_LEDGER_PREFIX}${safeId}`),
    idbGet<AccountantProfile[]>(`${IDB_ACCOUNTANTS_PREFIX}${safeId}`),
    loadStationClearCutoffFromIdb(safeId),
  ]);
  const rawPayments = payments ?? [];
  const rawLedger = ledger ?? [];
  if (!clearCutoff) {
    return {
      payments: rawPayments,
      ledger: rawLedger,
      accountants: accountants ?? [],
    };
  }
  const filteredPayments = rawPayments.filter(
    (p) => Boolean(String(p.paidAt ?? '').trim()) && String(p.paidAt ?? '') > clearCutoff,
  );
  const filteredLedger = rawLedger.filter((l) => {
    const ts = String(l.date || l.createdAt || '').trim();
    return Boolean(ts) && ts > clearCutoff;
  });
  if (filteredPayments.length !== rawPayments.length || filteredLedger.length !== rawLedger.length) {
    void Promise.all([
      idbSet(`${IDB_PAYMENTS_PREFIX}${safeId}`, filteredPayments),
      idbSet(`${IDB_LEDGER_PREFIX}${safeId}`, filteredLedger),
    ]);
  }
  return {
    payments: filteredPayments,
    ledger: filteredLedger,
    accountants: accountants ?? [],
  };
}

export async function saveStationAccountingLocal(
  stationId: string,
  data: {
    payments?: StationPaymentRecord[];
    ledger?: LedgerEntry[];
    accountants?: AccountantProfile[];
  },
): Promise<void> {
  const safeId = getSafeId(stationId);
  await Promise.all([
    data.payments !== undefined
      ? idbSet(`${IDB_PAYMENTS_PREFIX}${safeId}`, data.payments)
      : Promise.resolve(),
    data.ledger !== undefined
      ? idbSet(`${IDB_LEDGER_PREFIX}${safeId}`, data.ledger)
      : Promise.resolve(),
    data.accountants !== undefined
      ? idbSet(`${IDB_ACCOUNTANTS_PREFIX}${safeId}`, data.accountants)
      : Promise.resolve(),
  ]);
}

export async function countPendingAccountingLocal(stationId: string): Promise<number> {
  const local = await loadStationAccountingLocal(stationId);
  const pendingPayments = local.payments.filter(isPendingAccountingItem).length;
  const pendingLedger = local.ledger.filter(isPendingAccountingItem).length;
  return pendingPayments + pendingLedger;
}

export function checkDuplicatePaymentTransaction(params: {
  existingPayments: StationPaymentRecord[];
  transactionRef: string;
  subscriberNumber: string;
  meterNumber: string;
  amountPaidYer: number;
}): boolean {
  const ref = normalizeDigits(params.transactionRef).toLowerCase();
  if (!ref) return false;
  const subNum = normalizeDigits(params.subscriberNumber).toLowerCase();
  const meter = normalizeDigits(params.meterNumber).toLowerCase();
  const amt = Math.round(Number(params.amountPaidYer) || 0);

  return params.existingPayments.some((p) => {
    if (p.isReversal) return false;
    const pRef = normalizeDigits(p.transactionRef).toLowerCase();
    const pSub = normalizeDigits(p.subscriberNumber).toLowerCase();
    const pMeter = normalizeDigits(p.meterNumber).toLowerCase();
    const pAmt = Math.round(Number(p.amountPaidYer) || 0);
    return (
      pRef === ref &&
      pSub === subNum &&
      pMeter === meter &&
      Math.abs(pAmt - amt) < 0.5
    );
  });
}

export async function recordManualPayment(params: {
  stationId: string;
  subscriber: Subscriber | TestSubscriberRecord;
  amountPaidYer: number;
  method: PaymentMethod;
  transactionRef?: string;
  notes?: string;
  recordedByRole: 'accountant' | 'manager';
  recordedByName: string;
  accountantId?: string;
  accountantCode?: string;
  managerCode?: string;
  staffToken?: string;
  isTest?: boolean;
  existingPayments: StationPaymentRecord[];
  existingLedger: LedgerEntry[];
  readings?: MeterReading[];
  receipts?: PaymentReceipt[];
}): Promise<{
  payment: StationPaymentRecord;
  ledgerEntry: LedgerEntry;
  updatedDebtYer: number;
  updatedCreditBalanceYer: number;
}> {
  const amount = Math.round(Number(params.amountPaidYer) || 0);
  if (!(amount > 0)) {
    throw new Error('يرجى إدخال مبلغ سداد صحيح أكبر من الصفر.');
  }

  const ref = normalizeDigits(params.transactionRef || '');
  if (params.method !== 'cash' && !ref) {
    throw new Error('رقم العملية إلزامي لجميع وسائل الدفع غير النقدية.');
  }

  const subNumber = getSubscriberNumber(params.subscriber);
  const meter = (params.subscriber.meterNumber || '').trim();

  if (
    ref &&
    checkDuplicatePaymentTransaction({
      existingPayments: params.existingPayments,
      transactionRef: ref,
      subscriberNumber: subNumber,
      meterNumber: meter,
      amountPaidYer: amount,
    })
  ) {
    throw new Error('هذا السند مستخدم من قبل');
  }

  const safeStationId = getSafeId(params.stationId);
  const nowIso = new Date().toISOString();
  const paymentId = `pay_${subNumber}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const ledgerId = `led_${subNumber}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const isCloudOnly = !params.staffToken || params.staffToken.startsWith('cloud_');
  const accCode = params.accountantCode
    ? normalizeCodeForHash(params.accountantCode)
    : '';

  const currentStmt = computeSubscriberStatement({
    subscriber: params.subscriber,
    subscriberNumber: subNumber,
    subscriberId: params.subscriber.id,
    ledgerEntries: params.existingLedger,
    readings: params.readings ?? [],
    receipts: params.receipts ?? [],
    payments: params.existingPayments,
    isTest: Boolean(params.isTest),
  });
  const debtBefore = Math.max(0, currentStmt.finalDebtYer);
  const creditBefore = Math.max(0, currentStmt.finalCreditBalanceYer);
  const netAfter = debtBefore - creditBefore - amount;
  const debtAfter = Math.max(0, Math.round(netAfter));
  const creditAfter = Math.max(0, Math.round(-netAfter));

  const onlineNow = typeof navigator === 'undefined' || navigator.onLine !== false;
  let seqMeta: { receiptSeq: number; receiptNumber: string; receiptProvisional: boolean } | null = null;
  if (!params.isTest) {
    seqMeta = onlineNow
      ? await claimCanonicalReceiptSequence({
          stationId: safeStationId,
          staffToken: params.staffToken,
          receipts: params.receipts,
          payments: params.existingPayments,
          managerCode: params.managerCode,
          accountantId: params.accountantId,
          accountantCode: accCode,
          updatedBy: params.recordedByName,
        })
      : reserveLocalReceiptSequence({
          stationId: safeStationId,
          receipts: params.receipts,
          payments: params.existingPayments,
          provisional: true,
        });
  } else {
    seqMeta = reserveLocalReceiptSequence({
      stationId: `test_${safeStationId}`,
      payments: params.existingPayments.filter((p) => p.isTest),
      provisional: false,
    });
  }

  const payment: StationPaymentRecord = {
    id: paymentId,
    stationId: safeStationId,
    subscriberId: params.subscriber.id,
    subscriberNumber: subNumber,
    meterNumber: meter,
    subscriberName: params.subscriber.subscriberName,
    amountPaidYer: amount,
    method: params.method,
    transactionRef: ref,
    ...(params.notes?.trim() ? { notes: params.notes.trim().slice(0, 300) } : {}),
    recordedByRole: params.recordedByRole,
    recordedByName: params.recordedByName,
    ...(accCode ? { accountantCode: accCode } : {}),
    ...(seqMeta
      ? {
          receiptSeq: seqMeta.receiptSeq,
          receiptNumber: seqMeta.receiptNumber,
          receiptProvisional: seqMeta.receiptProvisional,
        }
      : {}),
    paidAt: nowIso,
    balanceBeforeYer: debtBefore,
    balanceAfterYer: debtAfter,
    ...(creditAfter > creditBefore
      ? { creditAddedYer: Math.round(creditAfter - creditBefore) }
      : {}),
    ...(params.isTest ? { isTest: true } : {}),
    syncStatus: 'pending',
    ...(isCloudOnly ? {} : { serverSynced: false }),
    firestoreSynced: false,
  };

  const methodLabel = PAYMENT_METHOD_LABELS[params.method];
  const ledgerEntry: LedgerEntry = {
    id: ledgerId,
    stationId: safeStationId,
    subscriberId: params.subscriber.id,
    subscriberNumber: subNumber,
    meterNumber: meter,
    subscriberName: params.subscriber.subscriberName,
    entryType: 'payment',
    date: nowIso,
    description: `سداد ${methodLabel}${payment.receiptNumber ? ` (سند #${payment.receiptNumber})` : ''}${ref ? ` (رقم العملية: ${ref})` : ''}${params.notes?.trim() ? ` · ${params.notes.trim()}` : ''}`,
    debitYer: 0,
    creditYer: amount,
    balanceAfterYer: debtAfter,
    creditBalanceAfterYer: creditAfter,
    refId: paymentId,
    method: params.method,
    ...(ref ? { transactionRef: ref } : {}),
    createdBy: params.recordedByName,
    ...(accCode ? { accountantCode: accCode } : {}),
    createdAt: nowIso,
    ...(params.isTest ? { isTest: true } : {}),
    syncStatus: 'pending',
    ...(isCloudOnly ? {} : { serverSynced: false }),
    firestoreSynced: false,
  };

  // Persist locally immediately (even when completely offline)
  if (!params.isTest) {
    await saveStationAccountingLocal(safeStationId, {
      payments: [...params.existingPayments, payment],
      ledger: [...params.existingLedger, ledgerEntry],
    });
  }

  if (!onlineNow) {
    return {
      payment,
      ledgerEntry,
      updatedDebtYer: debtAfter,
      updatedCreditBalanceYer: creditAfter,
    };
  }

  const fsSubName =
    String(params.subscriber.subscriberName ?? '').trim().slice(0, 120) ||
    `مشترك #${subNumber}`;

  // Persist to Backend API first when online
  let serverSaved = false;
  if (!isCloudOnly && params.staffToken) {
    try {
      const resp = await fetchWithTimeout(
        `/api/stations/${encodeURIComponent(safeStationId)}/payments`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${params.staffToken}`,
          },
          body: JSON.stringify({
            payment,
            ledgerEntry,
            updatedDebtYer: debtAfter,
            updatedCreditBalanceYer: creditAfter,
          }),
        },
        7500,
      );
      if (resp.ok) {
        serverSaved = true;
        const serverJson = (await resp.json().catch(() => null)) as {
          payment?: { receiptSeq?: number; receiptNumber?: string };
        } | null;
        if (
          !params.isTest &&
          typeof serverJson?.payment?.receiptSeq === 'number' &&
          serverJson.payment.receiptSeq >= 1
        ) {
          payment.receiptSeq = serverJson.payment.receiptSeq;
          payment.receiptNumber =
            serverJson.payment.receiptNumber || payment.receiptNumber;
          payment.receiptProvisional = false;
          setLocalReceiptCounterFloor(safeStationId, serverJson.payment.receiptSeq);
        }
      } else if (resp.status === 409) {
        const d = (await resp.json().catch(() => ({}))) as { error?: string };
        if (!params.isTest) {
          await saveStationAccountingLocal(safeStationId, {
            payments: params.existingPayments,
            ledger: params.existingLedger,
          });
        }
        throw new Error(d.error || 'هذا السند مستخدم من قبل');
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('مستخدم من قبل')) {
        throw err;
      }
    }
  }

  // Persist to Firestore
  const fsPayment: Record<string, unknown> = {
    id: payment.id,
    stationId: safeStationId,
    subscriberId: payment.subscriberId,
    subscriberNumber: payment.subscriberNumber,
    meterNumber: payment.meterNumber,
    subscriberName: fsSubName,
    amountPaidYer: payment.amountPaidYer,
    method: payment.method,
    transactionRef: payment.transactionRef,
    ...(payment.notes ? { notes: payment.notes } : {}),
    recordedByRole: payment.recordedByRole,
    recordedByName: payment.recordedByName || 'المحاسب',
    ...(typeof payment.receiptSeq === 'number' && payment.receiptSeq >= 1
      ? { receiptSeq: payment.receiptSeq }
      : {}),
    ...(payment.receiptNumber ? { receiptNumber: payment.receiptNumber } : {}),
    ...(typeof payment.receiptProvisional === 'boolean'
      ? { receiptProvisional: false }
      : {}),
    paidAt: payment.paidAt,
    balanceBeforeYer: payment.balanceBeforeYer,
    balanceAfterYer: payment.balanceAfterYer,
    ...(payment.creditAddedYer ? { creditAddedYer: payment.creditAddedYer } : {}),
    ...(params.isTest ? { isTest: true } : {}),
    createdAt: nowIso,
  };
  const fsLedger: Record<string, unknown> = {
    id: ledgerEntry.id,
    stationId: safeStationId,
    subscriberId: ledgerEntry.subscriberId,
    subscriberNumber: ledgerEntry.subscriberNumber,
    meterNumber: ledgerEntry.meterNumber,
    subscriberName: fsSubName,
    entryType: ledgerEntry.entryType,
    date: ledgerEntry.date,
    description: ledgerEntry.description,
    debitYer: ledgerEntry.debitYer,
    creditYer: ledgerEntry.creditYer,
    balanceAfterYer: ledgerEntry.balanceAfterYer,
    creditBalanceAfterYer: ledgerEntry.creditBalanceAfterYer ?? 0,
    refId: ledgerEntry.refId,
    method: ledgerEntry.method,
    ...(ledgerEntry.transactionRef ? { transactionRef: ledgerEntry.transactionRef } : {}),
    createdBy: ledgerEntry.createdBy || 'المحاسب',
    createdAt: ledgerEntry.createdAt,
    ...(params.isTest ? { isTest: true } : {}),
  };

  if (params.managerCode) {
    const code = normalizeCodeForHash(params.managerCode);
    fsPayment.managerCode = code;
    fsLedger.managerCode = code;
  }
  if (params.accountantId) {
    fsPayment.accountantId = params.accountantId;
    fsLedger.accountantId = params.accountantId;
  }
  if (accCode) {
    fsPayment.accountantCode = accCode;
    fsLedger.accountantCode = accCode;
  }

  let firestoreSaved = false;
  try {
    await Promise.all([
      setDoc(doc(db, 'stations', safeStationId, 'payments', payment.id), fsPayment),
      setDoc(doc(db, 'stations', safeStationId, 'ledger', ledgerEntry.id), fsLedger),
      syncSubscriberAccountingDocToFirestore({
        stationId: safeStationId,
        subscriber: params.subscriber,
        isTest: params.isTest,
        updateFields: {
          previousDebtYer: debtAfter,
          creditBalanceYer: creditAfter,
        },
        managerCode: params.managerCode,
        accountantId: params.accountantId,
        accountantCode: accCode,
      }),
    ]);
    firestoreSaved = true;
  } catch (err) {
    console.warn('Firestore payment sync deferred:', err);
  }

  const overallSynced = isCloudOnly
    ? firestoreSaved
    : serverSaved || firestoreSaved;

  payment.serverSynced = isCloudOnly ? undefined : serverSaved;
  payment.firestoreSynced = firestoreSaved;
  payment.syncStatus = overallSynced ? 'synced' : 'pending';
  if (firestoreSaved && !params.isTest) {
    payment.receiptProvisional = false;
  }

  ledgerEntry.serverSynced = isCloudOnly ? undefined : serverSaved;
  ledgerEntry.firestoreSynced = firestoreSaved;
  ledgerEntry.syncStatus = overallSynced ? 'synced' : 'pending';

  if (!params.isTest) {
    await saveStationAccountingLocal(safeStationId, {
      payments: [...params.existingPayments, payment],
      ledger: [...params.existingLedger, ledgerEntry],
    });
  }

  return {
    payment,
    ledgerEntry,
    updatedDebtYer: debtAfter,
    updatedCreditBalanceYer: creditAfter,
  };
}

export async function createReversingPaymentEntry(params: {
  stationId: string;
  originalPayment: StationPaymentRecord;
  subscriber: Subscriber | TestSubscriberRecord;
  reason: string;
  recordedByRole: 'accountant' | 'manager';
  recordedByName: string;
  accountantId?: string;
  accountantCode?: string;
  managerCode?: string;
  staffToken?: string;
  existingPayments: StationPaymentRecord[];
  existingLedger: LedgerEntry[];
  readings?: MeterReading[];
  receipts?: PaymentReceipt[];
}): Promise<{
  reversalPayment: StationPaymentRecord;
  ledgerEntry: LedgerEntry;
  updatedDebtYer: number;
  updatedCreditBalanceYer: number;
}> {
  if (params.originalPayment.isReversal) {
    throw new Error('لا يمكن عكس قيد عكسي.');
  }
  const alreadyReversed = params.existingPayments.some(
    (p) => p.isReversal && p.reversedPaymentId === params.originalPayment.id,
  );
  if (alreadyReversed) {
    throw new Error('تم عمل قيد عكسي لهذا السند مسبقاً.');
  }

  const safeStationId = getSafeId(params.stationId);
  const nowMs = Date.now();
  const origMs = Date.parse(params.originalPayment.paidAt);
  const nowIso = new Date(
    Number.isFinite(origMs) && nowMs <= origMs ? origMs + 1000 : nowMs,
  ).toISOString();
  const amount = Math.abs(Number(params.originalPayment.amountPaidYer) || 0);
  const subNumber = getSubscriberNumber(params.subscriber);
  const isCloudOnly = !params.staffToken || params.staffToken.startsWith('cloud_');
  const accCode = params.accountantCode
    ? normalizeCodeForHash(params.accountantCode)
    : '';

  // Calculate exact chronological balance before applying this reversal (prev + debit - credit)
  const currentStmt = computeSubscriberStatement({
    subscriber: params.subscriber,
    subscriberNumber: subNumber,
    subscriberId: params.subscriber.id,
    ledgerEntries: params.existingLedger,
    readings: params.readings ?? [],
    receipts: params.receipts ?? [],
    payments: params.existingPayments,
    isTest: Boolean(params.originalPayment.isTest),
  });
  const debtBefore = Math.max(0, currentStmt.finalDebtYer);
  const creditBefore = Math.max(0, currentStmt.finalCreditBalanceYer);
  const netAfter = debtBefore - creditBefore + amount;
  const debtAfter = Math.max(0, Math.round(netAfter));
  const creditBal = Math.max(0, Math.round(-netAfter));

  const reversalId = `rev_${params.originalPayment.id}_${Date.now()}`;
  const ledgerId = `led_rev_${params.originalPayment.id}_${Date.now()}`;

  const origRefLabel = params.originalPayment.receiptNumber
    ? `#${params.originalPayment.receiptNumber} (${params.originalPayment.id})`
    : params.originalPayment.id;
  const origCollectorCode =
    params.originalPayment.collectorCode &&
    /^[A-Z0-9-]{4,40}$/.test(normalizeCodeForHash(params.originalPayment.collectorCode))
      ? normalizeCodeForHash(params.originalPayment.collectorCode)
      : '';

  const reversalPayment: StationPaymentRecord = {
    id: reversalId,
    stationId: safeStationId,
    subscriberId: params.subscriber.id,
    subscriberNumber: subNumber,
    meterNumber: params.subscriber.meterNumber || '',
    subscriberName: params.subscriber.subscriberName,
    amountPaidYer: -amount,
    method: params.originalPayment.method,
    transactionRef: params.originalPayment.transactionRef || '',
    notes: params.reason.trim() || 'قيد عكسي لتصحيح سداد',
    recordedByRole: params.recordedByRole,
    recordedByName: params.recordedByName,
    ...(origCollectorCode ? { collectorCode: origCollectorCode } : {}),
    ...(accCode ? { accountantCode: accCode } : {}),
    paidAt: nowIso,
    balanceBeforeYer: debtBefore,
    balanceAfterYer: debtAfter,
    isReversal: true,
    reversedPaymentId: params.originalPayment.id,
    ...(params.originalPayment.isTest ? { isTest: true } : {}),
    syncStatus: 'pending',
    ...(isCloudOnly ? {} : { serverSynced: false }),
    firestoreSynced: false,
  };

  const ledgerEntry: LedgerEntry = {
    id: ledgerId,
    stationId: safeStationId,
    subscriberId: params.subscriber.id,
    subscriberNumber: subNumber,
    meterNumber: params.subscriber.meterNumber || '',
    subscriberName: params.subscriber.subscriberName,
    entryType: 'reversal',
    date: nowIso,
    description: `قيد عكسي للسند ${origRefLabel}: ${params.reason.trim() || 'تصحيح حساب'}`,
    debitYer: amount,
    creditYer: 0,
    balanceAfterYer: debtAfter,
    creditBalanceAfterYer: Math.round(creditBal),
    refId: reversalId,
    method: params.originalPayment.method,
    ...(params.originalPayment.transactionRef
      ? { transactionRef: params.originalPayment.transactionRef }
      : {}),
    createdBy: params.recordedByName,
    ...(accCode ? { accountantCode: accCode } : {}),
    createdAt: nowIso,
    ...(params.originalPayment.isTest ? { isTest: true } : {}),
    syncStatus: 'pending',
    ...(isCloudOnly ? {} : { serverSynced: false }),
    firestoreSynced: false,
  };

  if (!params.originalPayment.isTest) {
    await saveStationAccountingLocal(safeStationId, {
      payments: [...params.existingPayments, reversalPayment],
      ledger: [...params.existingLedger, ledgerEntry],
    });
  }

  const onlineNow = typeof navigator === 'undefined' || navigator.onLine !== false;
  if (!onlineNow) {
    return {
      reversalPayment,
      ledgerEntry,
      updatedDebtYer: debtAfter,
      updatedCreditBalanceYer: Math.round(creditBal),
    };
  }

  const fsPayment: Record<string, unknown> = {
    id: reversalPayment.id,
    stationId: safeStationId,
    subscriberId: reversalPayment.subscriberId,
    subscriberNumber: reversalPayment.subscriberNumber,
    meterNumber: reversalPayment.meterNumber,
    subscriberName: reversalPayment.subscriberName,
    amountPaidYer: reversalPayment.amountPaidYer,
    method: reversalPayment.method,
    transactionRef: reversalPayment.transactionRef,
    notes: reversalPayment.notes,
    recordedByRole: reversalPayment.recordedByRole,
    recordedByName: reversalPayment.recordedByName,
    paidAt: reversalPayment.paidAt,
    balanceBeforeYer: reversalPayment.balanceBeforeYer,
    balanceAfterYer: reversalPayment.balanceAfterYer,
    isReversal: true,
    reversedPaymentId: reversalPayment.reversedPaymentId,
    ...(reversalPayment.isTest ? { isTest: true } : {}),
    createdAt: nowIso,
  };
  const fsLedger: Record<string, unknown> = {
    id: ledgerEntry.id,
    stationId: safeStationId,
    subscriberId: ledgerEntry.subscriberId,
    subscriberNumber: ledgerEntry.subscriberNumber,
    meterNumber: ledgerEntry.meterNumber,
    subscriberName: ledgerEntry.subscriberName,
    entryType: ledgerEntry.entryType,
    date: ledgerEntry.date,
    description: ledgerEntry.description,
    debitYer: ledgerEntry.debitYer,
    creditYer: ledgerEntry.creditYer,
    balanceAfterYer: ledgerEntry.balanceAfterYer,
    creditBalanceAfterYer: ledgerEntry.creditBalanceAfterYer ?? 0,
    refId: ledgerEntry.refId,
    method: ledgerEntry.method,
    createdBy: ledgerEntry.createdBy,
    createdAt: ledgerEntry.createdAt,
    ...(ledgerEntry.isTest ? { isTest: true } : {}),
  };

  if (origCollectorCode) {
    fsPayment.collectorCode = origCollectorCode;
  }
  if (params.managerCode) {
    const code = normalizeCodeForHash(params.managerCode);
    fsPayment.managerCode = code;
    fsLedger.managerCode = code;
  }
  if (params.accountantId) {
    fsPayment.accountantId = params.accountantId;
    fsLedger.accountantId = params.accountantId;
  }
  if (accCode) {
    fsPayment.accountantCode = accCode;
    fsLedger.accountantCode = accCode;
  }

  let serverSaved = false;
  if (!isCloudOnly && params.staffToken) {
    const resp = await fetchWithTimeout(
      `/api/stations/${encodeURIComponent(safeStationId)}/ledger/reverse`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.staffToken}`,
        },
        body: JSON.stringify({
          reversalPayment,
          ledgerEntry,
          updatedDebtYer: debtAfter,
          updatedCreditBalanceYer: Math.round(creditBal),
        }),
      },
      7500,
    ).catch(() => null);
    if (resp?.ok) {
      serverSaved = true;
    }
  }

  let firestoreSaved = false;
  try {
    await Promise.all([
      setDoc(doc(db, 'stations', safeStationId, 'payments', reversalId), fsPayment),
      setDoc(doc(db, 'stations', safeStationId, 'ledger', ledgerId), fsLedger),
      syncSubscriberAccountingDocToFirestore({
        stationId: safeStationId,
        subscriber: params.subscriber,
        isTest: Boolean(params.originalPayment.isTest),
        updateFields: {
          previousDebtYer: debtAfter,
          creditBalanceYer: Math.round(creditBal),
        },
        managerCode: params.managerCode,
        accountantId: params.accountantId,
        accountantCode: accCode,
      }),
    ]);
    firestoreSaved = true;
  } catch (err) {
    console.warn('Firestore reversal sync deferred:', err);
  }

  const overallSynced = isCloudOnly
    ? firestoreSaved
    : serverSaved || firestoreSaved;

  reversalPayment.serverSynced = isCloudOnly ? undefined : serverSaved;
  reversalPayment.firestoreSynced = firestoreSaved;
  reversalPayment.syncStatus = overallSynced ? 'synced' : 'pending';

  ledgerEntry.serverSynced = isCloudOnly ? undefined : serverSaved;
  ledgerEntry.firestoreSynced = firestoreSaved;
  ledgerEntry.syncStatus = overallSynced ? 'synced' : 'pending';

  if (!params.originalPayment.isTest) {
    await saveStationAccountingLocal(safeStationId, {
      payments: [...params.existingPayments, reversalPayment],
      ledger: [...params.existingLedger, ledgerEntry],
    });
  }

  return {
    reversalPayment,
    ledgerEntry,
    updatedDebtYer: debtAfter,
    updatedCreditBalanceYer: Math.round(creditBal),
  };
}

export async function updateSubscriberMeterOnly(params: {
  stationId: string;
  subscriber: Subscriber;
  newMeterNumber: string;
  allSubscribers: Subscriber[];
  accountantId?: string;
  accountantCode?: string;
  managerCode?: string;
  staffToken?: string;
}): Promise<Subscriber[]> {
  const safeStationId = getSafeId(params.stationId);
  const cleanMeter = normalizeDigits(params.newMeterNumber).slice(0, 40);
  const nowIso = new Date().toISOString();
  const isCloudOnly = !params.staffToken || params.staffToken.startsWith('cloud_');
  const accCode = params.accountantCode
    ? normalizeCodeForHash(params.accountantCode)
    : '';

  const updatedRaw = params.allSubscribers.map((s) =>
    s.id === params.subscriber.id
      ? {
          ...s,
          meterNumber: cleanMeter,
          updatedAt: nowIso,
          syncStatus: 'pending' as const,
          pendingAction: 'meter' as const,
          ...(isCloudOnly ? {} : { serverSynced: false }),
          firestoreSynced: false,
        }
      : s,
  );
  const flaggedList = withComputedMeterFlags(updatedRaw);
  let target = flaggedList.find((s) => s.id === params.subscriber.id)!;

  const onlineNow = typeof navigator === 'undefined' || navigator.onLine !== false;
  if (!onlineNow) {
    return flaggedList;
  }

  let serverSaved = false;
  if (!isCloudOnly && params.staffToken) {
    const resp = await fetchWithTimeout(
      `/api/stations/${encodeURIComponent(safeStationId)}/subscribers/${encodeURIComponent(target.id)}/meter`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.staffToken}`,
        },
        body: JSON.stringify({ meterNumber: cleanMeter }),
      },
      7500,
    ).catch(() => null);
    if (resp?.ok) {
      serverSaved = true;
    }
  }

  let firestoreSaved = false;
  try {
    await syncSubscriberAccountingDocToFirestore({
      stationId: safeStationId,
      subscriber: target,
      isTest: false,
      updateFields: {
        meterNumber: target.meterNumber,
        needsMeterNumberCompletion: Boolean(target.needsMeterNumberCompletion),
        needsMeterReview: Boolean(target.needsMeterReview),
      },
      managerCode: params.managerCode,
      accountantId: params.accountantId,
      accountantCode: accCode,
    });
    firestoreSaved = true;
  } catch (err) {
    console.warn('Firestore meter update deferred:', err);
  }

  const overallSynced = isCloudOnly
    ? firestoreSaved
    : serverSaved || firestoreSaved;

  target = {
    ...target,
    syncStatus: overallSynced ? 'synced' : 'pending',
    pendingAction: overallSynced ? undefined : 'meter',
    ...(isCloudOnly ? {} : { serverSynced: serverSaved }),
    firestoreSynced: firestoreSaved,
  };

  return flaggedList.map((s) => (s.id === target.id ? target : s));
}

export function validateRealSubscriberNumber(
  raw: string,
  existingSubscribers: Array<Pick<Subscriber, 'id' | 'subscriberNumber'>>,
): string {
  const cleaned = normalizeDigits(raw).trim();
  if (!cleaned) {
    throw new Error('رقم المشترك مطلوب ولا يمكن أن يكون فارغاً.');
  }
  if (!/^\d+$/.test(cleaned)) {
    throw new Error('رقم المشترك يجب أن يكون رقماً صحيحاً بين 1 و 8999.');
  }
  const num = Number(cleaned);
  if (num >= 9001 && num <= 9020) {
    throw new Error('هذا الرقم (9001–9020) مخصص لوضع التجربة فقط.');
  }
  if (!Number.isInteger(num) || num < 1 || num > 8999) {
    throw new Error('رقم المشترك خارج النطاق المسموح (1 إلى 8999).');
  }
  const normalized = String(num);
  const dup = existingSubscribers.some(
    (s) =>
      getSubscriberNumber(s) === normalized || s.id === `sub_${normalized}`,
  );
  if (dup) {
    throw new Error(`رقم المشترك (${normalized}) مسجل مسبقاً في هذه المحطة.`);
  }
  return normalized;
}

export async function createRealSubscriberAsStaff(params: {
  stationId: string;
  subscriberNumber: string;
  subscriberName: string;
  meterNumber?: string;
  phone?: string;
  zoneStreet?: string;
  previousReading?: number;
  previousDebtYer?: number;
  allSubscribers: Subscriber[];
  accountantId?: string;
  accountantCode?: string;
  managerCode?: string;
  staffToken?: string;
}): Promise<{ subscriber: Subscriber; updatedList: Subscriber[] }> {
  const subNum = validateRealSubscriberNumber(
    params.subscriberNumber,
    params.allSubscribers,
  );
  const cleanName = params.subscriberName.replace(/\s+/g, ' ').trim();
  if (cleanName.length < 2) {
    throw new Error('يرجى إدخال اسم المشترك الكامل (حرفان على الأقل).');
  }
  const cleanMeter = normalizeDigits(params.meterNumber ?? '').slice(0, 40);
  const cleanPhone = params.phone ? normalizeYemeniPhone(params.phone) : '';
  const cleanZone = (params.zoneStreet ?? '').trim() || 'شارع عام';
  const prevReading = Math.max(0, Number(params.previousReading) || 0);
  const prevDebtYer = Math.max(0, Number(params.previousDebtYer) || 0);
  const safeStationId = getSafeId(params.stationId);
  const subId = `sub_${subNum}`;
  const nowIso = new Date().toISOString();
  const isCloudOnly = !params.staffToken || params.staffToken.startsWith('cloud_');
  const accCode = params.accountantCode
    ? normalizeCodeForHash(params.accountantCode)
    : '';

  const createdRaw: Subscriber = {
    id: subId,
    subscriberNumber: subNum,
    meterNumber: cleanMeter,
    needsMeterNumberCompletion: !cleanMeter,
    needsMeterReview: false,
    subscriberName: cleanName.slice(0, 120),
    phone: cleanPhone,
    previousReading: prevReading,
    currentReading: prevReading,
    previousDebtYer: prevDebtYer,
    creditBalanceYer: 0,
    zoneStreet: cleanZone.slice(0, 120),
    sequenceOrder: params.allSubscribers.length + 1,
    syncStatus: 'pending',
    pendingAction: 'create',
    ...(isCloudOnly ? {} : { serverSynced: false }),
    firestoreSynced: false,
    updatedAt: nowIso,
  };

  // Preserve exact insertion order without sorting or renumbering
  const flaggedList = withComputedMeterFlags([
    ...params.allSubscribers,
    createdRaw,
  ]);
  let created = flaggedList.find((s) => s.id === subId) ?? createdRaw;

  const onlineNow = typeof navigator === 'undefined' || navigator.onLine !== false;
  if (!onlineNow) {
    return { subscriber: created, updatedList: flaggedList };
  }

  let serverSaved = false;
  if (!isCloudOnly && params.staffToken) {
    const resp = await fetchWithTimeout(
      `/api/stations/${encodeURIComponent(safeStationId)}/subscribers`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.staffToken}`,
        },
        body: JSON.stringify({
          subscriberNumber: created.subscriberNumber,
          subscriberName: created.subscriberName,
          meterNumber: created.meterNumber,
          phone: created.phone,
          zoneStreet: created.zoneStreet,
          previousReading: created.previousReading,
          previousDebtYer: created.previousDebtYer,
        }),
      },
      7500,
    ).catch(() => null);
    if (resp && !resp.ok && resp.headers.get('content-type')?.includes('json')) {
      const errData = (await resp.json().catch(() => ({}))) as { error?: string };
      if (errData.error) throw new Error(errData.error);
    } else if (resp?.ok) {
      serverSaved = true;
    }
  }

  let firestoreSaved = false;
  try {
    const fsPayload: Record<string, unknown> = {
      subscriberNumber: created.subscriberNumber,
      meterNumber: created.meterNumber,
      needsMeterNumberCompletion: Boolean(created.needsMeterNumberCompletion),
      needsMeterReview: Boolean(created.needsMeterReview),
      subscriberName: created.subscriberName,
      phone: created.phone,
      previousReading: created.previousReading,
      currentReading: created.currentReading,
      previousDebtYer: created.previousDebtYer,
      creditBalanceYer: 0,
      zoneStreet: created.zoneStreet,
      sequenceOrder: created.sequenceOrder,
      updatedAt: serverTimestamp(),
    };
    if (params.managerCode) {
      fsPayload.managerCode = normalizeCodeForHash(params.managerCode);
    }
    if (params.accountantId) {
      fsPayload.accountantId = params.accountantId;
    }
    if (accCode) {
      fsPayload.accountantCode = accCode;
    }
    await setDoc(doc(db, 'stations', safeStationId, 'subscribers', subId), fsPayload);
    firestoreSaved = true;
  } catch (err) {
    console.warn('Firestore subscriber create deferred:', err);
  }

  const overallSynced = isCloudOnly
    ? firestoreSaved
    : serverSaved || firestoreSaved;

  created = {
    ...created,
    syncStatus: overallSynced ? 'synced' : 'pending',
    pendingAction: overallSynced ? undefined : 'create',
    ...(isCloudOnly ? {} : { serverSynced: serverSaved }),
    firestoreSynced: firestoreSaved,
  };

  return {
    subscriber: created,
    updatedList: flaggedList.map((s) => (s.id === subId ? created : s)),
  };
}

export function computeDailyReconciliation(params: {
  targetDate?: string; // YYYY-MM-DD or 'all'
  receipts: PaymentReceipt[];
  payments: StationPaymentRecord[];
  collectors?: CollectorProfile[];
  subscribers?: Subscriber[];
  readings?: MeterReading[];
  accountantName?: string;
  isTestMode?: boolean;
}): DailyReconciliationSummary {
  const date = params.targetDate || new Date().toISOString().slice(0, 10);
  const matchAllDates = date === 'all';

  const byMethod: Record<PaymentMethod, number> = {
    cash: 0,
    jeeb: 0,
    floosak: 0,
    jawali: 0,
    one_cash: 0,
    hawala: 0,
  };

  // Resolve single office accountant name (Hamed Al-Radami)
  const detectedAccountantPayment = params.payments.find(
    (p) =>
      p.recordedByRole === 'accountant' &&
      stripOfficeRoleSuffix(p.recordedByName) &&
      stripOfficeRoleSuffix(p.recordedByName) !== 'المحاسب',
  );
  const detectedOfficeCollector = (params.collectors ?? []).find((c) =>
    isHamedAlRadamiName(c.name),
  );
  const resolvedAccountantName =
    stripOfficeRoleSuffix(params.accountantName) ||
    stripOfficeRoleSuffix(detectedAccountantPayment?.recordedByName) ||
    stripOfficeRoleSuffix(detectedOfficeCollector?.name) ||
    'حامد الردمي';
  const accNorm = normalizeArabicMatchText(resolvedAccountantName);

  // Any collector record representing the office accountant must NOT occupy one of the 5 field slots
  const officeCollectorCodes = new Set<string>();
  for (const c of params.collectors ?? []) {
    const colNorm = normalizeArabicMatchText(stripOfficeRoleSuffix(c.name));
    const matchesOffice =
      isHamedAlRadamiName(c.name) ||
      (Boolean(accNorm) && colNorm === accNorm && !isHameedAdadCollectorName(c.name));
    if (matchesOffice) {
      for (const rawCode of [c.code, c.id, c.inviteCode]) {
        const norm = normalizeCollectorIdentityCode(rawCode);
        if (norm) officeCollectorCodes.add(norm);
      }
    }
  }

  const isOfficeIdentity = (
    name?: string | null,
    codeOrUid?: string | null,
  ): boolean => {
    const normCode = normalizeCollectorIdentityCode(codeOrUid);
    if (normCode && officeCollectorCodes.has(normCode)) return true;
    if (isHamedAlRadamiName(name)) return true;
    const normName = normalizeArabicMatchText(stripOfficeRoleSuffix(name));
    return Boolean(
      accNorm &&
        normName &&
        normName === accNorm &&
        !isHameedAdadCollectorName(name),
    );
  };

  const orderedCollectors = orderStationCollectorsFiveSlots(params.collectors ?? [], {
    accountantName: resolvedAccountantName,
  });
  const slots: CollectorCollectionSlot[] = [0, 1, 2, 3, 4].map((idx) => {
    const col = orderedCollectors[idx];
    const slotNumber = idx + 1;
    const defaultTitle =
      slotNumber === 1
        ? col?.name || 'حميد عداعد'
        : col?.name || `محصل ${slotNumber}`;
    return {
      slotNumber,
      collectorCode: normalizeCollectorIdentityCode(col?.code || col?.id || ''),
      collectorName: defaultTitle,
      totalYer: 0,
      currentCycleYer: 0,
      oldArrearsYer: 0,
      receiptsCount: 0,
    };
  });

  const cycleSplits =
    params.subscribers && params.readings
      ? allocatePaymentCycleSplits({
          subscribers: params.subscribers,
          readings: params.readings,
          receipts: params.receipts,
          payments: params.payments,
          isTest: params.isTestMode,
        })
      : null;

  const findCollectorSlotIndex = (
    collectorCodeOrUid?: string,
    collectorName?: string,
  ): number => {
    const normCode = normalizeCollectorIdentityCode(collectorCodeOrUid);
    if (normCode) {
      const idx = slots.findIndex((s) => s.collectorCode && s.collectorCode === normCode);
      if (idx >= 0) return idx;
    }
    if (isHameedAdadCollectorName(collectorName)) {
      return 0;
    }
    const normName = normalizeArabicMatchText(collectorName);
    if (normName) {
      const idx = slots.findIndex(
        (s) => normalizeArabicMatchText(s.collectorName) === normName,
      );
      if (idx >= 0) return idx;
    }
    const emptyIdx = slots.findIndex((s, i) => i > 0 && !s.collectorCode && !s.receiptsCount);
    if (emptyIdx >= 0 && (normCode || normName)) {
      if (normCode) slots[emptyIdx].collectorCode = normCode;
      if (collectorName?.trim()) slots[emptyIdx].collectorName = collectorName.trim();
      return emptyIdx;
    }
    return 0;
  };

  const subById = new Map<string, Subscriber>();
  for (const s of params.subscribers ?? []) {
    subById.set(s.id, s);
  }

  let collectorCashTodayYer = 0;
  let accountantCashTodayYer = 0;
  let accountantReceiptsCount = 0;
  let accountantCurrentCycleYer = 0;
  let accountantOldArrearsYer = 0;
  let walletsTodayYer = 0;
  let currentCycleCollectedYer = 0;
  let oldArrearsCollectedYer = 0;
  let entriesCount = 0;

  const dedupedReceipts: UnifiedDailyReceiptRow[] = [];
  const seenReceiptIds = new Set<string>();
  const recordedCollectorSignatures: Array<{
    subscriberId: string;
    meterNumber: string;
    amountYer: number;
    tsMs: number;
    receiptSeq: number;
  }> = [];

  // Map every original receipt/payment (across all dates) so reversals route to the original collector/office slot symmetrically
  const origEventMetaById = new Map<
    string,
    {
      isCollector: boolean;
      collectorCode?: string;
      collectorName?: string;
      method: PaymentMethod;
      receiptSeq?: number;
    }
  >();
  if (!params.isTestMode) {
    for (const rc of params.receipts) {
      if (!rc?.id) continue;
      const isOffice = isOfficeIdentity(rc.collectorName, rc.collectorUid);
      origEventMetaById.set(rc.id, {
        isCollector: !isOffice,
        collectorCode: rc.collectorUid,
        collectorName: rc.collectorName,
        method: 'cash',
        receiptSeq: getRecordReceiptSeq(rc),
      });
    }
  }
  for (const p of params.payments) {
    if (!p?.id || p.isReversal) continue;
    if (Boolean(p.isTest) !== Boolean(params.isTestMode)) continue;
    const isOffice =
      p.recordedByRole !== 'collector' ||
      isOfficeIdentity(p.recordedByName, p.collectorCode);
    origEventMetaById.set(p.id, {
      isCollector: !isOffice,
      collectorCode: p.collectorCode,
      collectorName: p.recordedByName,
      method: p.method,
      receiptSeq: getRecordReceiptSeq(p),
    });
  }

  const appliedSplitByEventId = new Map<
    string,
    { currentCycleYer: number; oldArrearsYer: number }
  >();

  if (!params.isTestMode) {
    for (const rc of params.receipts) {
      if (!rc?.id || seenReceiptIds.has(rc.id)) continue;
      if (!matchAllDates && !rc?.paidAt?.startsWith(date)) continue;
      const amt = Math.max(0, Math.round(Number(rc.amountPaidYer) || 0));
      if (amt <= 0) continue;

      seenReceiptIds.add(rc.id);
      const rcMs = Date.parse(String(rc.paidAt ?? ''));
      const rcSeq = getRecordReceiptSeq(rc);
      recordedCollectorSignatures.push({
        subscriberId: rc.subscriberId,
        meterNumber: rc.meterNumber,
        amountYer: amt,
        tsMs: rcMs,
        receiptSeq: rcSeq,
      });

      const split = cycleSplits?.splitByEventKey.get(rc.id) ?? {
        currentCycleYer: amt,
        oldArrearsYer: 0,
      };
      appliedSplitByEventId.set(rc.id, split);

      const isOffice = isOfficeIdentity(rc.collectorName, rc.collectorUid);
      const matchedSub = subById.get(rc.subscriberId);
      const subNum =
        matchedSub?.subscriberNumber || rc.subscriberId.replace(/^sub_/, '');

      if (isOffice) {
        accountantCashTodayYer += amt;
        accountantReceiptsCount += 1;
        accountantCurrentCycleYer += split.currentCycleYer;
        accountantOldArrearsYer += split.oldArrearsYer;
        currentCycleCollectedYer += split.currentCycleYer;
        oldArrearsCollectedYer += split.oldArrearsYer;
        byMethod.cash += amt;
        entriesCount++;

        dedupedReceipts.push({
          id: rc.id,
          ...(typeof rc.receiptSeq === 'number' && rc.receiptSeq >= 1
            ? { receiptSeq: rc.receiptSeq }
            : {}),
          ...(rc.receiptNumber ? { receiptNumber: rc.receiptNumber } : {}),
          subscriberId: rc.subscriberId,
          subscriberNumber: subNum,
          meterNumber: rc.meterNumber || matchedSub?.meterNumber || '',
          subscriberName: rc.subscriberName || matchedSub?.subscriberName || '',
          amountPaidYer: amt,
          paidAt: rc.paidAt,
          recorderRole: 'accountant',
          recorderName: formatOfficeAccountantDisplayName(
            rc.collectorName,
            resolvedAccountantName,
          ),
          method: 'cash',
          appliedToCurrentCycleYer: split.currentCycleYer,
          appliedToOldArrearsYer: split.oldArrearsYer,
        });
      } else {
        const slotIdx = findCollectorSlotIndex(rc.collectorUid, rc.collectorName);
        slots[slotIdx].totalYer += amt;
        slots[slotIdx].currentCycleYer += split.currentCycleYer;
        slots[slotIdx].oldArrearsYer += split.oldArrearsYer;
        slots[slotIdx].receiptsCount += 1;

        collectorCashTodayYer += amt;
        currentCycleCollectedYer += split.currentCycleYer;
        oldArrearsCollectedYer += split.oldArrearsYer;
        byMethod.cash += amt;
        entriesCount++;

        dedupedReceipts.push({
          id: rc.id,
          ...(typeof rc.receiptSeq === 'number' && rc.receiptSeq >= 1
            ? { receiptSeq: rc.receiptSeq }
            : {}),
          ...(rc.receiptNumber ? { receiptNumber: rc.receiptNumber } : {}),
          subscriberId: rc.subscriberId,
          subscriberNumber: subNum,
          meterNumber: rc.meterNumber || matchedSub?.meterNumber || '',
          subscriberName: rc.subscriberName || matchedSub?.subscriberName || '',
          amountPaidYer: amt,
          paidAt: rc.paidAt,
          recorderRole: 'collector',
          collectorCode:
            normalizeCollectorIdentityCode(rc.collectorUid) || slots[slotIdx].collectorCode,
          recorderName: rc.collectorName || slots[slotIdx].collectorName,
          method: 'cash',
          appliedToCurrentCycleYer: split.currentCycleYer,
          appliedToOldArrearsYer: split.oldArrearsYer,
        });
      }
    }
  }

  const seenPaymentIds = new Set<string>();
  for (const p of params.payments) {
    if (!p?.id || seenPaymentIds.has(p.id)) continue;
    if (Boolean(p.isTest) !== Boolean(params.isTestMode)) continue;
    if (!matchAllDates && !p?.paidAt?.startsWith(date)) continue;

    if (seenReceiptIds.has(p.id)) continue;

    // Only dedupe legacy collector payments that mirror an already-counted PaymentReceipt;
    // never suppress Accountant/Manager payments or reversals.
    if (!p.isReversal && p.recordedByRole === 'collector') {
      const pAmt = Math.abs(Math.round(Number(p.amountPaidYer) || 0));
      const pMs = Date.parse(String(p.paidAt ?? ''));
      const pSeq = getRecordReceiptSeq(p);
      const alreadyCounted = recordedCollectorSignatures.some((sig) => {
        if (pSeq >= 1 && sig.receiptSeq >= 1 && pSeq === sig.receiptSeq) return true;
        return (
          (sig.subscriberId === p.subscriberId ||
            (sig.meterNumber && sig.meterNumber === p.meterNumber)) &&
          Math.abs(sig.amountYer - pAmt) <= 0.5 &&
          Number.isFinite(pMs) &&
          Number.isFinite(sig.tsMs) &&
          Math.abs(pMs - sig.tsMs) < 180000
        );
      });
      if (alreadyCounted) continue;
    }

    seenPaymentIds.add(p.id);
    const amt = Math.round(Number(p.amountPaidYer) || 0);
    if (amt === 0) continue;

    const revTargetMeta =
      p.isReversal && p.reversedPaymentId
        ? origEventMetaById.get(p.reversedPaymentId)
        : undefined;

    const isOffice = p.isReversal
      ? revTargetMeta
        ? !revTargetMeta.isCollector
        : p.recordedByRole !== 'collector' ||
          isOfficeIdentity(p.recordedByName, p.collectorCode)
      : p.recordedByRole !== 'collector' ||
        isOfficeIdentity(p.recordedByName, p.collectorCode);

    const origAppliedSplit =
      p.isReversal && p.reversedPaymentId
        ? appliedSplitByEventId.get(p.reversedPaymentId)
        : undefined;

    const split =
      amt > 0
        ? cycleSplits?.splitByEventKey.get(p.id) ?? {
            currentCycleYer: amt,
            oldArrearsYer: 0,
          }
        : origAppliedSplit
          ? {
              currentCycleYer: -origAppliedSplit.currentCycleYer,
              oldArrearsYer: -origAppliedSplit.oldArrearsYer,
            }
          : { currentCycleYer: amt, oldArrearsYer: 0 };

    if (!p.isReversal && amt > 0) {
      appliedSplitByEventId.set(p.id, split);
    }

    entriesCount++;
    if (!isOffice) {
      const slotCode =
        (p.isReversal && revTargetMeta?.collectorCode) || p.collectorCode;
      const slotName =
        (p.isReversal && revTargetMeta?.collectorName) || p.recordedByName;
      const slotIdx = findCollectorSlotIndex(slotCode, slotName);
      slots[slotIdx].totalYer += amt;
      slots[slotIdx].currentCycleYer += split.currentCycleYer;
      slots[slotIdx].oldArrearsYer += split.oldArrearsYer;
      slots[slotIdx].receiptsCount = p.isReversal
        ? Math.max(0, slots[slotIdx].receiptsCount - 1)
        : slots[slotIdx].receiptsCount + 1;

      collectorCashTodayYer += amt;
      byMethod.cash += amt;
    } else if ((revTargetMeta?.method ?? p.method) === 'cash') {
      accountantCashTodayYer += amt;
      accountantReceiptsCount = p.isReversal
        ? Math.max(0, accountantReceiptsCount - 1)
        : accountantReceiptsCount + 1;
      accountantCurrentCycleYer += split.currentCycleYer;
      accountantOldArrearsYer += split.oldArrearsYer;
      byMethod.cash += amt;
    } else {
      const targetMethod = revTargetMeta?.method ?? p.method;
      walletsTodayYer += amt;
      accountantReceiptsCount = p.isReversal
        ? Math.max(0, accountantReceiptsCount - 1)
        : accountantReceiptsCount + 1;
      accountantCurrentCycleYer += split.currentCycleYer;
      accountantOldArrearsYer += split.oldArrearsYer;
      byMethod[targetMethod] = (byMethod[targetMethod] ?? 0) + amt;
    }

    currentCycleCollectedYer += split.currentCycleYer;
    oldArrearsCollectedYer += split.oldArrearsYer;

    const normalizedRecorderRole: 'collector' | 'accountant' | 'manager' = p.isReversal
      ? p.recordedByRole === 'manager' && !isHamedAlRadamiName(p.recordedByName)
        ? 'manager'
        : 'accountant'
      : !isOffice
        ? 'collector'
        : p.recordedByRole === 'manager' && !isHamedAlRadamiName(p.recordedByName)
          ? 'manager'
          : 'accountant';

    const displayRecorderName =
      normalizedRecorderRole === 'accountant'
        ? formatOfficeAccountantDisplayName(p.recordedByName, resolvedAccountantName)
        : normalizedRecorderRole === 'manager'
          ? p.recordedByName || 'مدير المحطة'
          : p.recordedByName || 'محصّل';

    dedupedReceipts.push({
      id: p.id,
      ...(typeof p.receiptSeq === 'number' && p.receiptSeq >= 1
        ? { receiptSeq: p.receiptSeq }
        : {}),
      ...(p.receiptNumber ? { receiptNumber: p.receiptNumber } : {}),
      subscriberId: p.subscriberId,
      subscriberNumber: p.subscriberNumber || p.subscriberId.replace(/^sub_/, ''),
      meterNumber: p.meterNumber || '',
      subscriberName: p.subscriberName || '',
      amountPaidYer: amt,
      paidAt: p.paidAt,
      recorderRole: normalizedRecorderRole,
      ...(!isOffice && (revTargetMeta?.collectorCode || p.collectorCode)
        ? {
            collectorCode: normalizeCollectorIdentityCode(
              revTargetMeta?.collectorCode || p.collectorCode,
            ),
          }
        : {}),
      recorderName: displayRecorderName,
      method: p.method,
      appliedToCurrentCycleYer: split.currentCycleYer,
      appliedToOldArrearsYer: split.oldArrearsYer,
      ...(p.isReversal ? { isReversal: true } : {}),
    });
  }

  dedupedReceipts.sort((a, b) =>
    compareChronologicalAsc(a.paidAt, b.paidAt, getRecordReceiptSeq(a), getRecordReceiptSeq(b), a.id, b.id),
  );
  const slotsTotal = slots.reduce((sum, s) => sum + Math.round(s.totalYer), 0);
  const roundedCollectorCash = Math.round(collectorCashTodayYer || slotsTotal);
  const roundedAccountantCash = Math.round(accountantCashTodayYer);
  const sevenCardTotalYer = roundedCollectorCash + roundedAccountantCash;

  return {
    date,
    collectorSlots: slots.map((s) => ({
      ...s,
      totalYer: Math.round(s.totalYer),
      currentCycleYer: Math.round(s.currentCycleYer),
      oldArrearsYer: Math.round(s.oldArrearsYer),
    })),
    collectorCashTodayYer: roundedCollectorCash,
    accountantName: resolvedAccountantName,
    accountantCashTodayYer: roundedAccountantCash,
    accountantReceiptsCount,
    accountantCurrentCycleYer: Math.round(accountantCurrentCycleYer),
    accountantOldArrearsYer: Math.round(accountantOldArrearsYer),
    sevenCardTotalYer,
    walletsTodayYer: Math.round(walletsTodayYer),
    totalTodayYer: Math.round(sevenCardTotalYer + walletsTodayYer),
    currentCycleCollectedYer: Math.round(currentCycleCollectedYer),
    oldArrearsCollectedYer: Math.round(oldArrearsCollectedYer),
    byMethod,
    entriesCount,
    dedupedReceipts,
  };
}

export { computeSubscriberStatement, reconcileSubscribersWithFullLedger };

export function buildUnifiedSubscriberLedger(params: {
  subscriber?: Pick<
    Subscriber | TestSubscriberRecord,
    'id' | 'subscriberNumber' | 'subscriberName' | 'meterNumber' | 'previousDebtYer' | 'creditBalanceYer' | 'updatedAt'
  > | null;
  subscriberNumber: string;
  subscriberId: string;
  ledgerEntries: LedgerEntry[];
  readings: MeterReading[];
  receipts: PaymentReceipt[];
  payments?: StationPaymentRecord[];
  isTest?: boolean;
}): LedgerEntry[] {
  return computeSubscriberStatement(params).entries;
}

export function exportDailyReconciliationExcel(params: {
  stationName: string;
  summary: DailyReconciliationSummary;
  payments: StationPaymentRecord[];
  receipts: PaymentReceipt[];
  isTest?: boolean;
}): void {
  const accName = params.summary.accountantName || 'حامد الردمي';
  const rows: Record<string, string | number>[] = [
    ...params.summary.collectorSlots.map((slot) => ({
      'البند':
        slot.slotNumber === 1 && isHameedAdadCollectorName(slot.collectorName)
          ? `1. تحصيل محصل حميد عداعد`
          : `${slot.slotNumber}. تحصيل ${slot.collectorName}`,
      'المبلغ (ر.ي)': slot.totalYer,
    })),
    {
      'البند': `تحصيل ${accName} - محاسب / مكتب`,
      'المبلغ (ر.ي)': params.summary.accountantCashTodayYer,
    },
    {
      'البند': `الإجمالي الكلي (5 محصلين ميدانيين + ${accName} مكتب)`,
      'المبلغ (ر.ي)': params.summary.sevenCardTotalYer,
    },
    {
      'البند': 'محافظ وحوالات (قنوات إلكترونية)',
      'المبلغ (ر.ي)': params.summary.walletsTodayYer,
    },
    {
      'البند': 'تحصيل نفس الدورة',
      'المبلغ (ر.ي)': params.summary.currentCycleCollectedYer,
    },
    {
      'البند': 'تحصيل المتأخرات القديمة',
      'المبلغ (ر.ي)': params.summary.oldArrearsCollectedYer,
    },
  ];

  const txRows: Record<string, string | number>[] = params.summary.dedupedReceipts.map(
    (item) => ({
      'التاريخ': new Date(item.paidAt).toLocaleString('ar-YE'),
      'رقم المشترك': item.subscriberNumber,
      'رقم العداد': item.meterNumber || 'بدون عداد',
      'اسم المشترك': item.subscriberName,
      'الوسيلة': PAYMENT_METHOD_LABELS[item.method],
      'رقم السند': item.receiptNumber || item.id,
      'المبلغ (ر.ي)': item.amountPaidYer,
      'من نفس الدورة (ر.ي)': item.appliedToCurrentCycleYer,
      'من المتأخرات القديمة (ر.ي)': item.appliedToOldArrearsYer,
      'المسجّل': item.recorderName,
    }),
  );

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'ملخص_مطابقة_اليوم');
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(txRows.length > 0 ? txRows : [{ 'تنبيه': 'لا توجد حركات لهذا اليوم' }]),
    'تفصيل_المدفوعات',
  );
  const tag = params.isTest ? '_تجربة' : '';
  XLSX.writeFile(wb, `كشف_اليوم_${params.summary.date}${tag}.xlsx`);
}

export function exportSubscriberLedgerExcel(params: {
  stationName: string;
  subscriberNumber: string;
  subscriberName: string;
  entries: LedgerEntry[];
}): void {
  const rows = params.entries.map((e) => ({
    'التاريخ': new Date(e.date).toLocaleString('ar-YE'),
    'رقم المشترك': e.subscriberNumber,
    'رقم العداد': e.meterNumber || '—',
    'الوصف': e.description,
    'مدين (ر.ي)': e.debitYer,
    'دائن (ر.ي)': e.creditYer,
    'الرصيد بعد (ر.ي)': e.balanceAfterYer,
    'الرصيد الدائن (ر.ي)': e.creditBalanceAfterYer ?? 0,
    'بواسطة': e.createdBy,
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(rows.length > 0 ? rows : [{ 'تنبيه': 'لا توجد قيود مسجلة' }]),
    'كشف_حساب_المشترك',
  );
  XLSX.writeFile(wb, `كشف_حساب_${params.subscriberNumber}_${params.subscriberName}.xlsx`);
}

export async function createOrUpdateAccountantInCloud(params: {
  stationId: string;
  stationName: string;
  name: string;
  phone: string;
  password: string;
  active?: boolean;
  managerCode?: string;
  createdBy: string;
  staffToken?: string;
}): Promise<AccountantProfile> {
  const cleanName = params.name.trim();
  const cleanPhone = normalizeYemeniPhone(params.phone);
  if (cleanName.length < 2) {
    throw new Error('يرجى إدخال اسم المحاسب (حرفان على الأقل).');
  }
  if (!isValidYemeni9DigitPhone(cleanPhone)) {
    throw new Error('يرجى إدخال رقم هاتف يمني صحيح من 9 أرقام (بدون +967).');
  }
  if (params.password.length < 4) {
    throw new Error('كلمة المرور يجب أن تكون 4 أحرف أو أرقام على الأقل.');
  }

  const safeStationId = getSafeId(params.stationId);
  const phoneHash = await computeAccountantPhoneHash(cleanPhone);
  const accountantId = `acc_${cleanPhone}`;
  const salt = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const verifier = await computeAccountantPasswordVerifier(salt, params.password);
  const nowIso = new Date().toISOString();

  const profile: AccountantProfile = {
    id: accountantId,
    stationId: safeStationId,
    stationName: params.stationName,
    name: cleanName.slice(0, 120),
    phone: cleanPhone,
    active: params.active ?? true,
    createdBy: params.createdBy,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  if (params.staffToken && !params.staffToken.startsWith('cloud_')) {
    const resp = await fetchWithTimeout(
      `/api/stations/${encodeURIComponent(safeStationId)}/accountants`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.staffToken}`,
        },
        body: JSON.stringify({
          name: cleanName,
          phone: cleanPhone,
          password: params.password,
          active: profile.active,
        }),
      },
      7500,
    ).catch(() => null);
    if (resp && !resp.ok && resp.headers.get('content-type')?.includes('json')) {
      const errJson = (await resp.json().catch(() => ({}))) as { error?: string };
      if (errJson.error) throw new Error(errJson.error);
    }
  }

  try {
    await ensureStationExistsForManagerInFirestore({
      stationId: safeStationId,
      stationName: params.stationName,
      managerCode: params.managerCode,
    });
    const accPayload: Record<string, unknown> = {
      id: profile.id,
      stationId: safeStationId,
      stationName: params.stationName,
      name: profile.name,
      phone: profile.phone,
      active: profile.active,
      createdBy: profile.createdBy || 'manager',
      createdAt: profile.createdAt,
      updatedAt: nowIso,
    };
    const indexPayload: Record<string, unknown> = {
      stationId: safeStationId,
      stationName: params.stationName,
      accountantId: profile.id,
      name: profile.name,
      phone: profile.phone,
      salt,
      passwordVerifier: verifier,
      active: profile.active,
      updatedAt: nowIso,
    };
    if (params.managerCode) {
      const code = normalizeCodeForHash(params.managerCode);
      accPayload.managerCode = code;
      indexPayload.managerCode = code;
    }

    await Promise.all([
      setDoc(doc(db, 'stations', safeStationId, 'accountants', profile.id), accPayload, {
        merge: true,
      }),
      setDoc(doc(db, 'accountantLogins', phoneHash), indexPayload, {
        merge: true,
      }),
    ]);
  } catch (err) {
    if (!params.staffToken && typeof navigator !== 'undefined' && navigator.onLine !== false) {
      throw new Error(formatFirestoreUserMessage(err, 'تعذر حفظ بيانات المحاسب في السحابة.'));
    }
  }

  try {
    const cachedAccs = await idbGet<AccountantProfile[]>(`${IDB_ACCOUNTANTS_PREFIX}${safeStationId}`);
    const nextAccs = (cachedAccs ?? []).filter((a) => a.id !== profile.id).concat(profile);
    await idbSet(`${IDB_ACCOUNTANTS_PREFIX}${safeStationId}`, nextAccs);
  } catch {
    // Non-blocking
  }

  return profile;
}

export async function toggleAccountantActiveStatus(params: {
  stationId: string;
  accountant: AccountantProfile;
  active: boolean;
  managerCode?: string;
  staffToken?: string;
}): Promise<AccountantProfile> {
  const safeStationId = getSafeId(params.stationId);
  const nowIso = new Date().toISOString();
  const updated: AccountantProfile = {
    ...params.accountant,
    active: params.active,
    updatedAt: nowIso,
  };

  if (params.staffToken && !params.staffToken.startsWith('cloud_')) {
    await fetchWithTimeout(
      `/api/stations/${encodeURIComponent(safeStationId)}/accountants/${encodeURIComponent(params.accountant.id)}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.staffToken}`,
        },
        body: JSON.stringify({ active: params.active }),
      },
      7500,
    ).catch(() => {});
  }

  try {
    const cleanPhone = normalizeYemeniPhone(params.accountant.phone);
    const accPayload: Record<string, unknown> = {
      id: updated.id,
      stationId: safeStationId,
      stationName: updated.stationName || '',
      name: updated.name,
      phone: updated.phone,
      active: updated.active,
      ...(updated.activationCode ? { activationCode: updated.activationCode } : {}),
      createdAt: updated.createdAt,
      updatedAt: nowIso,
    };
    if (params.managerCode) {
      accPayload.managerCode = params.managerCode.trim().toUpperCase();
    }
    const writes: Promise<unknown>[] = [
      setDoc(doc(db, 'stations', safeStationId, 'accountants', updated.id), accPayload, {
        merge: true,
      }),
    ];
    if (cleanPhone.length >= 7) {
      const phoneHash = await computeAccountantPhoneHash(cleanPhone);
      const loginSnap = await getDocServerWithFallback(
        doc(db, 'accountantLogins', phoneHash),
        3000,
      ).catch(() => null);
      if (loginSnap?.exists()) {
        const existingIdx = loginSnap.data() as Record<string, unknown>;
        writes.push(
          setDoc(
            doc(db, 'accountantLogins', phoneHash),
            {
              ...existingIdx,
              active: updated.active,
              updatedAt: nowIso,
              ...(params.managerCode
                ? { managerCode: params.managerCode.trim().toUpperCase() }
                : {}),
            },
            { merge: true },
          ),
        );
      }
    }
    if (updated.activationCode) {
      const codeUpper = updated.activationCode.trim().toUpperCase();
      const mgrCode = params.managerCode ? params.managerCode.trim().toUpperCase() : '';
      const codeSnap = await getDocServerWithFallback(
        doc(db, 'codes', codeUpper),
        3000,
      ).catch(() => null);
      if (codeSnap?.exists()) {
        writes.push(
          setDoc(
            doc(db, 'codes', codeUpper),
            {
              ...codeSnap.data(),
              active: updated.active,
              ...(mgrCode ? { managerCode: mgrCode } : {}),
              updatedAt: nowIso,
            },
            { merge: true },
          ),
        );
      }
      await cloudAdminRegisterIssuedCode({
        code: codeUpper,
        role: 'accountant',
        stationId: safeStationId,
        stationName: updated.stationName || '',
        name: updated.name,
        phone: updated.phone,
        active: updated.active,
        createdBy: updated.createdBy || 'manager',
        assignedZones: [],
        permissions: {
          canRecordReadings: false,
          canCollectCash: true,
          canSendInvoices: true,
          canViewDebts: true,
        },
        accountantId: updated.id,
        ...(mgrCode ? { managerCode: mgrCode } : {}),
        pinResetAt: null,
        createdAt: updated.createdAt || nowIso,
        updatedAt: nowIso,
      }).catch(() => {});
    }
    await Promise.all(writes);
  } catch (err) {
    if (!params.staffToken && typeof navigator !== 'undefined' && navigator.onLine !== false) {
      throw new Error(formatFirestoreUserMessage(err, 'تعذر تحديث حالة المحاسب.'));
    }
  }

  try {
    const cachedAccs = await idbGet<AccountantProfile[]>(`${IDB_ACCOUNTANTS_PREFIX}${safeStationId}`);
    if (cachedAccs) {
      const nextAccs = cachedAccs.map((a) => (a.id === updated.id ? updated : a));
      await idbSet(`${IDB_ACCOUNTANTS_PREFIX}${safeStationId}`, nextAccs);
    }
  } catch {
    // Non-blocking
  }

  return updated;
}

function generateLocalAccountantCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const block = () =>
    Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  return `ACC-${block()}-${block()}`;
}

export async function issueAccountantActivationCode(params: {
  stationId: string;
  stationName: string;
  accountantId?: string;
  name: string;
  phone?: string;
  password?: string;
  existingActivationCode?: string;
  createdBy: string;
  managerCode?: string;
  staffToken?: string;
}): Promise<{ accountant: AccountantProfile; activationCode: string }> {
  const safeStationId = getSafeId(params.stationId);
  const cleanName = params.name.trim();
  if (cleanName.length < 2) {
    throw new Error('يرجى إدخال اسم المحاسب الكامل.');
  }
  const cleanPhone = params.phone ? normalizeYemeniPhone(params.phone) : '';
  if (cleanPhone && !isValidYemeni9DigitPhone(cleanPhone)) {
    throw new Error('رقم الهاتف إذا أُدخل يجب أن يكون رقماً يمنياً من 9 أرقام.');
  }

  let backendAccountant: AccountantProfile | null = null;
  let issuedCode = params.existingActivationCode?.trim().toUpperCase() || '';

  if (params.staffToken && !params.staffToken.startsWith('cloud_')) {
    const resp = await fetchWithTimeout(
      `/api/stations/${encodeURIComponent(safeStationId)}/accountants/issue-code`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.staffToken}`,
        },
        body: JSON.stringify({
          accountantId: params.accountantId,
          name: cleanName,
          phone: cleanPhone,
          password: params.password || '',
        }),
      },
      7500,
    ).catch(() => null);

    if (resp) {
      const data = (await resp.json().catch(() => ({}))) as {
        accountant?: AccountantProfile;
        codeRecord?: { code?: string };
        error?: string;
      };
      if (!resp.ok) {
        throw new Error(data.error || 'تعذر توليد كود التفعيل للمحاسب.');
      }
      if (data.accountant) backendAccountant = data.accountant;
      if (data.codeRecord?.code) issuedCode = data.codeRecord.code;
    }
  }

  const nowIso = new Date().toISOString();
  const activationCode = issuedCode || generateLocalAccountantCode();
  const accountantId =
    backendAccountant?.id ||
    params.accountantId ||
    (cleanPhone ? `acc_${cleanPhone}` : `acc_${Date.now().toString(36)}`);

  const accountant: AccountantProfile = backendAccountant ?? {
    id: accountantId,
    stationId: safeStationId,
    stationName: params.stationName,
    name: cleanName.slice(0, 120),
    phone: cleanPhone,
    active: true,
    activationCode,
    createdBy: params.createdBy,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  try {
    await ensureStationExistsForManagerInFirestore({
      stationId: safeStationId,
      stationName: params.stationName,
      managerCode: params.managerCode,
    });
    const mgrCode = params.managerCode ? normalizeCodeForHash(params.managerCode) : '';
    const accPayload: Record<string, unknown> = {
      id: accountant.id,
      stationId: safeStationId,
      stationName: params.stationName,
      name: accountant.name,
      phone: accountant.phone,
      active: accountant.active,
      activationCode,
      createdBy: accountant.createdBy || params.createdBy || 'manager',
      createdAt: accountant.createdAt || nowIso,
      updatedAt: nowIso,
      ...(mgrCode ? { managerCode: mgrCode } : {}),
    };

    const codePayload: Record<string, unknown> = {
      code: activationCode,
      role: 'accountant',
      stationId: safeStationId,
      active: accountant.active,
      createdBy: params.createdBy || 'manager',
      name: accountant.name,
      phone: accountant.phone,
      stationName: params.stationName,
      assignedZones: [],
      permissions: {
        canRecordReadings: false,
        canCollectCash: true,
        canSendInvoices: true,
        canViewDebts: true,
      },
      accountantId: accountant.id,
      ...(mgrCode ? { managerCode: mgrCode } : {}),
      pinResetAt: null,
      createdAt: accountant.createdAt || nowIso,
      updatedAt: nowIso,
    };

    const writes: Promise<unknown>[] = [
      setDoc(doc(db, 'stations', safeStationId, 'accountants', accountant.id), accPayload, {
        merge: true,
      }),
      setDoc(doc(db, 'codes', activationCode), codePayload, { merge: true }),
    ];

    if (cleanPhone && params.password && params.password.length >= 4) {
      const phoneHash = await computeAccountantPhoneHash(cleanPhone);
      const salt = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      const verifier = await computeAccountantPasswordVerifier(salt, params.password);
      writes.push(
        setDoc(
          doc(db, 'accountantLogins', phoneHash),
          {
            stationId: safeStationId,
            stationName: params.stationName,
            accountantId: accountant.id,
            name: accountant.name,
            phone: cleanPhone,
            salt,
            passwordVerifier: verifier,
            active: accountant.active,
            ...(mgrCode ? { managerCode: mgrCode } : {}),
            updatedAt: nowIso,
          },
          { merge: true },
        ),
      );
    }

    await Promise.all(writes);
  } catch {
    // Non-blocking fallback
  }

  // Register in local cloud vault & IDB
  await cloudAdminRegisterIssuedCode({
    code: activationCode,
    role: 'accountant',
    stationId: safeStationId,
    stationName: params.stationName,
    name: accountant.name,
    phone: accountant.phone,
    active: true,
    createdBy: params.createdBy || 'manager',
    assignedZones: [],
    permissions: {
      canRecordReadings: false,
      canCollectCash: true,
      canSendInvoices: true,
      canViewDebts: true,
    },
    accountantId: accountant.id,
    pinResetAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  }).catch(() => {});

  try {
    const cachedAccs = await idbGet<AccountantProfile[]>(`${IDB_ACCOUNTANTS_PREFIX}${safeStationId}`);
    const nextAccs = (cachedAccs ?? []).filter((a) => a.id !== accountant.id).concat(accountant);
    await idbSet(`${IDB_ACCOUNTANTS_PREFIX}${safeStationId}`, nextAccs);
  } catch {
    // Non-blocking
  }

  return { accountant, activationCode };
}

export async function setAccountantPasswordBySelf(params: {
  stationId: string;
  stationName: string;
  accountant: AccountantProfile;
  phone: string;
  password: string;
  staffToken?: string;
}): Promise<AccountantProfile> {
  const safeStationId = getSafeId(params.stationId);
  const cleanPhone = normalizeYemeniPhone(params.phone);
  if (!isValidYemeni9DigitPhone(cleanPhone)) {
    throw new Error('يرجى إدخال رقم هاتف يمني صحيح من 9 أرقام (يبدأ بـ 7 أو 1).');
  }
  if (!params.password || params.password.length < 4) {
    throw new Error('كلمة المرور يجب أن تكون 4 أحرف/أرقام على الأقل.');
  }

  let updatedFromServer: AccountantProfile | null = null;
  if (params.staffToken && !params.staffToken.startsWith('cloud_')) {
    const resp = await fetchWithTimeout(
      `/api/stations/${encodeURIComponent(safeStationId)}/accountants/${encodeURIComponent(params.accountant.id)}/password`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.staffToken}`,
        },
        body: JSON.stringify({
          phone: cleanPhone,
          password: params.password,
        }),
      },
      7500,
    ).catch(() => null);
    if (resp) {
      const data = (await resp.json().catch(() => ({}))) as {
        accountant?: AccountantProfile;
        error?: string;
      };
      if (!resp.ok) {
        throw new Error(data.error || 'تعذر حفظ كلمة المرور.');
      }
      if (data.accountant) updatedFromServer = data.accountant;
    }
  }

  const nowIso = new Date().toISOString();
  const phoneHash = await computeAccountantPhoneHash(cleanPhone);
  const salt = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const verifier = await computeAccountantPasswordVerifier(salt, params.password);

  const updated: AccountantProfile = updatedFromServer ?? {
    ...params.accountant,
    phone: cleanPhone,
    updatedAt: nowIso,
  };

  try {
    await Promise.all([
      updateDoc(
        doc(db, 'stations', safeStationId, 'accountants', params.accountant.id),
        {
          phone: cleanPhone,
          updatedAt: nowIso,
        },
      ),
      setDoc(
        doc(db, 'accountantLogins', phoneHash),
        {
          stationId: safeStationId,
          stationName: params.stationName || params.accountant.stationName || '',
          accountantId: params.accountant.id,
          name: params.accountant.name,
          phone: cleanPhone,
          salt,
          passwordVerifier: verifier,
          active: params.accountant.active,
          updatedAt: nowIso,
        },
        { merge: true },
      ),
    ]);
  } catch (err) {
    if (!updatedFromServer && typeof navigator !== 'undefined' && navigator.onLine !== false) {
      throw new Error(formatFirestoreUserMessage(err, 'تعذر حفظ بيانات الدخول في السحابة.'));
    }
  }

  return updated;
}

export async function loginAccountantByPhoneAndPassword(params: {
  phone: string;
  password: string;
}): Promise<{
  token: string;
  accountant: AccountantProfile;
}> {
  const cleanPhone = normalizeYemeniPhone(params.phone);
  if (!isValidYemeni9DigitPhone(cleanPhone)) {
    throw new Error('يرجى إدخال رقم هاتف صحيح مكون من 9 أرقام.');
  }
  if (!params.password) {
    throw new Error('يرجى إدخال كلمة المرور.');
  }

  // Try backend first
  try {
    const resp = await fetchWithTimeout(
      '/api/auth/accountant',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: cleanPhone, password: params.password }),
      },
      7000,
    );
    const contentType = resp.headers.get('content-type')?.toLowerCase() ?? '';
    if (contentType.includes('application/json')) {
      const data = (await resp.json()) as {
        token?: string;
        accountant?: AccountantProfile;
        error?: string;
      };
      if (!resp.ok) {
        throw new Error(data.error || 'بيانات دخول المحاسب غير صحيحة.');
      }
      if (data.token && data.accountant) {
        return { token: data.token, accountant: data.accountant };
      }
    }
  } catch (err) {
    if (
      err instanceof Error &&
      err.name !== 'AbortError' &&
      !err.message.includes('Failed to fetch') &&
      !err.message.includes('NetworkError')
    ) {
      throw err;
    }
  }

  // Firestore lookup fallback (static hosting)
  const phoneHash = await computeAccountantPhoneHash(cleanPhone);
  const idxSnap = await getDocServerWithFallback(
    doc(db, 'accountantLogins', phoneHash),
    4000,
  );
  if (!idxSnap || !idxSnap.exists()) {
    throw new Error('رقم الهاتف غير مسجل كمحاسب لدى أي محطة.');
  }
  const idxData = idxSnap.data() as Record<string, unknown>;
  if (idxData.active === false) {
    throw new Error('تم إيقاف حسابك من قبل المدير، راجع مدير المحطة');
  }
  const salt = String(idxData.salt ?? '');
  const expectedVerifier = String(idxData.passwordVerifier ?? '');
  const actualVerifier = await computeAccountantPasswordVerifier(salt, params.password);
  if (!expectedVerifier || actualVerifier !== expectedVerifier) {
    throw new Error('كلمة المرور غير صحيحة.');
  }

  const stationId = String(idxData.stationId ?? '');
  const accountantId = String(idxData.accountantId ?? `acc_${cleanPhone}`);
  // Check live accountant doc active status
  const accSnap = await getDocServerWithFallback(
    doc(db, 'stations', stationId, 'accountants', accountantId),
    3000,
  ).catch(() => null);
  if (accSnap?.exists() && accSnap.data().active === false) {
    throw new Error('تم إيقاف حسابك من قبل المدير، راجع مدير المحطة');
  }

  return {
    token: `cloud_acc_${accountantId}`,
    accountant: {
      id: accountantId,
      stationId,
      stationName: String(idxData.stationName ?? 'المحطة'),
      name: String(idxData.name ?? 'محاسب المحطة'),
      phone: cleanPhone,
      active: true,
      createdAt: String(idxData.updatedAt ?? new Date().toISOString()),
    },
  };
}

export function mapFirestorePaymentDoc(
  id: string,
  safeStationId: string,
  x: Record<string, unknown>,
): StationPaymentRecord {
  return {
    id,
    stationId: String(x.stationId ?? safeStationId),
    subscriberId: String(x.subscriberId ?? ''),
    subscriberNumber: String(x.subscriberNumber ?? ''),
    meterNumber: String(x.meterNumber ?? ''),
    subscriberName: String(x.subscriberName ?? ''),
    amountPaidYer: Number(x.amountPaidYer ?? 0),
    method: (x.method as PaymentMethod) || 'cash',
    transactionRef: String(x.transactionRef ?? ''),
    ...(typeof x.notes === 'string' && x.notes ? { notes: x.notes } : {}),
    recordedByRole:
      (x.recordedByRole as 'accountant' | 'collector' | 'manager') || 'accountant',
    recordedByName: String(x.recordedByName ?? ''),
    ...(typeof x.accountantCode === 'string' && x.accountantCode
      ? { accountantCode: x.accountantCode }
      : {}),
    ...(typeof x.collectorCode === 'string' && x.collectorCode
      ? { collectorCode: x.collectorCode }
      : {}),
    ...(typeof x.receiptSeq === 'number' && Number.isFinite(x.receiptSeq) && x.receiptSeq >= 1
      ? { receiptSeq: Math.round(x.receiptSeq) }
      : {}),
    ...(typeof x.receiptNumber === 'string' && x.receiptNumber
      ? { receiptNumber: x.receiptNumber }
      : {}),
    ...(typeof x.receiptProvisional === 'boolean'
      ? { receiptProvisional: x.receiptProvisional }
      : {}),
    paidAt: String(x.paidAt ?? new Date().toISOString()),
    balanceBeforeYer: Number(x.balanceBeforeYer ?? 0),
    balanceAfterYer: Number(x.balanceAfterYer ?? 0),
    ...(typeof x.creditAddedYer === 'number' ? { creditAddedYer: x.creditAddedYer } : {}),
    ...(x.isReversal === true ? { isReversal: true } : {}),
    ...(typeof x.reversedPaymentId === 'string'
      ? { reversedPaymentId: x.reversedPaymentId }
      : {}),
    ...(x.isTest === true ? { isTest: true } : {}),
    syncStatus: 'synced',
    firestoreSynced: true,
  };
}

export function mapFirestoreLedgerDoc(
  id: string,
  safeStationId: string,
  x: Record<string, unknown>,
): LedgerEntry {
  return {
    id,
    stationId: String(x.stationId ?? safeStationId),
    subscriberId: String(x.subscriberId ?? ''),
    subscriberNumber: String(x.subscriberNumber ?? ''),
    meterNumber: String(x.meterNumber ?? ''),
    subscriberName: String(x.subscriberName ?? ''),
    entryType: (x.entryType as LedgerEntry['entryType']) || 'payment',
    date: String(x.date ?? x.createdAt ?? new Date().toISOString()),
    description: String(x.description ?? ''),
    debitYer: Number(x.debitYer ?? 0),
    creditYer: Number(x.creditYer ?? 0),
    balanceAfterYer: Number(x.balanceAfterYer ?? 0),
    ...(typeof x.creditBalanceAfterYer === 'number'
      ? { creditBalanceAfterYer: x.creditBalanceAfterYer }
      : {}),
    ...(typeof x.refId === 'string' ? { refId: x.refId } : {}),
    ...(typeof x.method === 'string' ? { method: x.method as PaymentMethod } : {}),
    ...(typeof x.transactionRef === 'string'
      ? { transactionRef: x.transactionRef }
      : {}),
    createdBy: String(x.createdBy ?? ''),
    ...(typeof x.accountantCode === 'string' && x.accountantCode
      ? { accountantCode: x.accountantCode }
      : {}),
    createdAt: String(x.createdAt ?? new Date().toISOString()),
    ...(x.isTest === true ? { isTest: true } : {}),
    syncStatus: 'synced',
    firestoreSynced: true,
  };
}

export async function syncPendingAccountantQueue(params: {
  stationId: string;
  staffToken: string;
  accountantId?: string;
  accountantCode?: string;
  managerCode?: string;
  localSubscribers?: Subscriber[];
}): Promise<{
  syncedCount: number;
  remainingCount: number;
  updatedPayments: StationPaymentRecord[];
  updatedLedger: LedgerEntry[];
}> {
  const safeId = getSafeId(params.stationId);
  const local = await loadStationAccountingLocal(safeId);
  const isCloudOnly = !params.staffToken || params.staffToken.startsWith('cloud_');
  const onlineNow = typeof navigator === 'undefined' || navigator.onLine !== false;
  if (!onlineNow) {
    return {
      syncedCount: 0,
      remainingCount:
        local.payments.filter(isPendingAccountingItem).length +
        local.ledger.filter(isPendingAccountingItem).length,
      updatedPayments: local.payments,
      updatedLedger: local.ledger,
    };
  }

  const subById = new Map((params.localSubscribers ?? []).map((s) => [s.id, s]));
  const mgrCode = params.managerCode ? normalizeCodeForHash(params.managerCode) : '';
  const defaultAccCode = params.accountantCode
    ? normalizeCodeForHash(params.accountantCode)
    : '';

  const updatedPaymentsMap = new Map<string, StationPaymentRecord>();
  local.payments.forEach((p) => updatedPaymentsMap.set(p.id, p));
  const updatedLedgerMap = new Map<string, LedgerEntry>();
  local.ledger.forEach((l) => updatedLedgerMap.set(l.id, l));

  let syncedCount = 0;
  let skipServerThisPass = false;

  const pendingPaymentsList = local.payments.filter(isPendingAccountingItem);
  // Step 1: Sequentially finalize any missing/provisional receipt numbers cleanly
  const preparedPayments: StationPaymentRecord[] = [];
  for (const rawPayment of pendingPaymentsList) {
    let payment = rawPayment;
    if (!payment.isReversal && !payment.isTest && (!payment.receiptSeq || payment.receiptProvisional)) {
      const resolvedSeq = await resolveReceiptSequenceForSync({
        stationId: safeId,
        itemId: payment.id,
        currentSeq: payment.receiptSeq,
        currentNumber: payment.receiptNumber,
        currentProvisional: payment.receiptProvisional,
        existingPayments: Array.from(updatedPaymentsMap.values()),
        staffToken: params.staffToken,
        managerCode: mgrCode,
        accountantId: params.accountantId,
        accountantCode: payment.accountantCode
          ? normalizeCodeForHash(payment.accountantCode)
          : defaultAccCode,
        updatedBy: payment.recordedByName,
      });
      payment = {
        ...payment,
        receiptSeq: resolvedSeq.receiptSeq,
        receiptNumber: resolvedSeq.receiptNumber,
        receiptProvisional: resolvedSeq.receiptProvisional,
      };
      updatedPaymentsMap.set(payment.id, payment);
    }
    preparedPayments.push(payment);
  }

  // Step 2: Upload prepared payments + ledger + subscriber balance in concurrent chunks of 5
  const syncChunkSize = 5;
  for (let i = 0; i < preparedPayments.length; i += syncChunkSize) {
    const chunk = preparedPayments.slice(i, i + syncChunkSize);
    await Promise.all(
      chunk.map(async (initialPayment) => {
        let payment = initialPayment;
        const pairedLedger = local.ledger.find((l) => l.refId === payment.id);
        const localSub = subById.get(payment.subscriberId);
        const accCode = payment.accountantCode
          ? normalizeCodeForHash(payment.accountantCode)
          : defaultAccCode;

        let serverSaved = isCloudOnly ? true : Boolean(payment.serverSynced);
        if (!isCloudOnly && !serverSaved && !skipServerThisPass && params.staffToken) {
          try {
            const endpoint = payment.isReversal
              ? `/api/stations/${encodeURIComponent(safeId)}/ledger/reverse`
              : `/api/stations/${encodeURIComponent(safeId)}/payments`;
            const payload = payment.isReversal
              ? {
                  reversalPayment: payment,
                  ledgerEntry: pairedLedger,
                  updatedDebtYer: localSub?.previousDebtYer ?? payment.balanceAfterYer,
                  updatedCreditBalanceYer:
                    localSub?.creditBalanceYer ?? pairedLedger?.creditBalanceAfterYer ?? 0,
                }
              : {
                  payment,
                  ledgerEntry: pairedLedger,
                  updatedDebtYer: localSub?.previousDebtYer ?? payment.balanceAfterYer,
                  updatedCreditBalanceYer:
                    localSub?.creditBalanceYer ?? pairedLedger?.creditBalanceAfterYer ?? 0,
                };
            const resp = await fetchWithTimeout(
              endpoint,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${params.staffToken}`,
                },
                body: JSON.stringify(payload),
              },
              3500,
            );
            if (resp.ok || resp.status === 409) {
              serverSaved = true;
              if (resp.ok && !payment.isReversal && !payment.isTest) {
                const respJson = (await resp.json().catch(() => null)) as {
                  payment?: { receiptSeq?: number; receiptNumber?: string };
                } | null;
                if (
                  typeof respJson?.payment?.receiptSeq === 'number' &&
                  respJson.payment.receiptSeq >= 1
                ) {
                  payment = {
                    ...payment,
                    receiptSeq: respJson.payment.receiptSeq,
                    receiptNumber:
                      respJson.payment.receiptNumber || payment.receiptNumber,
                    receiptProvisional: false,
                  };
                  setLocalReceiptCounterFloor(safeId, respJson.payment.receiptSeq);
                }
              }
            } else if (resp.status === 401 || resp.status === 404 || resp.status >= 500) {
              skipServerThisPass = true;
            }
          } catch {
            skipServerThisPass = true;
          }
        }

        let firestoreSaved = Boolean(payment.firestoreSynced);
        if (!firestoreSaved) {
          const fsSubName =
            String(payment.subscriberName ?? '').trim().slice(0, 120) ||
            `مشترك #${payment.subscriberNumber}`;
          const fsPayment: Record<string, unknown> = {
            id: payment.id,
            stationId: safeId,
            subscriberId: payment.subscriberId,
            subscriberNumber: payment.subscriberNumber,
            meterNumber: payment.meterNumber,
            subscriberName: fsSubName,
            amountPaidYer: payment.amountPaidYer,
            method: payment.method,
            transactionRef: payment.transactionRef,
            ...(payment.notes ? { notes: payment.notes } : {}),
            recordedByRole: payment.recordedByRole,
            recordedByName: payment.recordedByName || 'المحاسب',
            ...(typeof payment.receiptSeq === 'number' && payment.receiptSeq >= 1
              ? { receiptSeq: payment.receiptSeq }
              : {}),
            ...(payment.receiptNumber ? { receiptNumber: payment.receiptNumber } : {}),
            ...(!payment.isReversal && !payment.isTest
              ? { receiptProvisional: false }
              : {}),
            paidAt: payment.paidAt,
            balanceBeforeYer: payment.balanceBeforeYer,
            balanceAfterYer: payment.balanceAfterYer,
            ...(payment.creditAddedYer ? { creditAddedYer: payment.creditAddedYer } : {}),
            ...(payment.isReversal ? { isReversal: true } : {}),
            ...(payment.reversedPaymentId
              ? { reversedPaymentId: payment.reversedPaymentId }
              : {}),
            ...(payment.isTest ? { isTest: true } : {}),
            createdAt: payment.paidAt,
            ...(mgrCode ? { managerCode: mgrCode } : {}),
            ...(params.accountantId ? { accountantId: params.accountantId } : {}),
            ...(accCode ? { accountantCode: accCode } : {}),
          };

          const fsWrites: Promise<unknown>[] = [
            setDoc(doc(db, 'stations', safeId, 'payments', payment.id), fsPayment),
          ];
          if (pairedLedger) {
            const fsLedger: Record<string, unknown> = {
              id: pairedLedger.id,
              stationId: safeId,
              subscriberId: pairedLedger.subscriberId,
              subscriberNumber: pairedLedger.subscriberNumber,
              meterNumber: pairedLedger.meterNumber,
              subscriberName: fsSubName,
              entryType: pairedLedger.entryType,
              date: pairedLedger.date,
              description: pairedLedger.description,
              debitYer: pairedLedger.debitYer,
              creditYer: pairedLedger.creditYer,
              balanceAfterYer: pairedLedger.balanceAfterYer,
              creditBalanceAfterYer: pairedLedger.creditBalanceAfterYer ?? 0,
              refId: pairedLedger.refId,
              method: pairedLedger.method,
              ...(pairedLedger.transactionRef
                ? { transactionRef: pairedLedger.transactionRef }
                : {}),
              createdBy: pairedLedger.createdBy || 'المحاسب',
              createdAt: pairedLedger.createdAt,
              ...(pairedLedger.isTest ? { isTest: true } : {}),
              ...(mgrCode ? { managerCode: mgrCode } : {}),
              ...(params.accountantId ? { accountantId: params.accountantId } : {}),
              ...(accCode ? { accountantCode: accCode } : {}),
            };
            fsWrites.push(
              setDoc(doc(db, 'stations', safeId, 'ledger', pairedLedger.id), fsLedger),
            );
          }

          const targetSubForSync: Subscriber = localSub ?? {
            id: payment.subscriberId,
            subscriberNumber: payment.subscriberNumber,
            meterNumber: payment.meterNumber,
            subscriberName: fsSubName,
            phone: '',
            previousReading: 0,
            currentReading: 0,
            previousDebtYer: payment.balanceAfterYer,
            creditBalanceYer: pairedLedger?.creditBalanceAfterYer ?? 0,
            zoneStreet: 'شارع عام',
            sequenceOrder: 1,
            updatedAt: payment.paidAt,
            syncStatus: 'synced',
          };
          fsWrites.push(
            syncSubscriberAccountingDocToFirestore({
              stationId: safeId,
              subscriber: targetSubForSync,
              isTest: Boolean(payment.isTest),
              updateFields: {
                previousDebtYer: localSub?.previousDebtYer ?? payment.balanceAfterYer,
                creditBalanceYer:
                  localSub?.creditBalanceYer ?? pairedLedger?.creditBalanceAfterYer ?? 0,
              },
              managerCode: mgrCode,
              accountantId: params.accountantId,
              accountantCode: accCode,
            }),
          );

          try {
            await Promise.all(fsWrites);
            firestoreSaved = true;
          } catch {
            // Keep pending for next retry
          }
        }

        const overallSynced = isCloudOnly
          ? firestoreSaved
          : serverSaved || firestoreSaved;

        const updatedPayment: StationPaymentRecord = {
          ...payment,
          ...(firestoreSaved && !payment.isReversal && !payment.isTest
            ? { receiptProvisional: false }
            : {}),
          ...(isCloudOnly ? {} : { serverSynced: serverSaved }),
          firestoreSynced: firestoreSaved,
          syncStatus: overallSynced ? 'synced' : 'pending',
        };
        updatedPaymentsMap.set(payment.id, updatedPayment);

        if (pairedLedger) {
          updatedLedgerMap.set(pairedLedger.id, {
            ...pairedLedger,
            ...(isCloudOnly ? {} : { serverSynced: serverSaved }),
            firestoreSynced: firestoreSaved,
            syncStatus: overallSynced ? 'synced' : 'pending',
          });
        }
        if (overallSynced) {
          syncedCount++;
        }
      }),
    );
  }

  const updatedPayments = Array.from(updatedPaymentsMap.values()).sort((a, b) =>
    compareChronologicalAsc(a.paidAt, b.paidAt, getRecordReceiptSeq(a), getRecordReceiptSeq(b), a.id, b.id),
  );
  const updatedLedger = Array.from(updatedLedgerMap.values()).sort((a, b) =>
    compareChronologicalAsc(a.date || a.createdAt, b.date || b.createdAt, undefined, undefined, a.id, b.id),
  );

  await saveStationAccountingLocal(safeId, {
    payments: updatedPayments,
    ledger: updatedLedger,
  });

  const remainingCount =
    updatedPayments.filter(isPendingAccountingItem).length +
    updatedLedger.filter(isPendingAccountingItem).length;

  return {
    syncedCount,
    remainingCount,
    updatedPayments,
    updatedLedger,
  };
}

export async function syncCorrectedSubscriberBalance(params: {
  stationId: string;
  subscriber: Subscriber;
  previousDebtYer: number;
  creditBalanceYer: number;
  accountantId?: string;
  accountantCode?: string;
  managerCode?: string;
  staffToken?: string;
}): Promise<boolean> {
  const safeId = getSafeId(params.stationId);
  const cleanDebt = Math.max(0, Math.round(Number(params.previousDebtYer) || 0));
  const cleanCredit = Math.max(0, Math.round(Number(params.creditBalanceYer) || 0));
  const isCloudOnly = !params.staffToken || params.staffToken.startsWith('cloud_');
  const accCode = params.accountantCode
    ? normalizeCodeForHash(params.accountantCode)
    : '';
  const mgrCode = params.managerCode
    ? normalizeCodeForHash(params.managerCode)
    : '';

  let serverOk = false;
  let firestoreOk = false;

  const tasks: Promise<void>[] = [];
  if (!isCloudOnly && params.staffToken) {
    tasks.push(
      fetchWithTimeout(
        `/api/stations/${encodeURIComponent(safeId)}/sync-batch`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${params.staffToken}`,
          },
          body: JSON.stringify({
            subscribers: [
              {
                ...params.subscriber,
                previousDebtYer: cleanDebt,
                creditBalanceYer: cleanCredit,
                updatedAt: new Date().toISOString(),
              },
            ],
          }),
        },
        7000,
      )
        .then((r) => {
          if (r.ok) serverOk = true;
        })
        .catch(() => {}),
    );
  }
  tasks.push(
    withTimeout(
      syncSubscriberAccountingDocToFirestore({
        stationId: safeId,
        subscriber: params.subscriber,
        isTest: false,
        updateFields: {
          previousDebtYer: cleanDebt,
          creditBalanceYer: cleanCredit,
        },
        accountantId: params.accountantId,
        accountantCode: accCode,
        managerCode: mgrCode,
      })
        .then(() => {
          firestoreOk = true;
          return true;
        })
        .catch(() => false),
      7000,
      false,
    ).then(() => {}),
  );
  await Promise.all(tasks);
  return firestoreOk || serverOk;
}

export function subscribeAccountingRealtime(params: {
  stationId: string;
  onPayments: (payments: StationPaymentRecord[]) => void;
  onLedger: (ledger: LedgerEntry[]) => void;
  onAccountants?: (accountants: AccountantProfile[]) => void;
}): Unsubscribe {
  const safeStationId = getSafeId(params.stationId);
  let cancelled = false;
  const unsubs: Unsubscribe[] = [];
  let lastPaySig = '';
  let lastLedSig = '';
  let lastAccSig = '';

  unsubs.push(
    onSnapshot(
      collection(db, 'stations', safeStationId, 'payments'),
      (snap) => {
        const list: StationPaymentRecord[] = [];
        snap.forEach((d) => {
          list.push(
            mapFirestorePaymentDoc(
              d.id,
              safeStationId,
              d.data() as Record<string, unknown>,
            ),
          );
        });
        void Promise.all([
          loadStationAccountingLocal(safeStationId),
          loadStationClearCutoffFromIdb(safeStationId),
        ]).then(([local, clearCutoff]) => {
          if (cancelled) return;
          const filteredCloud = clearCutoff
            ? list.filter(
                (p) =>
                  Boolean(String(p.paidAt ?? '').trim()) &&
                  String(p.paidAt ?? '') > clearCutoff,
              )
            : list;
          const merged = mergePaymentLists(filteredCloud, local.payments);
          const sig = `${clearCutoff}:${merged.length}:${merged
            .slice(0, 8)
            .map((p) => `${p.id}:${p.syncStatus ?? ''}`)
            .join('|')}`;
          if (sig === lastPaySig) return;
          lastPaySig = sig;
          void saveStationAccountingLocal(safeStationId, { payments: merged });
          params.onPayments(merged);
        });
      },
      () => {},
    ),
  );

  unsubs.push(
    onSnapshot(
      collection(db, 'stations', safeStationId, 'ledger'),
      (snap) => {
        const list: LedgerEntry[] = [];
        snap.forEach((d) => {
          list.push(
            mapFirestoreLedgerDoc(
              d.id,
              safeStationId,
              d.data() as Record<string, unknown>,
            ),
          );
        });
        void Promise.all([
          loadStationAccountingLocal(safeStationId),
          loadStationClearCutoffFromIdb(safeStationId),
        ]).then(([local, clearCutoff]) => {
          if (cancelled) return;
          const filteredCloud = clearCutoff
            ? list.filter((l) => {
                const ts = String(l.date || l.createdAt || '').trim();
                return Boolean(ts) && ts > clearCutoff;
              })
            : list;
          const merged = mergeLedgerLists(filteredCloud, local.ledger);
          const sig = `${clearCutoff}:${merged.length}:${merged
            .slice(0, 8)
            .map((l) => `${l.id}:${l.syncStatus ?? ''}`)
            .join('|')}`;
          if (sig === lastLedSig) return;
          lastLedSig = sig;
          void saveStationAccountingLocal(safeStationId, { ledger: merged });
          params.onLedger(merged);
        });
      },
      () => {},
    ),
  );

  if (params.onAccountants) {
    unsubs.push(
      onSnapshot(
        collection(db, 'stations', safeStationId, 'accountants'),
        (snap) => {
          const list: AccountantProfile[] = [];
          snap.forEach((d) => {
            const x = d.data() as Record<string, unknown>;
            list.push({
              id: d.id,
              stationId: String(x.stationId ?? safeStationId),
              stationName: String(x.stationName ?? ''),
              name: String(x.name ?? ''),
              phone: String(x.phone ?? ''),
              active: x.active !== false,
              ...(typeof x.activationCode === 'string' && x.activationCode
                ? { activationCode: x.activationCode }
                : {}),
              createdBy: String(x.createdBy ?? ''),
              createdAt: String(x.createdAt ?? new Date().toISOString()),
              updatedAt: String(x.updatedAt ?? ''),
            });
          });
          list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
          if (!cancelled) {
            const sig = list.map((a) => `${a.id}:${a.active}:${a.updatedAt ?? ''}`).join('|');
            if (sig === lastAccSig) return;
            lastAccSig = sig;
            void saveStationAccountingLocal(safeStationId, { accountants: list });
            params.onAccountants?.(list);
          }
        },
        () => {},
      ),
    );
  }

  return () => {
    cancelled = true;
    unsubs.forEach((u) => {
      try {
        u();
      } catch {
        // ignore
      }
    });
  };
}

export async function fetchStationAccountingInitial(
  stationId: string,
  staffToken?: string,
): Promise<{
  payments: StationPaymentRecord[];
  ledger: LedgerEntry[];
  accountants: AccountantProfile[];
}> {
  const safeId = getSafeId(stationId);
  const local = await loadStationAccountingLocal(safeId);
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return local;
  }
  try {
    const serverFetchPromise =
      staffToken && !staffToken.startsWith('cloud_')
        ? fetchWithTimeout(
            `/api/stations/${encodeURIComponent(safeId)}/payments`,
            {
              headers: { Authorization: `Bearer ${staffToken}` },
            },
            6000,
          )
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null)
        : Promise.resolve(null);

    const fetchAccountingCol = async (subName: string) => {
      const colRef = collection(db, 'stations', safeId, subName);
      const serverSnap = await withTimeout(
        getDocsFromServer(colRef).catch(() => null),
        4000,
        null,
      );
      if (serverSnap) return serverSnap;
      return withTimeout(getDocsFromCache(colRef).catch(() => null), 1000, null);
    };

    const [pSnap, lSnap, aSnap, serverData] = await Promise.all([
      fetchAccountingCol('payments'),
      fetchAccountingCol('ledger'),
      fetchAccountingCol('accountants'),
      serverFetchPromise as Promise<{
        payments?: StationPaymentRecord[];
        ledger?: LedgerEntry[];
      } | null>,
    ]);

    const clearCutoff = await loadStationClearCutoffFromIdb(safeId);
    const isAfterPayClear = (p: StationPaymentRecord) =>
      !clearCutoff ||
      (Boolean(String(p.paidAt ?? '').trim()) && String(p.paidAt ?? '') > clearCutoff);
    const isAfterLedClear = (l: LedgerEntry) => {
      if (!clearCutoff) return true;
      const ts = String(l.date || l.createdAt || '').trim();
      return Boolean(ts) && ts > clearCutoff;
    };

    const fsPayments: StationPaymentRecord[] = [];
    pSnap?.forEach((d) => {
      const mapped = mapFirestorePaymentDoc(
        d.id,
        safeId,
        d.data() as Record<string, unknown>,
      );
      if (isAfterPayClear(mapped)) fsPayments.push(mapped);
    });
    const serverPayments = (serverData?.payments ?? [])
      .map((p) => ({
        ...p,
        serverSynced: true,
        syncStatus: 'synced' as const,
      }))
      .filter(isAfterPayClear);
    const payments = mergePaymentLists(
      mergePaymentLists(serverPayments, fsPayments),
      local.payments.filter(isAfterPayClear),
    );

    const fsLedger: LedgerEntry[] = [];
    lSnap?.forEach((d) => {
      const mapped = mapFirestoreLedgerDoc(
        d.id,
        safeId,
        d.data() as Record<string, unknown>,
      );
      if (isAfterLedClear(mapped)) fsLedger.push(mapped);
    });
    const serverLedger = (serverData?.ledger ?? [])
      .map((l) => ({
        ...l,
        serverSynced: true,
        syncStatus: 'synced' as const,
      }))
      .filter(isAfterLedClear);
    const ledger = mergeLedgerLists(
      mergeLedgerLists(serverLedger, fsLedger),
      local.ledger.filter(isAfterLedClear),
    );

    const accountants: AccountantProfile[] = [];
    aSnap?.forEach((d) => {
      const x = d.data() as Record<string, unknown>;
      accountants.push({
        id: d.id,
        stationId: String(x.stationId ?? safeId),
        stationName: String(x.stationName ?? ''),
        name: String(x.name ?? ''),
        phone: String(x.phone ?? ''),
        active: x.active !== false,
        ...(typeof x.activationCode === 'string' && x.activationCode
          ? { activationCode: x.activationCode }
          : {}),
        createdBy: String(x.createdBy ?? ''),
        createdAt: String(x.createdAt ?? new Date().toISOString()),
        updatedAt: String(x.updatedAt ?? ''),
      });
    });
    const finalAccountants =
      accountants.length > 0
        ? accountants.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        : local.accountants;

    await saveStationAccountingLocal(safeId, {
      payments,
      ledger,
      accountants: finalAccountants,
    });
    return { payments, ledger, accountants: finalAccountants };
  } catch {
    return local;
  }
}
