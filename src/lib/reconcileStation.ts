import { getRecordReceiptSeq } from './receiptSequence.ts';
import {
  PAYMENT_METHOD_LABELS,
  type CollectorProfile,
  type LedgerEntry,
  type ManagerAlert,
  type MeterReading,
  type PaymentReceipt,
  type StationPaymentRecord,
  type Subscriber,
  type TestSubscriberRecord,
} from '../types/station.ts';

function dedupeStrings(items: string[] | undefined): string[] {
  if (!items || items.length === 0) return [];
  return Array.from(new Set(items.filter(Boolean)));
}

export function mergeSubscriberRecords(
  existing: Subscriber | undefined,
  incoming: Subscriber,
): Subscriber {
  if (!existing) return incoming;
  const mergedAppliedRd = dedupeStrings([
    ...(existing.appliedReadingIds ?? []),
    ...(incoming.appliedReadingIds ?? []),
  ]);
  const mergedAppliedRc = dedupeStrings([
    ...(existing.appliedReceiptIds ?? []),
    ...(incoming.appliedReceiptIds ?? []),
  ]);

  const exTs = String(existing.updatedAt ?? '');
  const inTs = String(incoming.updatedAt ?? '');

  // Prefer the record that is newer, OR if timestamps tie, the one with more applied events
  const incomingIsNewer =
    inTs > exTs ||
    (inTs === exTs &&
      (incoming.appliedReceiptIds?.length ?? 0) +
        (incoming.appliedReadingIds?.length ?? 0) >=
        (existing.appliedReceiptIds?.length ?? 0) +
          (existing.appliedReadingIds?.length ?? 0));

  const base = incomingIsNewer ? incoming : existing;
  const other = incomingIsNewer ? existing : incoming;

  const baseName = String(base.subscriberName ?? '').trim();
  const otherName = String(other.subscriberName ?? '').trim();
  const mergedName = baseName || otherName;

  const baseSubNum = String(base.subscriberNumber ?? '').trim();
  const otherSubNum = String(other.subscriberNumber ?? '').trim();
  const mergedSubNum = baseSubNum || otherSubNum;

  const basePhone = String(base.phone ?? '').trim();
  const otherPhone = String(other.phone ?? '').trim();
  const mergedPhone = basePhone || otherPhone;

  const baseZone = String(base.zoneStreet ?? '').trim();
  const otherZone = String(other.zoneStreet ?? '').trim();
  const mergedZone =
    baseZone && !(baseZone === 'شارع عام' && !baseName && otherZone)
      ? baseZone
      : otherZone || 'شارع عام';

  const baseMeter = String(base.meterNumber ?? '').trim();
  const otherMeter = String(other.meterNumber ?? '').trim();
  const mergedMeter = baseName ? base.meterNumber ?? '' : baseMeter || otherMeter;

  const mergedAssignedCollectorId =
    String(base.assignedCollectorId ?? '').trim() ||
    String(other.assignedCollectorId ?? '').trim() ||
    undefined;
  const mergedCollectorCode =
    String(base.collectorCode ?? '').trim() ||
    String(other.collectorCode ?? '').trim() ||
    undefined;
  const mergedSubType = base.subscriberType ?? other.subscriberType;
  const mergedBillingCycle = base.billingCycle ?? other.billingCycle;

  return {
    ...other,
    ...base,
    subscriberName: mergedName,
    subscriberNumber: mergedSubNum,
    phone: mergedPhone,
    zoneStreet: mergedZone,
    meterNumber: mergedMeter,
    ...(mergedAssignedCollectorId ? { assignedCollectorId: mergedAssignedCollectorId } : {}),
    ...(mergedCollectorCode ? { collectorCode: mergedCollectorCode } : {}),
    ...(mergedSubType ? { subscriberType: mergedSubType } : {}),
    ...(mergedBillingCycle ? { billingCycle: mergedBillingCycle } : {}),
    ...(mergedAppliedRd.length > 0 ? { appliedReadingIds: mergedAppliedRd } : {}),
    ...(mergedAppliedRc.length > 0 ? { appliedReceiptIds: mergedAppliedRc } : {}),
    updatedAt: inTs >= exTs ? inTs : exTs,
    syncStatus:
      existing.syncStatus === 'pending' || incoming.syncStatus === 'pending'
        ? 'pending'
        : base.syncStatus,
  };
}

export function reconcileSubscribersWithActivity(
  subscribers: Subscriber[],
  readings: MeterReading[],
  receipts: PaymentReceipt[],
): Subscriber[] {
  const rdBySubId = new Map<string, MeterReading[]>();
  const rdByMeter = new Map<string, MeterReading[]>();
  const seenRd = new Set<string>();

  for (const r of readings) {
    if (!r?.id || seenRd.has(r.id)) continue;
    seenRd.add(r.id);
    if (r.approvalStatus === 'rejected' || r.approvalStatus === 'pending_manager') {
      continue;
    }
    if (r.subscriberId) {
      const list = rdBySubId.get(r.subscriberId) ?? [];
      list.push(r);
      rdBySubId.set(r.subscriberId, list);
    }
    if (r.meterNumber) {
      const list = rdByMeter.get(r.meterNumber) ?? [];
      list.push(r);
      rdByMeter.set(r.meterNumber, list);
    }
  }

  const rcBySubId = new Map<string, PaymentReceipt[]>();
  const rcByMeter = new Map<string, PaymentReceipt[]>();
  const seenRc = new Set<string>();

  for (const rc of receipts) {
    if (!rc?.id || seenRc.has(rc.id) || !(Number(rc.amountPaidYer) > 0)) continue;
    seenRc.add(rc.id);
    if (rc.subscriberId) {
      const list = rcBySubId.get(rc.subscriberId) ?? [];
      list.push(rc);
      rcBySubId.set(rc.subscriberId, list);
    }
    if (rc.meterNumber) {
      const list = rcByMeter.get(rc.meterNumber) ?? [];
      list.push(rc);
      rcByMeter.set(rc.meterNumber, list);
    }
  }

  return subscribers.map((sub) => {
    const subReadingsMap = new Map<string, MeterReading>();
    for (const r of rdBySubId.get(sub.id) ?? []) subReadingsMap.set(r.id, r);
    if (sub.meterNumber && !sub.needsMeterReview) {
      for (const r of rdByMeter.get(sub.meterNumber) ?? []) {
        if (!r.subscriberId || r.subscriberId === sub.id) {
          subReadingsMap.set(r.id, r);
        }
      }
    }

    const subReceiptsMap = new Map<string, PaymentReceipt>();
    for (const rc of rcBySubId.get(sub.id) ?? []) subReceiptsMap.set(rc.id, rc);
    if (sub.meterNumber && !sub.needsMeterReview) {
      for (const rc of rcByMeter.get(sub.meterNumber) ?? []) {
        if (!rc.subscriberId || rc.subscriberId === sub.id) {
          subReceiptsMap.set(rc.id, rc);
        }
      }
    }

    const subReadings = Array.from(subReadingsMap.values());
    const subReceipts = Array.from(subReceiptsMap.values());

    if (subReadings.length === 0 && subReceipts.length === 0) {
      return sub;
    }

    type TimelineEvent =
      | { kind: 'reading'; ts: string; reading: MeterReading }
      | { kind: 'receipt'; ts: string; receipt: PaymentReceipt };

    const timeline: TimelineEvent[] = [
      ...subReadings.map((reading) => ({
        kind: 'reading' as const,
        ts: String(reading.recordedAt ?? ''),
        reading,
      })),
      ...subReceipts.map((receipt) => ({
        kind: 'receipt' as const,
        ts: String(receipt.paidAt ?? ''),
        receipt,
      })),
    ];

    timeline.sort((a, b) => {
      const cmp = a.ts.localeCompare(b.ts);
      if (cmp !== 0) return cmp;
      if (a.kind === b.kind) return 0;
      return a.kind === 'reading' ? -1 : 1;
    });

    const appliedRd = new Set<string>(sub.appliedReadingIds ?? []);
    const appliedRc = new Set<string>(sub.appliedReceiptIds ?? []);
    const hadTracking = appliedRd.size > 0 || appliedRc.size > 0;

    let nextPrev = Number(sub.previousReading) || 0;
    let nextCurr = Number(sub.currentReading) || 0;
    let nextPrevDate = String(sub.previousReadingDate ?? '');
    let nextNet =
      Math.max(0, Number(sub.previousDebtYer) || 0) -
      Math.max(0, Number(sub.creditBalanceYer) || 0);
    let nextUpdatedAt = String(sub.updatedAt ?? '');
    let changed = false;

    const latestApprovedReading =
      subReadings.length > 0
        ? [...subReadings].sort((a, b) =>
            String(b.recordedAt ?? '').localeCompare(String(a.recordedAt ?? '')),
          )[0]
        : null;

    for (const ev of timeline) {
      if (ev.kind === 'reading') {
        const rd = ev.reading;
        if (appliedRd.has(rd.id)) continue;

        const rdTs = String(rd.recordedAt ?? '');
        const alreadyMatchesLegacy =
          !hadTracking &&
          nextUpdatedAt >= rdTs &&
          Math.abs(nextCurr - rd.currentReading) < 0.01 &&
          Math.abs(nextPrev - rd.previousReading) < 0.01;

        if (alreadyMatchesLegacy) {
          if (!nextPrevDate && rdTs) {
            nextPrevDate = rdTs;
            changed = true;
          }
          appliedRd.add(rd.id);
          continue;
        }

        const canApplyReading =
          rdTs > nextUpdatedAt ||
          (!hadTracking &&
            Math.abs(nextCurr - rd.previousReading) < 0.01 &&
            rd.currentReading >= nextCurr);

        if (canApplyReading) {
          nextPrev = Number(rd.previousReading) || 0;
          nextCurr = Math.max(nextPrev, Number(rd.currentReading) || 0);
          if (rdTs) {
            nextPrevDate = rdTs;
          }
          if (nextNet >= 0 && Math.abs(nextNet - (Number(rd.previousDebtYer) || 0)) < 0.5) {
            nextNet = Math.max(0, Number(rd.totalDueYer) || 0);
          } else {
            nextNet = nextNet + (Number(rd.currentBillYer) || 0);
          }
          if (rdTs > nextUpdatedAt) {
            nextUpdatedAt = rdTs;
          }
          changed = true;
        }
        appliedRd.add(rd.id);
      } else {
        const rc = ev.receipt;
        if (appliedRc.has(rc.id)) continue;

        const rcTs = String(rc.paidAt ?? '');
        const alreadyMatchesLegacy =
          !hadTracking &&
          nextUpdatedAt >= rcTs &&
          Math.abs(Math.max(0, nextNet) - rc.remainingBalanceYer) < 0.5;

        if (alreadyMatchesLegacy) {
          appliedRc.add(rc.id);
          continue;
        }

        // If a newer approved reading already baked in this historical payment, don't deduct again
        const supersededByAlreadyAppliedNewerReading =
          Boolean(latestApprovedReading) &&
          latestApprovedReading!.id !== rc.readingId &&
          String(latestApprovedReading!.recordedAt ?? '') > rcTs &&
          appliedRd.has(latestApprovedReading!.id) &&
          Number(latestApprovedReading!.previousDebtYer) <=
            Number(rc.remainingBalanceYer) + 0.5 &&
          nextUpdatedAt >= String(latestApprovedReading!.recordedAt ?? '');

        if (supersededByAlreadyAppliedNewerReading) {
          appliedRc.add(rc.id);
          continue;
        }

        const paid = Math.max(0, Number(rc.amountPaidYer) || 0);
        if (paid > 0) {
          nextNet = nextNet - paid;
          if (rcTs > nextUpdatedAt) {
            nextUpdatedAt = rcTs;
          }
          changed = true;
        }
        appliedRc.add(rc.id);
      }
    }

    // Heal existing records where currentReading was previously copied into previousReading or date was missing
    if (
      latestApprovedReading &&
      Math.abs(nextCurr - (Number(latestApprovedReading.currentReading) || 0)) < 0.01
    ) {
      const expectedPrev = Number(latestApprovedReading.previousReading) || 0;
      const expectedDate = String(latestApprovedReading.recordedAt ?? '');
      if (Math.abs(nextPrev - expectedPrev) >= 0.01) {
        nextPrev = expectedPrev;
        changed = true;
      }
      if (expectedDate && nextPrevDate !== expectedDate) {
        nextPrevDate = expectedDate;
        changed = true;
      }
    }

    const nextDebt = Math.max(0, Math.round(nextNet));
    const nextCredit = Math.max(0, Math.round(-nextNet));
    const nextAppliedRdArr = Array.from(appliedRd);
    const nextAppliedRcArr = Array.from(appliedRc);
    const trackingChanged =
      nextAppliedRdArr.length !== (sub.appliedReadingIds?.length ?? 0) ||
      nextAppliedRcArr.length !== (sub.appliedReceiptIds?.length ?? 0);

    if (!changed && !trackingChanged) {
      return sub;
    }

    return {
      ...sub,
      previousReading: nextPrev,
      currentReading: nextCurr,
      ...(nextPrevDate ? { previousReadingDate: nextPrevDate } : {}),
      previousDebtYer: nextDebt,
      creditBalanceYer: nextCredit,
      appliedReadingIds: nextAppliedRdArr,
      appliedReceiptIds: nextAppliedRcArr,
      updatedAt: nextUpdatedAt,
    };
  });
}

export function mergeAlertLists(
  primary: ManagerAlert[],
  secondary: ManagerAlert[],
): ManagerAlert[] {
  const map = new Map<string, ManagerAlert>();
  for (const al of primary) {
    if (al?.id) map.set(al.id, al);
  }
  for (const al of secondary) {
    if (!al?.id) continue;
    const cur = map.get(al.id);
    if (!cur) {
      map.set(al.id, al);
    } else if (cur.status === 'pending' && al.status !== 'pending') {
      map.set(al.id, { ...cur, ...al, photoUrl: cur.photoUrl || al.photoUrl || '' });
    } else if (!cur.photoUrl && al.photoUrl) {
      map.set(al.id, { ...cur, photoUrl: al.photoUrl });
    }
  }
  return Array.from(map.values()).sort((a, b) => {
    const cmp = String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''));
    return cmp !== 0 ? cmp : String(a.id ?? '').localeCompare(String(b.id ?? ''));
  });
}

function entryChronologicalPriority(type: LedgerEntry['entryType']): number {
  switch (type) {
    case 'opening_balance':
      return 0;
    case 'invoice':
      return 1;
    case 'payment':
      return 2;
    case 'reversal':
      return 3;
    default:
      return 4;
  }
}

function compareLedgerChronologicalAsc(a: LedgerEntry, b: LedgerEntry): number {
  const pa = entryChronologicalPriority(a.entryType);
  const pb = entryChronologicalPriority(b.entryType);
  if (pa === 0 && pb !== 0) return -1;
  if (pb === 0 && pa !== 0) return 1;

  const taStr = String(a.date || a.createdAt || '');
  const tbStr = String(b.date || b.createdAt || '');
  const ta = Date.parse(taStr);
  const tb = Date.parse(tbStr);
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    if (ta !== tb) return ta - tb;
  } else {
    const cmp = taStr.localeCompare(tbStr);
    if (cmp !== 0) return cmp;
  }

  if (pa !== pb) return pa - pb;
  const ca = String(a.createdAt || '');
  const cb = String(b.createdAt || '');
  const cCmp = ca.localeCompare(cb);
  if (cCmp !== 0) return cCmp;
  return a.id.localeCompare(b.id);
}

export function computeSubscriberStatement(params: {
  subscriber?: Pick<
    Subscriber | TestSubscriberRecord,
    | 'id'
    | 'subscriberNumber'
    | 'subscriberName'
    | 'meterNumber'
    | 'previousDebtYer'
    | 'creditBalanceYer'
    | 'updatedAt'
  > | null;
  subscriberNumber: string;
  subscriberId: string;
  ledgerEntries: LedgerEntry[];
  readings: MeterReading[];
  receipts: PaymentReceipt[];
  payments?: StationPaymentRecord[];
  isTest?: boolean;
}): {
  entries: LedgerEntry[];
  openingBalanceYer: number;
  finalDebtYer: number;
  finalCreditBalanceYer: number;
  hasMovements: boolean;
} {
  const byId = new Map<string, LedgerEntry>();
  const targetSubNum = params.subscriberNumber;
  const targetSubId = params.subscriberId;

  for (const entry of params.ledgerEntries) {
    if (Boolean(entry.isTest) !== Boolean(params.isTest)) continue;
    if (
      entry.subscriberNumber === targetSubNum ||
      entry.subscriberId === targetSubId
    ) {
      byId.set(entry.id, entry);
    }
  }

  const paymentById = new Map<string, StationPaymentRecord>();
  for (const p of params.payments ?? []) {
    if (Boolean(p.isTest) !== Boolean(params.isTest)) continue;
    if (p.subscriberNumber !== targetSubNum && p.subscriberId !== targetSubId) {
      continue;
    }
    paymentById.set(p.id, p);
    const alreadyHas = Array.from(byId.values()).some((e) => e.refId === p.id);
    const syntheticId = p.isReversal ? `pay_rev_led_${p.id}` : `pay_led_${p.id}`;
    if (!alreadyHas && !byId.has(syntheticId)) {
      const absAmount = Math.abs(Math.round(Number(p.amountPaidYer) || 0));
      const methodLabel = PAYMENT_METHOD_LABELS[p.method] ?? p.method;
      byId.set(syntheticId, {
        id: syntheticId,
        stationId: p.stationId,
        subscriberId: p.subscriberId,
        subscriberNumber: targetSubNum,
        meterNumber: p.meterNumber,
        subscriberName: p.subscriberName,
        entryType: p.isReversal ? 'reversal' : 'payment',
        date: p.paidAt,
        description: p.isReversal
          ? `قيد عكسي للسند ${p.reversedPaymentId || p.id}${p.notes ? `: ${p.notes}` : ''}`
          : `سداد ${methodLabel}${p.transactionRef ? ` (رقم العملية: ${p.transactionRef})` : ''}${p.notes ? ` · ${p.notes}` : ''}`,
        debitYer: p.isReversal ? absAmount : 0,
        creditYer: p.isReversal ? 0 : absAmount,
        balanceAfterYer: p.balanceAfterYer,
        refId: p.id,
        method: p.method,
        ...(p.transactionRef ? { transactionRef: p.transactionRef } : {}),
        createdBy:
          p.recordedByRole === 'accountant' || isHamedAlRadamiName(p.recordedByName)
            ? formatOfficeAccountantDisplayName(p.recordedByName)
            : p.recordedByName || 'المحاسب',
        createdAt: p.paidAt,
        ...(p.isTest ? { isTest: true } : {}),
        syncStatus: p.syncStatus,
      });
    }
  }

  const readingById = new Map<string, MeterReading>();
  if (!params.isTest) {
    const subMeter = String(params.subscriber?.meterNumber ?? '').trim();
    for (const rd of params.readings) {
      if (
        rd.approvalStatus === 'rejected' ||
        rd.approvalStatus === 'pending_manager'
      ) {
        continue;
      }
      const matchesSub =
        rd.subscriberId === targetSubId ||
        (!rd.subscriberId && Boolean(subMeter) && rd.meterNumber === subMeter);
      if (!matchesSub) continue;
      readingById.set(rd.id, rd);
      const syntheticId = `rd_led_${rd.id}`;
      const alreadyHas = Array.from(byId.values()).some(
        (e) => e.refId === rd.id && e.entryType === 'invoice',
      );
      if (!alreadyHas && !byId.has(syntheticId)) {
        byId.set(syntheticId, {
          id: syntheticId,
          stationId: '',
          subscriberId: rd.subscriberId || targetSubId,
          subscriberNumber: targetSubNum,
          meterNumber: rd.meterNumber,
          subscriberName: rd.subscriberName,
          entryType: 'invoice',
          date: rd.recordedAt,
          description: `قراءة عداد (${rd.previousReading} ← ${rd.currentReading} | ${rd.consumptionKwh} ك.و)`,
          debitYer: Math.max(0, Math.round(Number(rd.currentBillYer) || 0)),
          creditYer: 0,
          balanceAfterYer: rd.totalDueYer,
          refId: rd.id,
          createdBy: rd.collectorName,
          createdAt: rd.recordedAt,
          syncStatus: rd.syncStatus,
        });
      }
    }

    for (const rc of params.receipts) {
      if (!(Number(rc.amountPaidYer) > 0)) continue;
      if (paymentById.has(rc.id)) continue;
      const rcSeq = getRecordReceiptSeq(rc);
      const alreadyCoveredByPayment = Array.from(paymentById.values()).some((p) => {
        if (p.isReversal) return false;
        const pSeq = getRecordReceiptSeq(p);
        if (rcSeq >= 1 && pSeq >= 1 && rcSeq === pSeq) return true;
        return (
          p.recordedByRole === 'collector' &&
          Math.abs(Number(p.amountPaidYer) - Number(rc.amountPaidYer)) <= 0.5 &&
          Math.abs(new Date(p.paidAt).getTime() - new Date(rc.paidAt).getTime()) < 180000
        );
      });
      if (alreadyCoveredByPayment) continue;
      const matchesSub =
        rc.subscriberId === targetSubId ||
        (!rc.subscriberId && Boolean(subMeter) && rc.meterNumber === subMeter);
      if (!matchesSub) continue;
      const syntheticId = `rc_led_${rc.id}`;
      const alreadyHas = Array.from(byId.values()).some(
        (e) => e.refId === rc.id && e.entryType === 'payment',
      );
      if (!alreadyHas && !byId.has(syntheticId)) {
        byId.set(syntheticId, {
          id: syntheticId,
          stationId: '',
          subscriberId: rc.subscriberId || targetSubId,
          subscriberNumber: targetSubNum,
          meterNumber: rc.meterNumber,
          subscriberName: rc.subscriberName,
          entryType: 'payment',
          date: rc.paidAt,
          description: rc.receiptNumber
            ? `سند قبض نقدي #${rc.receiptNumber} (المحصّل: ${rc.collectorName})`
            : `سند قبض نقدي ميداني (المحصّل: ${rc.collectorName})`,
          debitYer: 0,
          creditYer: Math.max(0, Math.round(Number(rc.amountPaidYer) || 0)),
          balanceAfterYer: rc.remainingBalanceYer,
          refId: rc.id,
          method: 'cash',
          createdBy: rc.collectorName,
          createdAt: rc.paidAt,
          syncStatus: rc.syncStatus,
        });
      }
    }
  }

  const allCollected = Array.from(byId.values());
  const explicitOpenings = allCollected
    .filter((e) => e.entryType === 'opening_balance')
    .sort(compareLedgerChronologicalAsc);
  const movements = allCollected
    .filter((e) => e.entryType !== 'opening_balance')
    .sort(compareLedgerChronologicalAsc);

  const initDebt = Math.max(0, Math.round(Number(params.subscriber?.previousDebtYer) || 0));
  const initCredit = Math.max(0, Math.round(Number(params.subscriber?.creditBalanceYer) || 0));

  let openingBalanceYer = 0;
  let opDebit = 0;
  let opCredit = 0;
  let openingEntry: LedgerEntry;

  if (explicitOpenings.length > 0) {
    openingEntry = explicitOpenings[0];
    opDebit = Math.max(0, Math.round(Number(openingEntry.debitYer) || 0));
    opCredit = Math.max(0, Math.round(Number(openingEntry.creditYer) || 0));
    openingBalanceYer = opDebit;
  } else {
    if (movements.length === 0) {
      const netOpen = initDebt - initCredit;
      opDebit = netOpen > 0 ? netOpen : 0;
      opCredit = netOpen < 0 ? Math.abs(netOpen) : 0;
      openingBalanceYer = opDebit;
    } else {
      const first = movements[0];
      const matchedPay = first.refId ? paymentById.get(first.refId) : undefined;
      const matchedRd = first.refId ? readingById.get(first.refId) : undefined;
      let reconstructedNetOpen = 0;
      if (
        matchedPay &&
        typeof matchedPay.balanceBeforeYer === 'number' &&
        Number.isFinite(matchedPay.balanceBeforeYer)
      ) {
        reconstructedNetOpen = Math.round(Number(matchedPay.balanceBeforeYer) || 0);
      } else if (
        matchedRd &&
        typeof matchedRd.previousDebtYer === 'number' &&
        Number.isFinite(matchedRd.previousDebtYer)
      ) {
        reconstructedNetOpen = Math.round(Number(matchedRd.previousDebtYer) || 0);
      } else if (first.entryType === 'payment') {
        const creditAfter0 = Math.max(
          0,
          Number(first.creditBalanceAfterYer) || 0,
        );
        reconstructedNetOpen = Math.round(
          (Number(first.balanceAfterYer) || 0) -
            creditAfter0 +
            (Number(first.creditYer) || 0) -
            (Number(first.debitYer) || 0),
        );
      } else {
        reconstructedNetOpen = Math.round(
          (Number(first.balanceAfterYer) || 0) -
            (Number(first.debitYer) || 0) +
            (Number(first.creditYer) || 0),
        );
      }
      opDebit = reconstructedNetOpen > 0 ? reconstructedNetOpen : 0;
      opCredit = reconstructedNetOpen < 0 ? Math.abs(reconstructedNetOpen) : 0;
      openingBalanceYer = opDebit;
    }

    let openingDateIso =
      params.subscriber?.updatedAt || new Date().toISOString();
    if (movements.length > 0) {
      const t0 = Date.parse(movements[0].date || movements[0].createdAt || '');
      openingDateIso = Number.isFinite(t0)
        ? new Date(t0 - 1000).toISOString()
        : movements[0].date;
    }

    openingEntry = {
      id: `opening_${targetSubId}`,
      stationId: '',
      subscriberId: targetSubId,
      subscriberNumber: targetSubNum,
      meterNumber: params.subscriber?.meterNumber || '',
      subscriberName:
        params.subscriber?.subscriberName || `مشترك #${targetSubNum}`,
      entryType: 'opening_balance',
      date: openingDateIso,
      description:
        opCredit > 0 && opDebit === 0
          ? 'الرصيد الافتتاحي (رصيد دائن سابق)'
          : 'الرصيد الافتتاحي',
      debitYer: opDebit,
      creditYer: opCredit,
      balanceAfterYer: opDebit,
      creditBalanceAfterYer: opCredit,
      createdBy: 'النظام (متأخرات سابقة)',
      createdAt: openingDateIso,
      ...(params.isTest ? { isTest: true } : {}),
      syncStatus: 'synced',
    };
  }

  // Chronological step-by-step balance: الرصيد بعد = الرصيد قبل + مدين - دائن
  let runningNet = 0;
  const computedEntries = [openingEntry, ...movements].map((entry) => {
    const debitYer = Math.max(0, Math.round(Number(entry.debitYer) || 0));
    const creditYer = Math.max(0, Math.round(Number(entry.creditYer) || 0));
    runningNet = runningNet + debitYer - creditYer;
    const balanceAfterYer = Math.max(0, Math.round(runningNet));
    const creditBalanceAfterYer = Math.max(0, Math.round(-runningNet));
    return {
      ...entry,
      debitYer,
      creditYer,
      balanceAfterYer,
      creditBalanceAfterYer,
    };
  });

  const lastEntry = computedEntries[computedEntries.length - 1];
  const finalDebtYer = lastEntry ? lastEntry.balanceAfterYer : 0;
  const finalCreditBalanceYer = lastEntry?.creditBalanceAfterYer ?? 0;

  return {
    entries: computedEntries,
    openingBalanceYer,
    finalDebtYer,
    finalCreditBalanceYer,
    hasMovements: movements.length > 0,
  };
}

export function reconcileSubscribersWithFullLedger(params: {
  subscribers: Subscriber[];
  readings: MeterReading[];
  receipts: PaymentReceipt[];
  payments?: StationPaymentRecord[];
  ledgerEntries?: LedgerEntry[];
}): Subscriber[] {
  const step1 = reconcileSubscribersWithActivity(
    params.subscribers,
    params.readings,
    params.receipts,
  );
  const officialPayments = (params.payments ?? []).filter((p) => !p?.isTest);
  const officialLedger = (params.ledgerEntries ?? []).filter((l) => !l?.isTest);

  if (officialPayments.length === 0 && officialLedger.length === 0) {
    return step1;
  }

  const payById = new Map<string, StationPaymentRecord[]>();
  const payByNum = new Map<string, StationPaymentRecord[]>();
  for (const p of officialPayments) {
    if (p.subscriberId) {
      const list = payById.get(p.subscriberId) ?? [];
      list.push(p);
      payById.set(p.subscriberId, list);
    }
    if (p.subscriberNumber) {
      const numKey = String(p.subscriberNumber).trim();
      const list = payByNum.get(numKey) ?? [];
      list.push(p);
      payByNum.set(numKey, list);
    }
  }

  const ledById = new Map<string, LedgerEntry[]>();
  const ledByNum = new Map<string, LedgerEntry[]>();
  for (const l of officialLedger) {
    if (l.subscriberId) {
      const list = ledById.get(l.subscriberId) ?? [];
      list.push(l);
      ledById.set(l.subscriberId, list);
    }
    if (l.subscriberNumber) {
      const numKey = String(l.subscriberNumber).trim();
      const list = ledByNum.get(numKey) ?? [];
      list.push(l);
      ledByNum.set(numKey, list);
    }
  }

  const rdBySubId = new Map<string, MeterReading[]>();
  const rdByMeter = new Map<string, MeterReading[]>();
  for (const r of params.readings) {
    if (!r?.id) continue;
    if (r.approvalStatus === 'rejected' || r.approvalStatus === 'pending_manager') {
      continue;
    }
    if (r.subscriberId) {
      const list = rdBySubId.get(r.subscriberId) ?? [];
      list.push(r);
      rdBySubId.set(r.subscriberId, list);
    }
    if (r.meterNumber) {
      const list = rdByMeter.get(r.meterNumber) ?? [];
      list.push(r);
      rdByMeter.set(r.meterNumber, list);
    }
  }

  const rcBySubId = new Map<string, PaymentReceipt[]>();
  const rcByMeter = new Map<string, PaymentReceipt[]>();
  for (const rc of params.receipts) {
    if (!rc?.id || !(Number(rc.amountPaidYer) > 0)) continue;
    if (rc.subscriberId) {
      const list = rcBySubId.get(rc.subscriberId) ?? [];
      list.push(rc);
      rcBySubId.set(rc.subscriberId, list);
    }
    if (rc.meterNumber) {
      const list = rcByMeter.get(rc.meterNumber) ?? [];
      list.push(rc);
      rcByMeter.set(rc.meterNumber, list);
    }
  }

  return step1.map((sub) => {
    if (sub.id.startsWith('test_')) return sub;
    const subNum = String(
      sub.subscriberNumber || sub.id.replace(/^sub_/, '').replace(/^test_/, ''),
    ).trim();

    const subPayMap = new Map<string, StationPaymentRecord>();
    (payById.get(sub.id) ?? []).forEach((p) => subPayMap.set(p.id, p));
    if (subNum) {
      (payByNum.get(subNum) ?? []).forEach((p) => subPayMap.set(p.id, p));
    }

    const subLedMap = new Map<string, LedgerEntry>();
    (ledById.get(sub.id) ?? []).forEach((l) => subLedMap.set(l.id, l));
    if (subNum) {
      (ledByNum.get(subNum) ?? []).forEach((l) => subLedMap.set(l.id, l));
    }

    if (subPayMap.size === 0 && subLedMap.size === 0) {
      return sub;
    }

    const subRdMap = new Map<string, MeterReading>();
    (rdBySubId.get(sub.id) ?? []).forEach((r) => subRdMap.set(r.id, r));
    if (sub.meterNumber && !sub.needsMeterReview) {
      (rdByMeter.get(sub.meterNumber) ?? []).forEach((r) => {
        if (!r.subscriberId || r.subscriberId === sub.id) {
          subRdMap.set(r.id, r);
        }
      });
    }

    const subRcMap = new Map<string, PaymentReceipt>();
    (rcBySubId.get(sub.id) ?? []).forEach((rc) => subRcMap.set(rc.id, rc));
    if (sub.meterNumber && !sub.needsMeterReview) {
      (rcByMeter.get(sub.meterNumber) ?? []).forEach((rc) => {
        if (!rc.subscriberId || rc.subscriberId === sub.id) {
          subRcMap.set(rc.id, rc);
        }
      });
    }

    const subPayments = Array.from(subPayMap.values());
    const subLedger = Array.from(subLedMap.values());
    try {
      const stmt = computeSubscriberStatement({
        subscriber: sub,
        subscriberNumber: subNum,
        subscriberId: sub.id,
        ledgerEntries: subLedger,
        readings: Array.from(subRdMap.values()),
        receipts: Array.from(subRcMap.values()),
        payments: subPayments,
        isTest: false,
      });

      const curDebt = Math.max(0, Math.round(Number(sub.previousDebtYer) || 0));
      const curCredit = Math.max(0, Math.round(Number(sub.creditBalanceYer) || 0));
      if (
        Math.abs(stmt.finalDebtYer - curDebt) <= 0.5 &&
        Math.abs(stmt.finalCreditBalanceYer - curCredit) <= 0.5
      ) {
        return sub;
      }

      let latestTs = String(sub.updatedAt ?? '');
      for (const p of subPayments) {
        const ts = String(p.paidAt ?? '');
        if (ts > latestTs) latestTs = ts;
      }
      for (const l of subLedger) {
        const ts = String(l.date || l.createdAt || '');
        if (ts > latestTs) latestTs = ts;
      }

      return {
        ...sub,
        previousDebtYer: stmt.finalDebtYer,
        creditBalanceYer: stmt.finalCreditBalanceYer,
        ...(latestTs ? { updatedAt: latestTs } : {}),
      };
    } catch (err) {
      console.warn(`Isolated reconciliation error for subscriber ${sub.id}:`, err);
      return sub;
    }
  });
}

// ============================================================
// Collector Isolation, 5-Slot Ordering & Arrears Separation
// ============================================================

export function normalizeCollectorIdentityCode(raw?: string | null): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase();
}

export function normalizeArabicMatchText(raw?: string | null): string {
  return String(raw ?? '')
    .trim()
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function isHameedAdadCollectorName(name?: string | null): boolean {
  const n = normalizeArabicMatchText(name);
  if (!n) return false;
  return (
    n.includes('حميد عداعد') ||
    (n.includes('حميد') && n.includes('عداعد')) ||
    n.includes('عداعد')
  );
}

export function isHamedAlRadamiName(name?: string | null): boolean {
  const n = normalizeArabicMatchText(name);
  if (!n || isHameedAdadCollectorName(n)) return false;
  return (
    n.includes('حامد الردمي') ||
    n.includes('حامد ردمي') ||
    (n.includes('حامد') && n.includes('ردمي'))
  );
}

export function stripOfficeRoleSuffix(rawName?: string | null): string {
  return String(rawName ?? '')
    .replace(/\(\s*محاسب\s*\/\s*مكتب\s*\)/g, '')
    .replace(/-\s*محاسب\s*\/\s*مكتب/g, '')
    .trim();
}

export function formatOfficeAccountantDisplayName(
  rawName?: string | null,
  preferredAccountantName?: string | null,
): string {
  const cleanRaw = stripOfficeRoleSuffix(rawName);
  const cleanPreferred = stripOfficeRoleSuffix(preferredAccountantName);
  let base = cleanRaw;
  if (!base || base === 'المحاسب' || base === 'محاسب') {
    base = cleanPreferred || 'حامد الردمي';
  }
  if (isHamedAlRadamiName(base)) {
    base = 'حامد الردمي';
  }
  return `${base} (محاسب / مكتب)`;
}

const WILDCARD_ZONE_NAMES = new Set([
  '*',
  'الكل',
  'كل الحارات',
  'جميع الحارات',
  'كل المناطق',
  'all',
]);

export function filterConcreteAssignedZones(zones?: string[] | null): string[] {
  if (!Array.isArray(zones)) return [];
  return zones
    .map((z) => String(z ?? '').trim())
    .filter((z) => z.length > 0 && !WILDCARD_ZONE_NAMES.has(normalizeArabicMatchText(z)));
}

export interface CollectorOwnershipContext {
  code?: string;
  id?: string;
  name?: string;
  assignedZones?: string[];
}

export function subscriberBelongsToCollector(
  sub: Pick<Subscriber, 'id' | 'zoneStreet' | 'assignedCollectorId' | 'collectorCode'>,
  collector: CollectorOwnershipContext,
): boolean {
  const ctxCode = normalizeCollectorIdentityCode(collector.code || collector.id);
  const ctxId = normalizeCollectorIdentityCode(collector.id || collector.code);
  const explicitAssigned =
    normalizeCollectorIdentityCode(sub.assignedCollectorId) ||
    normalizeCollectorIdentityCode(sub.collectorCode);

  if (explicitAssigned && explicitAssigned !== 'UNASSIGNED') {
    if (!ctxCode && !ctxId) return false;
    return explicitAssigned === ctxCode || explicitAssigned === ctxId;
  }

  const concreteZones = filterConcreteAssignedZones(collector.assignedZones);
  if (concreteZones.length === 0) {
    return false;
  }
  const subZoneNorm = normalizeArabicMatchText(sub.zoneStreet);
  if (!subZoneNorm) return false;
  return concreteZones.some((z) => normalizeArabicMatchText(z) === subZoneNorm);
}

export function receiptBelongsToCollector(
  rc: Pick<PaymentReceipt, 'collectorUid' | 'collectorName'>,
  collector: CollectorOwnershipContext,
): boolean {
  const rcUid = normalizeCollectorIdentityCode(rc.collectorUid);
  const ctxCode = normalizeCollectorIdentityCode(collector.code || collector.id);
  const ctxId = normalizeCollectorIdentityCode(collector.id || collector.code);
  if (rcUid && (ctxCode || ctxId)) {
    return rcUid === ctxCode || rcUid === ctxId;
  }
  const rcName = normalizeArabicMatchText(rc.collectorName);
  const ctxName = normalizeArabicMatchText(collector.name);
  return Boolean(rcName && ctxName && rcName === ctxName);
}

export function orderStationCollectorsFiveSlots(
  collectors: CollectorProfile[],
  options?: { accountantName?: string | null },
): CollectorProfile[] {
  const accNorm = normalizeArabicMatchText(stripOfficeRoleSuffix(options?.accountantName));
  const uniqueByCode = new Map<string, CollectorProfile>();
  for (const col of collectors) {
    if (isHamedAlRadamiName(col.name)) continue;
    const colNorm = normalizeArabicMatchText(stripOfficeRoleSuffix(col.name));
    if (accNorm && colNorm === accNorm && !isHameedAdadCollectorName(col.name)) {
      continue;
    }
    const key = normalizeCollectorIdentityCode(col.code || col.id || col.inviteCode || col.name);
    if (!key) continue;
    if (!uniqueByCode.has(key)) {
      uniqueByCode.set(key, col);
    }
  }
  const all = Array.from(uniqueByCode.values());
  const hameed = all.find((c) => isHameedAdadCollectorName(c.name));
  const others = all
    .filter((c) => c !== hameed)
    .sort((a, b) => {
      const ta = String(a.createdAt ?? '');
      const tb = String(b.createdAt ?? '');
      const cmp = ta.localeCompare(tb);
      if (cmp !== 0) return cmp;
      return String(a.code ?? a.id).localeCompare(String(b.code ?? b.id));
    });

  const ordered = hameed ? [hameed, ...others] : others;
  return ordered.slice(0, 5);
}

export interface SubscriberArrearsBreakdown {
  immutableCurrentInvoiceYer: number;
  oldArrearsBeforeCurrentYer: number;
  paidSinceLatestCycleYer: number;
  paidTowardOldArrearsYer: number;
  paidTowardCurrentCycleYer: number;
  remainingOldArrearsYer: number;
  remainingCurrentCycleArrearsYer: number;
  totalRemainingDebtYer: number;
  creditBalanceYer: number;
}

function collectDedupedSubscriberPaymentsAndReceipts(params: {
  subscriberId: string;
  subscriberNumber?: string;
  meterNumber?: string;
  needsMeterReview?: boolean;
  receipts: PaymentReceipt[];
  payments?: StationPaymentRecord[];
  isTest?: boolean;
}): Array<{ id: string; paidAt: string; amountYer: number }> {
  const events: Array<{ id: string; paidAt: string; amountYer: number }> = [];
  const seenIds = new Set<string>();
  const subNum = String(
    params.subscriberNumber || params.subscriberId.replace(/^sub_/, '').replace(/^test_/, ''),
  ).trim();
  const subMeter = String(params.meterNumber ?? '').trim();

  const reversedIds = new Set<string>();
  for (const p of params.payments ?? []) {
    if (Boolean(p.isTest) !== Boolean(params.isTest)) continue;
    if (p.isReversal && p.reversedPaymentId) {
      reversedIds.add(p.reversedPaymentId);
    }
  }

  const matchingPayments = (params.payments ?? []).filter((p) => {
    if (Boolean(p.isTest) !== Boolean(params.isTest)) return false;
    if (p.isReversal || reversedIds.has(p.id)) return false;
    if (!(Number(p.amountPaidYer) > 0)) return false;
    return (
      p.subscriberId === params.subscriberId ||
      (Boolean(subNum) && String(p.subscriberNumber ?? '').trim() === subNum)
    );
  });

  for (const p of matchingPayments) {
    if (seenIds.has(p.id)) continue;
    seenIds.add(p.id);
    events.push({
      id: p.id,
      paidAt: String(p.paidAt ?? ''),
      amountYer: Math.max(0, Math.round(Number(p.amountPaidYer) || 0)),
    });
  }

  if (!params.isTest) {
    for (const rc of params.receipts) {
      if (!rc?.id || seenIds.has(rc.id) || reversedIds.has(rc.id)) continue;
      if (!(Number(rc.amountPaidYer) > 0)) continue;
      const matchesSub =
        rc.subscriberId === params.subscriberId ||
        (!rc.subscriberId &&
          !params.needsMeterReview &&
          Boolean(subMeter) &&
          rc.meterNumber === subMeter);
      if (!matchesSub) continue;

      const rcAmt = Math.max(0, Math.round(Number(rc.amountPaidYer) || 0));
      const rcMs = Date.parse(String(rc.paidAt ?? ''));
      const rcSeq = getRecordReceiptSeq(rc);
      const dupWithPayment = matchingPayments.some((p) => {
        const pSeq = getRecordReceiptSeq(p);
        if (rcSeq >= 1 && pSeq >= 1 && rcSeq === pSeq) return true;
        return (
          p.recordedByRole === 'collector' &&
          Math.abs(Math.round(Number(p.amountPaidYer) || 0) - rcAmt) <= 0.5 &&
          (!Number.isFinite(rcMs) ||
            Math.abs(Date.parse(String(p.paidAt ?? '')) - rcMs) < 180000)
        );
      });
      if (dupWithPayment) continue;

      seenIds.add(rc.id);
      events.push({
        id: rc.id,
        paidAt: String(rc.paidAt ?? ''),
        amountYer: rcAmt,
      });
    }
  }

  return events.sort((a, b) => a.paidAt.localeCompare(b.paidAt));
}

export function computeSubscriberArrearsBreakdown(params: {
  subscriber: Pick<
    Subscriber,
    | 'id'
    | 'subscriberNumber'
    | 'meterNumber'
    | 'needsMeterReview'
    | 'previousDebtYer'
    | 'creditBalanceYer'
  >;
  latestApprovedReading?: MeterReading | null;
  receipts: PaymentReceipt[];
  payments?: StationPaymentRecord[];
  isTest?: boolean;
}): SubscriberArrearsBreakdown {
  const totalRemainingDebtYer = Math.max(
    0,
    Math.round(Number(params.subscriber.previousDebtYer) || 0),
  );
  const creditBalanceYer = Math.max(
    0,
    Math.round(Number(params.subscriber.creditBalanceYer) || 0),
  );
  const rd = params.latestApprovedReading;
  const isApprovedRd =
    Boolean(rd) &&
    rd!.approvalStatus !== 'rejected' &&
    rd!.approvalStatus !== 'pending_manager';

  if (!isApprovedRd || !rd) {
    return {
      immutableCurrentInvoiceYer: 0,
      oldArrearsBeforeCurrentYer: totalRemainingDebtYer,
      paidSinceLatestCycleYer: 0,
      paidTowardOldArrearsYer: 0,
      paidTowardCurrentCycleYer: 0,
      remainingOldArrearsYer: totalRemainingDebtYer,
      remainingCurrentCycleArrearsYer: 0,
      totalRemainingDebtYer,
      creditBalanceYer,
    };
  }

  const immutableCurrentInvoiceYer = Math.max(
    0,
    Math.round(Number(rd.currentBillYer) || 0),
  );
  const oldArrearsBeforeCurrentYer = Math.max(
    0,
    Math.round(Number(rd.previousDebtYer) || 0),
  );
  const rdTs = String(rd.recordedAt ?? '');
  const events = collectDedupedSubscriberPaymentsAndReceipts({
    subscriberId: params.subscriber.id,
    subscriberNumber: params.subscriber.subscriberNumber,
    meterNumber: params.subscriber.meterNumber,
    needsMeterReview: params.subscriber.needsMeterReview,
    receipts: params.receipts,
    payments: params.payments,
    isTest: params.isTest,
  });

  const paidSinceLatestCycleYer = events
    .filter((ev) => !rdTs || ev.paidAt >= rdTs)
    .reduce((s, ev) => s + ev.amountYer, 0);

  const paidTowardOldArrearsYer = Math.min(
    oldArrearsBeforeCurrentYer,
    paidSinceLatestCycleYer,
  );
  const leftoverForCurrent = Math.max(
    0,
    paidSinceLatestCycleYer - paidTowardOldArrearsYer,
  );
  const paidTowardCurrentCycleYer = Math.min(
    immutableCurrentInvoiceYer,
    leftoverForCurrent,
  );

  // Anchor final split to authoritative reconciled totalRemainingDebtYer
  const remainingCurrentCycleArrearsYer = Math.min(
    totalRemainingDebtYer,
    Math.max(0, immutableCurrentInvoiceYer - paidTowardCurrentCycleYer),
  );
  const remainingOldArrearsYer = Math.max(
    0,
    totalRemainingDebtYer - remainingCurrentCycleArrearsYer,
  );

  return {
    immutableCurrentInvoiceYer,
    oldArrearsBeforeCurrentYer,
    paidSinceLatestCycleYer,
    paidTowardOldArrearsYer,
    paidTowardCurrentCycleYer,
    remainingOldArrearsYer,
    remainingCurrentCycleArrearsYer,
    totalRemainingDebtYer,
    creditBalanceYer,
  };
}

export function allocatePaymentCycleSplits(params: {
  subscribers: Subscriber[];
  readings: MeterReading[];
  receipts: PaymentReceipt[];
  payments?: StationPaymentRecord[];
  isTest?: boolean;
}): {
  splitByEventKey: Map<string, { currentCycleYer: number; oldArrearsYer: number }>;
  totalCurrentCycleArrearsYer: number;
  totalOldArrearsYer: number;
} {
  const latestApprovedBySub = new Map<string, MeterReading>();
  const approvedReadingsBySub = new Map<string, MeterReading[]>();

  for (const r of params.readings) {
    if (!r?.id) continue;
    if (r.approvalStatus === 'rejected' || r.approvalStatus === 'pending_manager') {
      continue;
    }
    const list = approvedReadingsBySub.get(r.subscriberId) ?? [];
    list.push(r);
    approvedReadingsBySub.set(r.subscriberId, list);
  }

  for (const [subId, list] of approvedReadingsBySub.entries()) {
    list.sort((a, b) => String(a.recordedAt ?? '').localeCompare(String(b.recordedAt ?? '')));
    latestApprovedBySub.set(subId, list[list.length - 1]);
  }

  const splitByEventKey = new Map<
    string,
    { currentCycleYer: number; oldArrearsYer: number }
  >();
  let totalCurrentCycleArrearsYer = 0;
  let totalOldArrearsYer = 0;

  for (const sub of params.subscribers) {
    const rdList = approvedReadingsBySub.get(sub.id) ?? [];
    const latestRd = latestApprovedBySub.get(sub.id) ?? null;
    const breakdown = computeSubscriberArrearsBreakdown({
      subscriber: sub,
      latestApprovedReading: latestRd,
      receipts: params.receipts,
      payments: params.payments,
      isTest: params.isTest,
    });
    totalCurrentCycleArrearsYer += breakdown.remainingCurrentCycleArrearsYer;
    totalOldArrearsYer += breakdown.remainingOldArrearsYer;

    const events = collectDedupedSubscriberPaymentsAndReceipts({
      subscriberId: sub.id,
      subscriberNumber: sub.subscriberNumber,
      meterNumber: sub.meterNumber,
      needsMeterReview: sub.needsMeterReview,
      receipts: params.receipts,
      payments: params.payments,
      isTest: params.isTest,
    });

    if (events.length === 0) continue;

    // Track FIFO balances chronologically for each reading cycle:
    // before a reading occurs, payments pay off oldDebtPool.
    // When a new reading occurs, any previously unpaid currentCyclePool rolls into oldDebtPool,
    // and the new reading's currentBillYer becomes the active currentCyclePool!
    let oldDebtPool = 0;
    let currentCyclePool = 0;

    if (rdList.length > 0) {
      oldDebtPool = Math.max(0, Math.round(Number(rdList[0].previousDebtYer) || 0));
    } else {
      oldDebtPool = Math.max(0, Math.round(Number(sub.previousDebtYer) || 0));
    }

    type ChronoItem =
      | { kind: 'rd'; ts: string; rd: MeterReading }
      | { kind: 'ev'; ts: string; ev: { id: string; paidAt: string; amountYer: number } };

    const chrono: ChronoItem[] = [
      ...rdList.map((rd) => ({ kind: 'rd' as const, ts: String(rd.recordedAt ?? ''), rd })),
      ...events.map((ev) => ({ kind: 'ev' as const, ts: ev.paidAt, ev })),
    ].sort((a, b) => {
      const c = a.ts.localeCompare(b.ts);
      if (c !== 0) return c;
      if (a.kind === b.kind) return 0;
      return a.kind === 'rd' ? -1 : 1;
    });

    let seenFirstReading = false;
    for (const item of chrono) {
      if (item.kind === 'rd') {
        if (seenFirstReading) {
          oldDebtPool += currentCyclePool;
        } else {
          oldDebtPool = Math.max(
            oldDebtPool,
            Math.max(0, Math.round(Number(item.rd.previousDebtYer) || 0)),
          );
          seenFirstReading = true;
        }
        currentCyclePool = Math.max(0, Math.round(Number(item.rd.currentBillYer) || 0));
      } else {
        const payAmt = item.ev.amountYer;
        const appliedOld = Math.min(oldDebtPool, payAmt);
        oldDebtPool = Math.max(0, oldDebtPool - appliedOld);
        const rem = Math.max(0, payAmt - appliedOld);
        const appliedCur = Math.min(currentCyclePool, rem);
        currentCyclePool = Math.max(0, currentCyclePool - appliedCur);
        // Any overpayment/advance after clearing both pools is treated as current-cycle prepayment
        const leftover = Math.max(0, rem - appliedCur);
        splitByEventKey.set(item.ev.id, {
          oldArrearsYer: appliedOld,
          currentCycleYer: appliedCur + leftover,
        });
      }
    }
  }

  return {
    splitByEventKey,
    totalCurrentCycleArrearsYer: Math.round(totalCurrentCycleArrearsYer),
    totalOldArrearsYer: Math.round(totalOldArrearsYer),
  };
}
