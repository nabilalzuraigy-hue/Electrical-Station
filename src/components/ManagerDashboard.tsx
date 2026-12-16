import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Banknote,
  BarChart3,
  BellRing,
  BookOpen,
  Calendar,
  Check,
  ChevronDown,
  Clock,
  Download,
  Flame,
  HardDrive,
  Home,
  LogOut,
  Search,
  Settings,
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
  updateSubscribersReadingTypeAsManager,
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
  saveStationAccountingLocal,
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
import {
  CYCLE_LABEL_END,
  CYCLE_LABEL_MID,
  collectAvailableBillingMonths,
  computeAutoZoneQuotaPercents,
  computeCycleGeneration,
  computeGeneratorLossSummaries,
  computeMonthSoldKwhByCycle,
  computeTotalMonthlyGenerationFromGenerators,
  evaluateManagerGenerationNotifications,
  formatBillingMonthLabelAr,
  getDefaultActiveBillingMonthKey,
  getEffectiveSubscriberType,
  getGeneratorCycleEntryForMonth,
  getReadingBillingMonthKey,
  roundKwh,
} from '../lib/generationLoss';
import { DieselProfitLossSection } from './DieselProfitLossSection';
import { ManagerGenerationSection } from './ManagerGenerationSection';
import {
  ManagerFoundationalExcelCard,
  ManagerStaffManagementCard,
  ManagerTestAndFoundationalCard,
} from './ManagerSetupExtension';
import { compareChronologicalAsc } from '../lib/receiptSequence';
import {
  pushBackGuardSentinel,
  registerAppBackHandler,
} from '../lib/backNavigation';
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

type ManagerScreen =
  | 'home'
  | 'collections'
  | 'loss_gen_tariff'
  | 'subscribers_collectors'
  | 'settings';

type LossGenTariffTab = 'generation' | 'zone_loss' | 'tariff_generator';
type SubscribersCollectorsView = 'subscribers' | 'collectors' | 'diesel_profit';

interface ManagerDashboardProps {
  state: StationLocalState;
  staffToken: string;
  onUpdateState: (next: StationLocalState) => void;
  isOnline?: boolean;
  managerName?: string;
  managerCode?: string;
  onOpenGuide?: () => void;
  onLogout?: () => void;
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
  onOpenGuide,
  onLogout,
}) => {
  // 5-screen bottom navigation
  const [activeScreen, setActiveScreen] = useState<ManagerScreen>('home');
  // Screen 3 sub-tabs
  const [lossGenTariffTab, setLossGenTariffTab] =
    useState<LossGenTariffTab>('generation');
  // Screen 4 sub-views
  const [subColView, setSubColView] =
    useState<SubscribersCollectorsView>('subscribers');
  // Screen 1 collapsible receipts accordion (closed by default)
  const [homeReceiptsOpen, setHomeReceiptsOpen] = useState(false);
  // Screen 3 Tab 3 collapsible AI matching accordion (closed by default)
  const [tariffAiAccordionOpen, setTariffAiAccordionOpen] = useState(false);
  // Screen 5 collapsible accordions (ALL closed by default)
  const [settingsAlertsOpen, setSettingsAlertsOpen] = useState(false);
  const [settingsGeneralOpen, setSettingsGeneralOpen] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [zoneFilter, setZoneFilter] = useState<string>('all');
  const [quotaCycle, setQuotaCycle] = useState<'1-15' | '16-30'>(() => {
    const day = new Date().getDate();
    return day >= 5 && day <= 19 ? '1-15' : '16-30';
  });
  const [zonePercentDrafts, setZonePercentDrafts] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    Object.entries(state.station.zoneQuotaPercents ?? {}).forEach(([k, v]) => {
      init[k] = String(v);
    });
    return init;
  });
  const [savingZonePercents, setSavingZonePercents] = useState(false);
  const [zonePercentNotice, setZonePercentNotice] = useState<{
    type: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [cycleTotalGenDrafts, setCycleTotalGenDrafts] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    Object.entries(state.station.zoneCycleTotalGenKwh ?? {}).forEach(([k, v]) => {
      init[k] = String(v);
    });
    return init;
  });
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
  const [updatingReadingTypeId, setUpdatingReadingTypeId] = useState<string | null>(null);
  const [bulkCollectorTarget, setBulkCollectorTarget] = useState<string>('');
  const [bulkReadingTypeTarget, setBulkReadingTypeTarget] = useState<'' | 'semi_monthly' | 'monthly'>('');
  const [assignNotice, setAssignNotice] = useState<string | null>(null);

  const [stationName, setStationName] = useState(state.station.stationName);
  const [kwhPrice, setKwhPrice] = useState(String(state.station.kwhPriceYer));
  const [minFee, setMinFee] = useState(String(state.station.minimumFeeYer));

  useEffect(() => {
    setStationName(state.station.stationName);
    setKwhPrice(String(state.station.kwhPriceYer));
    setMinFee(String(state.station.minimumFeeYer));
  }, [
    state.station.stationName,
    state.station.kwhPriceYer,
    state.station.minimumFeeYer,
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
                  compareChronologicalAsc(
                    a.matchedAt || a.capturedAt,
                    b.matchedAt || b.capturedAt,
                    undefined,
                    undefined,
                    a.id,
                    b.id,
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
  }, [state.station.stationId, isOnline, staffToken]);

  useEffect(() => {
    if (
      state.station.foundationalExcelUploaded === false &&
      state.station.foundationalClearedAt
    ) {
      const cutoff = String(state.station.foundationalClearedAt);
      const upAt = String(state.station.foundationalExcelUploadedAt ?? '');
      if (upAt && upAt > cutoff) return;
      setStationPayments((prev) => {
        const filtered = prev.filter((p) => Boolean(p.paidAt) && String(p.paidAt) > cutoff);
        return filtered.length === prev.length ? prev : filtered;
      });
      setStationLedger((prev) => {
        const filtered = prev.filter((l) => {
          const ts = String(l.date || l.createdAt || '');
          return Boolean(ts) && ts > cutoff;
        });
        return filtered.length === prev.length ? prev : filtered;
      });
      setMeterMatches([]);
      repairedManagerBalancesRef.current.clear();
      inFlightManagerSyncRef.current.clear();
      lastReconciledPushSigRef.current = '';
      void saveStationAccountingLocal(state.station.stationId, {
        payments: (state.payments ?? []).filter(
          (p) => Boolean(p.paidAt) && String(p.paidAt) > cutoff,
        ),
        ledger: (state.ledger ?? []).filter((l) => {
          const ts = String(l.date || l.createdAt || '');
          return Boolean(ts) && ts > cutoff;
        }),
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
  const lastReconciledPushSigRef = useRef<string>('');
  const mgrStateRef = useRef(state);
  mgrStateRef.current = state;

  useEffect(() => {
    if (mergedPayments.length === 0 && mergedLedger.length === 0) return;
    const current = mgrStateRef.current;
    if (current.subscribers.length === 0) return;
    const st = current.station;
    if (st.foundationalExcelUploaded === false && st.foundationalClearedAt) {
      const clr = String(st.foundationalClearedAt);
      const up = String(st.foundationalExcelUploadedAt ?? '');
      if (!up || clr >= up) return;
    }
    const effectiveMgrCode = (managerCode || current.station.licenseCode || '').trim();
    const origById = new Map(current.subscribers.map((s) => [s.id, s]));
    const changedParts: string[] = [];
    let changed = false;
    for (let i = 0; i < reconciledSubscribers.length; i++) {
      const rec = reconciledSubscribers[i];
      const orig = origById.get(rec.id);
      if (!orig) continue;
      const debtDiff = Math.abs(
        (Number(rec.previousDebtYer) || 0) - (Number(orig.previousDebtYer) || 0),
      );
      const creditDiff = Math.abs(
        (Number(rec.creditBalanceYer) || 0) - (Number(orig.creditBalanceYer) || 0),
      );
      if (debtDiff > 0.5 || creditDiff > 0.5) {
        changed = true;
        const syncKey = `${rec.id}:${rec.previousDebtYer}:${rec.creditBalanceYer ?? 0}`;
        changedParts.push(syncKey);
        if (
          isOnline &&
          !repairedManagerBalancesRef.current.has(syncKey) &&
          !inFlightManagerSyncRef.current.has(syncKey)
        ) {
          inFlightManagerSyncRef.current.add(syncKey);
          void syncCorrectedSubscriberBalance({
            stationId: current.station.stationId,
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
      const pushSig = `${current.station.stationId}:${changedParts.join('|')}`;
      if (lastReconciledPushSigRef.current === pushSig) return;
      lastReconciledPushSigRef.current = pushSig;
      onUpdateState({
        ...current,
        subscribers: reconciledSubscribers,
        payments: mergedPayments,
        ledger: mergedLedger,
      });
    }
  }, [
    reconciledSubscribers,
    mergedPayments,
    mergedLedger,
    state.station.stationId,
    state.subscribers,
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

  const managerReversedPaymentIds = useMemo(() => {
    const set = new Set<string>();
    for (const p of mergedPayments) {
      if (p.isReversal && p.reversedPaymentId) {
        set.add(p.reversedPaymentId);
      }
    }
    return set;
  }, [mergedPayments]);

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

  const configuredGenerators = useMemo(
    () => state.station.generators ?? [],
    [state.station.generators],
  );

  const availableBillingMonths = useMemo(
    () =>
      collectAvailableBillingMonths({
        readings: state.readings,
        subscribers: officialSubscribers,
        generators: configuredGenerators,
      }),
    [state.readings, officialSubscribers, configuredGenerators],
  );

  const defaultBillingMonthKey = useMemo(
    () =>
      getDefaultActiveBillingMonthKey({
        readings: state.readings,
        subscribers: officialSubscribers,
        generators: configuredGenerators,
      }),
    [state.readings, officialSubscribers, configuredGenerators],
  );

  const [selectedBillingMonth, setSelectedBillingMonth] = useState<string>(
    () => defaultBillingMonthKey,
  );

  useEffect(() => {
    if (
      availableBillingMonths.length > 0 &&
      !availableBillingMonths.some((m) => m.key === selectedBillingMonth)
    ) {
      setSelectedBillingMonth(defaultBillingMonthKey);
    }
  }, [availableBillingMonths, selectedBillingMonth, defaultBillingMonthKey]);

  const computedMainGenKwh = useMemo(
    () =>
      computeTotalMonthlyGenerationFromGenerators(
        configuredGenerators,
        selectedBillingMonth,
      ),
    [configuredGenerators, selectedBillingMonth],
  );

  // One-time heal ONLY if unentered seeded legacy 5000 exists without any generator or tariffUpdatedBy
  const healedLegacyGenStationRef = useRef<string>('');
  useEffect(() => {
    const sid = state.station.stationId;
    if (!sid || healedLegacyGenStationRef.current === sid) return;
    if (
      configuredGenerators.length === 0 &&
      state.station.mainGeneratorKwh === 5000 &&
      !state.station.tariffUpdatedBy
    ) {
      healedLegacyGenStationRef.current = sid;
      const nextStation = {
        ...state.station,
        mainGeneratorKwh: 0,
        tariffVersion: Math.max(1, (state.station.tariffVersion ?? 0) + 1),
        tariffUpdatedBy: managerName,
        updatedAt: new Date().toISOString(),
      };
      const nextState: StationLocalState = {
        ...state,
        station: nextStation,
      };
      onUpdateState(nextState);
      void saveStationLocalState(nextState);
      if (isOnline && staffToken) {
        void saveStationTariffInCloud(
          staffToken,
          nextStation,
          'manager',
          managerName,
          managerCode,
        ).catch(() => {});
      }
    }
  }, [
    state,
    configuredGenerators.length,
    isOnline,
    staffToken,
    managerName,
    managerCode,
    onUpdateState,
  ]);

  const generatorLossSummaries = useMemo(
    () =>
      computeGeneratorLossSummaries({
        generators: configuredGenerators,
        subscribers: officialSubscribers,
        readings: state.readings,
        targetMonthKey: selectedBillingMonth,
      }),
    [configuredGenerators, officialSubscribers, state.readings, selectedBillingMonth],
  );

  const managerGenNotifications = useMemo(
    () =>
      evaluateManagerGenerationNotifications({
        generators: configuredGenerators,
        subscribers: officialSubscribers,
        readings: state.readings,
        mainGeneratorKwh: state.station.mainGeneratorKwh,
      }),
    [configuredGenerators, officialSubscribers, state.readings, state.station.mainGeneratorKwh],
  );

  const monthSoldByCycle = useMemo(
    () =>
      computeMonthSoldKwhByCycle({
        subscribers: officialSubscribers,
        readings: state.readings,
        targetMonthKey: selectedBillingMonth,
      }),
    [officialSubscribers, state.readings, selectedBillingMonth],
  );

  const metrics = useMemo(() => {
    const activeSubscribers = officialSubscribers.length;
    const subById = new Map(officialSubscribers.map((s) => [s.id, s]));
    const validReadings = state.readings.filter(
      (r) =>
        r.approvalStatus !== 'rejected' &&
        !r.subscriberId.startsWith('test_') &&
        getReadingBillingMonthKey(r, subById.get(r.subscriberId) ?? null) ===
          selectedBillingMonth,
    );
    const totalKwhSold = monthSoldByCycle.totalMonthlySold;
    const stationReadingState: ReadingEvaluationState =
      validReadings.length === 0
        ? 'no_reading'
        : totalKwhSold <= 0
          ? 'zero_consumption'
          : 'normal';

    const mainGen =
      computedMainGenKwh > 0
        ? computedMainGenKwh
        : configuredGenerators.length === 0
          ? state.station.mainGeneratorKwh
          : 0;
    const hasGen = generatorLossSummaries.some((g) => g.monthly.hasGeneration) || mainGen > 0;
    const powerLossKwh =
      generatorLossSummaries.length > 0 && generatorLossSummaries.some((g) => g.monthly.hasGeneration)
        ? roundKwh(generatorLossSummaries.reduce((sum, g) => sum + g.monthly.lossKwh, 0))
        : hasGen
          ? roundKwh(mainGen - totalKwhSold)
          : 0;
    const lossPercent: number | null =
      hasGen && mainGen > 0 ? (powerLossKwh / mainGen) * 100 : null;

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
  }, [
    state.readings,
    state.receipts,
    state.station.mainGeneratorKwh,
    officialSubscribers,
    selectedBillingMonth,
    computedMainGenKwh,
    configuredGenerators.length,
    generatorLossSummaries,
    monthSoldByCycle.totalMonthlySold,
    managerAllTimeSummary.totalTodayYer,
    reconciledSubscribers,
  ]);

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

  const handleUpdateSubscribersReadingType = async (
    targetSubs: Subscriber[],
    subscriberType: 'monthly' | 'semi_monthly',
  ) => {
    if (targetSubs.length === 0) return;
    const targetIds = new Set(targetSubs.map((s) => s.id));
    setUpdatingReadingTypeId(targetSubs.length === 1 ? targetSubs[0].id : '__bulk_type__');
    setAssignNotice(null);
    try {
      const updatedTargets = await updateSubscribersReadingTypeAsManager({
        stationId: state.station.stationId,
        subscribers: targetSubs,
        subscriberType,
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
      setAssignNotice(
        subscriberType === 'monthly'
          ? `تم ضبط ${updatedTargets.length} مشترك على نظام (قراءة واحدة شهرياً).`
          : `تم ضبط ${updatedTargets.length} مشترك على نظام (قراءتان شهرياً: منتصف الشهر ونهاية الشهر).`,
      );
    } catch (err) {
      setAssignNotice(
        err instanceof Error ? err.message : 'تعذر حفظ نظام القراءة.',
      );
    } finally {
      setUpdatingReadingTypeId((prev) =>
        prev && (prev === '__bulk_type__' || targetIds.has(prev)) ? null : prev,
      );
    }
  };

  const zones = useMemo(() => {
    const set = new Set<string>();
    reconciledSubscribers.forEach((s) => set.add((s.zoneStreet || 'عام').trim() || 'عام'));
    return Array.from(set);
  }, [reconciledSubscribers]);

  const autoZoneQuotaPercents = useMemo(() => {
    const soldMap = new Map<string, number>();
    for (const z of zones) {
      const zVals = monthSoldByCycle.byZone.get(z);
      soldMap.set(z, roundKwh((zVals?.c1 ?? 0) + (zVals?.c2 ?? 0)));
    }
    return computeAutoZoneQuotaPercents({ zones, soldByZone: soldMap });
  }, [zones, monthSoldByCycle.byZone]);

  useEffect(() => {
    const saved = state.station.zoneQuotaPercents;
    if (saved && Object.keys(saved).length > 0) {
      setZonePercentDrafts((prev) => {
        const next: Record<string, string> = { ...prev };
        for (const z of zones) {
          if (typeof saved[z] === 'number' && prev[z] === undefined) {
            next[z] = String(saved[z]);
          }
        }
        return next;
      });
    } else if (zones.length > 0) {
      setZonePercentDrafts((prev) => {
        if (Object.keys(prev).length > 0) return prev;
        const init: Record<string, string> = {};
        for (const z of zones) {
          init[z] = String(autoZoneQuotaPercents[z] ?? 0);
        }
        return init;
      });
    }
  }, [zones, state.station.zoneQuotaPercents, autoZoneQuotaPercents]);

  const resolvedZonePercents = useMemo(() => {
    const out: Record<string, number> = {};
    const saved = state.station.zoneQuotaPercents;
    for (const z of zones) {
      const draftStr = zonePercentDrafts[z];
      const parsedDraft = draftStr !== undefined ? parseTariffInput(draftStr) : null;
      if (parsedDraft !== null) {
        out[z] = roundKwh(parsedDraft);
      } else if (saved && typeof saved[z] === 'number') {
        out[z] = roundKwh(saved[z]);
      } else {
        out[z] = roundKwh(autoZoneQuotaPercents[z] ?? 0);
      }
    }
    return out;
  }, [zones, zonePercentDrafts, state.station.zoneQuotaPercents, autoZoneQuotaPercents]);

  const zonePercentsSum = useMemo(
    () =>
      roundKwh(
        zones.reduce((sum, z) => sum + (resolvedZonePercents[z] ?? 0), 0),
      ),
    [zones, resolvedZonePercents],
  );

  const isZonePercentsLocked = Boolean(state.station.zoneQuotaPercentsLocked);

  const cycleTotalKey = `${selectedBillingMonth}_${quotaCycle}`;

  const defaultCycleGenFromGenerators = useMemo(() => {
    let total = 0;
    let anyRecorded = false;
    for (const g of configuredGenerators) {
      const c = computeCycleGeneration(
        getGeneratorCycleEntryForMonth(g, quotaCycle, selectedBillingMonth),
      );
      if (c.recorded) {
        anyRecorded = true;
        total += c.generationKwh;
      }
    }
    return anyRecorded ? roundKwh(total) : 0;
  }, [configuredGenerators, quotaCycle, selectedBillingMonth]);

  const effectiveCycleTotalGenKwh = useMemo(() => {
    const draftRaw = cycleTotalGenDrafts[cycleTotalKey];
    if (draftRaw !== undefined) {
      const parsed = parseTariffInput(draftRaw);
      return parsed ?? 0;
    }
    const stored = state.station.zoneCycleTotalGenKwh?.[cycleTotalKey];
    if (typeof stored === 'number' && Number.isFinite(stored) && stored >= 0) {
      return roundKwh(stored);
    }
    return defaultCycleGenFromGenerators;
  }, [
    cycleTotalGenDrafts,
    cycleTotalKey,
    state.station.zoneCycleTotalGenKwh,
    defaultCycleGenFromGenerators,
  ]);

  const zoneQuotaRows = useMemo(() => {
    const countByZone = new Map<string, number>();
    for (const sub of officialSubscribers) {
      const zName = (sub.zoneStreet || 'عام').trim() || 'عام';
      countByZone.set(zName, (countByZone.get(zName) ?? 0) + 1);
    }
    const storedCycleShares = state.station.zoneCycleGeneratorKwh ?? {};

    return zones.map((zoneName) => {
      const pct = resolvedZonePercents[zoneName] ?? 0;
      const zSold = monthSoldByCycle.byZone.get(zoneName);
      const soldKwh = roundKwh(quotaCycle === '1-15' ? (zSold?.c1 ?? 0) : (zSold?.c2 ?? 0));
      const soldC1 = roundKwh(zSold?.c1 ?? 0);
      const soldC2 = roundKwh(zSold?.c2 ?? 0);

      const draftKey = `${zoneName}_${quotaCycle}`;
      const draftStr = zoneCycleShareDrafts[draftKey];
      const storedVal = storedCycleShares[zoneName]?.[quotaCycle];
      const autoComputedShare =
        effectiveCycleTotalGenKwh > 0
          ? roundKwh((effectiveCycleTotalGenKwh * pct) / 100)
          : 0;

      const shareKwh =
        draftStr !== undefined
          ? (parseTariffInput(draftStr) ?? 0)
          : typeof storedVal === 'number' && storedVal > 0
            ? roundKwh(storedVal)
            : autoComputedShare;

      const hasShare = shareKwh > 0;
      const lossKwh = hasShare ? roundKwh(shareKwh - soldKwh) : null;
      const lossPercent =
        hasShare && lossKwh !== null ? Math.round((lossKwh / shareKwh) * 1000) / 10 : null;
      const severity: 'waiting' | 'ok' | 'warn' | 'critical' =
        lossPercent === null
          ? 'waiting'
          : lossPercent > 20
            ? 'critical'
            : lossPercent >= 10
              ? 'warn'
              : 'ok';

      // Also compute monthly corner summary (mid-month + end-of-month)
      const draftC1 = zoneCycleShareDrafts[`${zoneName}_1-15`];
      const shareC1 =
        draftC1 !== undefined
          ? (parseTariffInput(draftC1) ?? 0)
          : roundKwh(storedCycleShares[zoneName]?.['1-15'] ?? 0);
      const draftC2 = zoneCycleShareDrafts[`${zoneName}_16-30`];
      const shareC2 =
        draftC2 !== undefined
          ? (parseTariffInput(draftC2) ?? 0)
          : roundKwh(storedCycleShares[zoneName]?.['16-30'] ?? 0);
      const lossC1 = shareC1 > 0 ? roundKwh(shareC1 - soldC1) : 0;
      const lossC2 = shareC2 > 0 ? roundKwh(shareC2 - soldC2) : 0;
      const monthlyLossKwh = roundKwh(lossC1 + lossC2);

      return {
        zoneName,
        subscribersCount: countByZone.get(zoneName) ?? 0,
        percent: pct,
        soldKwh,
        shareKwh,
        hasShare,
        lossKwh,
        lossPercent,
        severity,
        shareC1,
        shareC2,
        soldC1,
        soldC2,
        lossC1,
        lossC2,
        monthlyLossKwh,
      };
    });
  }, [
    zones,
    officialSubscribers,
    resolvedZonePercents,
    monthSoldByCycle.byZone,
    quotaCycle,
    zoneCycleShareDrafts,
    state.station.zoneCycleGeneratorKwh,
    effectiveCycleTotalGenKwh,
  ]);

  const totalZoneSharesSum = useMemo(
    () => roundKwh(zoneQuotaRows.reduce((sum, r) => sum + r.shareKwh, 0)),
    [zoneQuotaRows],
  );

  const quotaSharesMismatch = useMemo(() => {
    if (effectiveCycleTotalGenKwh <= 0 && totalZoneSharesSum <= 0) return false;
    return Math.abs(totalZoneSharesSum - effectiveCycleTotalGenKwh) > 0.05;
  }, [effectiveCycleTotalGenKwh, totalZoneSharesSum]);

  const criticalLossZonesCount = useMemo(
    () =>
      zoneQuotaRows.filter(
        (r) => r.hasShare && r.lossPercent !== null && r.lossPercent > 20,
      ).length,
    [zoneQuotaRows],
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
      compareChronologicalAsc(a.createdAt, b.createdAt, undefined, undefined, a.id, b.id),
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

  // Load and continuously persist alerts_history
  useEffect(() => {
    let active = true;
    void loadAlertsHistory(state.station.stationId).then((loaded) => {
      if (active) setAlertsHistory(loaded);
    });
    return () => {
      active = false;
    };
  }, [state.station.stationId]);

  const lastAlertsPersistSigRef = useRef<string>('');

  useEffect(() => {
    const subZoneMap = new Map<string, string>();
    state.subscribers.forEach((s) =>
      subZoneMap.set(s.id, s.zoneStreet?.trim() || 'عام'),
    );

    const todayKey = new Date().toISOString().slice(0, 10);
    const nowIso = new Date().toISOString();
    const toPersist: AlertHistoryEntry[] = [];

    for (const row of zoneQuotaRows) {
      if (
        row.hasShare &&
        row.lossKwh !== null &&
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
          valueSummary: `فاقد ${roundedPct}% (${formatKwh(row.lossKwh)} من ${formatKwh(row.shareKwh)})`,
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
      const sig = `${state.station.stationId}:${toPersist.map((e) => `${e.id}:${e.statusLabel}`).join('|')}`;
      if (lastAlertsPersistSigRef.current === sig) return;
      lastAlertsPersistSigRef.current = sig;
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
  }, [state.station.stationId, state.subscribers, state.alerts, zoneQuotaRows]);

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
    // Main generator monthly total is read-only and auto-computed from Generation tab
    const autoMainGen = computedMainGenKwh;

    setSavingTariff(true);
    const nextVersion = Math.max(1, (state.station.tariffVersion ?? 0) + 1);
    const nextStation = {
      ...state.station,
      stationName: stationName.trim() || state.station.stationName,
      kwhPriceYer: parsedPrice,
      minimumFeeYer: parsedMin,
      mainGeneratorKwh: autoMainGen,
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
            mainGeneratorKwh: autoMainGen,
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

  const handleSaveZoneQuotaPercents = async () => {
    setZonePercentNotice(null);
    if (zones.length === 0) return;
    if (isZonePercentsLocked) {
      setZonePercentNotice({
        type: 'err',
        text: 'تم اعتماد وحفظ نسب الحصص مسبقاً (يُسمح بالتعديل يدوياً مرة واحدة فقط).',
      });
      return;
    }
    const cleanPercents: Record<string, number> = {};
    for (const z of zones) {
      const val = resolvedZonePercents[z] ?? 0;
      if (!Number.isFinite(val) || val < 0 || val > 100) {
        setZonePercentNotice({
          type: 'err',
          text: `نسبة الحصة للركن «${z}» غير صالحة (يجب أن تكون بين 0 و 100%).`,
        });
        return;
      }
      cleanPercents[z] = roundKwh(val);
    }
    const totalPct = roundKwh(Object.values(cleanPercents).reduce((a, b) => a + b, 0));
    if (Math.abs(totalPct - 100) > 0.05) {
      setZonePercentNotice({
        type: 'err',
        text: `مجموع النسب يجب أن يساوي 100% دائماً (المجموع الحالي: ${totalPct.toFixed(2)}%).`,
      });
      return;
    }

    setSavingZonePercents(true);
    const nextVersion = Math.max(1, (state.station.tariffVersion ?? 0) + 1);
    const nextStation = {
      ...state.station,
      zoneQuotaPercents: cleanPercents,
      zoneQuotaPercentsLocked: true,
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
      setZonePercentNotice({
        type: 'ok',
        text: 'تم حفظ واعتماد نسب الحصص % للأركان بنجاح (مجموع النسب = 100%).',
      });
    } catch {
      setZonePercentNotice({
        type: 'ok',
        text: 'تم حفظ نسب الحصص % محلياً وسيتم مزامنتها تلقائياً.',
      });
    } finally {
      setSavingZonePercents(false);
    }
  };

  const handleCycleTotalGenerationChange = (rawVal: string) => {
    setCycleTotalGenDrafts((prev) => ({
      ...prev,
      [cycleTotalKey]: rawVal,
    }));
    const parsed = parseTariffInput(rawVal);
    const totalVal = parsed ?? 0;
    setZoneCycleShareDrafts((prev) => {
      const next = { ...prev };
      for (const z of zones) {
        const pct = resolvedZonePercents[z] ?? 0;
        const share = totalVal > 0 ? roundKwh((totalVal * pct) / 100) : 0;
        next[`${z}_${quotaCycle}`] = String(share);
      }
      return next;
    });
  };

  const handleRecomputeAutoZoneShares = () => {
    const totalVal = effectiveCycleTotalGenKwh;
    setZoneCycleShareDrafts((prev) => {
      const next = { ...prev };
      for (const z of zones) {
        const pct = resolvedZonePercents[z] ?? 0;
        next[`${z}_${quotaCycle}`] = String(
          totalVal > 0 ? roundKwh((totalVal * pct) / 100) : 0,
        );
      }
      return next;
    });
  };

  const handleSaveZoneCycleShares = async () => {
    setSavingZoneShares(true);
    setZoneShareSavedNotice(null);
    const nextCycleShares: Record<string, Record<string, number>> = {
      ...(state.station.zoneCycleGeneratorKwh || {}),
    };

    for (const row of zoneQuotaRows) {
      if (!nextCycleShares[row.zoneName]) {
        nextCycleShares[row.zoneName] = {};
      }
      nextCycleShares[row.zoneName][quotaCycle] = roundKwh(row.shareKwh);
    }

    const nextCycleTotals: Record<string, number> = {
      ...(state.station.zoneCycleTotalGenKwh || {}),
      [cycleTotalKey]: roundKwh(effectiveCycleTotalGenKwh),
    };

    const nextVersion = Math.max(1, (state.station.tariffVersion ?? 0) + 1);
    const nextStation = {
      ...state.station,
      zoneCycleGeneratorKwh: nextCycleShares,
      zoneCycleTotalGenKwh: nextCycleTotals,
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
      setZoneShareSavedNotice(
        quotaSharesMismatch
          ? 'تم الحفظ — تنبيه: مجموع الحصص لا يساوي التوليد الكلي.'
          : `تم حفظ حصص ${quotaCycle === '1-15' ? CYCLE_LABEL_MID : CYCLE_LABEL_END} بنجاح.`,
      );
    } catch {
      setZoneShareSavedNotice('تم حفظ حصص الأركان محلياً.');
    } finally {
      setSavingZoneShares(false);
      setTimeout(() => setZoneShareSavedNotice(null), 3500);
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

  const openAlertsInSettings = () => {
    setActiveScreen('settings');
    setSettingsAlertsOpen(true);
  };

  const navHistoryRef = useRef<
    Array<{
      screen: ManagerScreen;
      lossTab: LossGenTariffTab;
      subView: SubscribersCollectorsView;
    }>
  >([]);
  const prevNavRef = useRef<{
    screen: ManagerScreen;
    lossTab: LossGenTariffTab;
    subView: SubscribersCollectorsView;
  }>({
    screen: 'home',
    lossTab: 'generation',
    subView: 'subscribers',
  });
  const restoringNavRef = useRef(false);

  useEffect(() => {
    const curr = {
      screen: activeScreen,
      lossTab: lossGenTariffTab,
      subView: subColView,
    };
    const prev = prevNavRef.current;
    if (restoringNavRef.current) {
      restoringNavRef.current = false;
      prevNavRef.current = curr;
      return;
    }
    if (
      curr.screen !== prev.screen ||
      curr.lossTab !== prev.lossTab ||
      curr.subView !== prev.subView
    ) {
      navHistoryRef.current = [...navHistoryRef.current.slice(-14), prev];
      prevNavRef.current = curr;
      pushBackGuardSentinel(true);
    }
  }, [activeScreen, lossGenTariffTab, subColView]);

  const managerBackHandlerRef = useRef<() => boolean>(() => false);
  managerBackHandlerRef.current = () => {
    if (previewAlertPhoto) {
      setPreviewAlertPhoto(null);
      return true;
    }
    if (activeScreen === 'home' && homeReceiptsOpen) {
      setHomeReceiptsOpen(false);
      return true;
    }
    if (
      activeScreen === 'loss_gen_tariff' &&
      lossGenTariffTab === 'tariff_generator' &&
      tariffAiAccordionOpen
    ) {
      setTariffAiAccordionOpen(false);
      return true;
    }
    if (activeScreen === 'settings' && (settingsAlertsOpen || settingsGeneralOpen)) {
      setSettingsAlertsOpen(false);
      setSettingsGeneralOpen(false);
      return true;
    }
    const prev = navHistoryRef.current.pop();
    if (prev) {
      restoringNavRef.current = true;
      setActiveScreen(prev.screen);
      setLossGenTariffTab(prev.lossTab);
      setSubColView(prev.subView);
      return true;
    }
    if (activeScreen !== 'home') {
      restoringNavRef.current = true;
      setActiveScreen('home');
      return true;
    }
    return false;
  };

  useEffect(() => {
    registerAppBackHandler(() => managerBackHandlerRef.current());
    return () => registerAppBackHandler(null);
  }, []);

  const aiEnabled = state.station.aiPhotoVerificationEnabled !== false;
  const criticalGenAlertsCount = managerGenNotifications.filter(
    (n) => n.level === 'critical',
  ).length;
  const lossTabBadgeCount = criticalLossZonesCount + criticalGenAlertsCount;

  return (
    <div className="space-y-4 pb-24">
      {/* ================================================================== */}
      {/* SCREEN 1: الرئيسية (Home) — Header + 2x2 Summary + Closed Receipts */}
      {/* ================================================================== */}
      {activeScreen === 'home' && (
        <div className="space-y-4">
          {/* Top Header */}
          <header className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white border border-slate-200 rounded-2xl p-4">
            <div className="min-w-0">
              <h1 className="text-base sm:text-xl font-extrabold text-slate-900 leading-snug break-words">
                لوحة مدير المحطة - {state.station.stationName}
              </h1>
              <p className="text-xs text-slate-600 mt-0.5 leading-relaxed">
                {state.station.licenseStatus === 'active'
                  ? 'النسخة نشطة ومستقلة'
                  : 'النسخة موقوفة من الأدمن المطور'}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => exportStationReportExcel(state)}
                className="min-h-[42px] inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold bg-white border border-slate-300 text-slate-800 rounded-xl hover:bg-slate-50 transition-colors shrink-0 cursor-pointer"
              >
                <Download className="w-4 h-4 text-teal-700 shrink-0" />
                <span>تصدير Excel</span>
              </button>
              {onOpenGuide && (
                <button
                  type="button"
                  onClick={onOpenGuide}
                  className="min-h-[42px] inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold bg-teal-50 border border-teal-200 text-teal-800 rounded-xl hover:bg-teal-100 transition-colors shrink-0 cursor-pointer"
                >
                  <BookOpen className="w-4 h-4 shrink-0" />
                  <span>الدليل</span>
                </button>
              )}
              {onLogout && (
                <button
                  type="button"
                  onClick={onLogout}
                  className="min-h-[42px] inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-xl transition-colors shrink-0 cursor-pointer"
                >
                  <LogOut className="w-4 h-4 shrink-0" />
                  <span>خروج</span>
                </button>
              )}
            </div>
          </header>

          {/* 4 Summary Cards in Strict 2x2 Grid */}
          <section
            aria-label="ملخص مؤشرات المحطة"
            className="rounded-3xl bg-gradient-to-br from-[#062738] via-[#083545] to-[#0F766E] border border-slate-800/30 p-3.5 sm:p-5 text-white shadow-sm"
          >
            <div className="grid grid-cols-2 gap-3">
              {/* 1. إجمالي المشتركين */}
              <div className="rounded-2xl bg-white/10 border border-white/15 p-3.5 sm:p-4 flex flex-col justify-between gap-1.5 min-w-0">
                <span className="text-[11px] sm:text-xs font-semibold text-emerald-100/90 leading-snug break-words">
                  إجمالي المشتركين
                </span>
                <div className="flex flex-wrap items-baseline justify-between gap-1">
                  <span className="text-lg sm:text-2xl font-extrabold text-white font-mono-nums">
                    {metrics.activeSubscribers}
                  </span>
                  <span className="text-[11px] text-emerald-100/75 shrink-0">
                    مشترك
                  </span>
                </div>
              </div>

              {/* 2. المباع مقابل المولد */}
              <div className="rounded-2xl bg-white/10 border border-white/15 p-3.5 sm:p-4 flex flex-col justify-between gap-1.5 min-w-0">
                <span className="text-[11px] sm:text-xs font-semibold text-emerald-100/90 leading-snug break-words">
                  المباع ({formatBillingMonthLabelAr(selectedBillingMonth)})
                </span>
                <div className="min-w-0">
                  <div className="text-lg sm:text-2xl font-extrabold text-white font-mono-nums break-words">
                    {formatKwh(metrics.totalKwhSold)}
                  </div>
                  <div className="text-[11px] text-emerald-100/85 font-mono-nums leading-snug mt-0.5 break-words">
                    {metrics.mainGen > 0
                      ? `المولد: ${formatKwh(metrics.mainGen)}${
                          metrics.lossPercent !== null
                            ? ` · الفاقد ${metrics.lossPercent.toFixed(1)}%`
                            : ''
                        }`
                      : 'لم يسجل توليد بعد'}
                  </div>
                </div>
              </div>

              {/* 3. إجمالي النقد المحصل */}
              <div className="rounded-2xl bg-white/10 border border-white/15 p-3.5 sm:p-4 flex flex-col justify-between gap-1.5 min-w-0">
                <span className="text-[11px] sm:text-xs font-semibold text-emerald-100/90 leading-snug break-words">
                  إجمالي النقد المحصل
                </span>
                <div className="text-lg sm:text-2xl font-extrabold text-emerald-300 font-mono-nums break-words">
                  {formatCompactYer(metrics.totalCollectedCash)}
                </div>
              </div>

              {/* 4. المتأخرات غير المسددة */}
              <div className="rounded-2xl bg-white/10 border border-white/15 p-3.5 sm:p-4 flex flex-col justify-between gap-1.5 min-w-0">
                <span className="text-[11px] sm:text-xs font-semibold text-emerald-100/90 leading-snug break-words">
                  المتأخرات غير المسددة
                </span>
                <div className="min-w-0">
                  <div className="text-lg sm:text-2xl font-extrabold text-rose-200 font-mono-nums break-words">
                    {formatCompactYer(metrics.totalUnpaidDebts)}
                  </div>
                  <div className="text-[10px] text-rose-100/85 font-mono-nums leading-snug mt-0.5 break-words">
                    حالية: {formatCompactYer(managerArrearsSplit.totalCurrentCycleArrearsYer)} · قديمة:{' '}
                    {formatCompactYer(managerArrearsSplit.totalOldArrearsYer)}
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* Manager-Only Generator Meter Reminder Banner on Home */}
          {managerGenNotifications.length > 0 && (
            <section className="space-y-2">
              {managerGenNotifications.slice(0, 2).map((al) => (
                <div
                  key={al.id}
                  className={`rounded-2xl border px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                    al.level === 'critical'
                      ? 'bg-rose-50 border-rose-300 text-rose-950'
                      : al.level === 'warning'
                        ? 'bg-amber-50 border-amber-300 text-amber-950'
                        : 'bg-sky-50 border-sky-300 text-sky-950'
                  }`}
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    {al.level === 'critical' ? (
                      <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
                    ) : (
                      <BellRing className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
                    )}
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs sm:text-sm font-extrabold">{al.title}</div>
                      <div className="text-[11px] leading-relaxed opacity-90">
                        {al.message}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedBillingMonth(al.targetMonthKey);
                      setActiveScreen('loss_gen_tariff');
                      setLossGenTariffTab('generation');
                    }}
                    className="min-h-[38px] px-3.5 py-1.5 text-xs font-bold bg-teal-700 hover:bg-teal-800 text-white rounded-xl whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    إدخال قراءة المولد
                  </button>
                </div>
              ))}
            </section>
          )}

          {/* Foundational Excel Upload / Replace / Delete directly on Home (No restrictions) */}
          <ManagerFoundationalExcelCard
            state={state}
            staffToken={staffToken}
            onUpdateState={onUpdateState}
          />

          {/* Closed-by-Default Synced Receipts Accordion */}
          <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
            <button
              type="button"
              onClick={() => setHomeReceiptsOpen((v) => !v)}
              aria-expanded={homeReceiptsOpen}
              className="w-full min-h-[52px] px-4 py-3 text-right flex items-center justify-between gap-3 hover:bg-slate-50 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2 min-w-0">
                <Banknote className="w-4 h-4 text-teal-700 shrink-0" />
                <span className="text-xs sm:text-sm font-extrabold text-slate-900 leading-snug break-words">
                  سندات القبض المزامنة ({managerAllTimeSummary.dedupedReceipts.length}) — من الأقدم إلى الأحدث
                </span>
              </div>
              <ChevronDown
                className={`w-4 h-4 text-slate-500 shrink-0 transition-transform ${
                  homeReceiptsOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {homeReceiptsOpen && (
              <div className="border-t border-slate-200 max-h-72 overflow-y-auto overflow-x-auto">
                {managerAllTimeSummary.dedupedReceipts.length === 0 ? (
                  <div className="py-6 text-center text-xs text-slate-500">
                    لا توجد سندات قبض مزامنة بعد.
                  </div>
                ) : (
                  <table className="w-full text-xs text-right">
                    <thead className="bg-slate-50 text-slate-600 border-b border-slate-200 sticky top-0">
                      <tr>
                        <th className="py-2 px-3 font-bold">رقم السند</th>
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
                      {managerAllTimeSummary.dedupedReceipts.slice(-50).map((rc) => {
                        const isReversed = managerReversedPaymentIds.has(rc.id);
                        return (
                          <tr
                            key={rc.id}
                            className={rc.isReversal || isReversed ? 'bg-amber-50/50' : ''}
                          >
                            <td className="py-2 px-3 font-mono-nums font-extrabold text-teal-800 whitespace-nowrap">
                              {rc.receiptNumber || rc.id}
                              {rc.isReversal && (
                                <div className="text-[10px] font-bold text-amber-800 mt-0.5">
                                  قيد عكسي
                                </div>
                              )}
                              {!rc.isReversal && isReversed && (
                                <div className="text-[10px] font-bold text-amber-800 mt-0.5">
                                  معكوس
                                </div>
                              )}
                            </td>
                            <td className="py-2 px-3 font-mono-nums text-slate-600 whitespace-nowrap">
                              {new Date(rc.paidAt).toLocaleString('ar-YE')}
                            </td>
                            <td className="py-2 px-3 font-bold text-slate-900">
                              #{rc.subscriberNumber} · {rc.subscriberName || '—'}
                            </td>
                            <td
                              className={`py-2 px-3 font-mono-nums font-extrabold ${
                                rc.isReversal
                                  ? 'text-amber-700'
                                  : isReversed
                                    ? 'text-amber-700 line-through'
                                    : 'text-emerald-700'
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
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {/* ================================================================== */}
      {/* SCREEN 2: التحصيل (Collections) — 7 Collection Cards + 4 Split Cards */}
      {/* ================================================================== */}
      {activeScreen === 'collections' && (
        <section className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-4">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-slate-200 pb-3">
            <div>
              <h1 className="text-base sm:text-lg font-extrabold text-slate-900">
                متابعة تحصيل المحصلين الـ 5 والمحاسب (
                {collectionAllDates ? 'كل الأيام' : collectionDateFilter})
              </h1>
              <p className="text-xs text-slate-500 mt-0.5">
                مزامنة فورية لكل سند قبض دون تكرار مع فصل تحصيل الدورة عن المتأخرات القديمة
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
                className="min-h-[40px] px-2.5 py-1.5 text-xs font-bold font-mono-nums border border-slate-300 rounded-lg bg-white disabled:opacity-50"
              />
              <button
                type="button"
                onClick={() => setCollectionAllDates((v) => !v)}
                className={`min-h-[40px] px-3 py-1.5 text-xs font-bold rounded-lg border cursor-pointer whitespace-nowrap ${
                  collectionAllDates
                    ? 'bg-teal-700 text-white border-teal-700'
                    : 'bg-slate-50 text-slate-800 border-slate-300 hover:bg-slate-100'
                }`}
              >
                {collectionAllDates ? 'عرض اليوم فقط' : 'عرض كل الأيام'}
              </button>
            </div>
          </div>

          {/* 7 Collection Cards: 5 Field Collectors + 1 Office/Accountant (Hamed) + Grand Total */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7 gap-2.5">
            {managerDailySummary.collectorSlots.map((slot) => {
              const isSlot1 = slot.slotNumber === 1;
              const title =
                isSlot1 && isHameedAdadCollectorName(slot.collectorName)
                  ? '1. تحصيل محصل حميد عداعد'
                  : `${slot.slotNumber}. تحصيل ${slot.collectorName}`;
              return (
                <div
                  key={slot.slotNumber}
                  className={`rounded-xl border p-3.5 space-y-1.5 ${
                    isSlot1
                      ? 'bg-teal-50/90 border-teal-300'
                      : 'bg-slate-50 border-slate-200'
                  }`}
                >
                  <div className="text-xs font-bold text-slate-800 leading-snug break-words">
                    {title}
                  </div>
                  <div className="text-lg font-extrabold font-mono-nums text-slate-900">
                    {formatCompactYer(slot.totalYer)}
                  </div>
                  <div className="text-[11px] text-slate-600 font-mono-nums leading-snug">
                    سندات: {slot.receiptsCount} · دورة:{' '}
                    {formatCompactYer(slot.currentCycleYer)}
                  </div>
                </div>
              );
            })}

            <div className="rounded-xl bg-sky-50/70 border border-sky-200 p-3.5 space-y-1.5">
              <div className="text-xs font-extrabold text-sky-900 leading-snug break-words">
                تحصيل {managerDailySummary.accountantName} - محاسب / مكتب
              </div>
              <div className="text-[11px] font-semibold text-sky-700 leading-snug">
                محاسب + محصل مكتبي
              </div>
              <div className="text-lg font-extrabold font-mono-nums text-sky-950">
                {formatCompactYer(managerDailySummary.accountantCashTodayYer)}
              </div>
              <div className="text-[11px] text-sky-800 font-mono-nums leading-snug">
                سندات المكتب: {managerDailySummary.accountantReceiptsCount} · دورة:{' '}
                {formatCompactYer(managerDailySummary.accountantCurrentCycleYer)}
              </div>
              {managerDailySummary.walletsTodayYer > 0 && (
                <div className="text-[11px] text-sky-700 font-mono-nums leading-snug">
                  محافظ وحوالات: {formatCompactYer(managerDailySummary.walletsTodayYer)}
                </div>
              )}
            </div>

            <div className="rounded-xl bg-emerald-700 text-white border border-emerald-800 p-3.5 space-y-1.5 sm:col-span-2 lg:col-span-1">
              <div className="text-xs font-extrabold text-emerald-100 leading-snug">
                7. الإجمالي الكلي
              </div>
              <div className="text-lg sm:text-xl font-extrabold font-mono-nums">
                {formatCompactYer(managerDailySummary.sevenCardTotalYer)}
              </div>
              <div className="text-[11px] text-emerald-100 font-mono-nums leading-snug break-words">
                5 محصلين + {managerDailySummary.accountantName} (مكتب)
              </div>
            </div>
          </div>

          {/* 4 Small Cycle / Arrears Split Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
            <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2.5 flex items-center justify-between gap-2">
              <span className="text-slate-700 font-semibold leading-snug">تحصيل نفس الدورة</span>
              <span className="font-mono-nums font-extrabold text-teal-800 shrink-0">
                {formatCompactYer(managerDailySummary.currentCycleCollectedYer)}
              </span>
            </div>
            <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2.5 flex items-center justify-between gap-2">
              <span className="text-slate-700 font-semibold leading-snug">تحصيل المتأخرات القديمة</span>
              <span className="font-mono-nums font-extrabold text-amber-800 shrink-0">
                {formatCompactYer(managerDailySummary.oldArrearsCollectedYer)}
              </span>
            </div>
            <div className="rounded-xl bg-rose-50/70 border border-rose-200 px-3 py-2.5 flex items-center justify-between gap-2">
              <span className="text-rose-800 font-semibold leading-snug">متأخرات الدورة الحالية</span>
              <span className="font-mono-nums font-extrabold text-rose-900 shrink-0">
                {formatCompactYer(managerArrearsSplit.totalCurrentCycleArrearsYer)}
              </span>
            </div>
            <div className="rounded-xl bg-rose-50/70 border border-rose-200 px-3 py-2.5 flex items-center justify-between gap-2">
              <span className="text-rose-800 font-semibold leading-snug">المتأخرات القديمة المتبقية</span>
              <span className="font-mono-nums font-extrabold text-rose-900 shrink-0">
                {formatCompactYer(managerArrearsSplit.totalOldArrearsYer)}
              </span>
            </div>
          </div>
        </section>
      )}

      {/* ================================================================== */}
      {/* SCREEN 3: الفاقد والتوليد والتعرفة (3 Fixed Top Tabs)              */}
      {/* ================================================================== */}
      {activeScreen === 'loss_gen_tariff' && (
        <div className="space-y-4">
          {/* 3 Fixed Top Tabs */}
          <div
            role="tablist"
            aria-label="أقسام الفاقد والتوليد والتعرفة"
            className="grid grid-cols-3 gap-1.5 bg-white border border-slate-200 rounded-2xl p-1.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={lossGenTariffTab === 'generation'}
              onClick={() => setLossGenTariffTab('generation')}
              className={`min-h-[48px] px-1.5 sm:px-3 py-2 text-[11px] sm:text-sm font-bold rounded-xl transition-colors flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-1.5 text-center leading-tight cursor-pointer ${
                lossGenTariffTab === 'generation'
                  ? 'bg-teal-700 text-white shadow-xs'
                  : 'text-slate-700 hover:bg-slate-100'
              }`}
            >
              <Zap className="w-4 h-4 shrink-0" />
              <span>التوليد</span>
              {criticalGenAlertsCount > 0 && (
                <span className="px-1.5 py-0.5 text-[10px] font-mono-nums rounded bg-rose-600 text-white">
                  {criticalGenAlertsCount}
                </span>
              )}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={lossGenTariffTab === 'zone_loss'}
              onClick={() => setLossGenTariffTab('zone_loss')}
              className={`min-h-[48px] px-1.5 sm:px-3 py-2 text-[11px] sm:text-sm font-bold rounded-xl transition-colors flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-1.5 text-center leading-tight cursor-pointer ${
                lossGenTariffTab === 'zone_loss'
                  ? 'bg-teal-700 text-white shadow-xs'
                  : 'text-slate-700 hover:bg-slate-100'
              }`}
            >
              <BarChart3 className="w-4 h-4 shrink-0" />
              <span>الفاقد حسب الحارة</span>
              {criticalLossZonesCount > 0 && (
                <span className="px-1.5 py-0.5 text-[10px] font-mono-nums rounded bg-rose-600 text-white">
                  {criticalLossZonesCount}
                </span>
              )}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={lossGenTariffTab === 'tariff_generator'}
              onClick={() => setLossGenTariffTab('tariff_generator')}
              className={`min-h-[48px] px-1.5 sm:px-3 py-2 text-[11px] sm:text-sm font-bold rounded-xl transition-colors flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-1.5 text-center leading-tight cursor-pointer ${
                lossGenTariffTab === 'tariff_generator'
                  ? 'bg-teal-700 text-white shadow-xs'
                  : 'text-slate-700 hover:bg-slate-100'
              }`}
            >
              <Settings className="w-4 h-4 shrink-0" />
              <span>التعرفة والمولد</span>
            </button>
          </div>

          {/* TAB 1: التوليد */}
          {lossGenTariffTab === 'generation' && (
            <ManagerGenerationSection
              state={state}
              staffToken={staffToken}
              managerName={managerName}
              managerCode={managerCode}
              zones={zones}
              selectedMonthKey={selectedBillingMonth}
              availableMonths={availableBillingMonths}
              onChangeMonthKey={setSelectedBillingMonth}
              onUpdateState={onUpdateState}
            />
          )}

          {/* TAB 2: الفاقد والحصص حسب الركن / الحارة */}
          {lossGenTariffTab === 'zone_loss' && (
            <div className="space-y-4">
              {/* Isolated Per-Generator Cycle Summary Strip (Mid-Month, End-of-Month, Monthly Bottom) */}
              {generatorLossSummaries.length > 0 && (
                <section className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
                  <div className="text-xs sm:text-sm font-extrabold text-slate-900">
                    ملخص الفاقد المستقل لكل مولد حسب الدورة
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {generatorLossSummaries.map((gs) => (
                      <div
                        key={gs.generatorId}
                        className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 space-y-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-extrabold text-slate-900">
                            {gs.generatorName}
                          </span>
                          <span className="text-[11px] text-slate-600">
                            {gs.subscribersCount} مشترك
                          </span>
                        </div>
                        <div className="grid grid-cols-2 gap-2 text-[11px]">
                          {[
                            { label: CYCLE_LABEL_MID, data: gs.cycle1 },
                            { label: CYCLE_LABEL_END, data: gs.cycle2 },
                          ].map((c) => (
                            <div
                              key={c.label}
                              className="rounded-lg bg-white border border-slate-200 p-2 space-y-0.5"
                            >
                              <div className="font-bold text-slate-700">{c.label}</div>
                              {!c.data.hasGeneration ? (
                                <div className="text-[10px] font-bold text-amber-800">
                                  لم يسجل توليد بعد
                                </div>
                              ) : (
                                <>
                                  <div className="font-mono-nums font-extrabold text-slate-900">
                                    {c.data.lossPercent !== null
                                      ? `${c.data.lossPercent.toFixed(1)}%`
                                      : '—'}
                                  </div>
                                  <div className="text-[10px] font-mono-nums text-slate-500">
                                    فاقد: {formatKwh(c.data.lossKwh)}
                                  </div>
                                </>
                              )}
                            </div>
                          ))}
                        </div>
                        {/* Monthly Loss at Bottom */}
                        <div className="rounded-lg bg-teal-50 border border-teal-200 px-3 py-2 flex items-center justify-between text-[11px]">
                          <span className="font-extrabold text-teal-950">فاقد الشهر</span>
                          {!gs.monthly.hasGeneration ? (
                            <span className="font-bold text-amber-800">لم يسجل توليد بعد</span>
                          ) : (
                            <span className="font-mono-nums font-extrabold text-teal-900">
                              {formatKwh(gs.monthly.lossKwh)}
                              {gs.monthly.lossPercent !== null
                                ? ` (${gs.monthly.lossPercent.toFixed(1)}%)`
                                : ''}
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* Settings: Zone/Corner Quota Percentage % (Auto first time, Editable ONCE) */}
              <section className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-200 pb-3">
                  <div>
                    <h2 className="text-sm sm:text-base font-extrabold text-slate-900">
                      إعدادات الحارات / الأركان — نسبة الحصة % لكل ركن
                    </h2>
                    <p className="text-xs text-slate-600 mt-0.5">
                      أول مرة يحسب النظام النسبة تلقائياً (مباع الركن ÷ مجموع المباع × 100). يسمح للمدير بالتعديل يدوياً مرة واحدة فقط بشرط أن يساوي مجموع النسب 100%.
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <span
                      className={`px-2.5 py-1 rounded-lg text-xs font-mono-nums font-extrabold border ${
                        Math.abs(zonePercentsSum - 100) <= 0.05
                          ? 'bg-emerald-50 text-emerald-900 border-emerald-300'
                          : 'bg-rose-50 text-rose-900 border-rose-300'
                      }`}
                    >
                      المجموع: {zonePercentsSum.toFixed(2)}%
                    </span>
                    <button
                      type="button"
                      disabled={savingZonePercents || isZonePercentsLocked || zones.length === 0}
                      onClick={() => void handleSaveZoneQuotaPercents()}
                      className="min-h-[38px] px-3.5 py-1.5 text-xs font-bold bg-slate-900 hover:bg-slate-800 disabled:bg-slate-300 disabled:text-slate-600 text-white rounded-lg cursor-pointer whitespace-nowrap"
                    >
                      {isZonePercentsLocked
                        ? 'النسب محفوظة ومعتمدة'
                        : savingZonePercents
                          ? 'جاري الحفظ...'
                          : 'حفظ واعتماد النسب (مرة واحدة)'}
                    </button>
                  </div>
                </div>

                {zonePercentNotice && (
                  <div
                    className={`text-xs font-bold rounded-lg px-3 py-2 border ${
                      zonePercentNotice.type === 'ok'
                        ? 'bg-emerald-50 text-emerald-900 border-emerald-200'
                        : 'bg-rose-50 text-rose-900 border-rose-200'
                    }`}
                  >
                    {zonePercentNotice.text}
                  </div>
                )}

                {Math.abs(zonePercentsSum - 100) > 0.05 && (
                  <div className="text-xs font-extrabold text-rose-900 bg-rose-50 border border-rose-300 rounded-lg px-3 py-2">
                    تحذير: مجموع النسب يجب أن يساوي 100% دائماً (المجموع الحالي: {zonePercentsSum.toFixed(2)}%)
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                  {zones.map((z) => {
                    const pctVal = resolvedZonePercents[z] ?? 0;
                    const draftStr =
                      zonePercentDrafts[z] !== undefined ? zonePercentDrafts[z] : String(pctVal);
                    return (
                      <div
                        key={z}
                        className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 flex items-center justify-between gap-3"
                      >
                        <span className="text-xs font-bold text-slate-900 truncate">{z}</span>
                        <div className="flex items-center gap-1 shrink-0">
                          <label className="text-[11px] text-slate-500">نسبة الحصة %</label>
                          <input
                            type="number"
                            min={0}
                            max={100}
                            step="any"
                            dir="ltr"
                            readOnly={isZonePercentsLocked}
                            disabled={isZonePercentsLocked}
                            value={draftStr}
                            onChange={(e) =>
                              setZonePercentDrafts((prev) => ({
                                ...prev,
                                [z]: e.target.value,
                              }))
                            }
                            className={`w-20 min-h-[36px] px-2 py-1 text-xs font-extrabold font-mono-nums border rounded-lg text-center ${
                              isZonePercentsLocked
                                ? 'bg-slate-100 border-slate-200 text-slate-700 cursor-not-allowed'
                                : 'bg-white border-slate-300 text-slate-900'
                            }`}
                          />
                          <span className="text-xs font-bold text-slate-600">%</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* Quotas & Corner Loss Screen */}
              <section className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-4">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-slate-200 pb-3">
                  <div>
                    <h2 className="text-base sm:text-lg font-extrabold text-slate-900 flex items-center gap-2">
                      <BarChart3 className="w-5 h-5 text-teal-700" />
                      شاشة الحصص والفاقد حسب الركن
                    </h2>
                    <p className="text-xs text-slate-600 mt-0.5">
                      أدخل توليد المولد الكلي للدورة فقط فيتوزع تلقائياً: حصة الركن = التوليد الكلي × نسبة الركن ÷ 100 (مع إمكانية تعديل ركن معين يدوياً).
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div className="inline-flex items-center gap-1.5 bg-slate-50 border border-slate-300 rounded-lg px-2.5 min-h-[42px]">
                      <Calendar className="w-4 h-4 text-teal-700 shrink-0" />
                      <select
                        aria-label="الشهر المحاسبي للفاقد"
                        value={selectedBillingMonth}
                        onChange={(e) => setSelectedBillingMonth(e.target.value)}
                        className="bg-transparent text-xs sm:text-sm font-bold text-slate-900 focus:outline-none cursor-pointer"
                      >
                        {availableBillingMonths.map((m) => (
                          <option key={m.key} value={m.key}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <select
                      aria-label="اختيار الدورة للحصص"
                      value={quotaCycle}
                      onChange={(e) => setQuotaCycle(e.target.value as '1-15' | '16-30')}
                      className="min-h-[42px] px-3 py-1.5 text-xs sm:text-sm font-bold border border-slate-300 rounded-lg bg-white"
                    >
                      <option value="1-15">{CYCLE_LABEL_MID}</option>
                      <option value="16-30">{CYCLE_LABEL_END}</option>
                    </select>

                    <button
                      type="button"
                      disabled={savingZoneShares}
                      onClick={() => void handleSaveZoneCycleShares()}
                      className="min-h-[42px] px-4 py-2 text-xs font-bold bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {savingZoneShares ? 'جاري الحفظ...' : 'حفظ الحصص'}
                    </button>
                  </div>
                </div>

                {/* Single Cycle Total Generation Input -> Auto-Distributes Across Corners */}
                <div className="rounded-xl bg-teal-50/70 border border-teal-200 p-3.5 flex flex-col sm:flex-row sm:items-end justify-between gap-3">
                  <div className="flex-1 min-w-0">
                    <label className="block text-xs font-extrabold text-teal-950 mb-1">
                      توليد المولد الكلي لـ {quotaCycle === '1-15' ? CYCLE_LABEL_MID : CYCLE_LABEL_END} (ك.و.س)
                    </label>
                    <input
                      type="number"
                      min={0}
                      step="any"
                      dir="ltr"
                      value={
                        cycleTotalGenDrafts[cycleTotalKey] !== undefined
                          ? cycleTotalGenDrafts[cycleTotalKey]
                          : effectiveCycleTotalGenKwh > 0
                            ? String(effectiveCycleTotalGenKwh)
                            : ''
                      }
                      onChange={(e) => handleCycleTotalGenerationChange(e.target.value)}
                      placeholder="أدخل التوليد الكلي للدورة للتوزيع التلقائي"
                      className="w-full sm:max-w-xs min-h-[42px] px-3 py-2 text-sm font-extrabold font-mono-nums border border-teal-400 rounded-lg bg-white text-slate-900"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={handleRecomputeAutoZoneShares}
                    className="min-h-[40px] px-3 py-1.5 text-xs font-bold bg-white hover:bg-teal-100 text-teal-900 border border-teal-300 rounded-lg whitespace-nowrap cursor-pointer"
                  >
                    إعادة التوزيع التلقائي حسب النسب
                  </button>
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
                        <th className="py-3 px-3 font-bold">الركن / الحارة</th>
                        <th className="py-3 px-3 font-bold">نسبة الحصة %</th>
                        <th className="py-3 px-3 font-bold">المشتركين</th>
                        <th className="py-3 px-3 font-bold">المباع في الركن (ك.و.س)</th>
                        <th className="py-3 px-3 font-bold">حصة المولد (ك.و.س)</th>
                        <th className="py-3 px-3 font-bold">فاقد الركن (ك.و.س)</th>
                        <th className="py-3 px-3 font-bold">النسبة %</th>
                        <th className="py-3 px-3 font-bold">الحالة</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {zoneQuotaRows.map((row) => {
                        const rowHighlight =
                          row.severity === 'critical'
                            ? 'bg-rose-50/70'
                            : row.severity === 'warn'
                              ? 'bg-amber-50/50'
                              : 'hover:bg-slate-50/70';
                        const badgeClass =
                          row.severity === 'waiting'
                            ? 'bg-amber-50 text-amber-900 border-amber-300'
                            : row.severity === 'critical'
                              ? 'bg-rose-100 text-rose-900 border-rose-300'
                              : row.severity === 'warn'
                                ? 'bg-amber-100 text-amber-900 border-amber-300'
                                : 'bg-emerald-100 text-emerald-900 border-emerald-300';
                        const statusLabel = !row.hasShare
                          ? 'لم يسجل توليد بعد'
                          : row.severity === 'critical'
                            ? 'فاقد مرتفع (> 20%)'
                            : row.severity === 'warn'
                              ? 'فاقد متوسط (10% - 20%)'
                              : 'سليم';

                        const draftKey = `${row.zoneName}_${quotaCycle}`;
                        return (
                          <tr key={row.zoneName} className={rowHighlight}>
                            <td className="py-3 px-3 font-bold text-slate-900">{row.zoneName}</td>
                            <td className="py-3 px-3 font-mono-nums font-bold text-teal-800">
                              {row.percent.toFixed(2)}%
                            </td>
                            <td className="py-3 px-3 font-mono-nums text-slate-700">
                              {row.subscribersCount}
                            </td>
                            <td className="py-3 px-3 font-mono-nums font-bold text-slate-900">
                              {formatKwh(row.soldKwh)}
                            </td>
                            <td className="py-3 px-3">
                              <input
                                type="number"
                                min={0}
                                step="any"
                                dir="ltr"
                                value={
                                  zoneCycleShareDrafts[draftKey] !== undefined
                                    ? zoneCycleShareDrafts[draftKey]
                                    : row.shareKwh > 0
                                      ? String(row.shareKwh)
                                      : ''
                                }
                                onChange={(e) =>
                                  setZoneCycleShareDrafts((prev) => ({
                                    ...prev,
                                    [draftKey]: e.target.value,
                                  }))
                                }
                                placeholder="0"
                                className="w-28 min-h-[36px] px-2 py-1 text-xs sm:text-sm font-bold font-mono-nums border border-slate-300 rounded-lg bg-white"
                              />
                            </td>
                            <td className="py-3 px-3 font-mono-nums font-bold text-slate-900">
                              {row.hasShare && row.lossKwh !== null
                                ? formatKwh(row.lossKwh)
                                : '—'}
                            </td>
                            <td
                              className={`py-3 px-3 font-mono-nums font-extrabold ${
                                !row.hasShare
                                  ? 'text-slate-400'
                                  : row.severity === 'critical'
                                    ? 'text-rose-800'
                                    : row.severity === 'warn'
                                      ? 'text-amber-800'
                                      : 'text-emerald-800'
                              }`}
                            >
                              {row.hasShare && row.lossPercent !== null
                                ? `${row.lossPercent.toFixed(1)}%`
                                : '—'}
                            </td>
                            <td className="py-3 px-3">
                              <span
                                className={`inline-flex items-center px-2.5 py-1 rounded-lg border text-xs font-extrabold whitespace-nowrap ${badgeClass}`}
                              >
                                {statusLabel}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                      {zoneQuotaRows.length === 0 && (
                        <tr>
                          <td colSpan={8} className="py-8 text-center text-xs text-slate-500">
                            لا توجد أركان أو حارات مسجلة بعد.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>

                {/* Bottom Sum Verification: مجموع الحصص في الأسفل */}
                <div
                  className={`rounded-xl border p-3.5 space-y-2 ${
                    quotaSharesMismatch
                      ? 'bg-rose-50 border-2 border-rose-400 text-rose-950'
                      : 'bg-slate-50 border-slate-200 text-slate-900'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 text-xs sm:text-sm font-extrabold">
                    <div>
                      مجموع الحصص:{' '}
                      <span className="font-mono-nums">{formatKwh(totalZoneSharesSum)}</span>
                    </div>
                    <div>
                      التوليد الكلي للدورة:{' '}
                      <span className="font-mono-nums">
                        {formatKwh(effectiveCycleTotalGenKwh)}
                      </span>
                    </div>
                  </div>
                  {quotaSharesMismatch ? (
                    <div className="text-xs font-extrabold text-rose-800 flex items-center gap-1.5">
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                      مجموع الحصص لا يساوي التوليد
                    </div>
                  ) : effectiveCycleTotalGenKwh > 0 ? (
                    <div className="text-xs font-bold text-emerald-700">
                      مجموع الحصص يطابق التوليد الكلي للدورة تماماً.
                    </div>
                  ) : null}
                </div>

                {/* Monthly Sum Summary at Bottom (فاقد الشهر = منتصف الشهر + نهاية الشهر) */}
                {zoneQuotaRows.length > 0 && (
                  <div className="rounded-xl bg-teal-50/70 border border-teal-200 p-4 space-y-2">
                    <div className="text-xs sm:text-sm font-extrabold text-teal-950">
                      ملخص فاقد الشهر لكل ركن ({CYCLE_LABEL_MID} + {CYCLE_LABEL_END})
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 text-xs">
                      {zoneQuotaRows.map((row) => (
                        <div
                          key={`${row.zoneName}_monthly`}
                          className="rounded-lg bg-white border border-teal-200/80 p-2.5 space-y-1"
                        >
                          <div className="font-extrabold text-slate-900">{row.zoneName}</div>
                          <div className="flex justify-between text-[11px] text-slate-600 font-mono-nums">
                            <span>{CYCLE_LABEL_MID}: {formatKwh(row.lossC1)}</span>
                            <span>{CYCLE_LABEL_END}: {formatKwh(row.lossC2)}</span>
                          </div>
                          <div className="flex justify-between font-extrabold text-teal-900 border-t border-slate-100 pt-1 font-mono-nums">
                            <span>فاقد الشهر:</span>
                            <span>{formatKwh(row.monthlyLossKwh)}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            </div>
          )}

          {/* TAB 3: التعرفة والمولد */}
          {lossGenTariffTab === 'tariff_generator' && (
            <div className="space-y-4">
              {/* Collapsible Closed-by-Default AI Photo Verification Accordion */}
              <section className="rounded-2xl border border-slate-200 bg-white overflow-hidden">
                <button
                  type="button"
                  aria-expanded={tariffAiAccordionOpen}
                  onClick={() => setTariffAiAccordionOpen((v) => !v)}
                  className="w-full min-h-[52px] px-4 py-3 text-right flex items-center justify-between gap-3 hover:bg-slate-50 transition-colors cursor-pointer"
                >
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <Sparkles className="w-4 h-4 text-teal-700 shrink-0" />
                    <span className="text-xs sm:text-sm font-extrabold text-slate-900 leading-snug">
                      مطابقة صورة العداد مع رقم القراءة
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-lg text-[10px] font-extrabold border whitespace-nowrap shrink-0 ${
                        aiEnabled
                          ? 'bg-emerald-100 text-emerald-900 border-emerald-300'
                          : 'bg-slate-100 text-slate-700 border-slate-300'
                      }`}
                    >
                      {aiEnabled ? 'مفعّل تلقائياً' : 'معطّل مؤقتاً'}
                    </span>
                  </div>
                  <ChevronDown
                    className={`w-4 h-4 text-slate-500 shrink-0 transition-transform ${
                      tariffAiAccordionOpen ? 'rotate-180' : ''
                    }`}
                  />
                </button>

                {tariffAiAccordionOpen && (
                  <div className="border-t border-slate-200 p-4 space-y-3 bg-slate-50/50">
                    <p className="text-xs text-slate-700 leading-relaxed">
                      {aiEnabled
                        ? 'تُقرأ صور العدادات تلقائياً في الخلفية وتُطابق بصمت مع القراءة المدخلة، وتظهر الاختلافات في تقرير المطابقة للمدير فقط دون تنبيه المحصّل أو إيقاف عمله.'
                        : 'المطابقة الآلية لصور العدادات متوقفة حالياً. يمكنك إعادة تفعيلها في أي وقت.'}
                    </p>
                    {aiToggleNotice && (
                      <div className="text-[11px] font-bold text-teal-800 bg-white border border-teal-200 rounded-lg px-2.5 py-1.5">
                        {aiToggleNotice}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={openAlertsInSettings}
                        className="min-h-[40px] px-3.5 py-2 rounded-xl text-xs font-bold bg-emerald-700 hover:bg-emerald-800 text-white cursor-pointer"
                      >
                        عرض تقرير المطابقة ({meterMatches.length})
                      </button>
                      <button
                        type="button"
                        disabled={togglingAiMatch}
                        onClick={() => void handleToggleAiVerification()}
                        className={`min-h-[40px] px-3.5 py-2 rounded-xl text-xs font-bold border transition-colors cursor-pointer disabled:opacity-60 ${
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
                    </div>
                  </div>
                )}
              </section>

              {/* Tariff & Read-Only Auto-Computed Main Generator Settings */}
              <section className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5">
                <h2 className="text-base sm:text-lg font-extrabold text-slate-900 flex items-center gap-2 mb-4">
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
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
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
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                      <label className="block text-xs font-medium text-slate-700">
                        إجمالي توليد المولد الرئيسي لشهر {formatBillingMonthLabelAr(selectedBillingMonth)} (ك.و.س)
                      </label>
                      <button
                        type="button"
                        onClick={() => setLossGenTariffTab('generation')}
                        className="text-xs font-bold text-teal-800 hover:text-teal-950 underline cursor-pointer"
                      >
                        إدخال / تعديل قراءة عداد المولد يدوياً
                      </button>
                    </div>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        readOnly
                        dir="ltr"
                        value={
                          computedMainGenKwh > 0
                            ? String(computedMainGenKwh)
                            : 'لم يسجل توليد بعد'
                        }
                        className="flex-1 min-h-[44px] px-3 py-2 text-base font-bold font-mono-nums border border-slate-200 rounded-lg bg-slate-100 text-slate-800 cursor-not-allowed"
                      />
                      <button
                        type="button"
                        onClick={() => setLossGenTariffTab('generation')}
                        className="min-h-[44px] px-4 py-2 text-xs font-bold bg-teal-700 hover:bg-teal-800 text-white rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        فتح عداد المولد الرئيسي
                      </button>
                    </div>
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
                      className="flex-1 min-w-[140px] min-h-[44px] py-2.5 px-4 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-400 text-white text-sm font-bold rounded-xl transition-colors cursor-pointer"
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
          )}
        </div>
      )}

      {/* ================================================================== */}
      {/* SCREEN 4: المشتركين والمحصلين (3 Buttons ONLY)                    */}
      {/* ================================================================== */}
      {activeScreen === 'subscribers_collectors' && (
        <div className="space-y-4">
          {/* 3 Buttons ONLY */}
          <div className="grid grid-cols-3 gap-1.5 sm:gap-2 bg-white border border-slate-200 rounded-2xl p-1.5">
            <button
              type="button"
              onClick={() => setSubColView('subscribers')}
              className={`min-h-[50px] px-1.5 sm:px-3 py-2 text-[11px] sm:text-sm font-bold rounded-xl transition-colors flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-1.5 text-center leading-tight cursor-pointer ${
                subColView === 'subscribers'
                  ? 'bg-teal-700 text-white shadow-xs'
                  : 'text-slate-700 hover:bg-slate-100'
              }`}
            >
              <Users className="w-4 h-4 shrink-0" />
              <span>
                سجل المشتركين ({reconciledSubscribers.length})
              </span>
            </button>

            <button
              type="button"
              onClick={() => setSubColView('collectors')}
              className={`min-h-[50px] px-1.5 sm:px-3 py-2 text-[11px] sm:text-sm font-bold rounded-xl transition-colors flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-1.5 text-center leading-tight cursor-pointer ${
                subColView === 'collectors'
                  ? 'bg-teal-700 text-white shadow-xs'
                  : 'text-slate-700 hover:bg-slate-100'
              }`}
            >
              <Users className="w-4 h-4 shrink-0" />
              <span>
                إدارة المحصلين ({state.collectors.length})
              </span>
            </button>

            <button
              type="button"
              onClick={() => setSubColView('diesel_profit')}
              className={`min-h-[50px] px-1.5 sm:px-3 py-2 text-[11px] sm:text-sm font-bold rounded-xl transition-colors flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-1.5 text-center leading-tight cursor-pointer ${
                subColView === 'diesel_profit'
                  ? 'bg-teal-700 text-white shadow-xs'
                  : 'text-slate-700 hover:bg-slate-100'
              }`}
            >
              <Flame className="w-4 h-4 shrink-0" />
              <span>الديزل والأرباح</span>
            </button>
          </div>

          {subColView === 'subscribers' && (
            <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
              <div className="p-4 sm:p-5 border-b border-slate-200 space-y-3">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                  <div>
                    <h2 className="text-base sm:text-lg font-extrabold text-slate-900">
                      سجل المشتركين والعدادات ({filteredSubscribers.length})
                      {state.receipts.length > 0 && (
                        <span className="mr-2 text-xs font-semibold text-emerald-700">
                          · سندات القبض: {state.receipts.length}
                        </span>
                      )}
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      مرتّب حسب تسلسل خط السير · يمكن للمدير تعيين المحصّل المسؤول لكل مشترك أو حارة
                    </p>
                  </div>
                  <div className="flex flex-col sm:flex-row sm:items-center gap-2.5 w-full md:w-auto">
                    <div className="relative flex-1 sm:flex-initial">
                      <Search className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="بحث برقم العداد أو الاسم..."
                        className="w-full sm:w-56 min-h-[42px] pr-9 pl-3 py-2 text-sm font-bold placeholder:font-medium border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                      />
                    </div>
                    <select
                      value={zoneFilter}
                      onChange={(e) => setZoneFilter(e.target.value)}
                      className="w-full sm:w-auto min-h-[42px] px-3 py-2 text-sm font-bold border border-slate-300 rounded-lg bg-white"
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

                <div className="space-y-2">
                  {orderedCollectors.length > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-xl p-2.5">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-bold text-slate-700">
                          توزيع جماعي للظاهرين ({filteredSubscribers.length}):
                        </span>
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
                          disabled={
                            !bulkCollectorTarget ||
                            filteredSubscribers.length === 0 ||
                            assigningCollectorId === '__bulk__'
                          }
                          onClick={() =>
                            void handleAssignSubscribersCollector(
                              filteredSubscribers,
                              bulkCollectorTarget,
                            )
                          }
                          className="min-h-[38px] px-3.5 py-1.5 text-xs font-bold bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white rounded-lg cursor-pointer"
                        >
                          {assigningCollectorId === '__bulk__'
                            ? 'جاري التعيين...'
                            : `تعيين (${filteredSubscribers.length}) للمحصّل`}
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-xl p-2.5">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-bold text-slate-700">
                        نظام القراءة للظاهرين ({filteredSubscribers.length}):
                      </span>
                      <select
                        value={bulkReadingTypeTarget}
                        onChange={(e) =>
                          setBulkReadingTypeTarget(
                            e.target.value as '' | 'semi_monthly' | 'monthly',
                          )
                        }
                        className="min-h-[38px] px-2.5 py-1.5 text-xs font-bold border border-slate-300 rounded-lg bg-white"
                      >
                        <option value="">اختر نظام القراءة...</option>
                        <option value="semi_monthly">مرتين بالشهر (منتصف الشهر ونهاية الشهر)</option>
                        <option value="monthly">مرة شهرياً (نهاية الشهر فقط)</option>
                      </select>
                      <button
                        type="button"
                        disabled={
                          !bulkReadingTypeTarget ||
                          filteredSubscribers.length === 0 ||
                          updatingReadingTypeId === '__bulk_type__'
                        }
                        onClick={() =>
                          bulkReadingTypeTarget &&
                          void handleUpdateSubscribersReadingType(
                            filteredSubscribers,
                            bulkReadingTypeTarget,
                          )
                        }
                        className="min-h-[38px] px-3.5 py-1.5 text-xs font-bold bg-slate-800 hover:bg-slate-900 disabled:bg-slate-300 text-white rounded-lg cursor-pointer"
                      >
                        {updatingReadingTypeId === '__bulk_type__'
                          ? 'جاري الحفظ...'
                          : 'تطبيق نظام القراءة'}
                      </button>
                    </div>
                    {assignNotice && (
                      <span className="text-xs font-bold text-teal-800">
                        {assignNotice}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="overflow-x-auto max-h-[60vh] overflow-y-auto">
                <table className="w-full text-sm text-right">
                  <thead className="bg-slate-50 text-slate-600 text-xs border-b border-slate-200 sticky top-0 z-10">
                    <tr>
                      <th className="py-3 px-4 font-medium">رقم المشترك</th>
                      <th className="py-3 px-4 font-medium">رقم العداد</th>
                      <th className="py-3 px-4 font-medium">اسم المشترك</th>
                      <th className="py-3 px-4 font-medium">الحارة / الشارع</th>
                      <th className="py-3 px-4 font-medium">المحصّل المسؤول</th>
                      <th className="py-3 px-4 font-medium">نظام القراءة</th>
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
                        : Math.max(
                            0,
                            Math.round((displayCurr - displayPrev) * 100) / 100,
                          );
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
                        <tr key={sub.id} className="hover:bg-slate-50/70 transition-colors">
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
                          <td className="py-3 px-4 text-slate-700">{sub.zoneStreet}</td>
                          <td className="py-3 px-4">
                            <select
                              aria-label={`تعيين محصّل للمشترك ${sub.subscriberName}`}
                              value={assignedCode}
                              disabled={assigningCollectorId === sub.id}
                              onChange={(e) =>
                                void handleAssignSubscribersCollector(
                                  [sub],
                                  e.target.value,
                                )
                              }
                              className="min-h-[36px] px-2 py-1 text-xs font-bold border border-slate-300 rounded-lg bg-white max-w-[160px]"
                            >
                              <option value="">غير معيّن</option>
                              {orderedCollectors.map((c, idx) => {
                                const codeVal = normalizeCollectorIdentityCode(
                                  c.code || c.id,
                                );
                                return (
                                  <option key={c.id} value={codeVal}>
                                    {idx + 1}. {c.name}
                                  </option>
                                );
                              })}
                            </select>
                          </td>
                          <td className="py-3 px-4">
                            <select
                              aria-label={`نظام قراءة المشترك ${sub.subscriberName}`}
                              value={getEffectiveSubscriberType(sub)}
                              disabled={updatingReadingTypeId === sub.id}
                              onChange={(e) =>
                                void handleUpdateSubscribersReadingType(
                                  [sub],
                                  e.target.value as 'monthly' | 'semi_monthly',
                                )
                              }
                              className="min-h-[36px] px-2 py-1 text-xs font-bold border border-slate-300 rounded-lg bg-white max-w-[140px]"
                            >
                              <option value="semi_monthly">مرتين بالشهر (منتصف ونهاية)</option>
                              <option value="monthly">مرة شهرياً</option>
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
                                قديمة: {formatCompactYer(breakdown.remainingOldArrearsYer)}{' '}
                                · حالية:{' '}
                                {formatCompactYer(breakdown.remainingCurrentCycleArrearsYer)}
                              </div>
                            )}
                            {breakdown.immutableCurrentInvoiceYer > 0 && (
                              <div className="text-[10px] font-sans text-teal-800 font-semibold">
                                الفاتورة (ثابتة):{' '}
                                {formatCompactYer(breakdown.immutableCurrentInvoiceYer)}
                              </div>
                            )}
                            {(() => {
                              const latestRc =
                                latestReceiptBySubscriber.get(sub.id) ??
                                latestReceiptBySubscriber.get(
                                  `meter:${sub.meterNumber}`,
                                );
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
                              aria-label={
                                sub.syncStatus === 'synced' ? 'synced' : 'pending'
                              }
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

          {subColView === 'collectors' && (
            <section className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-4">
              <div>
                <h2 className="text-base sm:text-lg font-extrabold text-slate-900 flex items-center gap-2">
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
                      className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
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
                    لا يوجد محصّلون مرتبطون بهذه المحطة بعد. يمكنك إصدار كود محصّل جديد أدناه.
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
          )}

          {subColView === 'diesel_profit' && (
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
        </div>
      )}

      {/* ================================================================== */}
      {/* SCREEN 5: الإعدادات (Closed-by-Default Accordions Only)             */}
      {/* ================================================================== */}
      {activeScreen === 'settings' && (
        <div className="space-y-3">
          <div className="bg-white border border-slate-200 rounded-2xl px-4 py-3.5">
            <h1 className="text-base sm:text-lg font-extrabold text-slate-900">
              الإعدادات والتنبيهات
            </h1>
            <p className="text-xs text-slate-500 mt-0.5">
              اضغط على أي قسم لفتحه (جميع الأقسام مغلقة افتراضياً لتقليل التمرير)
            </p>
          </div>

          {/* Accordion 1: التنبيهات الفورية ومطابقة الصور (مغلقة افتراضياً) */}
          <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
            <button
              type="button"
              aria-expanded={settingsAlertsOpen}
              onClick={() => setSettingsAlertsOpen((v) => !v)}
              className="w-full min-h-[54px] px-4 py-3 text-right flex items-center justify-between gap-3 hover:bg-slate-50 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2 min-w-0">
                <ShieldAlert className="w-4 h-4 text-rose-700 shrink-0" />
                <span className="text-xs sm:text-sm font-extrabold text-slate-900 leading-snug">
                  التنبيهات الفورية ومطابقة الصور
                </span>
                {pendingAlertsCount > 0 && (
                  <span
                    className={`px-2 py-0.5 text-[11px] font-mono-nums font-bold rounded ${
                      pendingPhotoMismatchCount > 0
                        ? 'bg-rose-600 text-white'
                        : 'bg-amber-100 text-amber-900'
                    }`}
                  >
                    {pendingAlertsCount}
                  </span>
                )}
              </div>
              <ChevronDown
                className={`w-4 h-4 text-slate-500 shrink-0 transition-transform ${
                  settingsAlertsOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {settingsAlertsOpen && (
              <div className="border-t border-slate-200 p-4 sm:p-5 space-y-5">
                {/* Secret Manager-Only Daily Reading Match Report */}
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 pb-3">
                    <div>
                      <h2 className="text-sm sm:text-base font-extrabold text-slate-900 flex items-center gap-2">
                        <Sparkles className="w-4 h-4 text-teal-700" />
                        مطابقة القراءات ({meterMatches.length})
                      </h2>
                      <p className="text-xs text-slate-600 mt-0.5">
                        تقرير سري خاص بمدير المحطة لمطابقة صور العدادات مع الأرقام المدخلة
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
                    <div className="py-5 text-center text-xs text-slate-500 bg-white border border-slate-200 rounded-xl">
                      {meterMatches.length === 0
                        ? 'لا توجد نتائج مطابقة مسجلة في التقرير بعد.'
                        : 'لا توجد حالات اختلاف بين الصور والقراءات المدخلة.'}
                    </div>
                  ) : (
                    <div className="space-y-2.5 max-h-80 overflow-y-auto">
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
                            </div>
                            <div className="text-xs font-mono-nums text-slate-800 flex flex-wrap gap-3">
                              <span>
                                المدخل: <strong>{m.claimedReading}</strong>
                              </span>
                              <span>
                                قراءة الصورة:{' '}
                                <strong
                                  className={m.matched ? 'text-emerald-800' : 'text-rose-800'}
                                >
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

                {/* Field Alerts Queue */}
                <div className="space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <h3 className="text-sm font-extrabold text-slate-900">
                      تنبيهات القراءات الميدانية ({sortedAlerts.length})
                    </h3>
                    <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start">
                      <button
                        type="button"
                        onClick={() => setAlertFilter('pending')}
                        className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
                          alertFilter === 'pending'
                            ? 'bg-white text-slate-900 shadow-xs'
                            : 'text-slate-600'
                        }`}
                      >
                        بانتظار القرار ({pendingAlertsCount})
                      </button>
                      <button
                        type="button"
                        onClick={() => setAlertFilter('all')}
                        className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer ${
                          alertFilter === 'all'
                            ? 'bg-white text-slate-900 shadow-xs'
                            : 'text-slate-600'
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
                    <div className="py-6 text-center text-xs text-slate-500 border border-slate-200 rounded-xl">
                      {alertFilter === 'pending'
                        ? 'لا توجد تنبيهات معلقة بانتظار المراجعة حالياً.'
                        : 'لا توجد تنبيهات مسجلة حتى الآن.'}
                    </div>
                  ) : (
                    <div className="space-y-3 max-h-96 overflow-y-auto">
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
                                  className="w-full sm:w-28 h-20 rounded-lg overflow-hidden border border-slate-300 bg-slate-900 shrink-0 cursor-pointer relative"
                                >
                                  <img
                                    src={al.photoUrl}
                                    alt={`صورة العداد ${al.meterNumber}`}
                                    referrerPolicy="no-referrer"
                                    className="w-full h-full object-cover"
                                  />
                                  <span className="absolute bottom-1 right-1 bg-slate-900/80 text-white text-[10px] px-1.5 py-0.5 rounded">
                                    تكبير
                                  </span>
                                </button>
                              ) : isManualNoPhoto ? (
                                <div className="w-full sm:w-32 h-20 rounded-lg border border-amber-300 bg-white p-2 flex flex-col items-center justify-center text-center gap-1 text-[11px] font-bold text-amber-900 shrink-0">
                                  <AlertTriangle className="w-4 h-4 text-amber-600" />
                                  <span>بدون صورة</span>
                                </div>
                              ) : (
                                <div className="w-full sm:w-32 h-20 rounded-lg border border-slate-200 bg-white p-2 flex flex-col items-center justify-center text-center gap-1 text-[11px] text-slate-500 shrink-0">
                                  <HardDrive className="w-4 h-4 text-teal-700" />
                                  <span>محفوظة بهاتف المحصّل</span>
                                </div>
                              )}

                              <div className="space-y-1 min-w-0">
                                <div className="flex flex-wrap items-center gap-2 text-xs">
                                  {isAiMismatch ? (
                                    <span className="px-2 py-0.5 rounded bg-rose-700 text-white font-extrabold">
                                      عدم مطابقة صورة العداد
                                    </span>
                                  ) : isManualNoPhoto ? (
                                    <span className="font-bold text-amber-950">
                                      اعتماد يدوي بدون صورة
                                    </span>
                                  ) : isHighConsumption ? (
                                    <span className="font-bold text-amber-900">
                                      استهلاك يتجاوز 3 أضعاف المتوسط
                                    </span>
                                  ) : al.alertType === 'lower_reading' ? (
                                    <span className="font-bold text-rose-900">
                                      قراءة أقل من السابقة —{' '}
                                      {al.lowerReadingReason
                                        ? LOWER_REASON_AR[al.lowerReadingReason]
                                        : 'بحاجة مراجعة'}
                                    </span>
                                  ) : (
                                    <span className="font-bold text-slate-800">
                                      سجل مراجعة قراءة سابقة
                                    </span>
                                  )}
                                  <span className="text-slate-400">·</span>
                                  <span className="text-slate-600 font-mono-nums">
                                    {new Date(al.createdAt).toLocaleString('ar-YE')}
                                  </span>
                                </div>
                                <div className="text-sm font-bold text-slate-900">
                                  {al.subscriberName} (عداد{' '}
                                  <span className="font-mono-nums">{al.meterNumber}</span>) ·{' '}
                                  {al.collectorName}
                                </div>
                                <div className="text-xs font-mono-nums text-slate-800">
                                  السابقة: {al.previousReading} · المدخلة: {al.editedReading}
                                  {typeof al.aiDetectedReading === 'number' &&
                                    ` · قراءة الصورة: ${al.aiDetectedReading}`}
                                </div>
                                {isResolved && (
                                  <div className="text-xs font-bold text-teal-800">
                                    تم الاطلاع ({al.resolvedBy || 'المدير'})
                                  </div>
                                )}
                              </div>
                            </div>

                            {!isResolved && (
                              <button
                                type="button"
                                disabled={resolvingId === al.id}
                                onClick={() => void handleAcknowledgeAlert(al)}
                                className="min-h-[40px] px-4 py-2 text-xs font-bold bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white rounded-lg inline-flex items-center justify-center gap-1.5 cursor-pointer shrink-0 self-start"
                              >
                                <Check className="w-4 h-4" />
                                تم الاطلاع
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Permanent Alerts History */}
                <div className="pt-4 border-t border-slate-200 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                      <Clock className="w-4 h-4 text-teal-700" />
                      سجل التنبيهات الدائم ({alertsHistory.length})
                    </h3>
                  </div>
                  {alertsHistory.length === 0 ? (
                    <div className="py-5 text-center text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-xl">
                      لا توجد تنبيهات مسجلة في السجل الدائم بعد.
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden bg-white max-h-64 overflow-y-auto">
                      {alertsHistory.map((item) => (
                        <div
                          key={item.id}
                          className="px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                        >
                          <div className="space-y-0.5 min-w-0">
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
                                {item.zoneName}
                              </span>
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
              </div>
            )}
          </section>

          {/* Accordion 2: إعدادات عامة أخرى (مغلقة افتراضياً) */}
          <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
            <button
              type="button"
              aria-expanded={settingsGeneralOpen}
              onClick={() => setSettingsGeneralOpen((v) => !v)}
              className="w-full min-h-[54px] px-4 py-3 text-right flex items-center justify-between gap-3 hover:bg-slate-50 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2 min-w-0">
                <Settings className="w-4 h-4 text-teal-700 shrink-0" />
                <span className="text-xs sm:text-sm font-extrabold text-slate-900 leading-snug">
                  إعدادات عامة أخرى (الوضع التجريبي وبيانات المحطة)
                </span>
              </div>
              <ChevronDown
                className={`w-4 h-4 text-slate-500 shrink-0 transition-transform ${
                  settingsGeneralOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {settingsGeneralOpen && (
              <div className="border-t border-slate-200 p-4 space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                  <div className="rounded-xl bg-slate-50 border border-slate-200 p-3">
                    <div className="text-slate-500">معرف المحطة</div>
                    <div className="font-mono-nums font-bold text-slate-900 mt-0.5 break-all">
                      {state.station.stationId}
                    </div>
                  </div>
                  <div className="rounded-xl bg-slate-50 border border-slate-200 p-3">
                    <div className="text-slate-500">حالة الترخيص</div>
                    <div className="font-bold text-teal-800 mt-0.5">
                      {state.station.licenseStatus === 'active' ? 'نشطة' : 'موقوفة'}
                    </div>
                  </div>
                  <div className="rounded-xl bg-slate-50 border border-slate-200 p-3">
                    <div className="text-slate-500">حالة المزامنة</div>
                    <div className="font-bold text-slate-900 mt-0.5">
                      {isOnline && metrics.pendingSyncCount === 0
                        ? 'مزامنة مكتملة'
                        : `قيد الانتظار (${metrics.pendingSyncCount})`}
                    </div>
                  </div>
                </div>

                <ManagerTestAndFoundationalCard
                  state={state}
                  staffToken={staffToken}
                  managerName={managerName}
                  onUpdateState={onUpdateState}
                />
              </div>
            )}
          </section>
        </div>
      )}

      {/* ================================================================== */}
      {/* FIXED BOTTOM NAVIGATION — 5 Independent Screens                    */}
      {/* ================================================================== */}
      <nav
        aria-label="التنقل الرئيسي لمدير المحطة"
        className="fixed bottom-0 inset-x-0 z-30 safe-bottom bg-white/95 backdrop-blur-md border-t border-slate-200 shadow-[0_-4px_18px_rgba(15,23,42,0.06)]"
      >
        <div className="max-w-7xl mx-auto grid grid-cols-5">
          {[
            {
              id: 'home' as ManagerScreen,
              label: 'الرئيسية',
              icon: Home,
              badge: 0,
            },
            {
              id: 'collections' as ManagerScreen,
              label: 'التحصيل',
              icon: Banknote,
              badge: 0,
            },
            {
              id: 'loss_gen_tariff' as ManagerScreen,
              label: 'الفاقد والتوليد والتعرفة',
              icon: BarChart3,
              badge: lossTabBadgeCount,
            },
            {
              id: 'subscribers_collectors' as ManagerScreen,
              label: 'المشتركين والمحصلين',
              icon: Users,
              badge: 0,
            },
            {
              id: 'settings' as ManagerScreen,
              label: 'الإعدادات',
              icon: Settings,
              badge: pendingAlertsCount,
            },
          ].map((item) => {
            const Icon = item.icon;
            const active = activeScreen === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveScreen(item.id)}
                className={`relative min-h-[58px] px-1 py-1.5 flex flex-col items-center justify-center gap-0.5 transition-colors cursor-pointer ${
                  active
                    ? 'text-teal-700 bg-teal-50/70'
                    : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                }`}
              >
                {active && (
                  <span className="absolute top-0 inset-x-3 h-0.5 bg-teal-700 rounded-b" />
                )}
                <div className="relative">
                  <Icon className="w-5 h-5" />
                  {item.badge > 0 && (
                    <span className="absolute -top-1.5 -left-2.5 min-w-[16px] h-4 px-1 rounded-full bg-rose-600 text-white text-[10px] font-mono-nums font-bold inline-flex items-center justify-center">
                      {item.badge}
                    </span>
                  )}
                </div>
                <span className="text-[10px] sm:text-xs font-bold leading-tight text-center break-words">
                  {item.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>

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
