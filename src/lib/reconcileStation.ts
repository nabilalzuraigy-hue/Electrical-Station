import {
  PAYMENT_METHOD_LABELS,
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

  return {
    ...other,
    ...base,
    subscriberName: mergedName,
    subscriberNumber: mergedSubNum,
    phone: mergedPhone,
    zoneStreet: mergedZone,
    meterNumber: mergedMeter,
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
    let nextDebt = Math.max(0, Number(sub.previousDebtYer) || 0);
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
          if (Math.abs(nextDebt - (Number(rd.previousDebtYer) || 0)) < 0.5) {
            nextDebt = Math.max(0, Number(rd.totalDueYer) || 0);
          } else {
            nextDebt = Math.max(0, nextDebt + (Number(rd.currentBillYer) || 0));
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
          Math.abs(nextDebt - rc.remainingBalanceYer) < 0.5;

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
          nextDebt = Math.max(0, nextDebt - paid);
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
  return Array.from(map.values()).sort((a, b) =>
    String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')),
  );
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
        createdBy: p.recordedByName || 'المحاسب',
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
      const alreadyCoveredByPayment = Array.from(paymentById.values()).some(
        (p) =>
          Math.abs(Number(p.amountPaidYer) - Number(rc.amountPaidYer)) <= 0.5 &&
          Math.abs(new Date(p.paidAt).getTime() - new Date(rc.paidAt).getTime()) < 180000,
      );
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
          description: `سند قبض نقدي ميداني (المحصّل: ${rc.collectorName})`,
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

  const initDebt = Math.max(0, Number(params.subscriber?.previousDebtYer) || 0);
  const initCredit = Math.max(0, Number(params.subscriber?.creditBalanceYer) || 0);

  let openingBalanceYer = 0;
  let openingEntry: LedgerEntry;

  if (explicitOpenings.length > 0) {
    openingEntry = explicitOpenings[0];
    openingBalanceYer = Math.max(
      0,
      Math.round(Number(openingEntry.debitYer) || 0),
    );
  } else {
    if (movements.length === 0) {
      const netOpen = initDebt - initCredit;
      openingBalanceYer = netOpen > 0 ? netOpen : 0;
    } else {
      const first = movements[0];
      const matchedPay = first.refId ? paymentById.get(first.refId) : undefined;
      const matchedRd = first.refId ? readingById.get(first.refId) : undefined;
      if (
        matchedPay &&
        typeof matchedPay.balanceBeforeYer === 'number' &&
        Number.isFinite(matchedPay.balanceBeforeYer)
      ) {
        openingBalanceYer = Math.max(
          0,
          Math.round(Number(matchedPay.balanceBeforeYer) || 0),
        );
      } else if (
        matchedRd &&
        typeof matchedRd.previousDebtYer === 'number' &&
        Number.isFinite(matchedRd.previousDebtYer)
      ) {
        openingBalanceYer = Math.max(
          0,
          Math.round(Number(matchedRd.previousDebtYer) || 0),
        );
      } else if (first.entryType === 'payment') {
        const creditAfter0 = Math.max(
          0,
          Number(first.creditBalanceAfterYer) || 0,
        );
        openingBalanceYer = Math.max(
          0,
          Math.round(
            (Number(first.balanceAfterYer) || 0) -
              creditAfter0 +
              (Number(first.creditYer) || 0) -
              (Number(first.debitYer) || 0),
          ),
        );
      } else {
        openingBalanceYer = Math.max(
          0,
          Math.round(
            (Number(first.balanceAfterYer) || 0) -
              (Number(first.debitYer) || 0) +
              (Number(first.creditYer) || 0),
          ),
        );
      }
    }

    let openingDateIso =
      params.subscriber?.updatedAt || new Date().toISOString();
    if (movements.length > 0) {
      const t0 = Date.parse(movements[0].date || movements[0].createdAt || '');
      openingDateIso = Number.isFinite(t0)
        ? new Date(t0 - 1000).toISOString()
        : movements[0].date;
    }

    const netOpen = openingBalanceYer - initCredit;
    const opDebit = netOpen > 0 ? netOpen : (openingBalanceYer > 0 ? openingBalanceYer : 0);
    const opCredit = netOpen < 0 ? Math.abs(netOpen) : (openingBalanceYer === 0 ? initCredit : 0);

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
      description: opCredit > 0 && opDebit === 0 ? 'الرصيد الافتتاحي (رصيد دائن سابق)' : 'الرصيد الافتتاحي',
      debitYer: opDebit,
      creditYer: opCredit,
      balanceAfterYer: 0,
      creditBalanceAfterYer: 0,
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
  const finalCreditBalanceYer =
    movements.length === 0 && openingBalanceYer === 0
      ? Math.max(0, Math.round(Number(params.subscriber?.creditBalanceYer) || 0))
      : lastEntry?.creditBalanceAfterYer ?? 0;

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
  });
}
