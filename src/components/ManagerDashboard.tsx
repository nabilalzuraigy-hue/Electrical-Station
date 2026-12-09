import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  BellRing,
  Check,
  Clock,
  Download,
  Flame,
  HardDrive,
  Search,
  ShieldAlert,
  Sparkles,
  Users,
  X,
  Zap,
} from 'lucide-react';
import {
  assignSubscribersCollectorAsManager,
  exportStationReportExcel,
  resolveManagerAlert,
  saveStationLocalState,
  saveStationTariffInCloud,
  updateCollectorInCloud,
  type StationLocalState,
} from '../lib/offlineDb';
import {
  appendAlertsHistory,
  loadAlertsHistory,
  loadAlertsHistorySync,
  type AlertHistoryEntry,
} from '../lib/alertsHistory';
import {
  markMeterMatchReviewed,
  processPendingMatchQueue,
  subscribeMeterMatchesRealtime,
} from '../lib/silentMatchQueue';
import { isTestSubscriberNumber } from '../lib/testMode';
import {
  computeDailyReconciliation,
  fetchStationAccountingInitial,
  mergeLedgerLists,
  mergePaymentLists,
  subscribeAccountingRealtime,
  syncCorrectedSubscriberBalance,
} from '../lib/accountant';
import {
  allocatePaymentCycleSplits,
  computeSubscriberArrearsBreakdown,
  isHameedAdadCollectorName,
  normalizeCollectorIdentityCode,
  orderStationCollectorsFiveSlots,
  reconcileSubscribersWithFullLedger,
} from '../lib/reconcileStation';
import { DieselProfitLossSection } from './DieselProfitLossSection';
import {
  ManagerStaffManagementCard,
  ManagerTestAndFoundationalCard,
} from './ManagerSetupExtension';
import { formatCompactYer, formatKwh, formatYer } from '../lib/formatters';
import {
  PAYMENT_METHOD_LABELS,
  applyCollectorPermissionMode,
  resolveCollectorPermissionMode,
  type CollectorPermissionMode,
  type CollectorProfile,
  type LedgerEntry,
  type LowerReadingReason,
  type ManagerAlert,
  type MeterMatchRecord,
  type StationPaymentRecord,
  type Subscriber,
} from '../types/station';

const LOWER_REASON_AR: Record<LowerReadingReason, string> = {
  meter_replaced: 'تم تغيير العداد بعداد جديد',
  meter_reset: 'تم تصفير العداد',
  previous_error: 'خطأ في القراءة السابقة',
};

export type ReadingEvaluationState =
  | 'no_reading'
  | 'zero_consumption'
  | 'normal';

type ManagerTab =
  | 'overview_loss'
  | 'alerts'
  | 'collectors_map'
  | 'finance'
  | 'subscribers';

interface ManagerDashboardProps {
  state: StationLocalState;
  staffToken: string;
  onUpdateState: (next: StationLocalState) => void;
  isOnline?: boolean;
  managerName?: string;
  managerCode?: string;
}

function normalizeArabicDigits(raw: string): string {
  return raw
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٫,]/g, '.')
    .trim();
}

function parseTariffInput(raw: string): number | null {
  const normalized = normalizeArabicDigits(raw);
  if (!normalized) return null;
  const num = Number(normalized);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 100) / 100;
}

export const ManagerDashboard: React.FC<ManagerDashboardProps> = ({
  state,
  staffToken,
  onUpdateState,
  isOnline = true,
  managerName = 'مدير المحطة',
  managerCode,
}) => {
  const [activeTab, setActiveTab] = useState<ManagerTab>('overview_loss');
  const [searchQuery, setSearchQuery] = useState('');
  const [zoneFilter, setZoneFilter] = useState<string>('all');
  const [lossZoneFilter, setLossZoneFilter] = useState<string>('all');
  const [lossCycleFilter, setLossCycleFilter] = useState<string>('all');
  const [zoneCycleShareDrafts, setZoneCycleShareDrafts] = useState<Record<string, string>>(
    () => {
      const init: Record<string, string> = {};
      const cycleShares = state.station.zoneCycleGeneratorKwh ?? {};
      Object.entries(cycleShares).forEach(([zName, cyclesObj]) => {
        if (cyclesObj && typeof cyclesObj === 'object') {
          Object.entries(cyclesObj).forEach(([cName, val]) => {
            init[`${zName}_${cName}`] = String(val);
          });
        }
      });
      Object.entries(state.station.zoneGeneratorKwh ?? {}).forEach(([k, v]) => {
        if (!init[`${k}_1-30`]) {
          init[`${k}_1-30`] = String(v);
        }
      });
      return init;
    },
  );
  const [savingZoneShares, setSavingZoneShares] = useState(false);
  const [zoneShareSavedNotice, setZoneShareSavedNotice] = useState<string | null>(
    null,
  );
  const [alertFilter, setAlertFilter] = useState<'pending' | 'all'>('pending');
  const [tariffSaved, setTariffSaved] = useState<string | null>(null);
  const [tariffError, setTariffError] = useState<string | null>(null);
  const [savingTariff, setSavingTariff] = useState(false);
  const [togglingAiMatch, setTogglingAiMatch] = useState(false);
  const [aiToggleNotice, setAiToggleNotice] = useState<string | null>(null);
  const [collectorError, setCollectorError] = useState<string | null>(null);
  const [alertError, setAlertError] = useState<string | null>(null);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [previewAlertPhoto, setPreviewAlertPhoto] = useState<{
    title: string;
    url: string;
  } | null>(null);

  const [alertsHistory, setAlertsHistory] = useState<AlertHistoryEntry[]>(() =>
    loadAlertsHistorySync(state.station.stationId),
  );
  const [meterMatches, setMeterMatches] = useState<MeterMatchRecord[]>([]);
  const [matchFilter, setMatchFilter] = useState<'all' | 'mismatches'>('all');
  const [reviewingMatchId, setReviewingMatchId] = useState<string | null>(null);
  const [stationPayments, setStationPayments] = useState<StationPaymentRecord[]>([]);
  const [stationLedger, setStationLedger] = useState<LedgerEntry[]>([]);
  const [collectionDateFilter, setCollectionDateFilter] = useState<string>(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [collectionAllDates, setCollectionAllDates] = useState<boolean>(false);
  const [assigningCollectorId, setAssigningCollectorId] = useState<string | null>(null);
  const [bulkCollectorTarget, setBulkCollectorTarget] = useState<string>('');
  const [assignNotice, setAssignNotice] = useState<string | null>(null);

  const [stationName, setStationName] = useState(state.station.stationName);
  const [kwhPrice, setKwhPrice] = useState(String(state.station.kwhPriceYer));
  const [minFee, setMinFee] = useState(String(state.station.minimumFeeYer));
  const [mainGenKwh, setMainGenKwh] = useState(
    String(state.station.mainGeneratorKwh),
  );

  useEffect(() => {
    setStationName(state.station.stationName);
    setKwhPrice(String(state.station.kwhPriceYer));
    setMinFee(String(state.station.minimumFeeYer));
    setMainGenKwh(String(state.station.mainGeneratorKwh));
  }, [
    state.station.stationName,
    state.station.kwhPriceYer,
    state.station.minimumFeeYer,
    state.station.mainGeneratorKwh,
    state.station.tariffVersion,
  ]);

  useEffect(() => {
    const unsubMatches = subscribeMeterMatchesRealtime(
      state.station.stationId,
      setMeterMatches,
    );
    if (isOnline) {
      void processPendingMatchQueue({
        stationId: state.station.stationId,
        staffToken,
      });
      if (staffToken && !staffToken.startsWith('cloud_')) {
        void fetch(
          `/api/stations/${encodeURIComponent(state.station.stationId)}/meter-matches`,
          {
            headers: { Authorization: `Bearer ${staffToken}` },
          },
        )
          .then((r) => (r.ok ? r.json() : null))
          .then((data: { matches?: MeterMatchRecord[] } | null) => {
            if (Array.isArray(data?.matches) && data.matches.length > 0) {
              setMeterMatches((prev) => {
                const map = new Map<string, MeterMatchRecord>();
                [...prev, ...data.matches!].forEach((m) => map.set(m.id, m));
                return Array.from(map.values()).sort((a, b) =>
                  (b.matchedAt || b.capturedAt).localeCompare(
                    a.matchedAt || a.capturedAt,
                  ),
                );
              });
            }
          })
          .catch(() => {});
      }
    }
    return () => {
      unsubMatches();
    };
  }, [state.station.stationId, isOnline, staffToken]);

  useEffect(() => {
    let active = true;
    void fetchStationAccountingInitial(state.station.stationId, staffToken).then((res) => {
      if (!active) return;
      setStationPayments(res.payments);
      setStationLedger(res.ledger);
    });
    const unsubAcc = subscribeAccountingRealtime({
      stationId: state.station.stationId,
      onPayments: (next) => {
        if (active) setStationPayments(next);
      },
      onLedger: (next) => {
        if (active) setStationLedger(next);
      },
    });
    return () => {
      active = false;
      unsubAcc();
    };
  }, [state.station.stationId, isOnline, staffToken, state.station.updatedAt]);

  const mergedPayments = useMemo(
    () =>
      mergePaymentLists(stationPayments, state.payments ?? []).filter(
        (p) => !p.isTest,
      ),
    [stationPayments, state.payments],
  );

  const mergedLedger = useMemo(
    () =>
      mergeLedgerLists(stationLedger, state.ledger ?? []).filter(
        (l) => !l.isTest,
      ),
    [stationLedger, state.ledger],
  );

  const reconciledSubscribers = useMemo(() => {
    if (mergedPayments.length === 0 && mergedLedger.length === 0) {
      return state.subscribers;
    }
    return reconcileSubscribersWithFullLedger({
      subscribers: state.subscribers,
      readings: state.readings,
      receipts: state.receipts,
      payments: mergedPayments,
      ledgerEntries: mergedLedger,
    });
  }, [
    state.subscribers,
    state.readings,
    state.receipts,
    mergedPayments,
    mergedLedger,
  ]);

  const repairedManagerBalancesRef = useRef<Set<string>>(new Set());
  const inFlightManagerSyncRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (mergedPayments.length === 0 && mergedLedger.length === 0) return;
    const effectiveMgrCode = (managerCode || state.station.licenseCode || '').trim();
    let changed = false;
    for (let i = 0; i < reconciledSubscribers.length; i++) {
      const rec = reconciledSubscribers[i];
      const orig = state.subscribers[i];
      if (!orig || orig.id !== rec.id) continue;
      const debtDiff = Math.abs(
        (Number(rec.previousDebtYer) || 0) - (Number(orig.previousDebtYer) || 0),
      );
      const creditDiff = Math.abs(
        (Number(rec.creditBalanceYer) || 0) - (Number(orig.creditBalanceYer) || 0),
      );
      if (debtDiff > 0.5 || creditDiff > 0.5) {
        changed = true;
        const syncKey = `${rec.id}:${rec.previousDebtYer}:${rec.creditBalanceYer ?? 0}`;
        if (
          isOnline &&
          !repairedManagerBalancesRef.current.has(syncKey) &&
          !inFlightManagerSyncRef.current.has(syncKey)
        ) {
          inFlightManagerSyncRef.current.add(syncKey);
          void syncCorrectedSubscriberBalance({
            stationId: state.station.stationId,
            subscriber: rec,
            previousDebtYer: rec.previousDebtYer,
            creditBalanceYer: rec.creditBalanceYer ?? 0,
            ...(effectiveMgrCode ? { managerCode: effectiveMgrCode } : {}),
            staffToken,
          })
            .then((ok) => {
              if (ok) {
                repairedManagerBalancesRef.current.add(syncKey);
              }
            })
            .finally(() => {
              inFlightManagerSyncRef.current.delete(syncKey);
            });
        }
      }
    }
    if (changed) {
      onUpdateState({
        ...state,
        subscribers: reconciledSubscribers,
        payments: mergedPayments,
        ledger: mergedLedger,
      });
    }
  }, [
    reconciledSubscribers,
    mergedPayments,
    mergedLedger,
    state,
    isOnline,
    managerCode,
    staffToken,
    onUpdateState,
  ]);

  const officialSubscribers = useMemo(
    () =>
      reconciledSubscribers.filter((s) => {
        if (s.id.startsWith('test_')) return false;
        const num = s.subscriberNumber || s.id.replace(/^sub_/, '');
        return !isTestSubscriberNumber(num);
      }),
    [reconciledSubscribers],
  );

  const orderedCollectors = useMemo(
    () => orderStationCollectorsFiveSlots(state.collectors),
    [state.collectors],
  );

  const managerAllTimeSummary = useMemo(
    () =>
      computeDailyReconciliation({
        targetDate: 'all',
        receipts: state.receipts,
        payments: mergedPayments,
        collectors: state.collectors,
        subscribers: officialSubscribers,
        readings: state.readings,
        isTestMode: false,
      }),
    [
      state.receipts,
      mergedPayments,
      state.collectors,
      officialSubscribers,
      state.readings,
    ],
  );

  const managerDailySummary = useMemo(
    () =>
      computeDailyReconciliation({
        targetDate: collectionAllDates ? 'all' : collectionDateFilter,
        receipts: state.receipts,
        payments: mergedPayments,
        collectors: state.collectors,
        subscribers: officialSubscribers,
        readings: state.readings,
        isTestMode: false,
      }),
    [
      collectionAllDates,
      collectionDateFilter,
      state.receipts,
      mergedPayments,
      state.collectors,
      officialSubscribers,
      state.readings,
    ],
  );

  const managerArrearsSplit = useMemo(
    () =>
      allocatePaymentCycleSplits({
        subscribers: officialSubscribers,
        readings: state.readings,
        receipts: state.receipts,
        payments: mergedPayments,
        isTest: false,
      }),
    [officialSubscribers, state.readings, state.receipts, mergedPayments],
  );

  const metrics = useMemo(() => {
    const activeSubscribers = officialSubscribers.length;
    const validReadings = state.readings.filter(
      (r) => r.approvalStatus !== 'rejected' && !r.subscriberId.startsWith('test_'),
    );
    const totalKwhSold = validReadings.reduce(
      (sum, r) => sum + r.consumptionKwh,
      0,
    );
    const stationReadingState: ReadingEvaluationState =
      validReadings.length === 0
        ? 'no_reading'
        : totalKwhSold <= 0
          ? 'zero_consumption'
          : 'normal';

    const mainGen = state.station.mainGeneratorKwh;
    const canComputeLoss = stationReadingState === 'normal' && mainGen > 0;
    const powerLossKwh = canComputeLoss ? Math.max(0, mainGen - totalKwhSold) : 0;
    const lossPercent: number | null = canComputeLoss
      ? (powerLossKwh / mainGen) * 100
      : null;

    const totalCollectedCash = managerAllTimeSummary.totalTodayYer;

    const totalUnpaidDebts = reconciledSubscribers.reduce(
      (sum, s) => sum + s.previousDebtYer,
      0,
    );
    const pendingSyncCount =
      reconciledSubscribers.filter((s) => s.syncStatus === 'pending').length +
      state.readings.filter((r) => r.syncStatus === 'pending').length +
      state.receipts.filter((rc) => rc.syncStatus === 'pending').length;

    return {
      activeSubscribers,
      validReadingsCount: validReadings.length,
      stationReadingState,
      totalKwhSold,
      mainGen,
      powerLossKwh,
      lossPercent,
      totalCollectedCash,
      totalUnpaidDebts,
      pendingSyncCount,
    };
  }, [state, officialSubscribers.length, managerAllTimeSummary.totalTodayYer, reconciledSubscribers]);

  const handleAssignSubscribersCollector = async (
    targetSubs: Subscriber[],
    collectorCode: string,
  ) => {
    if (targetSubs.length === 0) return;
    const targetIds = new Set(targetSubs.map((s) => s.id));
    setAssigningCollectorId(targetSubs.length === 1 ? targetSubs[0].id : '__bulk__');
    setAssignNotice(null);
    try {
      const updatedTargets = await assignSubscribersCollectorAsManager({
        stationId: state.station.stationId,
        subscribers: targetSubs,
        collectorCode,
        managerCode: managerCode || state.station.licenseCode,
        staffToken,
      });
      const updatedById = new Map(updatedTargets.map((s) => [s.id, s]));
      const nextSubscribers = state.subscribers.map(
        (s) => updatedById.get(s.id) ?? s,
      );
      const nextState: StationLocalState = {
        ...state,
        subscribers: nextSubscribers,
      };
      onUpdateState(nextState);
      await saveStationLocalState(nextState);
      const colLabel =
        orderedCollectors.find(
          (c) =>
            normalizeCollectorIdentityCode(c.code || c.id) ===
            normalizeCollectorIdentityCode(collectorCode),
        )?.name || collectorCode;
      setAssignNotice(
        collectorCode
          ? `تم تعيين ${updatedTargets.length} مشترك للمحصّل «${colLabel}» وحفظهم فوراً.`
          : `تم إلغاء تعيين المحصّل لعدد ${updatedTargets.length} مشترك.`,
      );
    } catch (err) {
      setAssignNotice(
        err instanceof Error ? err.message : 'تعذر حفظ تعيين المحصّل.',
      );
    } finally {
      setAssigningCollectorId((prev) =>
        prev && (prev === '__bulk__' || targetIds.has(prev)) ? null : prev,
      );
    }
  };

  const zones = useMemo(() => {
    const set = new Set<string>();
    reconciledSubscribers.forEach((s) => set.add(s.zoneStreet || 'عام'));
    return Array.from(set);
  }, [reconciledSubscribers]);

  const zoneLossRows = useMemo(() => {
    const rowMap = new Map<string, {
      zoneName: string;
      subscriberType: 'monthly' | 'semi_monthly';
      billingCycle: '1-30' | '1-15' | '16-30';
      subscribersCount: number;
      soldKwh: number;
    }>();

    const getRowKey = (zone: string, type: string, cycle: string) => `${zone}__${type}__${cycle}`;

    reconciledSubscribers.forEach((sub) => {
      const zoneName = sub.zoneStreet?.trim() || 'عام';
      const subscriberType = sub.subscriberType || 'monthly';
      const billingCycle = sub.billingCycle || (subscriberType === 'semi_monthly' ? '1-15' : '1-30');
      const key = getRowKey(zoneName, subscriberType, billingCycle);

      let item = rowMap.get(key);
      if (!item) {
        item = {
          zoneName,
          subscriberType,
          billingCycle,
          subscribersCount: 0,
          soldKwh: 0,
        };
        rowMap.set(key, item);
      }
      item.subscribersCount++;
    });

    const subToKey = new Map<string, string>();
    reconciledSubscribers.forEach((sub) => {
      const zoneName = sub.zoneStreet?.trim() || 'عام';
      const subscriberType = sub.subscriberType || 'monthly';
      const billingCycle = sub.billingCycle || (subscriberType === 'semi_monthly' ? '1-15' : '1-30');
      subToKey.set(sub.id, getRowKey(zoneName, subscriberType, billingCycle));
    });

    state.readings.forEach((rd) => {
      if (rd.approvalStatus === 'rejected') return;
      const key = subToKey.get(rd.subscriberId);
      if (key && rowMap.has(key)) {
        const item = rowMap.get(key)!;
        item.soldKwh += rd.consumptionKwh;
      }
    });

    const activeZones = Array.from(zones);
    activeZones.forEach((z) => {
      const cycles: Array<{ type: 'monthly' | 'semi_monthly'; cycle: '1-30' | '1-15' | '16-30' }> = [
        { type: 'semi_monthly', cycle: '1-15' },
        { type: 'semi_monthly', cycle: '16-30' },
        { type: 'monthly', cycle: '1-30' },
      ];
      cycles.forEach(({ type, cycle }) => {
        const key = getRowKey(z, type, cycle);
        if (!rowMap.has(key)) {
          const customVal = state.station.zoneCycleGeneratorKwh?.[z]?.[cycle] ?? zoneCycleShareDrafts[`${z}_${cycle}`];
          if (customVal !== undefined && Number(customVal) > 0) {
            rowMap.set(key, {
              zoneName: z,
              subscriberType: type,
              billingCycle: cycle,
              subscribersCount: 0,
              soldKwh: 0,
            });
          }
        }
      });
    });

    const cycleShares = state.station.zoneCycleGeneratorKwh ?? {};

    const rows = Array.from(rowMap.values()).map((item) => {
      const { zoneName, subscriberType, billingCycle, subscribersCount, soldKwh } = item;
      const soldRounded = Math.round(soldKwh * 100) / 100;

      const draftKey = `${zoneName}_${billingCycle}`;
      const draftStr = zoneCycleShareDrafts[draftKey];
      const hasDraft = draftStr !== undefined && draftStr.trim() !== '';
      const rawCustom = hasDraft ? Number(draftStr) : cycleShares[zoneName]?.[billingCycle];
      const generatorShareKwh = typeof rawCustom === 'number' && Number.isFinite(rawCustom) && rawCustom >= 0
        ? Math.round(rawCustom * 100) / 100
        : 0;

      const canComputeLoss = generatorShareKwh > 0;
      const lossKwh = canComputeLoss
        ? Math.max(0, Math.round((generatorShareKwh - soldRounded) * 100) / 100)
        : 0;
      const lossPercent: number | null = canComputeLoss
        ? Math.round((lossKwh / generatorShareKwh) * 100 * 10) / 10
        : null;

      const severity: 'waiting' | 'ok' | 'warn' | 'critical' =
        lossPercent === null
          ? 'waiting'
          : lossPercent > 20
            ? 'critical'
            : lossPercent >= 10
              ? 'warn'
              : 'ok';

      return {
        rowKey: getRowKey(zoneName, subscriberType, billingCycle),
        zoneName,
        subscriberTypeLabel: subscriberType === 'monthly' ? 'شهري' : 'نصف شهري',
        subscriberType,
        billingCycle,
        subscribersCount,
        soldKwh: soldRounded,
        generatorShareKwh,
        lossKwh,
        lossPercent,
        severity,
      };
    });

    return rows.sort((a, b) => {
      const aCrit = a.severity === 'critical' ? 1 : 0;
      const bCrit = b.severity === 'critical' ? 1 : 0;
      if (aCrit !== bCrit) return bCrit - aCrit;
      return (b.lossPercent ?? -1) - (a.lossPercent ?? -1);
    });
  }, [reconciledSubscribers, state.readings, state.station.zoneCycleGeneratorKwh, zoneCycleShareDrafts, zones]);

  const filteredZoneLossRows = useMemo(() => {
    return zoneLossRows.filter((r) => {
      if (lossZoneFilter !== 'all' && r.zoneName !== lossZoneFilter) return false;
      if (lossCycleFilter !== 'all' && r.billingCycle !== lossCycleFilter) return false;
      return true;
    });
  }, [zoneLossRows, lossZoneFilter, lossCycleFilter]);

  const criticalLossZonesCount = useMemo(
    () =>
      zoneLossRows.filter(
        (r) =>
          r.generatorShareKwh > 0 &&
          r.lossPercent !== null &&
          r.lossPercent > 20,
      ).length,
    [zoneLossRows],
  );

  const filteredSubscribers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return reconciledSubscribers.filter((sub) => {
      if (zoneFilter !== 'all' && sub.zoneStreet !== zoneFilter) return false;
      if (!q) return true;
      const subNum = (sub.subscriberNumber || sub.id.replace(/^sub_/, '')).toLowerCase();
      return (
        subNum.includes(q) ||
        sub.meterNumber.toLowerCase().includes(q) ||
        sub.subscriberName.toLowerCase().includes(q) ||
        sub.zoneStreet.toLowerCase().includes(q)
      );
    });
  }, [reconciledSubscribers, searchQuery, zoneFilter]);

  const sortedAlerts = useMemo(() => {
    const all = [...(state.alerts ?? [])].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    if (alertFilter === 'pending') {
      return all.filter((al) => al.status === 'pending');
    }
    return all;
  }, [state.alerts, alertFilter]);

  const unreviewedMismatchMatches = useMemo(
    () => meterMatches.filter((m) => !m.matched && !m.reviewed),
    [meterMatches],
  );

  const filteredMeterMatches = useMemo(
    () =>
      matchFilter === 'mismatches'
        ? meterMatches.filter((m) => !m.matched)
        : meterMatches,
    [meterMatches, matchFilter],
  );

  const pendingAlertsCount = useMemo(
    () =>
      (state.alerts ?? []).filter((al) => al.status === 'pending').length +
      unreviewedMismatchMatches.length,
    [state.alerts, unreviewedMismatchMatches],
  );

  const pendingPhotoMismatchCount = useMemo(
    () =>
      (state.alerts ?? []).filter(
        (al) => al.status === 'pending' && al.alertType === 'photo_mismatch',
      ).length + unreviewedMismatchMatches.length,
    [state.alerts, unreviewedMismatchMatches],
  );

  const latestReadingBySubscriber = useMemo(() => {
    const map = new Map<string, (typeof state.readings)[number]>();
    const sorted = [...state.readings].sort((a, b) =>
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
  }, [state.readings]);

  const latestReceiptBySubscriber = useMemo(() => {
    const map = new Map<string, (typeof state.receipts)[number]>();
    const sorted = [...state.receipts].sort((a, b) =>
      String(b.paidAt ?? '').localeCompare(String(a.paidAt ?? '')),
    );
    for (const rc of sorted) {
      if (rc.subscriberId && !map.has(rc.subscriberId)) {
        map.set(rc.subscriberId, rc);
      }
      if (rc.meterNumber && !map.has(`meter:${rc.meterNumber}`)) {
        map.set(`meter:${rc.meterNumber}`, rc);
      }
    }
    return map;
  }, [state.receipts]);

  // Load and continuously persist alerts_history (never cleared on refresh or when values reset to 0)
  useEffect(() => {
    let active = true;
    void loadAlertsHistory(state.station.stationId).then((loaded) => {
      if (active) setAlertsHistory(loaded);
    });
    return () => {
      active = false;
    };
  }, [state.station.stationId]);

  useEffect(() => {
    const subZoneMap = new Map<string, string>();
    state.subscribers.forEach((s) =>
      subZoneMap.set(s.id, s.zoneStreet?.trim() || 'عام'),
    );

    const todayKey = new Date().toISOString().slice(0, 10);
    const nowIso = new Date().toISOString();
    const toPersist: AlertHistoryEntry[] = [];

    for (const row of zoneLossRows) {
      if (
        row.generatorShareKwh > 0 &&
        row.lossPercent !== null &&
        (row.severity === 'critical' || row.severity === 'warn')
      ) {
        const roundedPct = row.lossPercent.toFixed(1);
        toPersist.push({
          id: `loss_${state.station.stationId}_${row.zoneName}_${todayKey}_${roundedPct}`,
          stationId: state.station.stationId,
          sourceType: 'zone_loss',
          severity: row.severity === 'critical' ? 'critical' : 'warning',
          zoneName: row.zoneName,
          valueSummary: `فاقد ${roundedPct}% (${formatKwh(row.lossKwh)} من ${formatKwh(row.generatorShareKwh)})`,
          message:
            row.severity === 'critical'
              ? `ارتفاع نسبة الفاقد إلى ${roundedPct}% في حارة ${row.zoneName}`
              : `تنبيه فاقد ${roundedPct}% في حارة ${row.zoneName}`,
          createdAt: nowIso,
          statusLabel: row.severity === 'critical' ? 'فاقد مرتفع' : 'انتبه',
        });
      }
    }

    for (const al of state.alerts ?? []) {
      const zoneName = subZoneMap.get(al.subscriberId) || 'غير محدد';
      const isNoPhoto = al.alertType === 'manual_no_photo';
      toPersist.push({
        id: `field_${state.station.stationId}_${al.id}`,
        stationId: state.station.stationId,
        sourceType: 'field_alert',
        severity: al.severity === 'critical' ? 'critical' : 'warning',
        zoneName,
        valueSummary:
          al.alertType === 'high_consumption'
            ? `استهلاك ${al.consumptionKwh ?? 0} ك.و.س`
            : `قراءة ${al.editedReading} (السابقة ${al.previousReading})`,
        message: isNoPhoto
          ? `${al.subscriberName} · عداد ${al.meterNumber} · اعتماد يدوي بدون صورة: ${al.noPhotoReason || 'بدون سبب'}`
          : `${al.subscriberName} · عداد ${al.meterNumber}`,
        createdAt: al.createdAt || nowIso,
        statusLabel:
          al.status === 'pending'
            ? isNoPhoto
              ? 'اعتماد بدون صورة'
              : 'بانتظار الاطلاع'
            : al.status === 'approved'
              ? 'تم الاطلاع'
              : 'مرفوض',
      });
    }

    if (toPersist.length > 0) {
      let active = true;
      void appendAlertsHistory(state.station.stationId, toPersist).then(
        (updated) => {
          if (active) setAlertsHistory(updated);
        },
      );
      return () => {
        active = false;
      };
    }
  }, [state.station.stationId, state.subscribers, state.alerts, zoneLossRows]);

  const handleMarkMatchReviewed = async (match: MeterMatchRecord) => {
    setReviewingMatchId(match.id);
    try {
      await markMeterMatchReviewed({
        stationId: state.station.stationId,
        match,
        reviewedBy: managerName || 'مدير المحطة',
        managerCode: state.station.licenseCode,
        staffToken,
      });
      setMeterMatches((prev) =>
        prev.map((m) =>
          m.id === match.id
            ? {
                ...m,
                reviewed: true,
                reviewedAt: new Date().toISOString(),
                reviewedBy: managerName || 'مدير المحطة',
              }
            : m,
        ),
      );
    } finally {
      setReviewingMatchId(null);
    }
  };

  // Manager can only acknowledge alerts (cannot edit or alter subscriber readings)
  const handleAcknowledgeAlert = async (alert: ManagerAlert) => {
    setAlertError(null);
    setResolvingId(alert.id);
    try {
      const res = await resolveManagerAlert({
        staffToken,
        stationId: state.station.stationId,
        alertId: alert.id,
        decision: 'approved',
      });
      const nextState: StationLocalState = {
        ...state,
        alerts: (state.alerts ?? []).map((a) =>
          a.id === alert.id ? { ...res.alert, syncStatus: 'synced' } : a,
        ),
      };
      await saveStationLocalState(nextState);
      onUpdateState(nextState);
    } catch (err) {
      setAlertError(
        err instanceof Error
          ? err.message
          : 'تعذر تسجيل الاطلاع على التنبيه؛ تأكد من توفر الاتصال.',
      );
    } finally {
      setResolvingId(null);
    }
  };

  const handleSaveTariff = async (e: React.FormEvent) => {
    e.preventDefault();
    setTariffError(null);
    setTariffSaved(null);
    const parsedPrice = parseTariffInput(kwhPrice);
    if (parsedPrice === null || parsedPrice <= 0) {
      setTariffError('يرجى إدخال سعر صحيح للكيلووات.');
      return;
    }
    const parsedMin = minFee.trim() === '' ? 0 : (parseTariffInput(minFee) ?? 0);
    const parsedGen = mainGenKwh.trim() === '' ? 0 : (parseTariffInput(mainGenKwh) ?? 0);

    setSavingTariff(true);
    const nextVersion = Math.max(1, (state.station.tariffVersion ?? 0) + 1);
    const nextStation = {
      ...state.station,
      stationName: stationName.trim() || state.station.stationName,
      kwhPriceYer: parsedPrice,
      minimumFeeYer: parsedMin,
      mainGeneratorKwh: parsedGen,
      tariffVersion: nextVersion,
      tariffUpdatedBy: managerName,
      updatedAt: new Date().toISOString(),
    };
    const nextState: StationLocalState = {
      ...state,
      station: nextStation,
    };
    onUpdateState(nextState);
    await saveStationLocalState(nextState);

    try {
      const cloudRes = await saveStationTariffInCloud(
        staffToken,
        nextStation,
        'manager',
        managerName,
        managerCode,
      );
      if (cloudRes.station) {
        const syncedState: StationLocalState = {
          ...nextState,
          station: {
            ...nextStation,
            ...cloudRes.station,
            kwhPriceYer: cloudRes.station.kwhPriceYer ?? parsedPrice,
            minimumFeeYer: cloudRes.station.minimumFeeYer ?? parsedMin,
            mainGeneratorKwh: cloudRes.station.mainGeneratorKwh ?? parsedGen,
            tariffVersion: Math.max(
              nextVersion,
              cloudRes.station.tariffVersion ?? nextVersion,
            ),
          },
        };
        onUpdateState(syncedState);
        await saveStationLocalState(syncedState);
      }
      setTariffSaved(
        cloudRes.ok ? 'تم الحفظ بنجاح' : 'تم الحفظ (سيُزامن تلقائياً)',
      );
    } catch {
      setTariffSaved('تم الحفظ (سيُزامن تلقائياً)');
    } finally {
      setSavingTariff(false);
      setTimeout(() => setTariffSaved(null), 3000);
    }
  };

  const handleToggleAiVerification = async () => {
    const currentEnabled = state.station.aiPhotoVerificationEnabled !== false;
    const nextEnabled = !currentEnabled;
    setTogglingAiMatch(true);
    setAiToggleNotice(null);
    const nextVersion = Math.max(1, (state.station.tariffVersion ?? 0) + 1);
    const nextStation = {
      ...state.station,
      aiPhotoVerificationEnabled: nextEnabled,
      tariffVersion: nextVersion,
      tariffUpdatedBy: managerName,
      updatedAt: new Date().toISOString(),
    };
    const nextState: StationLocalState = {
      ...state,
      station: nextStation,
    };
    onUpdateState(nextState);
    await saveStationLocalState(nextState);
    try {
      const cloudRes = await saveStationTariffInCloud(
        staffToken,
        nextStation,
        'manager',
        managerName,
        managerCode,
      );
      if (cloudRes.station) {
        const syncedState: StationLocalState = {
          ...nextState,
          station: {
            ...nextStation,
            ...cloudRes.station,
            aiPhotoVerificationEnabled:
              cloudRes.station.aiPhotoVerificationEnabled ?? nextEnabled,
          },
        };
        onUpdateState(syncedState);
        await saveStationLocalState(syncedState);
      }
      if (nextEnabled && isOnline) {
        void processPendingMatchQueue({
          stationId: state.station.stationId,
          staffToken,
        });
      }
      setAiToggleNotice(
        nextEnabled ? 'تم تفعيل مطابقة الصور مع القراءات' : 'تم إيقاف المطابقة مؤقتاً',
      );
    } catch {
      setAiToggleNotice('تم التحديث محلياً');
    } finally {
      setTogglingAiMatch(false);
      setTimeout(() => setAiToggleNotice(null), 2500);
    }
  };

  const handleSaveZoneCycleShares = async () => {
    setSavingZoneShares(true);
    setZoneShareSavedNotice(null);
    const nextCycleShares: Record<string, Record<string, number>> = {
      ...(state.station.zoneCycleGeneratorKwh || {}),
    };

    Object.entries(zoneCycleShareDrafts).forEach(([draftKey, rawVal]) => {
      if (rawVal.trim() !== '') {
        const parsed = parseTariffInput(rawVal);
        if (parsed !== null && parsed >= 0) {
          const lastUnderscore = draftKey.lastIndexOf('_');
          if (lastUnderscore !== -1) {
            const zName = draftKey.slice(0, lastUnderscore);
            const cName = draftKey.slice(lastUnderscore + 1);
            if (!nextCycleShares[zName]) nextCycleShares[zName] = {};
            nextCycleShares[zName][cName] = parsed;
          }
        }
      }
    });

    const nextVersion = Math.max(1, (state.station.tariffVersion ?? 0) + 1);
    const nextStation = {
      ...state.station,
      zoneCycleGeneratorKwh: nextCycleShares,
      tariffVersion: nextVersion,
      tariffUpdatedBy: managerName,
      updatedAt: new Date().toISOString(),
    };
    const nextState: StationLocalState = {
      ...state,
      station: nextStation,
    };
    onUpdateState(nextState);
    await saveStationLocalState(nextState);
    try {
      await saveStationTariffInCloud(
        staffToken,
        nextStation,
        'manager',
        managerName,
        managerCode,
      );
      setZoneShareSavedNotice('تم حفظ حصص المولد للحارات والدورات بنجاح.');
    } catch {
      setZoneShareSavedNotice('تم حفظ حصص المولد محلياً.');
    } finally {
      setSavingZoneShares(false);
      setTimeout(() => setZoneShareSavedNotice(null), 2500);
    }
  };

  const handleChangeCollectorPermissionMode = async (
    collector: CollectorProfile,
    mode: CollectorPermissionMode,
  ) => {
    setCollectorError(null);
    const preset = applyCollectorPermissionMode(mode);
    const updated: CollectorProfile = {
      ...collector,
      active: preset.active,
      permissionMode: preset.permissionMode,
      permissions: preset.permissions,
      updatedAt: new Date().toISOString(),
    };
    const nextState: StationLocalState = {
      ...state,
      collectors: state.collectors.map((c) =>
        c.id === collector.id ? updated : c,
      ),
    };
    onUpdateState(nextState);
    void saveStationLocalState(nextState);
    try {
      await updateCollectorInCloud({
        staffToken,
        stationId: state.station.stationId,
        collector: updated,
      });
    } catch (err) {
      setCollectorError(
        err instanceof Error ? err.message : 'تعذر تحديث صلاحية المحصّل.',
      );
    }
  };

  const aiEnabled = state.station.aiPhotoVerificationEnabled !== false;

  return (
    <div className="space-y-5">
      {/* Header & Actions */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-slate-900 flex flex-wrap items-center gap-3">
            <span>لوحة مدير المحطة · {state.station.stationName}</span>
            {pendingAlertsCount > 0 && (
              <button
                type="button"
                onClick={() => setActiveTab('alerts')}
                className={`inline-flex items-center gap-1.5 text-xs font-bold px-2.5 py-1 rounded-lg border cursor-pointer ${
                  pendingPhotoMismatchCount > 0
                    ? 'bg-rose-600 text-white border-rose-700 animate-pulse'
                    : 'text-rose-800 bg-rose-50 border-rose-200'
                }`}
              >
                <BellRing className="w-3.5 h-3.5" />
                {pendingAlertsCount} تنبيه بانتظار المراجعة
              </button>
            )}
          </h1>
          <p className="text-xs text-slate-600 mt-1">
            {state.station.licenseStatus === 'active'
              ? 'النسخة نشطة ومستقلة'
              : 'النسخة موقوفة من الأدمن المطور'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <span
            aria-label={isOnline && metrics.pendingSyncCount === 0 ? 'synced' : 'offline'}
            className={`w-2.5 h-2.5 rounded-full shrink-0 ${
              isOnline && metrics.pendingSyncCount === 0
                ? 'bg-emerald-500'
                : 'bg-slate-400'
            }`}
          />

          <button
            type="button"
            onClick={() => exportStationReportExcel(state)}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs sm:text-sm font-medium bg-white border border-slate-300 text-slate-800 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-4 h-4 text-teal-700" />
            تصدير Excel
          </button>
        </div>
      </div>

      {/* Instant Critical Red Alert Banner for AI Photo-Reading Mismatch */}
      {pendingPhotoMismatchCount > 0 && activeTab !== 'alerts' && (
        <div className="bg-rose-50 border-2 border-rose-500 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 text-rose-900">
            <ShieldAlert className="w-5 h-5 text-rose-600 shrink-0" />
            <div className="text-xs sm:text-sm font-bold">
              تنبيه أحمر فوري: تم رصد{' '}
              <span className="font-mono-nums underline">
                {pendingPhotoMismatchCount}
              </span>{' '}
              قراءة غير مطابقة لصورة العداد!
            </div>
          </div>
          <button
            type="button"
            onClick={() => setActiveTab('alerts')}
            className="px-3.5 py-2 text-xs font-bold bg-rose-700 hover:bg-rose-800 text-white rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
          >
            مراجعة التنبيه الأحمر فوراً
          </button>
        </div>
      )}

      {/* Single Luxury Glassmorphic KPI Card (Side-by-Side on All Phone & Desktop Widths) */}
      <section
        aria-label="ملخص مؤشرات الأداء"
        className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#062738]/95 via-[#083545]/95 to-[#0F766E]/90 backdrop-blur-xl border border-white/20 shadow-[0_16px_40px_-12px_rgba(6,39,56,0.45)] p-3 sm:p-4 text-white"
      >
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_top_right,rgba(255,255,255,0.14),transparent_55%)]" />
        <div className="relative grid grid-cols-2 lg:grid-cols-4 gap-2 sm:gap-3">
          <div className="rounded-2xl bg-white/10 backdrop-blur-md border border-white/15 px-3 py-2.5 sm:px-4 sm:py-3 flex flex-col justify-between gap-1 min-w-0">
            <span className="text-[11px] sm:text-xs font-medium text-emerald-100/85 truncate">
              إجمالي المشتركين
            </span>
            <div className="flex items-baseline justify-between gap-1">
              <span className="text-lg sm:text-2xl font-extrabold text-white font-mono-nums truncate">
                {metrics.activeSubscribers}
              </span>
              <span className="text-[10px] sm:text-xs text-emerald-100/75 shrink-0">
                مشترك
              </span>
            </div>
          </div>

          <div className="rounded-2xl bg-white/10 backdrop-blur-md border border-white/15 px-3 py-2.5 sm:px-4 sm:py-3 flex flex-col justify-between gap-1 min-w-0">
            <span className="text-[11px] sm:text-xs font-medium text-emerald-100/85 truncate">
              المباع مقابل المولد
            </span>
            <div className="min-w-0">
              <div className="text-lg sm:text-2xl font-extrabold text-white font-mono-nums truncate">
                {formatKwh(metrics.totalKwhSold)}
              </div>
              <div
                className={`text-[10px] sm:text-xs mt-0.5 font-semibold truncate ${
                  metrics.lossPercent === null
                    ? 'text-amber-200'
                    : metrics.lossPercent > 20
                      ? 'text-rose-200'
                      : metrics.lossPercent >= 10
                        ? 'text-amber-200'
                        : 'text-emerald-200'
                }`}
              >
                {metrics.lossPercent === null
                  ? 'بانتظار قراءات المحصل'
                  : `المولد: ${formatKwh(metrics.mainGen)} · ${metrics.lossPercent.toFixed(1)}%${
                      criticalLossZonesCount > 0
                        ? ` (${criticalLossZonesCount} حارة فوق 20%)`
                        : ''
                    }`}
              </div>
            </div>
          </div>

          <div className="rounded-2xl bg-white/10 backdrop-blur-md border border-white/15 px-3 py-2.5 sm:px-4 sm:py-3 flex flex-col justify-between gap-1 min-w-0">
            <span className="text-[11px] sm:text-xs font-medium text-emerald-100/85 truncate">
              إجمالي النقد المحصّل
            </span>
            <div className="text-lg sm:text-2xl font-extrabold text-emerald-300 font-mono-nums truncate">
              {formatCompactYer(metrics.totalCollectedCash)}
            </div>
          </div>

          <div className="rounded-2xl bg-white/10 backdrop-blur-md border border-white/15 px-3 py-2.5 sm:px-4 sm:py-3 flex flex-col justify-between gap-1 min-w-0">
            <span className="text-[11px] sm:text-xs font-medium text-emerald-100/85 truncate">
              المتأخرات غير المسددة
            </span>
            <div className="text-lg sm:text-2xl font-extrabold text-rose-200 font-mono-nums truncate">
              {formatCompactYer(metrics.totalUnpaidDebts)}
            </div>
            <div className="text-[10px] text-rose-100/85 font-mono-nums truncate">
              دورة حالية: {formatCompactYer(managerArrearsSplit.totalCurrentCycleArrearsYer)} · قديمة:{' '}
              {formatCompactYer(managerArrearsSplit.totalOldArrearsYer)}
            </div>
          </div>
        </div>
      </section>

      {/* 7 Collection Cards + Unified Instant Collector & Accountant Reconciliation */}
      <section className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-slate-200 pb-3">
          <div>
            <h2 className="text-base sm:text-lg font-extrabold text-slate-900">
              متابعة تحصيل المحصّلين الـ 5 والمحاسب ({collectionAllDates ? 'تراكمي' : collectionDateFilter})
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              مزامنة فورية لكل سند قبض يسجله أي محصّل أو المحاسب دون تكرار، مع فصل نفس الدورة عن المتأخرات القديمة
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="date"
              value={collectionDateFilter}
              disabled={collectionAllDates}
              onChange={(e) => {
                setCollectionAllDates(false);
                setCollectionDateFilter(e.target.value);
              }}
              className="px-2.5 py-1.5 text-xs font-bold font-mono-nums border border-slate-300 rounded-lg bg-white disabled:opacity-50"
            />
            <button
              type="button"
              onClick={() => setCollectionAllDates((v) => !v)}
              className={`px-3 py-1.5 text-xs font-bold rounded-lg border cursor-pointer ${
                collectionAllDates
                  ? 'bg-teal-700 text-white border-teal-700'
                  : 'bg-slate-50 text-slate-800 border-slate-300 hover:bg-slate-100'
              }`}
            >
              {collectionAllDates ? 'عرض اليوم فقط' : 'عرض كل الأيام'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-2.5">
          {managerDailySummary.collectorSlots.map((slot) => {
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
                    ? 'bg-teal-50/90 border-teal-300'
                    : 'bg-slate-50 border-slate-200'
                }`}
              >
                <div className="text-[11px] font-bold text-slate-700 truncate" title={title}>
                  {title}
                </div>
                <div className="text-base sm:text-lg font-extrabold font-mono-nums text-slate-900">
                  {formatCompactYer(slot.totalYer)}
                </div>
                <div className="text-[10px] text-slate-500 font-mono-nums truncate">
                  سندات: {slot.receiptsCount} · دورة: {formatCompactYer(slot.currentCycleYer)}
                </div>
              </div>
            );
          })}

          <div className="rounded-xl bg-sky-50/70 border border-sky-200 p-3 space-y-1">
            <div className="text-[11px] font-bold text-sky-900 truncate">
              6. نقد المحاسب (المكتب)
            </div>
            <div className="text-base sm:text-lg font-extrabold font-mono-nums text-sky-950">
              {formatCompactYer(managerDailySummary.accountantCashTodayYer)}
            </div>
            <div className="text-[10px] text-sky-800 font-mono-nums truncate">
              محافظ وحوالات: {formatCompactYer(managerDailySummary.walletsTodayYer)}
            </div>
          </div>

          <div className="rounded-xl bg-emerald-600 text-white border border-emerald-700 p-3 space-y-1 col-span-2 md:col-span-1">
            <div className="text-[11px] font-extrabold text-emerald-100 truncate">
              7. الإجمالي الكلي
            </div>
            <div className="text-base sm:text-xl font-extrabold font-mono-nums">
              {formatCompactYer(managerDailySummary.sevenCardTotalYer)}
            </div>
            <div className="text-[10px] text-emerald-100 font-mono-nums truncate">
              5 محصلين + نقد المحاسب
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 text-xs">
          <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 flex items-center justify-between gap-2">
            <span className="text-slate-600">تحصيل نفس الدورة</span>
            <span className="font-mono-nums font-extrabold text-teal-800">
              {formatCompactYer(managerDailySummary.currentCycleCollectedYer)}
            </span>
          </div>
          <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 flex items-center justify-between gap-2">
            <span className="text-slate-600">تحصيل المتأخرات القديمة</span>
            <span className="font-mono-nums font-extrabold text-amber-800">
              {formatCompactYer(managerDailySummary.oldArrearsCollectedYer)}
            </span>
          </div>
          <div className="rounded-lg bg-rose-50/70 border border-rose-200 px-3 py-2 flex items-center justify-between gap-2">
            <span className="text-rose-800">متأخرات الدورة الحالية</span>
            <span className="font-mono-nums font-extrabold text-rose-900">
              {formatCompactYer(managerArrearsSplit.totalCurrentCycleArrearsYer)}
            </span>
          </div>
          <div className="rounded-lg bg-rose-50/70 border border-rose-200 px-3 py-2 flex items-center justify-between gap-2">
            <span className="text-rose-800">المتأخرات القديمة المتبقية</span>
            <span className="font-mono-nums font-extrabold text-rose-900">
              {formatCompactYer(managerArrearsSplit.totalOldArrearsYer)}
            </span>
          </div>
        </div>

        {managerDailySummary.dedupedReceipts.length > 0 && (
          <details className="border border-slate-200 rounded-xl bg-slate-50/50">
            <summary className="px-4 py-2.5 text-xs font-extrabold text-slate-800 cursor-pointer flex items-center justify-between">
              <span>
                آخر سندات القبض المزامنة ({managerDailySummary.dedupedReceipts.length}) — اضغط للعرض
              </span>
              <span className="text-teal-700 font-mono-nums">
                بدون تكرار
              </span>
            </summary>
            <div className="overflow-x-auto border-t border-slate-200 bg-white rounded-b-xl">
              <table className="w-full text-xs text-right">
                <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="py-2 px-3 font-bold">التاريخ</th>
                    <th className="py-2 px-3 font-bold">المشترك</th>
                    <th className="py-2 px-3 font-bold">المبلغ</th>
                    <th className="py-2 px-3 font-bold">نفس الدورة</th>
                    <th className="py-2 px-3 font-bold">متأخرات قديمة</th>
                    <th className="py-2 px-3 font-bold">الوسيلة</th>
                    <th className="py-2 px-3 font-bold">المسجّل</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {managerDailySummary.dedupedReceipts.slice(0, 50).map((rc) => (
                    <tr key={rc.id}>
                      <td className="py-2 px-3 font-mono-nums text-slate-600 whitespace-nowrap">
                        {new Date(rc.paidAt).toLocaleString('ar-YE')}
                      </td>
                      <td className="py-2 px-3 font-bold text-slate-900">
                        #{rc.subscriberNumber} · {rc.subscriberName || '—'}
                      </td>
                      <td className="py-2 px-3 font-mono-nums font-extrabold text-emerald-700">
                        {formatYer(rc.amountPaidYer)}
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
                </tbody>
              </table>
            </div>
          </details>
        )}
      </section>

      {/* Centered Workspace Tabs Grid (No Horizontal Scroll) */}
      <nav
        aria-label="تبويبات لوحة مدير المحطة"
        className="grid grid-cols-2 md:grid-cols-6 gap-3 sm:gap-4 max-w-4xl mx-auto justify-center"
      >
        <button
          type="button"
          onClick={() => setActiveTab('overview_loss')}
          className={`col-span-1 md:col-span-2 w-full min-h-[64px] flex flex-col items-center justify-center gap-1.5 text-center px-3 py-2.5 text-xs sm:text-sm font-bold rounded-2xl border transition-colors cursor-pointer ${
            activeTab === 'overview_loss'
              ? 'bg-[#0F766E] border-[#0F766E] text-white shadow-sm'
              : 'bg-white border-gray-200 text-black hover:bg-slate-50'
          }`}
        >
          <BarChart3
            className={`w-5 h-5 shrink-0 ${
              activeTab === 'overview_loss' ? 'text-white' : 'text-[#0F766E]'
            }`}
          />
          <span className="inline-flex items-center justify-center gap-1.5 flex-wrap leading-snug">
            <span>الفاقد والتعرفة</span>
            {criticalLossZonesCount > 0 && (
              <span
                className={`px-1.5 py-0.5 text-[11px] font-mono-nums rounded ${
                  activeTab === 'overview_loss'
                    ? 'bg-rose-500 text-white'
                    : 'bg-rose-100 text-rose-800'
                }`}
              >
                {criticalLossZonesCount}
              </span>
            )}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('alerts')}
          className={`col-span-1 md:col-span-2 w-full min-h-[64px] flex flex-col items-center justify-center gap-1.5 text-center px-3 py-2.5 text-xs sm:text-sm font-bold rounded-2xl border transition-colors cursor-pointer ${
            activeTab === 'alerts'
              ? 'bg-[#0F766E] border-[#0F766E] text-white shadow-sm'
              : 'bg-white border-gray-200 text-black hover:bg-slate-50'
          }`}
        >
          <ShieldAlert
            className={`w-5 h-5 shrink-0 ${
              activeTab === 'alerts' ? 'text-white' : 'text-[#0F766E]'
            }`}
          />
          <span className="inline-flex items-center justify-center gap-1.5 flex-wrap leading-snug">
            <span>التنبيهات الفورية</span>
            {pendingAlertsCount > 0 && (
              <span
                className={`px-1.5 py-0.5 text-[11px] font-mono-nums rounded ${
                  pendingPhotoMismatchCount > 0
                    ? 'bg-rose-600 text-white'
                    : activeTab === 'alerts'
                      ? 'bg-white/20 text-white'
                      : 'bg-amber-100 text-amber-900'
                }`}
              >
                {pendingAlertsCount}
              </span>
            )}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('collectors_map')}
          className={`col-span-1 md:col-span-2 w-full min-h-[64px] flex flex-col items-center justify-center gap-1.5 text-center px-3 py-2.5 text-xs sm:text-sm font-bold rounded-2xl border transition-colors cursor-pointer ${
            activeTab === 'collectors_map'
              ? 'bg-[#0F766E] border-[#0F766E] text-white shadow-sm'
              : 'bg-white border-gray-200 text-black hover:bg-slate-50'
          }`}
        >
          <Users
            className={`w-5 h-5 shrink-0 ${
              activeTab === 'collectors_map' ? 'text-white' : 'text-[#0F766E]'
            }`}
          />
          <span className="leading-snug">
            إدارة المحصّلين ({state.collectors.length})
          </span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('finance')}
          className={`col-span-1 md:col-span-2 md:col-start-2 w-full min-h-[64px] flex flex-col items-center justify-center gap-1.5 text-center px-3 py-2.5 text-xs sm:text-sm font-bold rounded-2xl border transition-colors cursor-pointer ${
            activeTab === 'finance'
              ? 'bg-[#0F766E] border-[#0F766E] text-white shadow-sm'
              : 'bg-white border-gray-200 text-black hover:bg-slate-50'
          }`}
        >
          <Flame
            className={`w-5 h-5 shrink-0 ${
              activeTab === 'finance' ? 'text-white' : 'text-[#0F766E]'
            }`}
          />
          <span className="leading-snug">الديزل والأرباح</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('subscribers')}
          className={`col-span-2 md:col-span-2 md:col-start-4 w-full min-h-[64px] flex flex-col items-center justify-center gap-1.5 text-center px-3 py-2.5 text-xs sm:text-sm font-bold rounded-2xl border transition-colors cursor-pointer ${
            activeTab === 'subscribers'
              ? 'bg-[#0F766E] border-[#0F766E] text-white shadow-sm'
              : 'bg-white border-gray-200 text-black hover:bg-slate-50'
          }`}
        >
          <Users
            className={`w-5 h-5 shrink-0 ${
              activeTab === 'subscribers' ? 'text-white' : 'text-[#0F766E]'
            }`}
          />
          <span className="leading-snug">
            سجل المشتركين ({reconciledSubscribers.length})
          </span>
        </button>
      </nav>

      {/* TAB 1: Side-by-Side Power Loss Table + Tariff & Admin-Encrypted AI Verification Card */}
      {activeTab === 'overview_loss' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
          {/* Zone-by-Zone Power Loss Breakdown Table */}
          <section className="xl:col-span-8 bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-slate-200 pb-4">
              <div>
                <h2 className="text-base sm:text-lg font-bold text-slate-900 flex items-center gap-2">
                  <BarChart3 className="w-5 h-5 text-teal-700" />
                  الفاقد حسب الحارة / الشارع
                </h2>
                <p className="text-xs text-slate-600 mt-1">
                  تفصيل المباع مقابل حصة المولد لكل حارة (ترتفع الحارات الأعلى من 20% للأعلى تلقائياً)
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 w-full md:w-auto">
                <select
                  value={lossZoneFilter}
                  onChange={(e) => setLossZoneFilter(e.target.value)}
                  className="w-full sm:w-auto min-h-[44px] px-3 py-1.5 text-base sm:text-sm font-bold border border-slate-300 rounded-lg bg-white"
                >
                  <option value="all">كل الحارات ({zones.length})</option>
                  {zones.map((z) => (
                    <option key={z} value={z}>
                      {z}
                    </option>
                  ))}
                </select>

                <select
                  value={lossCycleFilter}
                  onChange={(e) => setLossCycleFilter(e.target.value)}
                  className="w-full sm:w-auto min-h-[44px] px-3 py-1.5 text-base sm:text-sm font-bold border border-slate-300 rounded-lg bg-white"
                >
                  <option value="all">كل الدورات (1-30 / 1-15 / 16-30)</option>
                  <option value="1-30">دورة 1-30 (شهري)</option>
                  <option value="1-15">دورة 1-15 (نصف شهري)</option>
                  <option value="16-30">دورة 16-30 (نصف شهري)</option>
                </select>

                <button
                  type="button"
                  disabled={savingZoneShares}
                  onClick={() => void handleSaveZoneCycleShares()}
                  className="min-h-[42px] px-4 py-2 text-xs font-bold bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {savingZoneShares ? 'جاري الحفظ...' : 'حفظ حصص الحارات والدورات'}
                </button>
              </div>
            </div>

            {zoneShareSavedNotice && (
              <div className="text-xs font-bold text-teal-800 bg-teal-50 border border-teal-200 rounded-lg px-3 py-2">
                {zoneShareSavedNotice}
              </div>
            )}

            <div className="overflow-x-auto border border-slate-200 rounded-xl">
              <table className="w-full text-sm text-right">
                <thead className="bg-slate-50 text-slate-700 text-xs border-b border-slate-200">
                  <tr>
                    <th className="py-3 px-3 font-bold">الحارة</th>
                    <th className="py-3 px-3 font-bold">نوع المشترك</th>
                    <th className="py-3 px-3 font-bold">الدورة</th>
                    <th className="py-3 px-3 font-bold">المشتركين</th>
                    <th className="py-3 px-3 font-bold">المباع (ك.و)</th>
                    <th className="py-3 px-3 font-bold">حصة المولد</th>
                    <th className="py-3 px-3 font-bold">الفاقد (ك.و)</th>
                    <th className="py-3 px-3 font-bold">النسبة %</th>
                    <th className="py-3 px-3 font-bold">الحالة</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredZoneLossRows.map((row) => {
                    const rowHighlight =
                      row.severity === 'critical'
                        ? 'bg-rose-50/70'
                        : row.severity === 'warn'
                          ? 'bg-amber-50/50'
                          : 'hover:bg-slate-50/70';
                    const badgeClass =
                      row.severity === 'waiting'
                        ? 'bg-slate-100 text-slate-700 border-slate-300'
                        : row.severity === 'critical'
                          ? 'bg-rose-100 text-rose-900 border-rose-300'
                          : row.severity === 'warn'
                            ? 'bg-amber-100 text-amber-900 border-amber-300'
                            : 'bg-emerald-100 text-emerald-900 border-emerald-300';
                    const statusLabel =
                      row.lossPercent === null
                        ? 'بانتظار حصة المولد'
                        : row.severity === 'critical'
                          ? 'فاقد مرتفع (سرقة محتملة > 20%)'
                          : row.severity === 'warn'
                            ? 'فاقد طبيعي (10% - 15%)'
                            : 'سليم';

                    const draftKey = `${row.zoneName}_${row.billingCycle}`;

                    return (
                      <tr key={row.rowKey} className={rowHighlight}>
                        <td className="py-3 px-3 font-bold text-slate-900">
                          {row.zoneName}
                        </td>
                        <td className="py-3 px-3 font-semibold text-slate-800">
                          {row.subscriberTypeLabel}
                        </td>
                        <td className="py-3 px-3 font-mono-nums font-bold text-teal-800">
                          {row.billingCycle}
                        </td>
                        <td className="py-3 px-3 font-mono-nums font-semibold text-slate-800">
                          {row.subscribersCount}
                        </td>
                        <td className="py-3 px-3 font-mono-nums font-bold text-slate-900">
                          {formatKwh(row.soldKwh)}
                        </td>
                        <td className="py-3 px-3">
                          <div className="flex items-center gap-1.5">
                            <input
                              type="number"
                              min={0}
                              step="any"
                              value={zoneCycleShareDrafts[draftKey] ?? ''}
                              onChange={(e) =>
                                setZoneCycleShareDrafts((prev) => ({
                                  ...prev,
                                  [draftKey]: e.target.value,
                                }))
                              }
                              placeholder="0"
                              className="w-24 min-h-[36px] px-2 py-1 text-xs sm:text-sm font-bold font-mono-nums border border-slate-300 rounded-lg bg-white"
                            />
                            <span className="text-[11px] text-slate-500 whitespace-nowrap">
                              ك.و
                            </span>
                          </div>
                        </td>
                        <td className="py-3 px-3 font-mono-nums font-bold text-slate-900">
                          {row.lossPercent !== null ? formatKwh(row.lossKwh) : '—'}
                        </td>
                        <td
                          className={`py-3 px-3 font-mono-nums font-extrabold ${
                            row.severity === 'waiting'
                              ? 'text-slate-500'
                              : row.severity === 'critical'
                                ? 'text-rose-800'
                                : row.severity === 'warn'
                                  ? 'text-amber-800'
                                  : 'text-emerald-800'
                          }`}
                        >
                          {row.lossPercent !== null ? `${row.lossPercent.toFixed(1)}%` : '—'}
                        </td>
                        <td className="py-3 px-3">
                          <span
                            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-xs font-extrabold whitespace-nowrap ${badgeClass}`}
                          >
                            {statusLabel}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                  {filteredZoneLossRows.length === 0 && (
                    <tr>
                      <td
                        colSpan={9}
                        className="py-8 text-center text-xs text-slate-500"
                      >
                        لا توجد بيانات حارات أو دورات مطابقة لعرض الفاقد بعد.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* Adjacent Right Panel: Tariff Settings + Manager-Controlled AI Photo Verification */}
          <div className="xl:col-span-4 space-y-5">
            {/* Secret Manager-Only Gemini Vision-AI Photo Matching Card */}
            <section
              className={`rounded-xl border p-5 space-y-3 ${
                aiEnabled
                  ? 'bg-emerald-50/70 border-emerald-300'
                  : 'bg-slate-50 border-slate-200'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-1">
                  <div className="text-xs font-extrabold text-slate-900 flex items-center gap-1.5">
                    <Sparkles className="w-4 h-4 text-teal-700 shrink-0" />
                    <span>مطابقة صورة العداد مع رقم القراءة</span>
                  </div>
                  <div className="text-[11px] text-slate-600">
                    التحقق الآلي السري لمدير المحطة فقط
                  </div>
                </div>
                <span
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-extrabold border whitespace-nowrap shrink-0 ${
                    aiEnabled
                      ? 'bg-emerald-100 text-emerald-900 border-emerald-300'
                      : 'bg-white text-slate-600 border-slate-300'
                  }`}
                >
                  {aiEnabled ? 'مفعّل تلقائياً' : 'معطّل مؤقتاً'}
                </span>
              </div>

              <p className="text-xs text-slate-700 leading-relaxed">
                {aiEnabled
                  ? 'تُقرأ صور العدادات تلقائياً في الخلفية وتُطابق بصمت مع القراءة المدخلة، وتظهر الاختلافات هنا للمدير فقط دون تنبيه المحصّل أو إيقاف عمله.'
                  : 'المطابقة الآلية لصور العدادات متوقفة حالياً. يمكنك إعادة تفعيلها في أي وقت.'}
              </p>

              {aiToggleNotice && (
                <div className="text-[11px] font-bold text-teal-800 bg-white/90 border border-teal-200 rounded-lg px-2.5 py-1.5">
                  {aiToggleNotice}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={togglingAiMatch}
                  onClick={() => void handleToggleAiVerification()}
                  className={`px-3 py-2 rounded-lg text-xs font-bold border transition-colors cursor-pointer disabled:opacity-60 ${
                    aiEnabled
                      ? 'bg-white hover:bg-slate-100 text-slate-800 border-slate-300'
                      : 'bg-teal-700 hover:bg-teal-800 text-white border-teal-700'
                  }`}
                >
                  {togglingAiMatch
                    ? 'جاري الحفظ...'
                    : aiEnabled
                      ? 'إيقاف مؤقت'
                      : 'تفعيل المطابقة'}
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('alerts')}
                  className="px-3 py-2 rounded-lg text-xs font-bold bg-emerald-700 hover:bg-emerald-800 text-white cursor-pointer"
                >
                  عرض تقرير المطابقة ({meterMatches.length})
                </button>
              </div>
            </section>

            {/* Tariff & Generator Form */}
            <section className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6">
              <h2 className="text-base sm:text-lg font-bold text-slate-900 flex items-center gap-2 mb-4">
                <Zap className="w-5 h-5 text-teal-700" />
                إعدادات التعرفة والمولد الرئيسي
              </h2>
              <form onSubmit={(e) => void handleSaveTariff(e)} className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    اسم المحطة التجارية
                  </label>
                  <input
                    type="text"
                    value={stationName}
                    onChange={(e) => setStationName(e.target.value)}
                    className="w-full min-h-[44px] px-3 py-2 text-base font-bold border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      سعر الكيلووات (ر.ي)
                    </label>
                    <input
                      type="text"
                      inputMode="decimal"
                      dir="ltr"
                      value={kwhPrice}
                      onChange={(e) => setKwhPrice(e.target.value)}
                      className="w-full min-h-[44px] px-3 py-2 text-base font-bold font-mono-nums border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      الحد الأدنى (ر.ي)
                    </label>
                    <input
                      type="text"
                      inputMode="decimal"
                      dir="ltr"
                      value={minFee}
                      onChange={(e) => setMinFee(e.target.value)}
                      className="w-full min-h-[44px] px-3 py-2 text-base font-bold font-mono-nums border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    إجمالي توليد المولد الرئيسي لهذا الشهر (ك.و.س)
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    dir="ltr"
                    value={mainGenKwh}
                    onChange={(e) => setMainGenKwh(e.target.value)}
                    className="w-full min-h-[44px] px-3 py-2 text-base font-bold font-mono-nums border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                  />
                </div>
                {tariffError && (
                  <p className="text-xs font-bold text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                    {tariffError}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="submit"
                    disabled={savingTariff}
                    className="flex-1 min-w-[140px] py-2.5 px-4 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-400 text-white text-sm font-medium rounded-lg transition-colors cursor-pointer"
                  >
                    {savingTariff ? 'جاري الحفظ...' : 'حفظ التعرفة'}
                  </button>
                  {tariffSaved && (
                    <span className="inline-flex items-center gap-1 text-xs font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5 shrink-0">
                      <Check className="w-3.5 h-3.5" />
                      {tariffSaved}
                    </span>
                  )}
                </div>
              </form>
            </section>
          </div>
        </div>
      )}

      {/* TAB 2: Instant Red AI Photo-Verification Alerts, Secret Gemini Report & Field Alerts Queue */}
      {activeTab === 'alerts' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
          <section className="xl:col-span-9 bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-6">
            {/* Secret Manager-Only Daily Reading Match Report */}
            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 sm:p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 pb-3">
                <div>
                  <h2 className="text-base sm:text-lg font-extrabold text-slate-900 flex items-center gap-2">
                    <Sparkles className="w-5 h-5 text-teal-700" />
                    مطابقة القراءات ({meterMatches.length})
                  </h2>
                  <p className="text-xs text-slate-600 mt-0.5">
                    تقرير سري خاص بمدير المحطة لمطابقة صور العدادات مع الأرقام المدخلة من المحصّل في الخلفية (للمشتركين الرسميين فقط).
                  </p>
                </div>

                <div className="flex items-center gap-1 p-1 bg-white border border-slate-200 rounded-lg self-start sm:self-auto">
                  <button
                    type="button"
                    onClick={() => setMatchFilter('all')}
                    className={`px-3 py-1.5 text-xs font-bold rounded-md cursor-pointer ${
                      matchFilter === 'all'
                        ? 'bg-teal-700 text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    الكل ({meterMatches.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setMatchFilter('mismatches')}
                    className={`px-3 py-1.5 text-xs font-bold rounded-md cursor-pointer ${
                      matchFilter === 'mismatches'
                        ? 'bg-rose-700 text-white'
                        : 'text-rose-700 hover:bg-rose-50'
                    }`}
                  >
                    الاختلافات ({meterMatches.filter((m) => !m.matched).length})
                  </button>
                </div>
              </div>

              {filteredMeterMatches.length === 0 ? (
                <div className="py-6 text-center text-xs text-slate-500 bg-white border border-slate-200 rounded-xl">
                  {meterMatches.length === 0
                    ? 'لا توجد نتائج مطابقة مسجلة في التقرير بعد.'
                    : 'لا توجد حالات اختلاف بين الصور والقراءات المدخلة.'}
                </div>
              ) : (
                <div className="space-y-2.5 max-h-96 overflow-y-auto">
                  {filteredMeterMatches.map((m) => (
                    <div
                      key={m.id}
                      className={`rounded-xl border p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                        m.matched
                          ? 'bg-white border-emerald-200'
                          : m.reviewed
                            ? 'bg-white border-amber-300'
                            : 'bg-rose-50 border-2 border-rose-500'
                      }`}
                    >
                      <div className="space-y-1 min-w-0">
                        {!m.matched ? (
                          <div className="text-xs sm:text-sm font-extrabold text-rose-900">
                            المشترك رقم {m.subscriberNumber}، الرقم المدخل يختلف عن الصورة، راجعها
                          </div>
                        ) : (
                          <div className="text-xs font-extrabold text-emerald-800">
                            مطابق · المشترك رقم {m.subscriberNumber} ({m.subscriberName})
                          </div>
                        )}
                        <div className="text-xs text-slate-700 flex flex-wrap items-center gap-2">
                          <span className="font-semibold">{m.subscriberName}</span>
                          {m.meterNumber && (
                            <span className="font-mono-nums text-slate-500">
                              (عداد {m.meterNumber})
                            </span>
                          )}
                          <span>· المحصّل: {m.collectorName}</span>
                          {m.delayedFromQueue && (
                            <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-900 text-[10px] font-bold">
                              من طابور اليوم السابق
                            </span>
                          )}
                        </div>
                        <div className="text-xs font-mono-nums text-slate-800 flex flex-wrap gap-3">
                          <span>
                            المدخل: <strong>{m.claimedReading}</strong>
                          </span>
                          <span>
                            قراءة الصورة:{' '}
                            <strong className={m.matched ? 'text-emerald-800' : 'text-rose-800'}>
                              {m.detectedReading !== null
                                ? m.detectedReading
                                : 'غير مقروءة بوضوح'}
                            </strong>
                          </span>
                          <span className="text-slate-500">
                            {new Date(m.matchedAt || m.capturedAt).toLocaleString('ar-YE')}
                          </span>
                        </div>
                      </div>

                      {!m.matched && !m.reviewed ? (
                        <button
                          type="button"
                          disabled={reviewingMatchId === m.id}
                          onClick={() => void handleMarkMatchReviewed(m)}
                          className="min-h-[38px] px-3.5 py-1.5 text-xs font-bold bg-rose-700 hover:bg-rose-800 disabled:bg-slate-300 text-white rounded-lg inline-flex items-center justify-center gap-1.5 shrink-0 cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" />
                          {reviewingMatchId === m.id ? 'جاري الحفظ...' : 'تمت المراجعة'}
                        </button>
                      ) : m.reviewed ? (
                        <span className="text-[11px] font-bold text-teal-800 bg-teal-50 border border-teal-200 px-2.5 py-1 rounded-lg shrink-0">
                          تمت المراجعة
                        </span>
                      ) : (
                        <span className="text-[11px] font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded-lg shrink-0">
                          سليم
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 pb-4">
              <div>
                <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
                  <ShieldAlert className="w-5 h-5 text-rose-700" />
                  التنبيهات الفورية ومطابقة الصور ({sortedAlerts.length})
                </h2>
                <p className="text-xs text-slate-600 mt-1">
                  مرتبة حسب الوقت — يتم إطلاق تنبيه أحمر فوري عند عدم مطابقة صورة العداد مع رقم القراءة أو عند تسجيل قراءة أقل من السابقة
                </p>
              </div>

              <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start sm:self-auto">
                <button
                  type="button"
                  onClick={() => setAlertFilter('pending')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    alertFilter === 'pending'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  بانتظار القرار ({pendingAlertsCount})
                </button>
                <button
                  type="button"
                  onClick={() => setAlertFilter('all')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    alertFilter === 'all'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  كل السجل ({(state.alerts ?? []).length})
                </button>
              </div>
            </div>

            {alertError && (
              <p className="text-xs text-rose-800 bg-rose-50 border border-rose-200 rounded-lg p-3">
                {alertError}
              </p>
            )}

            {sortedAlerts.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-500">
                {alertFilter === 'pending'
                  ? 'لا توجد تنبيهات معلقة بانتظار المراجعة حالياً.'
                  : 'لا توجد تنبيهات مسجلة حتى الآن.'}
              </div>
            ) : (
              <div className="space-y-4">
                {sortedAlerts.map((al) => {
                  const isHighConsumption = al.alertType === 'high_consumption';
                  const isManualNoPhoto = al.alertType === 'manual_no_photo';
                  const isYellow =
                    al.severity === 'warning' ||
                    isHighConsumption ||
                    isManualNoPhoto;
                  const isAiMismatch = al.alertType === 'photo_mismatch';
                  const isResolved = al.status !== 'pending';

                  return (
                    <div
                      key={al.id}
                      className={`rounded-xl border p-4 flex flex-col lg:flex-row gap-4 justify-between ${
                        isAiMismatch
                          ? 'bg-rose-50 border-2 border-rose-500'
                          : isYellow
                            ? 'bg-amber-50/90 border-amber-300'
                            : 'bg-rose-50/50 border-rose-200'
                      }`}
                    >
                      <div className="flex flex-col sm:flex-row gap-4 min-w-0">
                        {al.photoUrl ? (
                          <button
                            type="button"
                            onClick={() =>
                              setPreviewAlertPhoto({
                                title: `${al.subscriberName} — عداد ${al.meterNumber}`,
                                url: al.photoUrl,
                              })
                            }
                            className="w-full sm:w-32 h-24 rounded-lg overflow-hidden border border-slate-300 bg-slate-900 shrink-0 cursor-pointer relative group"
                          >
                            <img
                              src={al.photoUrl}
                              alt={`صورة العداد ${al.meterNumber}`}
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-cover"
                            />
                            <span className="absolute bottom-1 right-1 bg-slate-900/80 text-white text-[10px] px-1.5 py-0.5 rounded">
                              تكبير الصورة
                            </span>
                          </button>
                        ) : isManualNoPhoto ? (
                          <div className="w-full sm:w-36 h-24 rounded-lg border border-amber-300 bg-white p-2 flex flex-col items-center justify-center text-center gap-1 text-[11px] font-bold text-amber-900 shrink-0">
                            <AlertTriangle className="w-4 h-4 text-amber-600" />
                            <span>اعتماد يدوي بدون صورة</span>
                          </div>
                        ) : (
                          <div className="w-full sm:w-36 h-24 rounded-lg border border-slate-200 bg-white p-2 flex flex-col items-center justify-center text-center gap-1 text-[11px] text-slate-500 shrink-0">
                            <HardDrive className="w-4 h-4 text-teal-700" />
                            <span>صورة العداد محفوظة في هاتف المحصّل محلياً</span>
                          </div>
                        )}

                        <div className="space-y-1.5 min-w-0">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            {isAiMismatch ? (
                              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-rose-700 text-white font-extrabold">
                                <Sparkles className="w-3.5 h-3.5" />
                                تنبيه أحمر فوري: عدم مطابقة صورة العداد مع رقم القراءة
                              </span>
                            ) : isManualNoPhoto ? (
                              <span className="inline-flex items-center gap-1 font-bold text-amber-950">
                                <AlertTriangle className="w-4 h-4 text-amber-600" />
                                اعتماد يدوي بدون صورة
                              </span>
                            ) : isHighConsumption ? (
                              <span className="inline-flex items-center gap-1 font-bold text-amber-900">
                                <AlertTriangle className="w-4 h-4 text-amber-600" />
                                تنبيه أصفر: استهلاك يتجاوز 3 أضعاف المتوسط
                              </span>
                            ) : al.alertType === 'lower_reading' ? (
                              <span className="inline-flex items-center gap-1 font-bold text-rose-900">
                                <ShieldAlert className="w-4 h-4 text-rose-700" />
                                قراءة أقل من السابقة —{' '}
                                {al.lowerReadingReason
                                  ? LOWER_REASON_AR[al.lowerReadingReason]
                                  : 'بحاجة مراجعة'}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 font-bold text-slate-800">
                                <ShieldAlert className="w-4 h-4 text-slate-600" />
                                سجل مراجعة قراءة سابقة
                              </span>
                            )}
                            <span className="text-slate-400">·</span>
                            <span className="text-slate-600 font-mono-nums">
                              {new Date(al.createdAt).toLocaleString('ar-YE')}
                            </span>
                          </div>

                          <div className="text-sm font-bold text-slate-900">
                            المشترك: {al.subscriberName} (عداد{' '}
                            <span className="font-mono-nums">{al.meterNumber}</span>
                            ) · المحصّل: {al.collectorName}
                          </div>

                          {isAiMismatch ? (
                            <div className="space-y-1">
                              <div className="text-xs text-rose-950 font-mono-nums flex flex-wrap gap-3">
                                <span>
                                  قراءة الصورة:{' '}
                                  <strong className="text-rose-800">
                                    {al.aiDetectedReading !== undefined &&
                                    al.aiDetectedReading !== null
                                      ? al.aiDetectedReading
                                      : 'غير مقروءة بوضوح'}
                                  </strong>
                                </span>
                                <span>·</span>
                                <span>
                                  القراءة المدخلة من المحصّل:{' '}
                                  <strong className="text-slate-900">
                                    {al.editedReading}
                                  </strong>
                                </span>
                                {typeof al.aiConfidence === 'number' && (
                                  <>
                                    <span>·</span>
                                    <span>
                                      الثقة:{' '}
                                      <strong>
                                        {Math.round(al.aiConfidence * 100)}%
                                      </strong>
                                    </span>
                                  </>
                                )}
                              </div>
                              {al.aiVerificationReason && (
                                <p className="text-xs text-rose-900 font-medium">
                                  تفاصيل المطابقة: {al.aiVerificationReason}
                                </p>
                              )}
                            </div>
                          ) : isManualNoPhoto ? (
                            <div className="space-y-1">
                              <div className="text-xs text-amber-950 font-medium">
                                السبب: <strong>{al.noPhotoReason || 'غير محدد'}</strong>
                              </div>
                              <div className="text-xs text-amber-950 font-mono-nums flex flex-wrap gap-3">
                                <span>
                                  القراءة: {al.previousReading} ←{' '}
                                  <strong>{al.editedReading}</strong>
                                </span>
                                {typeof al.consumptionKwh === 'number' && (
                                  <>
                                    <span>·</span>
                                    <span>
                                      الاستهلاك:{' '}
                                      <strong>{al.consumptionKwh} ك.و.س</strong>
                                    </span>
                                  </>
                                )}
                              </div>
                            </div>
                          ) : isHighConsumption ? (
                            <div className="text-xs text-amber-950 font-mono-nums flex flex-wrap gap-3">
                              <span>
                                الاستهلاك الحالي:{' '}
                                <strong>{al.consumptionKwh ?? 0} ك.و.س</strong>
                              </span>
                              <span>·</span>
                              <span>
                                متوسط آخر 3 أشهر:{' '}
                                <strong>{al.avg3MonthsKwh ?? 0} ك.و.س</strong>
                              </span>
                              <span>·</span>
                              <span>
                                القراءة: {al.previousReading} ← {al.editedReading}
                              </span>
                            </div>
                          ) : (
                            <div className="text-xs text-slate-800 font-mono-nums flex flex-wrap gap-3">
                              {typeof al.ocrOriginalReading === 'number' && (
                                <span>
                                  الأصلي من OCR:{' '}
                                  <strong className="text-slate-900">
                                    {al.ocrOriginalReading}
                                  </strong>
                                </span>
                              )}
                              <span>
                                السابقة: <strong>{al.previousReading}</strong>
                              </span>
                              <span>
                                الجديد:{' '}
                                <strong className="text-rose-800">
                                  {al.editedReading}
                                </strong>
                              </span>
                              {typeof al.difference === 'number' && (
                                <span>
                                  الفرق:{' '}
                                  <strong dir="ltr">
                                    {al.difference >= 0
                                      ? `+${al.difference}`
                                      : al.difference}
                                  </strong>
                                </span>
                              )}
                              {al.newMeterNumber && (
                                <span>
                                  العداد الجديد: <strong>{al.newMeterNumber}</strong>{' '}
                                  (افتتاحية {al.openingReading ?? 0})
                                </span>
                              )}
                            </div>
                          )}

                          {isResolved && (
                            <div
                              className={`text-xs font-bold ${
                                al.status === 'approved'
                                  ? 'text-teal-800'
                                  : 'text-rose-800'
                              }`}
                            >
                              {al.status === 'approved'
                                ? `تم الاطلاع والمراجعة بواسطة ${al.resolvedBy || 'المدير'}`
                                : `تم التسجيل (${al.resolvedBy || 'المدير'})`}
                            </div>
                          )}
                        </div>
                      </div>

                      {!isResolved && (
                        <div className="flex sm:flex-row lg:flex-col items-stretch sm:items-center lg:items-end justify-end gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={resolvingId === al.id}
                            onClick={() => void handleAcknowledgeAlert(al)}
                            className="min-h-[40px] px-4 py-2 text-xs font-bold bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white rounded-lg inline-flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                          >
                            <Check className="w-4 h-4" />
                            تم الاطلاع
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Persistent Alerts History (Never cleared on refresh or zeroed values) */}
            <div className="pt-5 border-t border-slate-200 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm sm:text-base font-bold text-slate-900 flex items-center gap-2">
                  <Clock className="w-4 h-4 text-teal-700" />
                  سجل التنبيهات الدائم ({alertsHistory.length})
                </h3>
                <span className="text-[11px] text-slate-500">
                  محفوظ تلقائياً بوقته وحارته وقيمته حتى عند تحديث الصفحة
                </span>
              </div>

              {alertsHistory.length === 0 ? (
                <div className="py-6 text-center text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-xl">
                  لا توجد تنبيهات مسجلة في السجل الدائم بعد.
                </div>
              ) : (
                <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden bg-white">
                  {alertsHistory.map((item) => (
                    <div
                      key={item.id}
                      className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`px-2 py-0.5 rounded font-bold border ${
                              item.severity === 'critical'
                                ? 'bg-rose-50 text-rose-800 border-rose-200'
                                : 'bg-amber-50 text-amber-800 border-amber-200'
                            }`}
                          >
                            {item.statusLabel ||
                              (item.severity === 'critical' ? 'حرج' : 'تنبيه')}
                          </span>
                          <span className="font-bold text-slate-900">
                            الحارة: {item.zoneName}
                          </span>
                          <span className="text-slate-400">·</span>
                          <span className="font-mono-nums font-bold text-teal-800">
                            {item.valueSummary}
                          </span>
                        </div>
                        <div className="text-slate-600">{item.message}</div>
                      </div>
                      <div className="text-[11px] text-slate-500 font-mono-nums shrink-0">
                        {new Date(item.createdAt).toLocaleString('ar-YE')}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>

          {/* Adjacent Side Column: Manager-Controlled AI Verification Status */}
          <aside className="xl:col-span-3 space-y-4">
            <div
              className={`rounded-xl border p-5 space-y-3 ${
                aiEnabled
                  ? 'bg-emerald-50/70 border-emerald-300'
                  : 'bg-slate-50 border-slate-200'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-extrabold text-slate-900">
                <Sparkles className="w-4 h-4 text-teal-700 shrink-0" />
                <span>مطابقة صورة العداد مع رقم القراءة</span>
              </div>
              <div
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-bold ${
                  aiEnabled
                    ? 'bg-emerald-100 text-emerald-900 border-emerald-300'
                    : 'bg-white text-slate-700 border-slate-300'
                }`}
              >
                <Sparkles className="w-3.5 h-3.5" />
                {aiEnabled
                  ? 'مفعّل للمطابقة السرية التلقائية'
                  : 'معطّل مؤقتاً'}
              </div>
              <p className="text-xs text-slate-600 leading-relaxed">
                عند التفعيل، تُطابق صور العدادات مع القراءات المدخلة في الخلفية بصمت، وتظهر أي فروقات في هذا التقرير لمدير المحطة فقط.
              </p>
              <button
                type="button"
                disabled={togglingAiMatch}
                onClick={() => void handleToggleAiVerification()}
                className={`w-full px-3 py-2 rounded-lg text-xs font-bold border transition-colors cursor-pointer disabled:opacity-60 ${
                  aiEnabled
                    ? 'bg-white hover:bg-slate-100 text-slate-800 border-slate-300'
                    : 'bg-teal-700 hover:bg-teal-800 text-white border-teal-700'
                }`}
              >
                {togglingAiMatch
                  ? 'جاري الحفظ...'
                  : aiEnabled
                    ? 'إيقاف المطابقة مؤقتاً'
                    : 'تفعيل المطابقة الآن'}
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* TAB 3: Collectors & Staff Supervision */}
      {activeTab === 'collectors_map' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
          <section className="xl:col-span-12 bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
            <div>
              <h2 className="text-base sm:text-lg font-bold text-slate-900 flex items-center gap-2">
                <Users className="w-5 h-5 text-teal-700" />
                متابعة وتفعيل المحصّلين ({state.collectors.length})
              </h2>
              <p className="text-xs text-slate-500 mt-1">
                بدون مدة صلاحية — يعمل كل محصّل أو محاسب بشكل دائم حتى إيقافه من مدير المحطة.
              </p>
            </div>

            {collectorError && (
              <p className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg p-2.5">
                {collectorError}
              </p>
            )}

            <div className="divide-y divide-slate-100 border-t border-slate-100">
              {state.collectors.map((col) => {
                const currentMode = resolveCollectorPermissionMode(
                  col.active,
                  col.permissions,
                  col.permissionMode,
                );
                return (
                  <div
                    key={col.id}
                    className="py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div>
                      <div className="text-sm font-semibold text-slate-900 flex flex-wrap items-center gap-2">
                        <span>{col.name}</span>
                        {col.code && (
                          <span
                            dir="ltr"
                            className="text-[11px] font-mono-nums text-teal-800 bg-teal-50 border border-teal-200 px-2 py-0.5 rounded"
                          >
                            {col.code}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-slate-500 mt-0.5">
                        {col.phone || 'بدون هاتف'} · الحارات:{' '}
                        {col.assignedZones.length > 0
                          ? col.assignedZones.join('، ')
                          : 'جميع الحارات'}
                      </div>
                    </div>

                    <select
                      aria-label={`صلاحية ${col.name}`}
                      value={currentMode}
                      onChange={(e) =>
                        void handleChangeCollectorPermissionMode(
                          col,
                          e.target.value as CollectorPermissionMode,
                        )
                      }
                      className={`min-h-[40px] px-3 py-1.5 text-xs font-bold rounded-lg border cursor-pointer shrink-0 ${
                        currentMode === 'suspended'
                          ? 'border-rose-300 bg-rose-50 text-rose-800'
                          : currentMode === 'read_only'
                            ? 'border-amber-300 bg-amber-50 text-amber-900'
                            : 'border-teal-300 bg-teal-50 text-teal-900'
                      }`}
                    >
                      <option value="full">كامل</option>
                      <option value="read_only">قراءة فقط</option>
                      <option value="record_no_send">تسجيل بدون إرسال</option>
                      <option value="suspended">موقوف</option>
                    </select>
                  </div>
                );
              })}
              {state.collectors.length === 0 && (
                <div className="py-6 text-center text-xs text-slate-500">
                  لا يوجد محصّلون مرتبطون بهذه المحطة بعد. يمكنك إصدار كود محصّل جديد من النموذج أدناه أو من لوحة الأدمن.
                </div>
              )}
            </div>

            <ManagerStaffManagementCard
              state={state}
              staffToken={staffToken}
              managerName={managerName}
              onUpdateState={onUpdateState}
            />
          </section>
        </div>
      )}

      {/* TAB 4: Diesel & Profit/Loss Section */}
      {activeTab === 'finance' && (
        <DieselProfitLossSection
          state={{
            ...state,
            subscribers: reconciledSubscribers,
            payments: mergedPayments,
          }}
          staffToken={staffToken}
          onUpdateState={onUpdateState}
        />
      )}

      {/* TAB 5: Subscribers Ledger Table */}
      {activeTab === 'subscribers' && (
        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <ManagerTestAndFoundationalCard
            state={state}
            staffToken={staffToken}
            managerName={managerName}
            onUpdateState={onUpdateState}
          />
          <div className="p-5 sm:p-6 border-b border-slate-200 space-y-4">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div>
                <h2 className="text-lg font-bold text-slate-900">
                  سجل المشتركين والعدادات ({filteredSubscribers.length})
                  {state.receipts.length > 0 && (
                    <span className="mr-2 text-xs font-semibold text-emerald-700">
                      · سندات القبض: {state.receipts.length}
                    </span>
                  )}
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  مرتّب حسب تسلسل خط السير الميداني · يمكن للمدير تعيين المحصّل المسؤول لكل مشترك أو لكل حارة بالكامل
                </p>
              </div>
              <div className="flex flex-col sm:flex-row sm:items-center gap-3 w-full md:w-auto">
                <div className="relative flex-1 sm:flex-initial">
                  <Search className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="بحث برقم العداد أو الاسم..."
                    className="w-full sm:w-64 min-h-[44px] pr-9 pl-3 py-2 text-base sm:text-sm font-bold placeholder:font-medium placeholder:text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                  />
                </div>
                <select
                  value={zoneFilter}
                  onChange={(e) => setZoneFilter(e.target.value)}
                  className="w-full sm:w-auto min-h-[44px] px-3 py-2 text-base sm:text-sm font-bold border border-slate-300 rounded-lg bg-white"
                >
                  <option value="all">كل الحارات والشوارع</option>
                  {zones.map((z) => (
                    <option key={z} value={z}>
                      {z}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {orderedCollectors.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 bg-slate-50 border border-slate-200 rounded-xl p-3">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-bold text-slate-700">توزيع جماعي للظاهرين ({filteredSubscribers.length}):</span>
                  <select
                    value={bulkCollectorTarget}
                    onChange={(e) => setBulkCollectorTarget(e.target.value)}
                    className="min-h-[38px] px-2.5 py-1.5 text-xs font-bold border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="">اختر المحصّل من الـ 5 محصلين...</option>
                    {orderedCollectors.map((c, idx) => {
                      const codeVal = normalizeCollectorIdentityCode(c.code || c.id);
                      return (
                        <option key={c.id} value={codeVal}>
                          {idx + 1}. {c.name} ({codeVal})
                        </option>
                      );
                    })}
                  </select>
                  <button
                    type="button"
                    disabled={!bulkCollectorTarget || filteredSubscribers.length === 0 || assigningCollectorId === '__bulk__'}
                    onClick={() =>
                      void handleAssignSubscribersCollector(filteredSubscribers, bulkCollectorTarget)
                    }
                    className="min-h-[38px] px-3.5 py-1.5 text-xs font-bold bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white rounded-lg cursor-pointer"
                  >
                    {assigningCollectorId === '__bulk__'
                      ? 'جاري التعيين...'
                      : `تعيين (${filteredSubscribers.length}) للمحصّل`}
                  </button>
                </div>
                {assignNotice && (
                  <span className="text-xs font-bold text-teal-800">{assignNotice}</span>
                )}
              </div>
            )}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-sm text-right">
              <thead className="bg-slate-50 text-slate-600 text-xs border-b border-slate-200">
                <tr>
                  <th className="py-3 px-4 font-medium">رقم المشترك</th>
                  <th className="py-3 px-4 font-medium">رقم العداد</th>
                  <th className="py-3 px-4 font-medium">اسم المشترك</th>
                  <th className="py-3 px-4 font-medium">الحارة / الشارع</th>
                  <th className="py-3 px-4 font-medium">المحصّل المسؤول</th>
                  <th className="py-3 px-4 font-medium">القراءة السابقة</th>
                  <th className="py-3 px-4 font-medium">القراءة الحالية</th>
                  <th className="py-3 px-4 font-medium">المتأخرات</th>
                  <th className="py-3 px-4 font-medium">الحالة</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredSubscribers.slice(0, 200).map((sub) => {
                  const latestRd =
                    latestReadingBySubscriber.get(sub.id) ??
                    latestReadingBySubscriber.get(`meter:${sub.meterNumber}`);
                  const useLatestApproved =
                    latestRd &&
                    latestRd.approvalStatus !== 'rejected' &&
                    latestRd.approvalStatus !== 'pending_manager' &&
                    (!sub.updatedAt ||
                      String(latestRd.recordedAt ?? '') >= String(sub.updatedAt) ||
                      Math.abs(
                        (Number(sub.currentReading) || 0) -
                          (Number(latestRd.currentReading) || 0),
                      ) < 0.01);
                  const displayPrev = useLatestApproved
                    ? latestRd.previousReading
                    : sub.previousReading;
                  const displayCurr = useLatestApproved
                    ? latestRd.currentReading
                    : sub.currentReading;
                  const displayConsumption = useLatestApproved
                    ? latestRd.consumptionKwh
                    : Math.max(0, Math.round((displayCurr - displayPrev) * 100) / 100);
                  const displayDate = useLatestApproved
                    ? latestRd.recordedAt
                    : sub.previousReadingDate || '';
                  const assignedCode =
                    normalizeCollectorIdentityCode(sub.assignedCollectorId) ||
                    normalizeCollectorIdentityCode(sub.collectorCode);
                  const breakdown = computeSubscriberArrearsBreakdown({
                    subscriber: sub,
                    latestApprovedReading: useLatestApproved ? latestRd : undefined,
                    receipts: state.receipts,
                    payments: mergedPayments,
                  });
                  return (
                    <tr
                      key={sub.id}
                      className="hover:bg-slate-50/70 transition-colors"
                    >
                      <td className="py-3 px-4 font-mono-nums font-bold text-teal-800">
                        #{sub.subscriberNumber || sub.id.replace(/^sub_/, '')}
                      </td>
                      <td className="py-3 px-4 font-mono-nums font-semibold text-slate-900">
                        {sub.meterNumber || '—'}
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-900">
                          {sub.subscriberName}
                        </div>
                        <div className="text-xs text-slate-500 font-mono-nums">
                          {sub.phone}
                        </div>
                      </td>
                      <td className="py-3 px-4 text-slate-700">
                        {sub.zoneStreet}
                      </td>
                      <td className="py-3 px-4">
                        <select
                          aria-label={`تعيين محصّل للمشترك ${sub.subscriberName}`}
                          value={assignedCode}
                          disabled={assigningCollectorId === sub.id}
                          onChange={(e) =>
                            void handleAssignSubscribersCollector([sub], e.target.value)
                          }
                          className="min-h-[36px] px-2 py-1 text-xs font-bold border border-slate-300 rounded-lg bg-white max-w-[160px]"
                        >
                          <option value="">غير معيّن</option>
                          {orderedCollectors.map((c, idx) => {
                            const codeVal = normalizeCollectorIdentityCode(c.code || c.id);
                            return (
                              <option key={c.id} value={codeVal}>
                                {idx + 1}. {c.name}
                              </option>
                            );
                          })}
                        </select>
                      </td>
                      <td className="py-3 px-4 font-mono-nums text-slate-700">
                        {displayPrev}
                      </td>
                      <td className="py-3 px-4 font-mono-nums text-slate-900 font-medium">
                        <div>{displayCurr}</div>
                        {displayConsumption > 0 && (
                          <div className="text-[11px] font-sans text-teal-800 font-semibold">
                            استهلاك: {formatKwh(displayConsumption)}
                          </div>
                        )}
                        {displayDate && (
                          <div className="text-[10px] font-sans text-slate-500">
                            {new Date(displayDate).toLocaleDateString('ar-YE')}
                          </div>
                        )}
                        {latestRd?.isClosedHouseZero && (
                          <div className="text-[11px] font-sans text-sky-800 font-medium">
                            استهلاك صفر - بيت مغلق
                          </div>
                        )}
                        {(latestRd?.manualNoPhoto || latestRd?.readingNote) && (
                          <div className="text-[11px] font-sans text-amber-800 font-medium">
                            {latestRd.readingNote ||
                              `اعتماد يدوي بدون صورة${latestRd.noPhotoReason ? `: ${latestRd.noPhotoReason}` : ''}`}
                          </div>
                        )}
                        {latestRd?.approvalStatus === 'pending_manager' && (
                          <div className="text-[11px] font-sans text-rose-700 font-medium">
                            بانتظار مراجعة المدير ({latestRd.currentReading})
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono-nums font-medium text-slate-900">
                        <div>{formatYer(sub.previousDebtYer)}</div>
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
                        {(() => {
                          const latestRc =
                            latestReceiptBySubscriber.get(sub.id) ??
                            latestReceiptBySubscriber.get(`meter:${sub.meterNumber}`);
                          if (!latestRc) return null;
                          return (
                            <div className="text-[11px] font-sans text-emerald-700 font-medium">
                              آخر سداد: {formatCompactYer(latestRc.amountPaidYer)}
                            </div>
                          );
                        })()}
                      </td>
                      <td className="py-3 px-4 text-center">
                        <span
                          aria-label={sub.syncStatus === 'synced' ? 'synced' : 'pending'}
                          className={`inline-block w-2.5 h-2.5 rounded-full ${
                            sub.syncStatus === 'synced'
                              ? 'bg-emerald-500'
                              : 'bg-slate-400'
                          }`}
                        />
                      </td>
                    </tr>
                  );
                })}
                {filteredSubscribers.length === 0 && (
                  <tr>
                    <td colSpan={9} className="py-10 text-center text-slate-500">
                      لا يوجد مشتركين في هذه المحطة بعد. يرفع الأدمن المطور كشف Excel للمحطة.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Alert Proof Photo Zoom Modal */}
      {previewAlertPhoto && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/80 flex items-center justify-center p-4"
          onClick={() => setPreviewAlertPhoto(null)}
        >
          <div
            className="bg-white rounded-2xl max-w-2xl w-full overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
              <span className="text-sm font-bold text-slate-900">
                صورة العداد · {previewAlertPhoto.title}
              </span>
              <button
                type="button"
                onClick={() => setPreviewAlertPhoto(null)}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="bg-slate-900 max-h-[75vh] flex items-center justify-center">
              <img
                src={previewAlertPhoto.url}
                alt={previewAlertPhoto.title}
                referrerPolicy="no-referrer"
                className="max-h-[75vh] w-auto object-contain"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
