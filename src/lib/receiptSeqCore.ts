import type { PaymentReceipt, StationPaymentRecord } from '../types/station.ts';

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
