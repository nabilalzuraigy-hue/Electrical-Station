import { doc, runTransaction, serverTimestamp } from 'firebase/firestore';
import { db } from './firebase';
import { idbGet, idbSet } from './indexedDbCache';
import type { PaymentReceipt, StationPaymentRecord } from '../types/station';

const LS_SEQ_PREFIX = 'st_rc_seq_v1_';
const IDB_SEQ_PREFIX = 'receipt_seq_v1_';

function safeStationId(stationId: string): string {
  const clean = stationId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return clean.slice(0, 120) || 'station';
}

function normalizeCode(raw?: string): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '');
}

export function formatReceiptNumber(seq: number): string {
  const clean = Math.max(1, Math.round(Number(seq) || 1));
  return String(clean).padStart(5, '0');
}

export function parseReceiptNumberSeq(receiptNumber?: string | null): number {
  const raw = String(receiptNumber ?? '').trim();
  if (!raw) return 0;
  const match = raw.match(/(\d{1,10})$/);
  if (!match) return 0;
  const n = Number(match[1]);
  return Number.isInteger(n) && n >= 1 ? n : 0;
}

export function getRecordReceiptSeq(
  rec?: { receiptSeq?: number; receiptNumber?: string; isReversal?: boolean } | null,
): number {
  if (!rec || rec.isReversal) return 0;
  if (typeof rec.receiptSeq === 'number' && Number.isFinite(rec.receiptSeq) && rec.receiptSeq >= 1) {
    return Math.round(rec.receiptSeq);
  }
  return parseReceiptNumberSeq(rec.receiptNumber);
}

export function collectUsedReceiptSeqs(params: {
  receipts?: Array<Pick<PaymentReceipt, 'id' | 'receiptSeq' | 'receiptNumber'>>;
  payments?: Array<Pick<StationPaymentRecord, 'id' | 'receiptSeq' | 'receiptNumber' | 'isReversal' | 'isTest'>>;
  excludeId?: string;
}): Set<number> {
  const used = new Set<number>();
  for (const rc of params.receipts ?? []) {
    if (!rc || rc.id === params.excludeId) continue;
    const seq = getRecordReceiptSeq(rc);
    if (seq >= 1) used.add(seq);
  }
  for (const p of params.payments ?? []) {
    if (!p || p.id === params.excludeId || p.isReversal || p.isTest) continue;
    const seq = getRecordReceiptSeq(p);
    if (seq >= 1) used.add(seq);
  }
  return used;
}

export function getLocalReceiptCounterFloor(stationId: string): number {
  const safeId = safeStationId(stationId);
  try {
    const raw = localStorage.getItem(`${LS_SEQ_PREFIX}${safeId}`);
    const n = Number(raw ?? '0');
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  } catch {
    return 0;
  }
}

export function setLocalReceiptCounterFloor(stationId: string, floorSeq: number): void {
  const safeId = safeStationId(stationId);
  const clean = Math.max(0, Math.floor(Number(floorSeq) || 0));
  try {
    const prev = getLocalReceiptCounterFloor(safeId);
    if (clean > prev || clean === 0) {
      localStorage.setItem(`${LS_SEQ_PREFIX}${safeId}`, String(clean));
      void idbSet(`${IDB_SEQ_PREFIX}${safeId}`, clean).catch(() => {});
    }
  } catch {
    // ignore storage limits
  }
}

export function resetLocalReceiptCounter(stationId: string): void {
  const safeId = safeStationId(stationId);
  try {
    localStorage.setItem(`${LS_SEQ_PREFIX}${safeId}`, '0');
  } catch {
    // ignore
  }
  void idbSet(`${IDB_SEQ_PREFIX}${safeId}`, 0).catch(() => {});
}

export async function hydrateLocalReceiptCounterFromIdb(stationId: string): Promise<number> {
  const safeId = safeStationId(stationId);
  const lsVal = getLocalReceiptCounterFloor(safeId);
  try {
    const idbVal = Number((await idbGet<number>(`${IDB_SEQ_PREFIX}${safeId}`)) ?? 0);
    const best = Math.max(lsVal, Number.isFinite(idbVal) ? Math.floor(idbVal) : 0);
    if (best > lsVal) {
      try {
        localStorage.setItem(`${LS_SEQ_PREFIX}${safeId}`, String(best));
      } catch {
        // ignore
      }
    }
    return best;
  } catch {
    return lsVal;
  }
}

export function getMaxKnownReceiptSeq(params: {
  stationId: string;
  receipts?: Array<Pick<PaymentReceipt, 'receiptSeq' | 'receiptNumber'>>;
  payments?: Array<Pick<StationPaymentRecord, 'receiptSeq' | 'receiptNumber' | 'isReversal' | 'isTest'>>;
}): number {
  let maxSeq = getLocalReceiptCounterFloor(params.stationId);
  for (const rc of params.receipts ?? []) {
    const seq = getRecordReceiptSeq(rc);
    if (seq > maxSeq) maxSeq = seq;
  }
  for (const p of params.payments ?? []) {
    if (!p || p.isReversal || p.isTest) continue;
    const seq = getRecordReceiptSeq(p);
    if (seq > maxSeq) maxSeq = seq;
  }
  return maxSeq;
}

export function reserveLocalReceiptSequence(params: {
  stationId: string;
  receipts?: Array<Pick<PaymentReceipt, 'receiptSeq' | 'receiptNumber'>>;
  payments?: Array<Pick<StationPaymentRecord, 'receiptSeq' | 'receiptNumber' | 'isReversal' | 'isTest'>>;
  provisional?: boolean;
}): {
  receiptSeq: number;
  receiptNumber: string;
  receiptProvisional: boolean;
} {
  const maxFloor = getMaxKnownReceiptSeq(params);
  const nextSeq = maxFloor + 1;
  setLocalReceiptCounterFloor(params.stationId, nextSeq);
  return {
    receiptSeq: nextSeq,
    receiptNumber: formatReceiptNumber(nextSeq),
    receiptProvisional: params.provisional !== false,
  };
}

function withRaceTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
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

export async function claimCanonicalReceiptSequence(params: {
  stationId: string;
  staffToken?: string;
  minFloor?: number;
  receipts?: Array<Pick<PaymentReceipt, 'receiptSeq' | 'receiptNumber'>>;
  payments?: Array<Pick<StationPaymentRecord, 'receiptSeq' | 'receiptNumber' | 'isReversal' | 'isTest'>>;
  managerCode?: string;
  collectorCode?: string;
  accountantId?: string;
  accountantCode?: string;
  updatedBy?: string;
}): Promise<{
  receiptSeq: number;
  receiptNumber: string;
  receiptProvisional: boolean;
}> {
  const safeId = safeStationId(params.stationId);
  const idbFloor = await hydrateLocalReceiptCounterFromIdb(safeId);
  const knownFloor = Math.max(
    idbFloor,
    Math.floor(Number(params.minFloor) || 0),
    getMaxKnownReceiptSeq({
      stationId: safeId,
      receipts: params.receipts,
      payments: params.payments,
    }),
  );

  const onlineNow = typeof navigator === 'undefined' || navigator.onLine !== false;
  if (!onlineNow) {
    const nextSeq = knownFloor + 1;
    setLocalReceiptCounterFloor(safeId, nextSeq);
    return {
      receiptSeq: nextSeq,
      receiptNumber: formatReceiptNumber(nextSeq),
      receiptProvisional: true,
    };
  }

  let serverSeq = 0;
  if (params.staffToken && !params.staffToken.startsWith('cloud_')) {
    serverSeq = await withRaceTimeout(
      (async () => {
        const res = await fetch(
          `/api/stations/${encodeURIComponent(safeId)}/receipt-counter/next`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${params.staffToken}`,
            },
            body: JSON.stringify({ minFloor: knownFloor }),
          },
        );
        const ct = res.headers.get('content-type')?.toLowerCase() ?? '';
        if (!res.ok || !ct.includes('application/json')) return 0;
        const data = (await res.json()) as { receiptSeq?: number };
        const n = Number(data?.receiptSeq ?? 0);
        return Number.isInteger(n) && n >= 1 ? n : 0;
      })(),
      2000,
      0,
    );
  }

  const counterRef = doc(db, 'stations', safeId, 'settings', 'receiptCounter');
  const mgrCode = normalizeCode(params.managerCode);
  const colCode = normalizeCode(
    params.collectorCode ||
      (params.staffToken?.startsWith('cloud_') && !params.staffToken.startsWith('cloud_acc_')
        ? params.staffToken.slice('cloud_'.length)
        : ''),
  );
  const accCode = normalizeCode(params.accountantCode);

  const fsClaimedSeq = await withRaceTimeout(
    runTransaction(db, async (tx) => {
      const snap = await tx.get(counterRef);
      const curFsSeq = snap.exists()
        ? Math.max(0, Math.floor(Number((snap.data() as { lastSeq?: unknown }).lastSeq) || 0))
        : 0;
      const nextSeq = Math.max(curFsSeq + 1, knownFloor + 1, serverSeq);
      const payload: Record<string, unknown> = {
        stationId: safeId,
        lastSeq: nextSeq,
        updatedAt: serverTimestamp(),
      };
      if (params.updatedBy) {
        payload.updatedBy = String(params.updatedBy).trim().slice(0, 120);
      }
      if (mgrCode.length >= 4) payload.managerCode = mgrCode;
      if (colCode.length >= 4) payload.collectorCode = colCode;
      if (params.accountantId) payload.accountantId = params.accountantId;
      if (accCode.length >= 4) payload.accountantCode = accCode;
      tx.set(counterRef, payload, { merge: true });
      return nextSeq;
    }),
    2500,
    0,
  );

  if (fsClaimedSeq >= 1) {
    setLocalReceiptCounterFloor(safeId, fsClaimedSeq);
    return {
      receiptSeq: fsClaimedSeq,
      receiptNumber: formatReceiptNumber(fsClaimedSeq),
      receiptProvisional: false,
    };
  }

  if (serverSeq >= 1) {
    setLocalReceiptCounterFloor(safeId, serverSeq);
    return {
      receiptSeq: serverSeq,
      receiptNumber: formatReceiptNumber(serverSeq),
      receiptProvisional: false,
    };
  }

  const offlineFallback = knownFloor + 1;
  setLocalReceiptCounterFloor(safeId, offlineFallback);
  return {
    receiptSeq: offlineFallback,
    receiptNumber: formatReceiptNumber(offlineFallback),
    receiptProvisional: true,
  };
}

export async function resolveReceiptSequenceForSync(params: {
  stationId: string;
  itemId: string;
  currentSeq?: number;
  currentNumber?: string;
  currentProvisional?: boolean;
  existingReceipts?: Array<Pick<PaymentReceipt, 'id' | 'receiptSeq' | 'receiptNumber'>>;
  existingPayments?: Array<Pick<StationPaymentRecord, 'id' | 'receiptSeq' | 'receiptNumber' | 'isReversal' | 'isTest'>>;
  staffToken?: string;
  managerCode?: string;
  collectorCode?: string;
  accountantId?: string;
  accountantCode?: string;
  updatedBy?: string;
}): Promise<{
  receiptSeq: number;
  receiptNumber: string;
  receiptProvisional: boolean;
  reassigned: boolean;
}> {
  const usedOtherSeqs = collectUsedReceiptSeqs({
    receipts: params.existingReceipts,
    payments: params.existingPayments,
    excludeId: params.itemId,
  });

  const existingSeq = getRecordReceiptSeq({
    receiptSeq: params.currentSeq,
    receiptNumber: params.currentNumber,
  });
  const hasCollision = existingSeq < 1 || usedOtherSeqs.has(existingSeq);

  if (!hasCollision && !params.currentProvisional) {
    setLocalReceiptCounterFloor(params.stationId, existingSeq);
    return {
      receiptSeq: existingSeq,
      receiptNumber: params.currentNumber || formatReceiptNumber(existingSeq),
      receiptProvisional: false,
      reassigned: false,
    };
  }

  const maxUsed = usedOtherSeqs.size > 0 ? Math.max(...usedOtherSeqs) : 0;
  const claimed = await claimCanonicalReceiptSequence({
    stationId: params.stationId,
    staffToken: params.staffToken,
    minFloor: maxUsed,
    receipts: params.existingReceipts,
    payments: params.existingPayments,
    managerCode: params.managerCode,
    collectorCode: params.collectorCode,
    accountantId: params.accountantId,
    accountantCode: params.accountantCode,
    updatedBy: params.updatedBy,
  });

  const finalSeq =
    !hasCollision && claimed.receiptSeq <= maxUsed
      ? existingSeq
      : usedOtherSeqs.has(claimed.receiptSeq)
        ? Math.max(maxUsed, claimed.receiptSeq) + 1
        : claimed.receiptSeq;
  setLocalReceiptCounterFloor(params.stationId, finalSeq);

  return {
    receiptSeq: finalSeq,
    receiptNumber: formatReceiptNumber(finalSeq),
    receiptProvisional: claimed.receiptProvisional,
    reassigned: finalSeq !== existingSeq || Boolean(params.currentProvisional),
  };
}

export function compareChronologicalAsc(
  aDate?: string | null,
  bDate?: string | null,
  aSeq?: number,
  bSeq?: number,
  aId?: string,
  bId?: string,
): number {
  const aMs = aDate ? Date.parse(aDate) : NaN;
  const bMs = bDate ? Date.parse(bDate) : NaN;
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return aMs - bMs;
  }
  const strCmp = String(aDate ?? '').localeCompare(String(bDate ?? ''));
  if (strCmp !== 0) return strCmp;
  const sa = typeof aSeq === 'number' && aSeq >= 1 ? aSeq : Number.MAX_SAFE_INTEGER;
  const sb = typeof bSeq === 'number' && bSeq >= 1 ? bSeq : Number.MAX_SAFE_INTEGER;
  if (sa !== sb) return sa - sb;
  return String(aId ?? '').localeCompare(String(bId ?? ''));
}
