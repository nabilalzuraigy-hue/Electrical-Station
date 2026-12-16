import * as XLSX from 'xlsx';
import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  db,
  handleFirestoreError,
  OperationType,
} from './firebase';
import { idbGet, idbSet } from './indexedDbCache';
import { cloudAdminSyncStationState } from './cloudAdminStore';
import { resetLocalReceiptCounter } from './receiptSequence';
import { clearStationAlertsHistory } from './alertsHistory';
import { clearLocalMeterPhotos } from './localMeterPhotos';
import { clearStationMatchCaches } from './silentMatchQueue';
import {
  clearPendingFoundationalLifecycle,
  savePendingFoundationalLifecycle,
} from './foundationalLifecycleQueue';

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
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
  timeoutMs = 7000,
): Promise<Response | null> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await fetch(url, {
      ...init,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

import type {
  LedgerEntry,
  StationConfig,
  StationPaymentRecord,
  Subscriber,
  TestSubscriberRecord,
} from '../types/station';

export const TEST_SUBSCRIBER_MIN = 9001;
export const TEST_SUBSCRIBER_MAX = 9020;
export const REAL_SUBSCRIBER_MIN = 1;
export const REAL_SUBSCRIBER_MAX = 8999;

export const TEST_SUBSCRIBER_NUMBERS: string[] = Array.from(
  { length: TEST_SUBSCRIBER_MAX - TEST_SUBSCRIBER_MIN + 1 },
  (_, idx) => String(TEST_SUBSCRIBER_MIN + idx),
);

const IDB_TEST_SUBS_PREFIX = 'test_subscribers_v1_';
const IDB_TEST_PAYMENTS_PREFIX = 'test_payments_v1_';
const IDB_TEST_LEDGER_PREFIX = 'test_ledger_v1_';

export function normalizeDigits(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .trim();
}

export function normalizeYemeniPhone(raw: unknown): string {
  const digits = normalizeDigits(raw).replace(/\D/g, '');
  if (digits.startsWith('00967')) return digits.slice(5);
  if (digits.startsWith('967') && digits.length >= 11) return digits.slice(3);
  if (digits.startsWith('0') && digits.length === 10) return digits.slice(1);
  return digits;
}

export function isValidYemeni9DigitPhone(raw: unknown): boolean {
  const clean = normalizeYemeniPhone(raw);
  return clean.length === 9 && /^[17]\d{8}$/.test(clean);
}

export function isTestSubscriberNumber(raw: unknown): boolean {
  const norm = normalizeDigits(raw).replace(/\D/g, '');
  if (!norm) return false;
  const n = Number(norm);
  return (
    Number.isInteger(n) &&
    n >= TEST_SUBSCRIBER_MIN &&
    n <= TEST_SUBSCRIBER_MAX
  );
}

export function isRealSubscriberNumber(raw: unknown): boolean {
  const norm = normalizeDigits(raw).replace(/\D/g, '');
  if (!norm) return false;
  const n = Number(norm);
  return (
    Number.isInteger(n) &&
    n >= REAL_SUBSCRIBER_MIN &&
    n <= REAL_SUBSCRIBER_MAX
  );
}

export function computeReadingBasedBill(params: {
  previousReading: number;
  currentReading: number;
  kwhPriceYer: number;
  minimumFeeYer?: number;
  oldDebtYer: number;
  creditBalanceYer?: number;
  paidYer?: number;
}): {
  consumptionKwh: number;
  billYer: number;
  creditAppliedYer: number;
  newDebtYer: number;
  newCreditBalanceYer: number;
} {
  const prev = Math.max(0, Number(params.previousReading) || 0);
  const curr = Math.max(prev, Number(params.currentReading) || 0);
  const consumptionKwh = Math.round((curr - prev) * 100) / 100;
  const price = Math.max(0, Number(params.kwhPriceYer) || 0);
  const minFee = Math.max(0, Number(params.minimumFeeYer) || 0);
  const rawBill = Math.round(consumptionKwh * price * 100) / 100;
  const billYer =
    consumptionKwh > 0 && minFee > 0 ? Math.max(minFee, rawBill) : rawBill;

  const oldDebt = Math.max(0, Number(params.oldDebtYer) || 0);
  let creditAvail = Math.max(0, Number(params.creditBalanceYer) || 0);
  const paid = Math.max(0, Number(params.paidYer) || 0);

  let totalDue = oldDebt + billYer;
  const creditAppliedYer = Math.min(totalDue, creditAvail);
  totalDue -= creditAppliedYer;
  creditAvail -= creditAppliedYer;

  const paidUsedForDebt = Math.min(totalDue, paid);
  totalDue -= paidUsedForDebt;
  const excessPaid = Math.max(0, paid - paidUsedForDebt);

  return {
    consumptionKwh,
    billYer: Math.round(billYer),
    creditAppliedYer: Math.round(creditAppliedYer),
    newDebtYer: Math.round(totalDue),
    newCreditBalanceYer: Math.round(creditAvail + excessPaid),
  };
}

export function sortTestSubscribersDisplay(
  list: TestSubscriberRecord[],
): TestSubscriberRecord[] {
  return [...list].sort((a, b) => {
    const zCmp = (a.zoneStreet || '').localeCompare(b.zoneStreet || '', 'ar');
    if (zCmp !== 0) return zCmp;
    const seqCmp = (a.sequenceOrder || 0) - (b.sequenceOrder || 0);
    if (seqCmp !== 0) return seqCmp;
    return (a.subscriberName || '').localeCompare(b.subscriberName || '', 'ar');
  });
}

export function recomputeTestMeterFlags(
  list: TestSubscriberRecord[],
): TestSubscriberRecord[] {
  const meterCounts = new Map<string, number>();
  for (const s of list) {
    const m = (s.meterNumber || '').trim();
    if (m) meterCounts.set(m, (meterCounts.get(m) ?? 0) + 1);
  }
  return list.map((s) => {
    const m = (s.meterNumber || '').trim();
    return {
      ...s,
      needsMeterNumberCompletion: !m,
      needsMeterReview: Boolean(m && (meterCounts.get(m) ?? 0) > 1),
    };
  });
}

export async function loadLocalTestModeBundle(stationId: string): Promise<{
  subscribers: TestSubscriberRecord[];
  payments: StationPaymentRecord[];
  ledger: LedgerEntry[];
}> {
  const [subs, pays, ledg] = await Promise.all([
    idbGet<TestSubscriberRecord[]>(`${IDB_TEST_SUBS_PREFIX}${stationId}`),
    idbGet<StationPaymentRecord[]>(`${IDB_TEST_PAYMENTS_PREFIX}${stationId}`),
    idbGet<LedgerEntry[]>(`${IDB_TEST_LEDGER_PREFIX}${stationId}`),
  ]);
  return {
    subscribers: sortTestSubscribersDisplay(subs ?? []),
    payments: pays ?? [],
    ledger: ledg ?? [],
  };
}

export async function saveLocalTestModeBundle(
  stationId: string,
  bundle: {
    subscribers?: TestSubscriberRecord[];
    payments?: StationPaymentRecord[];
    ledger?: LedgerEntry[];
  },
): Promise<void> {
  await Promise.all([
    bundle.subscribers !== undefined
      ? idbSet(
          `${IDB_TEST_SUBS_PREFIX}${stationId}`,
          recomputeTestMeterFlags(bundle.subscribers),
        )
      : Promise.resolve(),
    bundle.payments !== undefined
      ? idbSet(`${IDB_TEST_PAYMENTS_PREFIX}${stationId}`, bundle.payments)
      : Promise.resolve(),
    bundle.ledger !== undefined
      ? idbSet(`${IDB_TEST_LEDGER_PREFIX}${stationId}`, bundle.ledger)
      : Promise.resolve(),
  ]);
}

function getSafeDocId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120) || `id_${Date.now()}`;
}

export async function upsertTestSubscriber(params: {
  stationId: string;
  subscriberNumber: string;
  meterNumber: string;
  subscriberName: string;
  phone?: string;
  previousReading: number;
  currentReading?: number;
  previousDebtYer: number;
  zoneStreet?: string;
  sequenceOrder?: number;
  managerCode?: string;
  accountantId?: string;
  staffToken?: string;
}): Promise<TestSubscriberRecord[]> {
  const subNum = normalizeDigits(params.subscriberNumber).replace(/\D/g, '');
  if (!isTestSubscriberNumber(subNum)) {
    throw new Error('أرقام التجربة مقيدة حصراً من 9001 إلى 9020.');
  }
  const cleanName = params.subscriberName.trim();
  if (!cleanName) {
    throw new Error('يرجى إدخال اسم مشترك التجربة.');
  }

  const safeStationId = getSafeDocId(params.stationId);
  const subId = `test_${subNum}`;
  const cleanMeter = normalizeDigits(params.meterNumber).slice(0, 40);
  const prevRd = Math.max(0, Number(params.previousReading) || 0);
  const currRd = Math.max(
    prevRd,
    Number(params.currentReading ?? prevRd) || prevRd,
  );
  const prevDebt = Math.max(0, Number(params.previousDebtYer) || 0);
  const nowIso = new Date().toISOString();

  const bundle = await loadLocalTestModeBundle(safeStationId);
  const existing = bundle.subscribers.find(
    (s) => s.subscriberNumber === subNum || s.id === subId,
  );

  const record: TestSubscriberRecord = {
    id: subId,
    subscriberNumber: subNum,
    meterNumber: cleanMeter,
    subscriberName: cleanName.slice(0, 120),
    phone: normalizeYemeniPhone(params.phone || existing?.phone || ''),
    previousReading: prevRd,
    currentReading: currRd,
    previousDebtYer: prevDebt,
    creditBalanceYer: existing?.creditBalanceYer ?? 0,
    zoneStreet: (params.zoneStreet || existing?.zoneStreet || 'حارة التجربة').trim() || 'حارة التجربة',
    sequenceOrder:
      Math.max(
        1,
        Math.round(
          Number(
            params.sequenceOrder ??
              existing?.sequenceOrder ??
              Number(subNum) - 9000,
          ) || 1,
        ),
      ),
    needsMeterNumberCompletion: !cleanMeter,
    needsMeterReview: false,
    ...(existing?.lastBillYer !== undefined ? { lastBillYer: existing.lastBillYer } : {}),
    updatedAt: nowIso,
    syncStatus: 'pending',
  };

  const mergedRaw = [
    ...bundle.subscribers.filter((s) => s.subscriberNumber !== subNum && s.id !== subId),
    record,
  ];
  const merged = sortTestSubscribersDisplay(recomputeTestMeterFlags(mergedRaw));
  await saveLocalTestModeBundle(safeStationId, { subscribers: merged });

  const path = `stations/${safeStationId}/test_subscribers/${subId}`;
  try {
    const fsPayload: Record<string, unknown> = {
      id: subId,
      subscriberNumber: subNum,
      meterNumber: cleanMeter,
      subscriberName: record.subscriberName,
      phone: record.phone,
      previousReading: record.previousReading,
      currentReading: record.currentReading,
      previousDebtYer: record.previousDebtYer,
      creditBalanceYer: record.creditBalanceYer ?? 0,
      zoneStreet: record.zoneStreet,
      sequenceOrder: record.sequenceOrder,
      needsMeterNumberCompletion: record.needsMeterNumberCompletion ?? false,
      needsMeterReview: record.needsMeterReview ?? false,
      updatedAt: nowIso,
    };
    if (params.managerCode) {
      fsPayload.managerCode = params.managerCode.trim().toUpperCase();
    }
    if (params.accountantId) {
      fsPayload.accountantId = params.accountantId;
    }
    await setDoc(doc(db, 'stations', safeStationId, 'test_subscribers', subId), fsPayload, {
      merge: true,
    });
    const syncedList = merged.map((s) =>
      s.id === subId ? { ...s, syncStatus: 'synced' as const } : s,
    );
    await saveLocalTestModeBundle(safeStationId, { subscribers: syncedList });
    if (params.staffToken) {
      void fetch(`/api/stations/${encodeURIComponent(safeStationId)}/test-subscribers`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.staffToken}`,
        },
        body: JSON.stringify(record),
      }).catch(() => {});
    }
    return syncedList;
  } catch (err) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return merged;
    }
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function recordTestReading(params: {
  station: StationConfig;
  subscriberNumber: string;
  newReading: number;
  recordedByName: string;
  managerCode?: string;
  staffToken?: string;
}): Promise<{
  subscribers: TestSubscriberRecord[];
  ledger: LedgerEntry[];
  billYer: number;
}> {
  const safeStationId = getSafeDocId(params.station.stationId);
  const subNum = normalizeDigits(params.subscriberNumber).replace(/\D/g, '');
  const bundle = await loadLocalTestModeBundle(safeStationId);
  const target = bundle.subscribers.find((s) => s.subscriberNumber === subNum);
  if (!target) {
    throw new Error('مشترك التجربة غير موجود.');
  }
  const curr = Number(params.newReading);
  if (!Number.isFinite(curr) || curr < target.previousReading) {
    throw new Error('القراءة الجديدة يجب أن تكون أكبر من أو تساوي القراءة السابقة.');
  }

  const calc = computeReadingBasedBill({
    previousReading: target.previousReading,
    currentReading: curr,
    kwhPriceYer: params.station.kwhPriceYer,
    minimumFeeYer: params.station.minimumFeeYer,
    oldDebtYer: target.previousDebtYer,
    creditBalanceYer: target.creditBalanceYer,
  });

  const nowIso = new Date().toISOString();
  const updatedSub: TestSubscriberRecord = {
    ...target,
    previousReading: curr,
    currentReading: curr,
    previousDebtYer: calc.newDebtYer,
    creditBalanceYer: calc.newCreditBalanceYer,
    lastBillYer: calc.billYer,
    updatedAt: nowIso,
    syncStatus: 'synced',
  };

  const ledgerId = `tled_${subNum}_${Date.now()}`;
  const entry: LedgerEntry = {
    id: ledgerId,
    stationId: safeStationId,
    subscriberId: target.id,
    subscriberNumber: subNum,
    meterNumber: target.meterNumber,
    subscriberName: target.subscriberName,
    entryType: 'invoice',
    date: nowIso,
    description: `فاتورة قراءة تجربة (${target.previousReading} ← ${curr} | ${calc.consumptionKwh} ك.و)`,
    debitYer: calc.billYer,
    creditYer: calc.creditAppliedYer,
    balanceAfterYer: calc.newDebtYer,
    creditBalanceAfterYer: calc.newCreditBalanceYer,
    createdBy: params.recordedByName || 'مدير المحطة',
    createdAt: nowIso,
    isTest: true,
    syncStatus: 'synced',
  };

  const nextSubs = sortTestSubscribersDisplay(
    bundle.subscribers.map((s) => (s.id === target.id ? updatedSub : s)),
  );
  const nextLedger = [entry, ...bundle.ledger];
  await saveLocalTestModeBundle(safeStationId, {
    subscribers: nextSubs,
    ledger: nextLedger,
  });

  try {
    const fsSub: Record<string, unknown> = {
      id: updatedSub.id,
      subscriberNumber: updatedSub.subscriberNumber,
      meterNumber: updatedSub.meterNumber,
      subscriberName: updatedSub.subscriberName,
      phone: updatedSub.phone,
      previousReading: updatedSub.previousReading,
      currentReading: updatedSub.currentReading,
      previousDebtYer: updatedSub.previousDebtYer,
      creditBalanceYer: updatedSub.creditBalanceYer ?? 0,
      zoneStreet: updatedSub.zoneStreet,
      sequenceOrder: updatedSub.sequenceOrder,
      needsMeterNumberCompletion: Boolean(updatedSub.needsMeterNumberCompletion),
      needsMeterReview: Boolean(updatedSub.needsMeterReview),
      lastBillYer: calc.billYer,
      updatedAt: nowIso,
    };
    const fsLed: Record<string, unknown> = {
      id: entry.id,
      stationId: safeStationId,
      subscriberId: entry.subscriberId,
      subscriberNumber: entry.subscriberNumber,
      meterNumber: entry.meterNumber,
      subscriberName: entry.subscriberName,
      entryType: entry.entryType,
      date: entry.date,
      description: entry.description,
      debitYer: entry.debitYer,
      creditYer: entry.creditYer,
      balanceAfterYer: entry.balanceAfterYer,
      creditBalanceAfterYer: entry.creditBalanceAfterYer ?? 0,
      createdBy: entry.createdBy,
      createdAt: entry.createdAt,
      isTest: true,
    };
    if (params.managerCode) {
      const code = params.managerCode.trim().toUpperCase();
      fsSub.managerCode = code;
      fsLed.managerCode = code;
    }
    await Promise.all([
      setDoc(doc(db, 'stations', safeStationId, 'test_subscribers', updatedSub.id), fsSub, {
        merge: true,
      }),
      setDoc(doc(db, 'stations', safeStationId, 'ledger', entry.id), fsLed),
    ]);
    if (params.staffToken) {
      void fetch(`/api/stations/${encodeURIComponent(safeStationId)}/test-subscribers/reading`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.staffToken}`,
        },
        body: JSON.stringify({ subscriber: updatedSub, ledgerEntry: entry }),
      }).catch(() => {});
    }
  } catch (err) {
    if (typeof navigator !== 'undefined' && navigator.onLine !== false) {
      handleFirestoreError(err, OperationType.WRITE, `stations/${safeStationId}/test_subscribers`);
    }
  }

  return { subscribers: nextSubs, ledger: nextLedger, billYer: calc.billYer };
}

export async function seedSampleTestSubscribers(params: {
  stationId: string;
  managerCode?: string;
  staffToken?: string;
}): Promise<TestSubscriberRecord[]> {
  const samples = [
    { num: '9001', meter: 'M-9001', name: 'تجربة ١ - أحمد صالح', zone: 'حارة أ (تجربة)', seq: 1, prev: 100, debt: 5000 },
    { num: '9002', meter: 'M-9002', name: 'تجربة ٢ - خالد محمد', zone: 'حارة أ (تجربة)', seq: 2, prev: 250, debt: 12000 },
    { num: '9003', meter: '', name: 'تجربة ٣ - بدون رقم عداد', zone: 'حارة أ (تجربة)', seq: 3, prev: 80, debt: 3500 },
    { num: '9004', meter: 'M-9004', name: 'تجربة ٤ - علي عبدالله', zone: 'حارة ب (تجربة)', seq: 1, prev: 410, debt: 0 },
    { num: '9005', meter: 'M-9004', name: 'تجربة ٥ - عداد مكرر للمراجعة', zone: 'حارة ب (تجربة)', seq: 2, prev: 190, debt: 8000 },
    { num: '9006', meter: 'M-9006', name: 'تجربة ٦ - سعيد ناصر', zone: 'حارة ب (تجربة)', seq: 3, prev: 320, debt: 15000 },
    { num: '9007', meter: 'M-9007', name: 'تجربة ٧ - يحيى حسن', zone: 'حارة ج (تجربة)', seq: 1, prev: 55, debt: 2000 },
    { num: '9008', meter: 'M-9008', name: 'تجربة ٨ - منصور قاسم', zone: 'حارة ج (تجربة)', seq: 2, prev: 620, debt: 22000 },
    { num: '9009', meter: 'M-9009', name: 'تجربة ٩ - طارق علي', zone: 'حارة ج (تجربة)', seq: 3, prev: 145, debt: 4500 },
    { num: '9010', meter: 'M-9010', name: 'تجربة ١٠ - نبيل حمود', zone: 'حارة ج (تجربة)', seq: 4, prev: 300, debt: 9500 },
  ];

  let latest: TestSubscriberRecord[] = [];
  for (const s of samples) {
    latest = await upsertTestSubscriber({
      stationId: params.stationId,
      subscriberNumber: s.num,
      meterNumber: s.meter,
      subscriberName: s.name,
      phone: `77100${s.num}`,
      previousReading: s.prev,
      currentReading: s.prev,
      previousDebtYer: s.debt,
      zoneStreet: s.zone,
      sequenceOrder: s.seq,
      managerCode: params.managerCode,
      staffToken: params.staffToken,
    });
  }
  return latest;
}

export async function clearAllTestModeData(params: {
  stationId: string;
  staffToken?: string;
  managerCode?: string;
}): Promise<void> {
  const safeStationId = getSafeDocId(params.stationId);
  await saveLocalTestModeBundle(safeStationId, {
    subscribers: [],
    payments: [],
    ledger: [],
  });

  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    try {
      const [subSnap, paySnap, ledSnap] = await Promise.all([
        withTimeout(getDocs(collection(db, 'stations', safeStationId, 'test_subscribers')), 3500, null),
        withTimeout(
          getDocs(
            query(
              collection(db, 'stations', safeStationId, 'payments'),
              where('isTest', '==', true),
            ),
          ),
          3500,
          null,
        ),
        withTimeout(
          getDocs(
            query(
              collection(db, 'stations', safeStationId, 'ledger'),
              where('isTest', '==', true),
            ),
          ),
          3500,
          null,
        ),
      ]);
      const deletes: Promise<unknown>[] = [];
      subSnap?.forEach((d) => deletes.push(deleteDoc(d.ref).catch(() => {})));
      paySnap?.forEach((d) => deletes.push(deleteDoc(d.ref).catch(() => {})));
      ledSnap?.forEach((d) => deletes.push(deleteDoc(d.ref).catch(() => {})));
      await withTimeout(Promise.all(deletes), 4000, null);
    } catch {
      // Non-blocking Firestore test cleanup
    }
  }

  if (params.staffToken) {
    await fetch(`/api/stations/${encodeURIComponent(safeStationId)}/test-mode/clear`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.staffToken}`,
      },
      body: JSON.stringify({ managerCode: params.managerCode }),
    }).catch(() => {});
  }
}

interface ManagerStationLifecycleFlags {
  officialModeStarted?: boolean;
  officialModeStartedAt?: string;
  testModeCleared?: boolean;
  foundationalExcelUploaded?: boolean;
  foundationalExcelUploadedAt?: string;
  foundationalClearedAt?: string;
  clearFoundationalUploadedAt?: boolean;
  clearFoundationalClearedAt?: boolean;
}

async function writeManagerStationLifecycleFlags(params: {
  station: StationConfig;
  managerCode?: string;
  flags: ManagerStationLifecycleFlags;
  throwOnError: boolean;
}): Promise<boolean> {
  const safeStationId = getSafeDocId(params.station.stationId);
  const mgrCode = params.managerCode
    ? params.managerCode.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '')
    : '';
  const stRef = doc(db, 'stations', safeStationId);
  const CODE_REGEX = /^[A-Z0-9-]{4,40}$/;
  const ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

  const ALLOWED_STATION_KEYS = new Set([
    'stationName',
    'kwhPriceYer',
    'minimumFeeYer',
    'mainGeneratorKwh',
    'zoneGeneratorKwh',
    'zoneCycleGeneratorKwh',
    'generators',
    'licenseCode',
    'licenseStatus',
    'maxCollectors',
    'maxSubscribers',
    'ownerUid',
    'aiPhotoVerificationEnabled',
    'aiPhotoVerificationSealed',
    'aiPhotoVerificationSealedAt',
    'officialModeStarted',
    'officialModeStartedAt',
    'foundationalExcelUploaded',
    'foundationalExcelUploadedAt',
    'foundationalClearedAt',
    'testModeCleared',
    'managerCode',
    'updatedAt',
  ]);

  try {
    const stSnap = await withTimeout(getDoc(stRef), 4500, null);
    const existingData =
      stSnap && stSnap.exists()
        ? ((stSnap.data() ?? {}) as Record<string, unknown>)
        : null;

    if (existingData) {
      const existingLic = String(existingData.licenseCode ?? '').trim().toUpperCase();
      const existingOwner = String(existingData.ownerUid ?? '');
      const hasOnlyAllowedKeys = Object.keys(existingData).every((k) =>
        ALLOWED_STATION_KEYS.has(k),
      );
      const hasAllRequired =
        typeof existingData.stationName === 'string' &&
        existingData.stationName.trim().length >= 2 &&
        typeof existingData.kwhPriceYer === 'number' &&
        typeof existingData.minimumFeeYer === 'number' &&
        typeof existingData.mainGeneratorKwh === 'number' &&
        CODE_REGEX.test(existingLic) &&
        (existingData.licenseStatus === 'active' || existingData.licenseStatus === 'suspended') &&
        typeof existingData.maxCollectors === 'number' &&
        typeof existingData.maxSubscribers === 'number' &&
        ID_REGEX.test(existingOwner);

      if (hasOnlyAllowedKeys && hasAllRequired) {
        const patch: Record<string, unknown> = {
          updatedAt: serverTimestamp(),
        };
        if (typeof params.flags.officialModeStarted === 'boolean') {
          patch.officialModeStarted = params.flags.officialModeStarted;
        }
        if (typeof params.flags.officialModeStartedAt === 'string') {
          patch.officialModeStartedAt = params.flags.officialModeStartedAt;
        }
        if (typeof params.flags.testModeCleared === 'boolean') {
          patch.testModeCleared = params.flags.testModeCleared;
        }
        if (typeof params.flags.foundationalExcelUploaded === 'boolean') {
          patch.foundationalExcelUploaded = params.flags.foundationalExcelUploaded;
        }
        if (typeof params.flags.foundationalExcelUploadedAt === 'string') {
          patch.foundationalExcelUploadedAt = params.flags.foundationalExcelUploadedAt;
        } else if (
          params.flags.clearFoundationalUploadedAt &&
          'foundationalExcelUploadedAt' in existingData
        ) {
          patch.foundationalExcelUploadedAt = deleteField();
        }
        if (typeof params.flags.foundationalClearedAt === 'string') {
          patch.foundationalClearedAt = params.flags.foundationalClearedAt;
        } else if (
          params.flags.clearFoundationalClearedAt &&
          'foundationalClearedAt' in existingData
        ) {
          patch.foundationalClearedAt = deleteField();
        }
        if (CODE_REGEX.test(mgrCode)) {
          patch.managerCode = mgrCode;
        }
        const updatedOk = await withTimeout(
          updateDoc(stRef, patch).then(() => true),
          5000,
          false,
        );
        if (updatedOk) return true;
      }
    }

    const baseSource = existingData ?? {};
    const candidateLic = String(
      baseSource.licenseCode || params.station.licenseCode || mgrCode || '',
    )
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9-]/g, '');
    const validLic = CODE_REGEX.test(candidateLic)
      ? candidateLic
      : CODE_REGEX.test(mgrCode)
        ? mgrCode
        : 'STN-0000';
    const rawOwner = String(
      baseSource.ownerUid || params.station.ownerUid || 'developer_admin',
    ).replace(/[^a-zA-Z0-9_-]/g, '_');
    const ownerUidClean = ID_REGEX.test(rawOwner) ? rawOwner : 'developer_admin';
    const rawName = String(
      baseSource.stationName || params.station.stationName || 'المحطة',
    )
      .trim()
      .slice(0, 120);
    const stationNameClean = rawName.length >= 2 ? rawName : 'المحطة';

    const sanitizedDoc: Record<string, unknown> = {
      stationName: stationNameClean,
      kwhPriceYer: Math.max(
        0,
        Math.min(100000, Number(baseSource.kwhPriceYer ?? params.station.kwhPriceYer) || 0),
      ),
      minimumFeeYer: Math.max(
        0,
        Math.min(500000, Number(baseSource.minimumFeeYer ?? params.station.minimumFeeYer) || 0),
      ),
      mainGeneratorKwh: Math.max(
        0,
        Number(baseSource.mainGeneratorKwh ?? params.station.mainGeneratorKwh) || 0,
      ),
      licenseCode: validLic,
      licenseStatus:
        (baseSource.licenseStatus ?? params.station.licenseStatus) === 'suspended'
          ? 'suspended'
          : 'active',
      maxCollectors: Math.max(
        1,
        Math.min(500, Number(baseSource.maxCollectors ?? params.station.maxCollectors ?? 25) || 25),
      ),
      maxSubscribers: Math.max(
        1,
        Math.min(
          100000,
          Number(baseSource.maxSubscribers ?? params.station.maxSubscribers ?? 10000) || 10000,
        ),
      ),
      ownerUid: ownerUidClean,
      updatedAt: serverTimestamp(),
    };

    if (
      baseSource.zoneGeneratorKwh &&
      typeof baseSource.zoneGeneratorKwh === 'object' &&
      !Array.isArray(baseSource.zoneGeneratorKwh)
    ) {
      sanitizedDoc.zoneGeneratorKwh = baseSource.zoneGeneratorKwh;
    } else if (params.station.zoneGeneratorKwh) {
      sanitizedDoc.zoneGeneratorKwh = params.station.zoneGeneratorKwh;
    }
    if (
      baseSource.zoneCycleGeneratorKwh &&
      typeof baseSource.zoneCycleGeneratorKwh === 'object' &&
      !Array.isArray(baseSource.zoneCycleGeneratorKwh)
    ) {
      sanitizedDoc.zoneCycleGeneratorKwh = baseSource.zoneCycleGeneratorKwh;
    } else if (params.station.zoneCycleGeneratorKwh) {
      sanitizedDoc.zoneCycleGeneratorKwh = params.station.zoneCycleGeneratorKwh;
    }
    if (Array.isArray(baseSource.generators)) {
      sanitizedDoc.generators = baseSource.generators.slice(0, 50);
    } else if (Array.isArray(params.station.generators)) {
      sanitizedDoc.generators = params.station.generators.slice(0, 50);
    }
    if (typeof baseSource.aiPhotoVerificationEnabled === 'boolean') {
      sanitizedDoc.aiPhotoVerificationEnabled = baseSource.aiPhotoVerificationEnabled;
    } else if (typeof params.station.aiPhotoVerificationEnabled === 'boolean') {
      sanitizedDoc.aiPhotoVerificationEnabled = params.station.aiPhotoVerificationEnabled;
    }

    const effOfficial =
      typeof params.flags.officialModeStarted === 'boolean'
        ? params.flags.officialModeStarted
        : typeof baseSource.officialModeStarted === 'boolean'
          ? baseSource.officialModeStarted
          : params.station.officialModeStarted;
    if (typeof effOfficial === 'boolean') {
      sanitizedDoc.officialModeStarted = effOfficial;
    }

    const effOfficialAt =
      typeof params.flags.officialModeStartedAt === 'string'
        ? params.flags.officialModeStartedAt
        : typeof baseSource.officialModeStartedAt === 'string'
          ? baseSource.officialModeStartedAt
          : params.station.officialModeStartedAt;
    if (typeof effOfficialAt === 'string' && effOfficialAt) {
      sanitizedDoc.officialModeStartedAt = effOfficialAt.slice(0, 60);
    }

    const effTestCleared =
      typeof params.flags.testModeCleared === 'boolean'
        ? params.flags.testModeCleared
        : typeof baseSource.testModeCleared === 'boolean'
          ? baseSource.testModeCleared
          : params.station.testModeCleared;
    if (typeof effTestCleared === 'boolean') {
      sanitizedDoc.testModeCleared = effTestCleared;
    }

    const effFoundational =
      typeof params.flags.foundationalExcelUploaded === 'boolean'
        ? params.flags.foundationalExcelUploaded
        : typeof baseSource.foundationalExcelUploaded === 'boolean'
          ? baseSource.foundationalExcelUploaded
          : params.station.foundationalExcelUploaded;
    if (typeof effFoundational === 'boolean') {
      sanitizedDoc.foundationalExcelUploaded = effFoundational;
    }

    if (typeof params.flags.foundationalExcelUploadedAt === 'string') {
      sanitizedDoc.foundationalExcelUploadedAt =
        params.flags.foundationalExcelUploadedAt.slice(0, 60);
    } else if (
      !params.flags.clearFoundationalUploadedAt &&
      typeof baseSource.foundationalExcelUploadedAt === 'string' &&
      baseSource.foundationalExcelUploadedAt
    ) {
      sanitizedDoc.foundationalExcelUploadedAt =
        baseSource.foundationalExcelUploadedAt.slice(0, 60);
    }

    if (typeof params.flags.foundationalClearedAt === 'string') {
      sanitizedDoc.foundationalClearedAt = params.flags.foundationalClearedAt.slice(0, 60);
    } else if (
      !params.flags.clearFoundationalClearedAt &&
      typeof baseSource.foundationalClearedAt === 'string' &&
      baseSource.foundationalClearedAt
    ) {
      sanitizedDoc.foundationalClearedAt = baseSource.foundationalClearedAt.slice(0, 60);
    }

    if (CODE_REGEX.test(mgrCode)) {
      sanitizedDoc.managerCode = mgrCode;
    } else if (
      typeof baseSource.managerCode === 'string' &&
      CODE_REGEX.test(baseSource.managerCode)
    ) {
      sanitizedDoc.managerCode = baseSource.managerCode;
    }

    return await withTimeout(
      setDoc(stRef, sanitizedDoc).then(() => true),
      5000,
      false,
    );
  } catch (err) {
    if (params.throwOnError) {
      handleFirestoreError(err, OperationType.WRITE, `stations/${safeStationId}`);
    }
    return false;
  }
}

export async function activateOfficialProductionMode(params: {
  station: StationConfig;
  staffToken?: string;
  managerCode?: string;
}): Promise<StationConfig> {
  const safeStationId = getSafeDocId(params.station.stationId);
  const local = await loadLocalTestModeBundle(safeStationId);
  if (local.subscribers.length > 0) {
    throw new Error('يجب مسح جميع بيانات التجربة (9001-9020) أولاً قبل بدء التشغيل الرسمي.');
  }

  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    try {
      const snap = await withTimeout(
        getDocs(collection(db, 'stations', safeStationId, 'test_subscribers')),
        3500,
        null,
      );
      if (snap && !snap.empty) {
        throw new Error('ما زالت هناك بيانات تجربة محفوظة. اضغط "مسح بيانات التجربة" أولاً.');
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('مسح')) throw err;
    }
  }

  const nowIso = new Date().toISOString();
  const nextStation: StationConfig = {
    ...params.station,
    testModeCleared: true,
    officialModeStarted: true,
    officialModeStartedAt: nowIso,
    updatedAt: nowIso,
  };

  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    await writeManagerStationLifecycleFlags({
      station: nextStation,
      managerCode: params.managerCode,
      flags: {
        testModeCleared: true,
        officialModeStarted: true,
        officialModeStartedAt: nowIso,
      },
      throwOnError: false,
    });
  }

  if (params.staffToken && !params.staffToken.startsWith('cloud_')) {
    await fetch(`/api/stations/${encodeURIComponent(safeStationId)}/official-mode/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.staffToken}`,
      },
      body: JSON.stringify({ officialModeStartedAt: nowIso }),
    }).catch(() => {});
  }

  return nextStation;
}

export function subscribeTestSubscribersRealtime(
  stationId: string,
  onUpdate: (subs: TestSubscriberRecord[]) => void,
): Unsubscribe {
  const safeStationId = getSafeDocId(stationId);
  return onSnapshot(
    collection(db, 'stations', safeStationId, 'test_subscribers'),
    (snap) => {
      const items: TestSubscriberRecord[] = [];
      snap.forEach((d) => {
        const x = d.data() as Record<string, unknown>;
        items.push({
          id: d.id,
          subscriberNumber: String(x.subscriberNumber ?? d.id.replace(/^test_/, '')),
          meterNumber: String(x.meterNumber ?? ''),
          subscriberName: String(x.subscriberName ?? ''),
          phone: String(x.phone ?? ''),
          previousReading: Number(x.previousReading ?? 0),
          currentReading: Number(x.currentReading ?? 0),
          previousDebtYer: Number(x.previousDebtYer ?? 0),
          creditBalanceYer: Number(x.creditBalanceYer ?? 0),
          zoneStreet: String(x.zoneStreet ?? ''),
          sequenceOrder: Number(x.sequenceOrder ?? 1),
          needsMeterNumberCompletion: Boolean(x.needsMeterNumberCompletion),
          needsMeterReview: Boolean(x.needsMeterReview),
          ...(typeof x.lastBillYer === 'number' ? { lastBillYer: x.lastBillYer } : {}),
          updatedAt: String(x.updatedAt ?? new Date().toISOString()),
          syncStatus: 'synced',
        });
      });
      const processed = sortTestSubscribersDisplay(recomputeTestMeterFlags(items));
      void saveLocalTestModeBundle(safeStationId, { subscribers: processed });
      onUpdate(processed);
    },
    () => {},
  );
}

// ============================================================
// Rule 0 + Rule 0.5: Foundational Subscribers Excel (1-8999)
// ============================================================

function normalizeFoundationalHeader(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[\u064B-\u065F]/g, '')
    .replace(/[_/\\\-:،,.\s()]+/g, '')
    .toLowerCase();
}

function parseExcelNumericCell(raw: unknown): number {
  const cleaned = normalizeDigits(raw)
    .replace(/[,،\s]/g, '')
    .replace(/[^\d.-]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

const FOUNDATIONAL_HEADER_ALIASES = {
  subscriberNumber: [
    'subscribernumber',
    'subscriberno',
    'subno',
    'subnumber',
    'رقمالمشترك',
    'رقمالاشتراك',
    'كودالمشترك',
    'معرفالمشترك',
  ],
  meterNumber: [
    'meternumber',
    'meter',
    'meterno',
    'رقمعداد',
    'رقمالعداد',
    'العداد',
    'كودالعداد',
  ],
  subscriberName: [
    'subscribername',
    'name',
    'fullname',
    'customername',
    'اسمالمشترك',
    'الاسم',
    'اسمالعميل',
    'الاسمالكامل',
    'المشترك',
  ],
  phone: [
    'phone',
    'phonenumber',
    'mobile',
    'tel',
    'رقمالهاتف',
    'رقمهاتف',
    'الهاتف',
    'التلفون',
    'رقمالجوال',
    'الجوال',
    'رقمالموبايل',
    'جوال',
  ],
  previousReading: [
    'previousreading',
    'prevreading',
    'القراءهالسابقه',
    'قراءهسابقه',
    'السابقه',
  ],
  previousDebt: [
    'previousdebt',
    'debt',
    'balance',
    'المتاخرات',
    'متاخرات',
    'الرصيدالسابق',
    'الديون',
    'المتبقي',
    'مديونيه',
  ],
  zoneStreet: [
    'zonestreet',
    'zone',
    'street',
    'area',
    'الحارهالشارع',
    'الحاره',
    'الشارع',
    'المنطقه',
    'المربع',
    'الحي',
  ],
  sequenceOrder: [
    'sequenceorder',
    'sequence',
    'seq',
    'order',
    'ترتيبالبيت',
    'الترتيب',
    'تسلسل',
    'التسلسل',
    'م',
  ],
  previousReadingDate: [
    'previousreadingdate',
    'lastreadingdate',
    'تاريخاخرقراءه',
    'تاريخالقراءهالسابقه',
    'تاريخالقراءه',
  ],
  collectorCode: [
    'collectorcode',
    'collector',
    'كودالمحصل',
    'المحصل',
    'رقممالمحصل',
    'رقمالمحصل',
  ],
  subscriberType: [
    'subscribertype',
    'readingschedule',
    'نوعالمشترك',
    'نوعالدوره',
    'نظامالقراءه',
    'نوعالقراءه',
    'فترهالقراءه',
  ],
  billingCycle: [
    'billingcycle',
    'cycle',
    'الدوره',
  ],
};

export interface FoundationalExcelParseResult {
  subscribers: Subscriber[];
  missingMeterCount: number;
  duplicateMeterCount: number;
}

export async function parseFoundationalSubscribersExcelFile(
  file: File,
): Promise<FoundationalExcelParseResult> {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: 'array' });
  const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(firstSheet, {
    header: 1,
    defval: '',
  });

  if (matrix.length === 0) {
    throw new Error('ملف Excel فارغ.');
  }

  let headerRowIndex = 0;
  let bestScore = -1;
  const maxScan = Math.min(10, matrix.length);
  const allAliases = new Set(Object.values(FOUNDATIONAL_HEADER_ALIASES).flat());

  for (let r = 0; r < maxScan; r++) {
    const row = matrix[r] ?? [];
    let score = 0;
    for (const cell of row) {
      const norm = normalizeFoundationalHeader(cell);
      if (norm && allAliases.has(norm)) score++;
    }
    if (score > bestScore) {
      bestScore = score;
      headerRowIndex = r;
    }
  }

  const headerCells = (matrix[headerRowIndex] ?? []).map(normalizeFoundationalHeader);
  const findIdx = (aliases: string[]) =>
    headerCells.findIndex((h) => h && aliases.includes(h));

  const idxSubNum = findIdx(FOUNDATIONAL_HEADER_ALIASES.subscriberNumber);
  const idxMeter = findIdx(FOUNDATIONAL_HEADER_ALIASES.meterNumber);
  const idxName = findIdx(FOUNDATIONAL_HEADER_ALIASES.subscriberName);
  const idxPhone = findIdx(FOUNDATIONAL_HEADER_ALIASES.phone);
  const idxPrevRd = findIdx(FOUNDATIONAL_HEADER_ALIASES.previousReading);
  const idxPrevDebt = findIdx(FOUNDATIONAL_HEADER_ALIASES.previousDebt);
  const idxZone = findIdx(FOUNDATIONAL_HEADER_ALIASES.zoneStreet);
  const idxSeq = findIdx(FOUNDATIONAL_HEADER_ALIASES.sequenceOrder);
  const idxPrevDate = findIdx(FOUNDATIONAL_HEADER_ALIASES.previousReadingDate);
  const idxCollector = findIdx(FOUNDATIONAL_HEADER_ALIASES.collectorCode);
  const idxSubType = findIdx(FOUNDATIONAL_HEADER_ALIASES.subscriberType);
  const idxCycle = findIdx(FOUNDATIONAL_HEADER_ALIASES.billingCycle);

  if (idxSubNum === -1) {
    throw new Error('عمود "رقم المشترك" إلزامي في كشف التأسيس الأساسي.');
  }
  if (idxName === -1) {
    throw new Error('عمود "اسم المشترك" إلزامي في كشف التأسيس الأساسي.');
  }

  const nowIso = new Date().toISOString();
  const seenSubNumbers = new Map<string, number>();
  const rawRows: Subscriber[] = [];

  for (let r = headerRowIndex + 1; r < matrix.length; r++) {
    const row = matrix[r] ?? [];
    const excelRowNum = r + 1;
    const rawSubCell = normalizeDigits(row[idxSubNum])
      .replace(/\.0+$/, '')
      .trim();
    const rawNameCell = String(row[idxName] ?? '')
      .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!rawSubCell && !rawNameCell) continue;

    if (!rawSubCell) {
      throw new Error(`رقم المشترك فارغ في السطر ${excelRowNum}. رقم المشترك إلزامي ولا يقبل الفراغ.`);
    }

    const cleanSubDigits = rawSubCell.replace(/\D/g, '');
    if (!cleanSubDigits || cleanSubDigits !== rawSubCell) {
      throw new Error(`رقم المشترك غير صالح في السطر ${excelRowNum} (${rawSubCell}). يجب أن يكون رقماً صحيحاً بين 1 و 8999.`);
    }

    const subInt = Number(cleanSubDigits);
    if (isTestSubscriberNumber(cleanSubDigits)) {
      throw new Error(`هذا رقم تجربة، استخدم رقم حقيقي (السطر ${excelRowNum}: ${cleanSubDigits}).`);
    }
    if (!isRealSubscriberNumber(cleanSubDigits) || subInt < REAL_SUBSCRIBER_MIN || subInt > REAL_SUBSCRIBER_MAX) {
      throw new Error(`رقم المشترك في السطر ${excelRowNum} (${cleanSubDigits}) خارج النطاق المسموح (1 إلى 8999).`);
    }

    const normalizedSubNum = String(subInt);
    if (seenSubNumbers.has(normalizedSubNum)) {
      throw new Error(`رقم المشترك مكرر في السطر ${excelRowNum} (${normalizedSubNum}).`);
    }
    seenSubNumbers.set(normalizedSubNum, excelRowNum);

    if (!rawNameCell) {
      throw new Error(`اسم المشترك فارغ في السطر ${excelRowNum}.`);
    }

    const meterNumber = idxMeter >= 0 ? normalizeDigits(row[idxMeter]).slice(0, 40) : '';
    const phone = idxPhone >= 0 ? normalizeYemeniPhone(row[idxPhone]) : '';
    const previousReading = idxPrevRd >= 0 ? Math.max(0, parseExcelNumericCell(row[idxPrevRd])) : 0;
    const previousDebtYer = idxPrevDebt >= 0 ? Math.max(0, parseExcelNumericCell(row[idxPrevDebt])) : 0;
    const zoneStreet =
      (idxZone >= 0 ? String(row[idxZone] ?? '').trim() : '') || 'شارع عام';
    const sequenceOrder =
      idxSeq >= 0 && parseExcelNumericCell(row[idxSeq]) > 0
        ? Math.max(1, Math.round(parseExcelNumericCell(row[idxSeq])))
        : rawRows.length + 1;
    const previousReadingDate =
      idxPrevDate >= 0 ? normalizeDigits(row[idxPrevDate]).slice(0, 40) : '';
    const rawCollectorCell =
      idxCollector >= 0
        ? normalizeDigits(row[idxCollector]).trim().toUpperCase().slice(0, 60)
        : '';
    const rawTypeCell =
      idxSubType >= 0 ? String(row[idxSubType] ?? '').trim().toLowerCase() : '';
    const subscriberType: 'monthly' | 'semi_monthly' | undefined =
      rawTypeCell.includes('مرتين') ||
      rawTypeCell.includes('نصف') ||
      rawTypeCell.includes('semi') ||
      rawTypeCell.includes('2')
        ? 'semi_monthly'
        : rawTypeCell.includes('مرة') ||
            rawTypeCell.includes('مره') ||
            rawTypeCell.includes('شهر') ||
            rawTypeCell.includes('month') ||
            rawTypeCell === '1-30' ||
            rawTypeCell === '1'
          ? 'monthly'
          : undefined;
    const rawCycleCell =
      idxCycle >= 0 ? normalizeDigits(row[idxCycle]).trim() : '';
    const billingCycle: '1-30' | '1-15' | '16-30' | undefined =
      rawCycleCell === '1-15' || rawCycleCell === '16-30' || rawCycleCell === '1-30'
        ? rawCycleCell
        : subscriberType === 'monthly'
          ? '1-30'
          : undefined;

    rawRows.push({
      id: `sub_${normalizedSubNum}`,
      subscriberNumber: normalizedSubNum,
      meterNumber,
      needsMeterNumberCompletion: !meterNumber,
      needsMeterReview: false,
      subscriberName: rawNameCell.slice(0, 120),
      phone,
      previousReading,
      currentReading: previousReading,
      ...(previousReadingDate ? { previousReadingDate } : {}),
      ...(rawCollectorCell
        ? {
            assignedCollectorId: rawCollectorCell,
            ...(rawCollectorCell.length >= 4 ? { collectorCode: rawCollectorCell } : {}),
          }
        : {}),
      ...(subscriberType ? { subscriberType } : {}),
      ...(billingCycle ? { billingCycle } : {}),
      previousDebtYer,
      creditBalanceYer: 0,
      zoneStreet,
      sequenceOrder,
      syncStatus: 'pending',
      updatedAt: nowIso,
    });
  }

  if (rawRows.length === 0) {
    throw new Error('لم يتم العثور على أي مشتركين في ملف Excel.');
  }

  const meterCounts = new Map<string, number>();
  for (const s of rawRows) {
    const m = s.meterNumber.trim();
    if (m) meterCounts.set(m, (meterCounts.get(m) ?? 0) + 1);
  }

  let missingMeterCount = 0;
  let duplicateMeterCount = 0;
  const flagged = rawRows.map((s) => {
    const m = s.meterNumber.trim();
    const missing = !m;
    const dup = Boolean(m && (meterCounts.get(m) ?? 0) > 1);
    if (missing) missingMeterCount++;
    if (dup) duplicateMeterCount++;
    return {
      ...s,
      needsMeterNumberCompletion: missing,
      needsMeterReview: dup,
    };
  });

  return {
    subscribers: flagged,
    missingMeterCount,
    duplicateMeterCount,
  };
}

export function downloadFoundationalExcelTemplate(): void {
  const rows = [
    {
      'رقم المشترك': 1123,
      'رقم العداد': '50101',
      'اسم المشترك': 'محمد علي صالح الحداد',
      'رقم الهاتف': '771112233',
      'القراءة السابقة': 1250,
      'المتأخرات': 0,
      'الحارة/الشارع': 'الحارة الشرقية',
      'ترتيب البيت': 1,
      'تاريخ آخر قراءة': '2026-11-30',
      'نظام القراءة': 'مرتين بالشهر',
    },
    {
      'رقم المشترك': 45,
      'رقم العداد': '',
      'اسم المشترك': 'عبدالله أحمد قاسم',
      'رقم الهاتف': '773334455',
      'القراءة السابقة': 840,
      'المتأخرات': 3500,
      'الحارة/الشارع': 'الحارة الشرقية',
      'ترتيب البيت': 2,
      'تاريخ آخر قراءة': '2026-11-30',
      'نظام القراءة': 'مرة شهرياً',
    },
  ];
  const guideRows = [
    {
      'اسم العمود': 'رقم المشترك',
      'الحالة': 'إلزامي (1 إلى 8999)',
      'التوضيح': 'الرقم المرجعي الثابت الذي يحدده المحاسب (مثال: 1123 أو 45 — ليس تسلسلاً ويُحفظ كما هو بدون تغيير أو إعادة ترقيم)',
    },
    {
      'اسم العمود': 'اسم المشترك',
      'الحالة': 'إلزامي',
      'التوضيح': 'الاسم الكامل للمشترك للبحث في المحصّل والمدير والمحاسب',
    },
    {
      'اسم العمود': 'رقم العداد',
      'الحالة': 'اختياري (ثانوي)',
      'التوضيح': 'يمكن تركه فارغاً لمن لا يملك رقم عداد الآن وتعديله لاحقاً',
    },
    {
      'اسم العمود': 'رقم الهاتف',
      'الحالة': 'اختياري',
      'التوضيح': 'رقم الهاتف من 9 أرقام (مثال: 771112233)',
    },
    {
      'اسم العمود': 'القراءة السابقة',
      'الحالة': 'اختياري (الافتراضي 0)',
      'التوضيح': 'آخر قراءة معتمدة للعداد بالكيلوواط ساعة',
    },
    {
      'اسم العمود': 'المتأخرات',
      'الحالة': 'اختياري (الافتراضي 0)',
      'التوضيح': 'المتأخرات السابقة بالريال اليمني',
    },
    {
      'اسم العمود': 'الحارة/الشارع',
      'الحالة': 'اختياري',
      'التوضيح': 'اسم الحارة أو الشارع لخط سير المحصّلين',
    },
    {
      'اسم العمود': 'ترتيب البيت',
      'الحالة': 'اختياري',
      'التوضيح': 'ترتيب ميداني في خط السير فقط ولا يغير رقم المشترك',
    },
    {
      'اسم العمود': 'نظام القراءة',
      'الحالة': 'اختياري (الافتراضي: مرتين بالشهر)',
      'التوضيح': 'اتركه فارغاً أو اكتب (مرتين بالشهر) للقراءة في 15 و 30، واكتب (مرة شهرياً) للمشترك الذي يفضل قراءة واحدة نهاية الشهر',
    },
  ];
  const sheet = XLSX.utils.json_to_sheet(rows);
  sheet['!cols'] = [
    { wch: 14 },
    { wch: 14 },
    { wch: 28 },
    { wch: 15 },
    { wch: 16 },
    { wch: 14 },
    { wch: 22 },
    { wch: 14 },
    { wch: 18 },
    { wch: 18 },
  ];
  const guideSheet = XLSX.utils.json_to_sheet(guideRows);
  guideSheet['!cols'] = [{ wch: 18 }, { wch: 26 }, { wch: 76 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet, 'التأسيس_الأساسي');
  XLSX.utils.book_append_sheet(wb, guideSheet, 'تعليمات_الأعمدة');
  XLSX.writeFile(wb, 'نموذج_التأسيس_الأساسي_1_8999.xlsx');
}

export function exportStationSubscribersExcelOnly(
  stationName: string,
  subscribers: Subscriber[],
): void {
  const rows = subscribers.map((s) => ({
    'رقم المشترك': s.subscriberNumber || s.id.replace(/^sub_/, ''),
    'رقم العداد': s.meterNumber,
    'اسم المشترك': s.subscriberName,
    'رقم الهاتف': s.phone,
    'القراءة السابقة': s.previousReading,
    'القراءة الحالية': s.currentReading,
    'المتأخرات (ر.ي)': s.previousDebtYer,
    'رصيد دائن (ر.ي)': s.creditBalanceYer ?? 0,
    'الحارة/الشارع': s.zoneStreet,
    'ترتيب البيت': s.sequenceOrder,
    'نظام القراءة':
      s.subscriberType === 'monthly' || (!s.subscriberType && s.billingCycle === '1-30')
        ? 'مرة شهرياً'
        : 'مرتين بالشهر',
    'ملاحظة العداد': s.needsMeterNumberCompletion
      ? 'يحتاج إكمال رقم العداد'
      : s.needsMeterReview
        ? 'يحتاج مراجعة (عداد مكرر)'
        : 'مكتمل',
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'المشتركون');
  XLSX.writeFile(
    wb,
    `كشف_المشتركين_${(stationName || 'المحطة').replace(/\s+/g, '_')}.xlsx`,
  );
}

const FIRESTORE_CODE_REGEX = /^[A-Z0-9-]{4,40}$/;

function sanitizeFirestoreCode(raw?: string): string {
  if (!raw) return '';
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
  return FIRESTORE_CODE_REGEX.test(cleaned) ? cleaned : '';
}

export async function syncFoundationalUploadToCloud(params: {
  station: StationConfig;
  subscribers: Subscriber[];
  uploadedAt: string;
  managerCode?: string;
  staffToken?: string;
  skipExpress?: boolean;
  skipFirestore?: boolean;
}): Promise<{ expressDone: boolean; firestoreDone: boolean }> {
  const safeStationId = getSafeDocId(params.station.stationId);
  const mgrCode =
    sanitizeFirestoreCode(params.managerCode) ||
    sanitizeFirestoreCode(params.station.licenseCode);
  const isCloudOnly = !params.staffToken || params.staffToken.startsWith('cloud_');
  const online = typeof navigator === 'undefined' || navigator.onLine !== false;

  let expressDone = Boolean(params.skipExpress || isCloudOnly);
  if (!expressDone && online) {
    try {
      let allExpressOk = true;
      const BACKEND_CHUNK = 300;
      for (let i = 0; i < params.subscribers.length; i += BACKEND_CHUNK) {
        const batch = params.subscribers.slice(i, i + BACKEND_CHUNK);
        const isLast = i + BACKEND_CHUNK >= params.subscribers.length;
        const resp = await fetchWithTimeout(
          `/api/stations/${encodeURIComponent(safeStationId)}/foundational-upload`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${params.staffToken}`,
            },
            body: JSON.stringify({
              subscribers: batch,
              replaceExisting: i === 0,
              finalize: isLast,
              foundationalExcelUploadedAt: params.uploadedAt,
            }),
          },
          7000,
        );
        if (!resp) {
          allExpressOk = false;
          break;
        }
        const ct = resp.headers.get('content-type') || '';
        if (!ct.includes('application/json')) {
          // Static hosting without Express backend
          allExpressOk = true;
          break;
        }
        if (!resp.ok) {
          if (resp.status >= 500) {
            allExpressOk = false;
            break;
          }
          const data = (await resp.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error || 'تعذر حفظ كشف التأسيس في الخادم.');
        }
      }
      expressDone = allExpressOk;
    } catch (err) {
      if (err instanceof Error && err.message.includes('تعذر حفظ كشف التأسيس')) {
        throw err;
      }
      expressDone = false;
    }
  }

  let firestoreDone = Boolean(params.skipFirestore);
  if (!firestoreDone && online) {
    try {
      const flagsSaved = await writeManagerStationLifecycleFlags({
        station: {
          ...params.station,
          officialModeStarted: true,
          officialModeStartedAt: params.station.officialModeStartedAt || params.uploadedAt,
          testModeCleared: true,
          foundationalExcelUploaded: true,
          foundationalExcelUploadedAt: params.uploadedAt,
          foundationalClearedAt: undefined,
        },
        managerCode: mgrCode,
        flags: {
          officialModeStarted: true,
          testModeCleared: true,
          foundationalExcelUploaded: true,
          foundationalExcelUploadedAt: params.uploadedAt,
          clearFoundationalClearedAt: true,
        },
        throwOnError: false,
      });

      const subsCol = collection(db, 'stations', safeStationId, 'subscribers');
      const existingSnap = await withTimeout(
        getDocsFromServer(subsCol),
        7000,
        null,
      );
      if (existingSnap && !existingSnap.empty) {
        const newIdSet = new Set(params.subscribers.map((s) => getSafeDocId(s.id)));
        const staleRefs = existingSnap.docs
          .filter((d) => !newIdSet.has(d.id))
          .map((d) => d.ref);
        const DEL_BATCH = 300;
        for (let i = 0; i < staleRefs.length; i += DEL_BATCH) {
          const slice = staleRefs.slice(i, i + DEL_BATCH);
          const batch = writeBatch(db);
          slice.forEach((ref) => batch.delete(ref));
          const delOk = await withTimeout(batch.commit().then(() => true), 10000, false);
          if (!delOk) {
            await Promise.all(
              slice.map((ref) => deleteDoc(ref).catch(() => {})),
            );
          }
        }
      }

      let allBatchesCommitted = true;
      const WRITE_BATCH = 250;
      for (let i = 0; i < params.subscribers.length; i += WRITE_BATCH) {
        const chunk = params.subscribers.slice(i, i + WRITE_BATCH);
        const batch = writeBatch(db);
        chunk.forEach((sub) => {
          const cleanName = String(sub.subscriberName ?? '').trim().slice(0, 120);
          const safeName =
            cleanName.length >= 2
              ? cleanName
              : (cleanName || `مشترك ${sub.subscriberNumber || ''}`).padEnd(2, '.');
          const prevRd = Math.max(0, Number(sub.previousReading) || 0);
          const curRd = Math.max(prevRd, Number(sub.currentReading) || prevRd);
          const assignedId = String(sub.assignedCollectorId ?? '').trim().slice(0, 128);
          const colCode = sanitizeFirestoreCode(sub.collectorCode || assignedId);
          const subRef = doc(db, 'stations', safeStationId, 'subscribers', getSafeDocId(sub.id));
          batch.set(
            subRef,
            {
              subscriberNumber: sub.subscriberNumber || sub.id.replace(/^sub_/, ''),
              meterNumber: String(sub.meterNumber ?? '').slice(0, 40),
              needsMeterNumberCompletion: Boolean(sub.needsMeterNumberCompletion),
              needsMeterReview: Boolean(sub.needsMeterReview),
              subscriberName: safeName,
              phone: String(sub.phone ?? '').slice(0, 25),
              previousReading: prevRd,
              currentReading: curRd,
              ...(sub.previousReadingDate ? { previousReadingDate: sub.previousReadingDate } : {}),
              previousDebtYer: Math.max(0, Number(sub.previousDebtYer) || 0),
              creditBalanceYer: Math.max(0, Number(sub.creditBalanceYer) || 0),
              zoneStreet: String(sub.zoneStreet ?? '').trim().slice(0, 120) || 'شارع عام',
              sequenceOrder: Math.max(1, Math.min(100000, Math.round(Number(sub.sequenceOrder) || 1))),
              ...(assignedId ? { assignedCollectorId: assignedId } : {}),
              ...(colCode ? { collectorCode: colCode } : {}),
              ...(sub.subscriberType === 'monthly' || sub.subscriberType === 'semi_monthly'
                ? { subscriberType: sub.subscriberType }
                : {}),
              ...(sub.billingCycle === '1-30' ||
              sub.billingCycle === '1-15' ||
              sub.billingCycle === '16-30'
                ? { billingCycle: sub.billingCycle }
                : {}),
              updatedAt: serverTimestamp(),
              ...(mgrCode ? { managerCode: mgrCode } : {}),
            },
            { merge: true },
          );
        });
        const ok = await withTimeout(batch.commit().then(() => true), 12000, false);
        if (!ok) {
          allBatchesCommitted = false;
        }
      }

      if (flagsSaved && allBatchesCommitted) {
        const verifySnap = await withTimeout(getDocsFromServer(subsCol), 7000, null);
        const expectedIds = new Set(params.subscribers.map((s) => getSafeDocId(s.id)));
        const serverIds = new Set<string>();
        verifySnap?.forEach((d) => serverIds.add(d.id));
        const allPresent =
          Boolean(verifySnap) &&
          Array.from(expectedIds).every((id) => serverIds.has(id));
        firestoreDone = allPresent;
      } else {
        firestoreDone = false;
      }
    } catch {
      firestoreDone = false;
    }
  }

  return { expressDone, firestoreDone };
}

export async function syncFoundationalDeleteToCloud(params: {
  station: StationConfig;
  clearedAt: string;
  managerCode?: string;
  staffToken?: string;
  skipExpress?: boolean;
  skipFirestore?: boolean;
}): Promise<{ expressDone: boolean; firestoreDone: boolean }> {
  const safeStationId = getSafeDocId(params.station.stationId);
  const mgrCode =
    sanitizeFirestoreCode(params.managerCode) ||
    sanitizeFirestoreCode(params.station.licenseCode);
  const isCloudOnly = !params.staffToken || params.staffToken.startsWith('cloud_');
  const online = typeof navigator === 'undefined' || navigator.onLine !== false;

  let expressDone = Boolean(params.skipExpress || isCloudOnly);
  if (!expressDone && online) {
    try {
      const resp = await fetchWithTimeout(
        `/api/stations/${encodeURIComponent(safeStationId)}/foundational-subscribers`,
        {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${params.staffToken}`,
          },
        },
        6000,
      );
      if (!resp) {
        expressDone = false;
      } else {
        const ct = resp.headers.get('content-type') || '';
        if (!ct.includes('application/json')) {
          expressDone = true;
        } else if (resp.ok || resp.status === 404) {
          expressDone = true;
        } else if (resp.status >= 500) {
          expressDone = false;
        } else {
          const data = (await resp.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error || 'تعذر حذف كشف المشتركين من الخادم.');
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('تعذر حذف كشف المشتركين')) {
        throw err;
      }
      expressDone = false;
    }
  }

  let firestoreDone = Boolean(params.skipFirestore);
  if (!firestoreDone && online) {
    try {
      const clearedStationPayload: StationConfig = {
        ...params.station,
        foundationalExcelUploaded: false,
        foundationalExcelUploadedAt: undefined,
        foundationalClearedAt: params.clearedAt,
      };
      let flagsSaved = await writeManagerStationLifecycleFlags({
        station: clearedStationPayload,
        managerCode: mgrCode,
        flags: {
          officialModeStarted: Boolean(params.station.officialModeStarted),
          testModeCleared: Boolean(params.station.testModeCleared),
          foundationalExcelUploaded: false,
          clearFoundationalUploadedAt: true,
          foundationalClearedAt: params.clearedAt,
        },
        throwOnError: false,
      });
      if (!flagsSaved) {
        flagsSaved = await writeManagerStationLifecycleFlags({
          station: clearedStationPayload,
          managerCode: mgrCode,
          flags: {
            officialModeStarted: Boolean(params.station.officialModeStarted),
            testModeCleared: Boolean(params.station.testModeCleared),
            foundationalExcelUploaded: false,
            clearFoundationalUploadedAt: true,
            foundationalClearedAt: params.clearedAt,
          },
          throwOnError: false,
        });
      }

      if (!flagsSaved) {
        return { expressDone, firestoreDone: false };
      }

      const stRef = doc(db, 'stations', safeStationId);
      const verifyStationSnap = await withTimeout(getDocFromServer(stRef), 5000, null);
      const stationClearedInServer = Boolean(
        verifyStationSnap &&
          verifyStationSnap.exists() &&
          verifyStationSnap.data()?.foundationalExcelUploaded === false,
      );
      if (!stationClearedInServer) {
        return { expressDone, firestoreDone: false };
      }

      await withTimeout(
        setDoc(
          doc(db, 'stations', safeStationId, 'settings', 'receiptCounter'),
          {
            stationId: safeStationId,
            lastSeq: 0,
            ...(mgrCode ? { managerCode: mgrCode } : {}),
            updatedAt: serverTimestamp(),
          },
          { merge: true },
        ).catch(() => {}),
        5000,
        undefined,
      );

      const subCols = [
        'subscribers',
        'readings',
        'receipts',
        'payments',
        'ledger',
        'alerts',
        'expenses',
        'meterMatches',
      ];
      const wipeResults = await Promise.all(
        subCols.map(async (colName) => {
          const colRef = collection(db, 'stations', safeStationId, colName);
          for (let pass = 0; pass < 5; pass++) {
            const serverSnap = await withTimeout(getDocsFromServer(colRef), 7000, null);
            const snap = serverSnap ?? (await withTimeout(getDocs(colRef), 4500, null));
            if (!snap) return false;
            if (snap.empty) return true;

            let anyDeleted = false;
            const DEL_BATCH = 300;
            for (let i = 0; i < snap.docs.length; i += DEL_BATCH) {
              const slice = snap.docs.slice(i, i + DEL_BATCH);
              const batch = writeBatch(db);
              slice.forEach((d) => batch.delete(d.ref));
              const ok = await withTimeout(batch.commit().then(() => true), 8000, false);
              if (ok) {
                anyDeleted = true;
              } else {
                const individualResults = await withTimeout(
                  Promise.all(
                    slice.map((d) =>
                      deleteDoc(d.ref)
                        .then(() => true)
                        .catch(() => false),
                    ),
                  ),
                  7000,
                  [] as boolean[],
                );
                if (individualResults.some(Boolean)) {
                  anyDeleted = true;
                }
              }
            }
            if (!anyDeleted) return false;
          }
          const finalCheck = await withTimeout(getDocsFromServer(colRef), 5000, null);
          return Boolean(finalCheck && finalCheck.empty);
        }),
      );

      firestoreDone = wipeResults.every(Boolean);
    } catch {
      firestoreDone = false;
    }
  }

  return { expressDone, firestoreDone };
}

export async function uploadFoundationalSubscribersToStation(params: {
  station: StationConfig;
  subscribers: Subscriber[];
  managerCode?: string;
  staffToken?: string;
}): Promise<{
  station: StationConfig;
  subscribers: Subscriber[];
}> {
  if (params.subscribers.length === 0) {
    throw new Error('قائمة المشتركين فارغة.');
  }

  const safeStationId = getSafeDocId(params.station.stationId);
  const nowIso = new Date().toISOString();
  const mgrCode =
    sanitizeFirestoreCode(params.managerCode) ||
    sanitizeFirestoreCode(params.station.licenseCode);
  const isCloudOnly = !params.staffToken || params.staffToken.startsWith('cloud_');

  const pendingSubs: Subscriber[] = params.subscribers.map((s) => ({
    ...s,
    syncStatus: 'pending',
    importedLocally: true,
    ...(isCloudOnly ? {} : { serverSynced: false }),
    firestoreSynced: false,
    updatedAt: nowIso,
  }));

  const nextStation: StationConfig = {
    ...params.station,
    officialModeStarted: true,
    officialModeStartedAt: params.station.officialModeStartedAt || nowIso,
    testModeCleared: true,
    foundationalExcelUploaded: true,
    foundationalExcelUploadedAt: nowIso,
    foundationalClearedAt: undefined,
    updatedAt: nowIso,
  };

  // Persist pending upload action + local state FIRST so a mid-upload failure or offline upload NEVER drops rows
  await savePendingFoundationalLifecycle({
    action: 'upload',
    stationId: safeStationId,
    uploadedAt: nowIso,
    updatedAt: nowIso,
    ...(mgrCode ? { managerCode: mgrCode } : {}),
    subscriberCount: pendingSubs.length,
    expressDone: isCloudOnly,
    firestoreDone: false,
  });

  try {
    const cached = await withTimeout(
      idbGet<{
        station: StationConfig;
        subscribers: Subscriber[];
        [key: string]: unknown;
      }>(`station_state_v3_${safeStationId}`),
      2500,
      null,
    );
    if (cached) {
      await withTimeout(
        idbSet(`station_state_v3_${safeStationId}`, {
          ...cached,
          station: nextStation,
          subscribers: pendingSubs,
        }),
        2500,
        undefined,
      );
    }
  } catch {
    // Non-blocking
  }
  await withTimeout(
    cloudAdminSyncStationState({ station: nextStation, subscribers: pendingSubs }).catch(() => {}),
    3000,
    undefined,
  );

  const syncRes = await syncFoundationalUploadToCloud({
    station: nextStation,
    subscribers: pendingSubs,
    uploadedAt: nowIso,
    managerCode: mgrCode,
    staffToken: params.staffToken,
  });

  if (syncRes.expressDone && syncRes.firestoreDone) {
    const confirmedSubs: Subscriber[] = pendingSubs.map((s) => ({
      ...s,
      syncStatus: 'synced',
      importedLocally: false,
      ...(isCloudOnly ? {} : { serverSynced: true }),
      firestoreSynced: true,
    }));
    await clearPendingFoundationalLifecycle(safeStationId);
    try {
      const cached = await withTimeout(
        idbGet<{
          station: StationConfig;
          subscribers: Subscriber[];
          [key: string]: unknown;
        }>(`station_state_v3_${safeStationId}`),
        2500,
        null,
      );
      if (cached) {
        await withTimeout(
          idbSet(`station_state_v3_${safeStationId}`, {
            ...cached,
            station: nextStation,
            subscribers: confirmedSubs,
          }),
          2500,
          undefined,
        );
      }
    } catch {
      // Non-blocking
    }
    await withTimeout(
      cloudAdminSyncStationState({ station: nextStation, subscribers: confirmedSubs }).catch(() => {}),
      3000,
      undefined,
    );
    return {
      station: nextStation,
      subscribers: confirmedSubs,
    };
  }

  await savePendingFoundationalLifecycle({
    action: 'upload',
    stationId: safeStationId,
    uploadedAt: nowIso,
    updatedAt: new Date().toISOString(),
    ...(mgrCode ? { managerCode: mgrCode } : {}),
    subscriberCount: pendingSubs.length,
    expressDone: syncRes.expressDone,
    firestoreDone: syncRes.firestoreDone,
  });

  return {
    station: nextStation,
    subscribers: pendingSubs,
  };
}

export async function deleteFoundationalSubscribersFromStation(params: {
  station: StationConfig;
  managerCode?: string;
  staffToken?: string;
}): Promise<StationConfig> {
  const safeStationId = getSafeDocId(params.station.stationId);
  const nowIso = new Date().toISOString();
  const mgrCode =
    sanitizeFirestoreCode(params.managerCode) ||
    sanitizeFirestoreCode(params.station.licenseCode);
  const isCloudOnly = !params.staffToken || params.staffToken.startsWith('cloud_');

  const nextStation: StationConfig = {
    ...params.station,
    foundationalExcelUploaded: false,
    foundationalExcelUploadedAt: undefined,
    foundationalClearedAt: nowIso,
    updatedAt: nowIso,
  };

  // 1. Persist pending delete marker FIRST so offline delete is queued and survives reloads/reconnects
  await savePendingFoundationalLifecycle({
    action: 'delete',
    stationId: safeStationId,
    clearedAt: nowIso,
    updatedAt: nowIso,
    ...(mgrCode ? { managerCode: mgrCode } : {}),
    expressDone: isCloudOnly,
    firestoreDone: false,
  });

  // 2. Zero all local caches immediately (receipt counter, cloud vault, IDB station state, photos, match caches, alerts history, accounting)
  resetLocalReceiptCounter(safeStationId);
  await withTimeout(
    cloudAdminSyncStationState({ station: nextStation, subscribers: [], clearAllActivity: true }).catch(() => {}),
    3000,
    undefined,
  );
  await withTimeout(
    Promise.all([
      clearStationAlertsHistory(safeStationId).catch(() => {}),
      clearLocalMeterPhotos(safeStationId).catch(() => {}),
      clearStationMatchCaches(safeStationId).catch(() => {}),
    ]),
    2500,
    undefined,
  );
  try {
    const cached = await withTimeout(
      idbGet<{
        station: StationConfig;
        subscribers: Subscriber[];
        [key: string]: unknown;
      }>(`station_state_v3_${safeStationId}`),
      2500,
      null,
    );
    await withTimeout(
      idbSet(`station_state_v3_${safeStationId}`, {
        ...(cached ?? {}),
        station: nextStation,
        subscribers: [],
        readings: [],
        receipts: [],
        payments: [],
        ledger: [],
        alerts: [],
        expenses: [],
      }),
      2500,
      undefined,
    );
    await withTimeout(
      Promise.all([
        idbSet(`station_payments_v1_${safeStationId}`, []),
        idbSet(`station_ledger_v1_${safeStationId}`, []),
      ]),
      2500,
      undefined,
    );
  } catch {
    // Non-blocking
  }

  // 3. Execute remote Express + Firestore cleanup if online; keep marker pending until ALL 8 subcollections + Express succeed
  const syncRes = await syncFoundationalDeleteToCloud({
    station: nextStation,
    clearedAt: nowIso,
    managerCode: mgrCode,
    staffToken: params.staffToken,
  });

  if (syncRes.expressDone && syncRes.firestoreDone) {
    await clearPendingFoundationalLifecycle(safeStationId);
  } else {
    await savePendingFoundationalLifecycle({
      action: 'delete',
      stationId: safeStationId,
      clearedAt: nowIso,
      updatedAt: new Date().toISOString(),
      ...(mgrCode ? { managerCode: mgrCode } : {}),
      expressDone: syncRes.expressDone,
      firestoreDone: syncRes.firestoreDone,
    });
  }

  return nextStation;
}



