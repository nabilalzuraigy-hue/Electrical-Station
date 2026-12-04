import type {
  ManagerAlert,
  MeterReading,
  PaymentReceipt,
  Subscriber,
} from '../types/station';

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
          nextCurr = Number(rd.currentReading) || 0;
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
