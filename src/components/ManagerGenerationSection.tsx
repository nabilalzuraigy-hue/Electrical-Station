import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BellRing,
  Calendar,
  Check,
  Clock,
  Edit3,
  Lock,
  Plus,
  Trash2,
  Zap,
} from 'lucide-react';
import {
  CYCLE_LABEL_END,
  CYCLE_LABEL_MID,
  computeCycleGeneration,
  computeGeneratorLossSummaries,
  computeTotalMonthlyGenerationFromGenerators,
  createEmptyGenerator,
  evaluateManagerGenerationNotifications,
  formatBillingMonthLabelAr,
  getCycleDisplayLabel,
  getDefaultActiveBillingMonthKey,
  getGeneratorCycleEntryForMonth,
  getWindowStatusSummary,
  resolveGeneratorCycleStartInfo,
  roundKwh,
  setGeneratorCycleEntryForMonth,
  synchronizeGeneratorCarryover,
} from '../lib/generationLoss';
import { formatKwh } from '../lib/formatters';
import {
  saveStationLocalState,
  saveStationTariffInCloud,
  type StationLocalState,
} from '../lib/offlineDb';
import type { GeneratorCycleKey, StationGenerator } from '../types/station';

interface ManagerGenerationSectionProps {
  state: StationLocalState;
  staffToken: string;
  managerName: string;
  managerCode?: string;
  zones: string[];
  selectedMonthKey: string;
  availableMonths: Array<{ key: string; label: string }>;
  onChangeMonthKey: (monthKey: string) => void;
  onUpdateState: (next: StationLocalState) => void;
}

function normalizeNumInput(raw: string): string {
  return raw
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٫,]/g, '.')
    .trim();
}

function parseNullableReading(raw: string): number | null {
  const clean = normalizeNumInput(raw);
  if (!clean) return null;
  const num = Number(clean);
  if (!Number.isFinite(num) || num < 0) return null;
  return roundKwh(num);
}

export const ManagerGenerationSection: React.FC<ManagerGenerationSectionProps> = ({
  state,
  staffToken,
  managerName,
  managerCode,
  zones,
  selectedMonthKey,
  availableMonths,
  onChangeMonthKey,
  onUpdateState,
}) => {
  const [generatorsDraft, setGeneratorsDraft] = useState<StationGenerator[]>(
    () => state.station.generators ?? [],
  );
  const [quickMainDraft, setQuickMainDraft] = useState<StationGenerator>(() =>
    createEmptyGenerator({
      id: 'gen_main_1',
      name: 'المولد الرئيسي للمحطة',
      assignedZones: zones,
    }),
  );
  const [showAddForm, setShowAddForm] = useState(false);
  const [newName, setNewName] = useState('');
  const [newMeter, setNewMeter] = useState('');
  const [newZones, setNewZones] = useState<string[]>([]);
  const [editingGenId, setEditingGenId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(
    null,
  );

  useEffect(() => {
    setGeneratorsDraft(state.station.generators ?? []);
  }, [state.station.generators]);

  const officialSubscribers = useMemo(
    () => state.subscribers.filter((s) => !s.id.startsWith('test_')),
    [state.subscribers],
  );

  const displayedGenerators = useMemo(
    () => (generatorsDraft.length > 0 ? generatorsDraft : [quickMainDraft]),
    [generatorsDraft, quickMainDraft],
  );

  const isUsingVirtualMain = generatorsDraft.length === 0;

  const lossSummaries = useMemo(
    () =>
      computeGeneratorLossSummaries({
        generators: displayedGenerators,
        subscribers: officialSubscribers,
        readings: state.readings,
        targetMonthKey: selectedMonthKey,
      }),
    [displayedGenerators, officialSubscribers, state.readings, selectedMonthKey],
  );

  const lossSummaryById = useMemo(
    () => new Map(lossSummaries.map((s) => [s.generatorId, s])),
    [lossSummaries],
  );

  const managerAlerts = useMemo(
    () =>
      evaluateManagerGenerationNotifications({
        generators: generatorsDraft,
        subscribers: officialSubscribers,
        readings: state.readings,
        mainGeneratorKwh: state.station.mainGeneratorKwh,
      }),
    [generatorsDraft, officialSubscribers, state.readings, state.station.mainGeneratorKwh],
  );

  const windowStatus = useMemo(() => getWindowStatusSummary(), []);

  const totalMonthlyKwh = useMemo(
    () => computeTotalMonthlyGenerationFromGenerators(displayedGenerators, selectedMonthKey),
    [displayedGenerators, selectedMonthKey],
  );

  const defaultMonthKey = useMemo(
    () =>
      getDefaultActiveBillingMonthKey({
        readings: state.readings,
        subscribers: officialSubscribers,
        generators: generatorsDraft,
      }),
    [state.readings, officialSubscribers, generatorsDraft],
  );

  const persistGenerators = async (nextList: StationGenerator[], successMsg: string) => {
    setSaving(true);
    setNotice(null);
    const activeTotalKwh = computeTotalMonthlyGenerationFromGenerators(nextList, defaultMonthKey);
    const nextVersion = Math.max(1, (state.station.tariffVersion ?? 0) + 1);
    const nextStation = {
      ...state.station,
      generators: nextList,
      mainGeneratorKwh: activeTotalKwh,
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
            generators: nextList,
            mainGeneratorKwh: activeTotalKwh,
            tariffVersion: Math.max(
              nextVersion,
              cloudRes.station.tariffVersion ?? nextVersion,
            ),
          },
        };
        onUpdateState(syncedState);
        await saveStationLocalState(syncedState);
      }
      setNotice({
        type: 'ok',
        text: cloudRes.ok ? successMsg : `${successMsg} (سيُزامن تلقائياً)`,
      });
    } catch {
      setNotice({ type: 'ok', text: `${successMsg} (محفوظ محلياً)` });
    } finally {
      setSaving(false);
    }
  };

  const handleAddGenerator = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newName.trim().length < 2) {
      setNotice({ type: 'err', text: 'أدخل اسم المولد أولاً (حرفان على الأقل).' });
      return;
    }
    const created = createEmptyGenerator({
      name: newName.trim(),
      meterNumber: newMeter.trim(),
      assignedZones: newZones,
    });
    const nextList = [...generatorsDraft, created];
    setGeneratorsDraft(nextList);
    setNewName('');
    setNewMeter('');
    setNewZones([]);
    setShowAddForm(false);
    await persistGenerators(nextList, `تمت إضافة «${created.name}» بنجاح.`);
  };

  const updateGeneratorList = (updater: (list: StationGenerator[]) => StationGenerator[]) => {
    if (isUsingVirtualMain) {
      setQuickMainDraft((prev) => {
        const nextArr = updater([
          {
            ...prev,
            assignedZones: prev.assignedZones.length > 0 ? prev.assignedZones : zones,
          },
        ]);
        return nextArr[0] ?? prev;
      });
    } else {
      setGeneratorsDraft(updater);
    }
  };

  const handleCycleReadingChange = (
    genId: string,
    cycle: GeneratorCycleKey,
    field: 'startReading' | 'endReading',
    rawVal: string,
  ) => {
    const parsed = parseNullableReading(rawVal);
    updateGeneratorList((prev) =>
      prev.map((g) => {
        if (g.id !== genId) return g;
        const startInfo = resolveGeneratorCycleStartInfo(g, cycle, selectedMonthKey);
        if (field === 'startReading' && !startInfo.isFirstRunEditable) {
          return g;
        }
        const current = getGeneratorCycleEntryForMonth(g, cycle, selectedMonthKey);
        if (current.closed) return g;

        const effectiveStart =
          field === 'startReading'
            ? parsed
            : startInfo.hasCarriedValue
              ? startInfo.startReading
              : current.startReading;
        const nextEntry = {
          ...current,
          startReading: effectiveStart,
          [field]: parsed,
          cycleMonth: selectedMonthKey,
          updatedAt: new Date().toISOString(),
          updatedBy: managerName,
        };
        nextEntry.generationKwh = computeCycleGeneration(nextEntry).generationKwh;
        const updatedGen = setGeneratorCycleEntryForMonth(
          g,
          cycle,
          selectedMonthKey,
          nextEntry,
        );
        return synchronizeGeneratorCarryover(updatedGen, selectedMonthKey);
      }),
    );
  };

  const handleCloseCycle = async (genId: string, cycle: GeneratorCycleKey) => {
    setNotice(null);
    const listBase = isUsingVirtualMain
      ? [
          {
            ...quickMainDraft,
            assignedZones:
              quickMainDraft.assignedZones.length > 0
                ? quickMainDraft.assignedZones
                : zones,
          },
        ]
      : generatorsDraft;

    let errorText: string | null = null;
    const nowIso = new Date().toISOString();

    const nextList = listBase.map((g) => {
      if (g.id !== genId) return g;
      const synced = synchronizeGeneratorCarryover(g, selectedMonthKey);
      const startInfo = resolveGeneratorCycleStartInfo(synced, cycle, selectedMonthKey);
      const entry = getGeneratorCycleEntryForMonth(synced, cycle, selectedMonthKey);
      const effectiveStart =
        startInfo.hasCarriedValue && startInfo.startReading !== null
          ? startInfo.startReading
          : entry.startReading;

      if (entry.endReading === null) {
        errorText = `لم يسجل توليد بعد في «${getCycleDisplayLabel(cycle)}» — أدخل القراءة النهائية أولاً ولا يمكن إقفال الدورة بدونها.`;
        return g;
      }
      if (effectiveStart === null) {
        errorText = `القراءة الابتدائية غير متوفرة بعد في «${getCycleDisplayLabel(cycle)}».`;
        return g;
      }
      if (entry.endReading < effectiveStart) {
        errorText = `في «${g.name}» (${getCycleDisplayLabel(cycle)}): القراءة النهائية أصغر من الابتدائية.`;
        return g;
      }

      const closedEntry = {
        ...entry,
        startReading: effectiveStart,
        generationKwh: roundKwh(entry.endReading - effectiveStart),
        closed: true,
        closedAt: nowIso,
        closedBy: managerName,
        updatedAt: nowIso,
        updatedBy: managerName,
      };
      const updatedGen = setGeneratorCycleEntryForMonth(
        { ...synced, initialStartLocked: true },
        cycle,
        selectedMonthKey,
        closedEntry,
      );
      return synchronizeGeneratorCarryover(updatedGen, selectedMonthKey);
    });

    if (errorText) {
      setNotice({ type: 'err', text: errorText });
      return;
    }

    if (isUsingVirtualMain) {
      setGeneratorsDraft(nextList);
    } else {
      setGeneratorsDraft(nextList);
    }
    await persistGenerators(
      nextList,
      `تم إقفال ${getCycleDisplayLabel(cycle)} لشهر ${formatBillingMonthLabelAr(selectedMonthKey)} ونقل القراءة النهائية تلقائياً للدورة التالية.`,
    );
  };

  const handleToggleZoneForGenerator = (genId: string, zone: string) => {
    updateGeneratorList((prev) =>
      prev.map((g) => {
        if (g.id !== genId) return g;
        const exists = g.assignedZones.includes(zone);
        const nextZones = exists
          ? g.assignedZones.filter((z) => z !== zone)
          : [...g.assignedZones, zone];
        return {
          ...g,
          assignedZones: nextZones,
          updatedAt: new Date().toISOString(),
        };
      }),
    );
  };

  const handleMetaFieldChange = (
    genId: string,
    field: 'name' | 'meterNumber',
    val: string,
  ) => {
    updateGeneratorList((prev) =>
      prev.map((g) =>
        g.id === genId
          ? { ...g, [field]: val, updatedAt: new Date().toISOString() }
          : g,
      ),
    );
  };

  const handleDeleteGenerator = async (genId: string) => {
    if (isUsingVirtualMain) return;
    const nextList = generatorsDraft.filter((g) => g.id !== genId);
    setGeneratorsDraft(nextList);
    setConfirmDeleteId(null);
    await persistGenerators(nextList, 'تم حذف المولد وتحديث إجمالي التوليد.');
  };

  const handleSaveAllGenerators = async () => {
    const rawList = isUsingVirtualMain
      ? [
          {
            ...quickMainDraft,
            assignedZones:
              quickMainDraft.assignedZones.length > 0
                ? quickMainDraft.assignedZones
                : zones,
          },
        ]
      : generatorsDraft;

    const listToSave = rawList.map((g) => {
      let updated = synchronizeGeneratorCarryover(g, selectedMonthKey);
      let shouldLockInitial = Boolean(updated.initialStartLocked);
      for (const cKey of ['1-15', '16-30'] as GeneratorCycleKey[]) {
        const entry = getGeneratorCycleEntryForMonth(updated, cKey, selectedMonthKey);
        if (entry.startReading !== null && entry.endReading !== null) {
          shouldLockInitial = true;
        }
      }
      if (shouldLockInitial && !updated.initialStartLocked) {
        updated = { ...updated, initialStartLocked: true };
      }
      return updated;
    });

    for (const g of listToSave) {
      for (const cKey of ['1-15', '16-30'] as GeneratorCycleKey[]) {
        const entry = getGeneratorCycleEntryForMonth(g, cKey, selectedMonthKey);
        if (
          entry.startReading !== null &&
          entry.endReading !== null &&
          entry.endReading < entry.startReading
        ) {
          setNotice({
            type: 'err',
            text: `في «${g.name}» (${getCycleDisplayLabel(cKey)}): القراءة النهائية أصغر من الابتدائية.`,
          });
          return;
        }
      }
    }

    setGeneratorsDraft(listToSave);
    await persistGenerators(
      listToSave,
      `تم حفظ قراءات عداد المولد لشهر ${formatBillingMonthLabelAr(selectedMonthKey)} وحساب التوليد والفاقد تلقائياً.`,
    );
  };

  const renderCycleCard = (
    gen: StationGenerator,
    cycleKey: GeneratorCycleKey,
    cycleStats: {
      hasGeneration: boolean;
      generationKwh: number;
      soldKwh: number;
      lossKwh: number;
      lossPercent: number | null;
    },
  ) => {
    const cycleTitle = cycleKey === '1-15' ? CYCLE_LABEL_MID : CYCLE_LABEL_END;
    const entry = getGeneratorCycleEntryForMonth(gen, cycleKey, selectedMonthKey);
    const startInfo = resolveGeneratorCycleStartInfo(gen, cycleKey, selectedMonthKey);
    const effectiveStartVal =
      startInfo.hasCarriedValue && startInfo.startReading !== null
        ? startInfo.startReading
        : entry.startReading;
    const isClosed = entry.closed === true;
    const canClose = entry.endReading !== null && effectiveStartVal !== null && !isClosed && !saving;

    return (
      <div className="rounded-xl bg-white border border-slate-200 p-3.5 sm:p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-xs sm:text-sm font-extrabold text-slate-900">
              {cycleTitle}
            </span>
            {isClosed && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold rounded bg-slate-100 text-slate-700 border border-slate-300">
                <Lock className="w-3 h-3" />
                مقفلة
              </span>
            )}
          </div>
          <span
            className={`px-2 py-0.5 text-[11px] font-bold rounded border ${
              cycleStats.hasGeneration
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                : 'bg-amber-50 text-amber-900 border-amber-200'
            }`}
          >
            {cycleStats.hasGeneration
              ? formatKwh(cycleStats.generationKwh)
              : 'لم يسجل توليد بعد'}
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div>
            <div className="flex items-center justify-between gap-1 mb-1">
              <label className="text-[11px] font-bold text-slate-700">
                القراءة الابتدائية {startInfo.isReadOnly ? '(تلقائية للقراءة فقط)' : '(أول تشغيل فقط)'}
              </label>
            </div>
            <input
              type="number"
              min={0}
              step="any"
              dir="ltr"
              readOnly={startInfo.isReadOnly}
              value={effectiveStartVal ?? ''}
              onChange={(e) =>
                handleCycleReadingChange(
                  gen.id,
                  cycleKey,
                  'startReading',
                  e.target.value,
                )
              }
              placeholder={startInfo.isFirstRunEditable ? 'أدخل الابتدائية الأولى' : 'تلقائية'}
              className={`w-full min-h-[40px] px-2.5 py-1.5 text-sm font-bold font-mono-nums border rounded-lg ${
                startInfo.isReadOnly
                  ? 'border-slate-200 bg-slate-100 text-slate-700 cursor-not-allowed'
                  : 'border-teal-400 bg-white text-slate-900'
              }`}
            />
            {startInfo.carriedFromLabel && (
              <div className="text-[10px] text-slate-500 mt-1 leading-snug">
                {startInfo.carriedFromLabel}
              </div>
            )}
          </div>

          <div>
            <label className="block text-[11px] font-bold text-slate-700 mb-1">
              القراءة النهائية {isClosed ? '' : '(أدخل هنا فقط)'}
            </label>
            <input
              type="number"
              min={0}
              step="any"
              dir="ltr"
              disabled={isClosed}
              value={entry.endReading ?? ''}
              onChange={(e) =>
                handleCycleReadingChange(
                  gen.id,
                  cycleKey,
                  'endReading',
                  e.target.value,
                )
              }
              placeholder="أدخل القراءة النهائية"
              className={`w-full min-h-[40px] px-2.5 py-1.5 text-sm font-bold font-mono-nums border rounded-lg ${
                isClosed
                  ? 'border-slate-200 bg-slate-100 text-slate-600 cursor-not-allowed'
                  : 'border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-600'
              }`}
            />
          </div>
        </div>

        <div className="pt-2 border-t border-slate-100 space-y-2">
          <div className="grid grid-cols-3 gap-2 text-center bg-slate-50 rounded-lg p-2">
            <div>
              <div className="text-[10px] text-slate-500">التوليد</div>
              <div className="text-xs font-extrabold font-mono-nums text-slate-900">
                {cycleStats.hasGeneration ? formatKwh(cycleStats.generationKwh) : 'لم يسجل توليد بعد'}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-500">المباع</div>
              <div className="text-xs font-extrabold font-mono-nums text-teal-800">
                {formatKwh(cycleStats.soldKwh)}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-500">فاقد {cycleTitle}</div>
              <div
                className={`text-xs font-extrabold font-mono-nums ${
                  !cycleStats.hasGeneration
                    ? 'text-slate-400'
                    : (cycleStats.lossPercent ?? 0) > 20
                      ? 'text-rose-700'
                      : (cycleStats.lossPercent ?? 0) >= 10
                        ? 'text-amber-700'
                        : 'text-emerald-700'
                }`}
              >
                {cycleStats.hasGeneration
                  ? `${formatKwh(cycleStats.lossKwh)}${
                      cycleStats.lossPercent !== null ? ` (${cycleStats.lossPercent.toFixed(1)}%)` : ''
                    }`
                  : '—'}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2">
            {entry.endReading === null ? (
              <span className="text-[11px] font-bold text-amber-800">
                لم يسجل توليد بعد — يجب إدخال النهائية قبل إقفال الدورة
              </span>
            ) : isClosed ? (
              <span className="text-[11px] font-bold text-emerald-700">
                تم إقفال الدورة وترحيل القراءة النهائية تلقائياً للدورة التالية
              </span>
            ) : (
              <span className="text-[11px] text-slate-600">
                جاهز لإقفال الدورة وترحيل النهائية
              </span>
            )}

            <button
              type="button"
              disabled={!canClose}
              onClick={() => void handleCloseCycle(gen.id, cycleKey)}
              className="min-h-[36px] px-3 py-1.5 text-xs font-bold rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer bg-slate-900 hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-500 disabled:cursor-not-allowed text-white transition-colors"
            >
              <Lock className="w-3.5 h-3.5" />
              {isClosed ? 'مقفلة' : 'إقفال الدورة'}
            </button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* Single Manager-Only Alert (only days 13-16 or 28-31) */}
      {managerAlerts.length > 0 && (
        <div className="space-y-2">
          {managerAlerts.map((al) => (
            <div
              key={al.id}
              className="rounded-xl border px-4 py-3 flex items-start gap-3 bg-amber-50 border-amber-300 text-amber-950"
            >
              <BellRing className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
              <div className="min-w-0 space-y-0.5">
                <div className="text-xs sm:text-sm font-extrabold">{al.title}</div>
                <div className="text-xs font-bold text-amber-900">{al.message}</div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Windows & Non-Blocking Rule Summary */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div className="rounded-xl bg-white border border-slate-200 p-3.5 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-extrabold text-slate-900 flex items-center gap-1.5">
              <Clock className="w-4 h-4 text-teal-700 shrink-0" />
              قراءة عدادات المشتركين (مستمرة بسلاسة)
            </span>
          </div>
          <p className="text-xs text-slate-600 leading-relaxed">
            للمشتركين حقل «القراءة الحالية» فقط وتصبح سابقة تلقائياً. في احتساب الفاقد، تُوزع قراءة المشترك ذي القراءة الواحدة شهرياً بالتساوي 50% لـ {CYCLE_LABEL_MID} و 50% لـ {CYCLE_LABEL_END} مع بقاء فاتورته كاملة في {CYCLE_LABEL_END}.
          </p>
        </div>

        <div className="rounded-xl bg-white border border-slate-200 p-3.5 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-extrabold text-slate-900 flex items-center gap-1.5">
              <Zap className="w-4 h-4 text-teal-700 shrink-0" />
              قراءة عداد المولد (الابتدائية منقولة تلقائياً)
            </span>
            {windowStatus.isMgrWindowOpen && (
              <span className="px-2 py-0.5 text-[10px] font-bold rounded bg-teal-100 text-teal-900 border border-teal-200">
                موعد القراءة
              </span>
            )}
          </div>
          <p className="text-xs text-slate-600 leading-relaxed">
            {windowStatus.managerWindowLabel}. دورة منتصف الشهر: يوم 15 الساعة 11:59 ليلاً — دورة نهاية الشهر: يوم 30 (وإذا الشهر 31 يكون يوم 31، وإذا فبراير يكون يوم 28) الساعة 11:59 ليلاً، سجل العداد وهو شغال.
          </p>
        </div>
      </div>

      {/* Header + Month Selector + Add Generator + Save All */}
      <section className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-slate-200 pb-3">
          <div>
            <h2 className="text-base sm:text-lg font-extrabold text-slate-900 flex items-center gap-2">
              <Zap className="w-5 h-5 text-teal-700" />
              عداد المولد الرئيسي واحتساب الفاقد ({formatBillingMonthLabelAr(selectedMonthKey)})
            </h2>
            <p className="text-xs text-slate-600 mt-0.5">
              إجمالي توليد الشهر المحدد:{' '}
              <strong className="font-mono-nums text-teal-800">
                {totalMonthlyKwh > 0 ? formatKwh(totalMonthlyKwh) : 'لم يسجل توليد بعد'}
              </strong>{' '}
              ({CYCLE_LABEL_MID} + {CYCLE_LABEL_END})
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div className="inline-flex items-center gap-1.5 bg-slate-50 border border-slate-300 rounded-xl px-2.5 min-h-[42px]">
              <Calendar className="w-4 h-4 text-teal-700 shrink-0" />
              <select
                aria-label="الشهر المحاسبي"
                value={selectedMonthKey}
                onChange={(e) => onChangeMonthKey(e.target.value)}
                className="bg-transparent text-xs font-bold text-slate-900 focus:outline-none cursor-pointer"
              >
                {availableMonths.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              onClick={() => setShowAddForm((v) => !v)}
              className="min-h-[42px] px-3.5 py-2 text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-900 border border-slate-300 rounded-xl inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <Plus className="w-4 h-4 text-teal-700" />
              {showAddForm ? 'إغلاق الإضافة' : 'إضافة مولد إضافي'}
            </button>

            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSaveAllGenerators()}
              className="min-h-[42px] px-4 py-2 text-xs font-bold bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white rounded-xl inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <Check className="w-4 h-4" />
              {saving ? 'جاري الحفظ...' : 'حفظ قراءة المولد والفاقد'}
            </button>
          </div>
        </div>

        {notice && (
          <div
            className={`text-xs font-bold rounded-xl px-3.5 py-2.5 border ${
              notice.type === 'ok'
                ? 'bg-emerald-50 text-emerald-900 border-emerald-200'
                : 'bg-rose-50 text-rose-900 border-rose-200'
            }`}
          >
            {notice.text}
          </div>
        )}

        {/* Inline Add Generator Form */}
        {showAddForm && (
          <form
            onSubmit={(e) => void handleAddGenerator(e)}
            className="rounded-xl bg-slate-50 border border-slate-200 p-4 space-y-3"
          >
            <div className="text-xs font-extrabold text-slate-900">
              إضافة مولد جديد مستقل (مع حاراته ومشتركيه)
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">
                  اسم المولد
                </label>
                <input
                  type="text"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="مثال: المولد الرئيسي 2 أو مولد حارة الفلاح"
                  className="w-full min-h-[42px] px-3 py-2 text-sm font-bold border border-slate-300 rounded-lg bg-white"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">
                  رقم عداد المولد (اختياري)
                </label>
                <input
                  type="text"
                  dir="ltr"
                  value={newMeter}
                  onChange={(e) => setNewMeter(e.target.value)}
                  placeholder="GEN-02"
                  className="w-full min-h-[42px] px-3 py-2 text-sm font-bold font-mono-nums border border-slate-300 rounded-lg bg-white"
                />
              </div>
            </div>

            {zones.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-bold text-slate-700">
                  الحارات / الشوارع المغذاة من هذا المولد:
                </div>
                <div className="flex flex-wrap gap-2">
                  {zones.map((z) => {
                    const selected = newZones.includes(z);
                    return (
                      <button
                        key={z}
                        type="button"
                        onClick={() =>
                          setNewZones((prev) =>
                            prev.includes(z)
                              ? prev.filter((item) => item !== z)
                              : [...prev, z],
                          )
                        }
                        className={`min-h-[36px] px-3 py-1 text-xs font-bold rounded-lg border cursor-pointer ${
                          selected
                            ? 'bg-teal-700 text-white border-teal-700'
                            : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                        }`}
                      >
                        {z}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowAddForm(false)}
                className="min-h-[40px] px-3 py-1.5 text-xs font-bold text-slate-700 bg-white border border-slate-300 rounded-lg cursor-pointer"
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={saving}
                className="min-h-[40px] px-4 py-1.5 text-xs font-bold bg-teal-700 hover:bg-teal-800 text-white rounded-lg cursor-pointer"
              >
                إضافة وحفظ المولد
              </button>
            </div>
          </form>
        )}

        {/* Generators List */}
        <div className="space-y-4">
          {displayedGenerators.map((gen) => {
            const summary = lossSummaryById.get(gen.id);
            const c1 = summary?.cycle1 ?? {
              hasGeneration: false,
              generationKwh: 0,
              soldKwh: 0,
              lossKwh: 0,
              lossPercent: null,
              isProvisional: false,
            };
            const c2 = summary?.cycle2 ?? {
              hasGeneration: false,
              generationKwh: 0,
              soldKwh: 0,
              lossKwh: 0,
              lossPercent: null,
              isProvisional: false,
            };
            const cm = summary?.monthly ?? {
              hasGeneration: false,
              isComplete: false,
              generationKwh: 0,
              soldKwh: 0,
              lossKwh: 0,
              lossPercent: null,
            };
            const isEditingMeta = editingGenId === gen.id;

            return (
              <div
                key={gen.id}
                className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 space-y-3.5"
              >
                {/* Generator Header */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-200 pb-3">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm sm:text-base font-extrabold text-slate-900">
                        {gen.name}
                      </span>
                      {isUsingVirtualMain && (
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-teal-50 border border-teal-200 text-teal-900">
                          جاهز للإدخال المباشر
                        </span>
                      )}
                      {gen.meterNumber && (
                        <span
                          dir="ltr"
                          className="text-[11px] font-mono-nums font-bold px-2 py-0.5 rounded bg-white border border-slate-300 text-slate-700"
                        >
                          عداد: {gen.meterNumber}
                        </span>
                      )}
                      <span className="text-[11px] font-bold text-teal-800">
                        · {summary?.subscribersCount ?? 0} مشترك
                        {summary && summary.monthlySubscribersCount > 0
                          ? ` (${summary.semiSubscribersCount} مرتين بالشهر · ${summary.monthlySubscribersCount} شهري)`
                          : ''}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-600">
                      الحارات:{' '}
                      {gen.assignedZones.length > 0
                        ? gen.assignedZones.join('، ')
                        : displayedGenerators.length === 1
                          ? 'جميع الحارات (افتراضي)'
                          : 'غير محدد — اضغط تعديل لاختيار الحارات'}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() =>
                        setEditingGenId((prev) => (prev === gen.id ? null : gen.id))
                      }
                      className="min-h-[38px] px-3 py-1.5 text-xs font-bold bg-white hover:bg-slate-100 text-slate-800 border border-slate-300 rounded-lg inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Edit3 className="w-3.5 h-3.5 text-teal-700" />
                      {isEditingMeta ? 'تم' : 'تعديل الاسم والحارات'}
                    </button>
                    {!isUsingVirtualMain && (
                      confirmDeleteId === gen.id ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => void handleDeleteGenerator(gen.id)}
                            className="min-h-[38px] px-2.5 py-1.5 text-xs font-bold bg-rose-700 text-white rounded-lg cursor-pointer"
                          >
                            تأكيد الحذف
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="min-h-[38px] px-2.5 py-1.5 text-xs font-bold bg-white border border-slate-300 text-slate-700 rounded-lg cursor-pointer"
                          >
                            إلغاء
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(gen.id)}
                          aria-label={`حذف ${gen.name}`}
                          className="min-h-[38px] px-2.5 py-1.5 text-xs font-bold bg-white hover:bg-rose-50 text-rose-700 border border-rose-200 rounded-lg inline-flex items-center cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )
                    )}
                  </div>
                </div>

                {/* Edit Meta Panel */}
                {isEditingMeta && (
                  <div className="rounded-xl bg-white border border-slate-200 p-3 space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 mb-1">
                          اسم المولد
                        </label>
                        <input
                          type="text"
                          value={gen.name}
                          onChange={(e) =>
                            handleMetaFieldChange(gen.id, 'name', e.target.value)
                          }
                          className="w-full min-h-[38px] px-2.5 py-1.5 text-xs font-bold border border-slate-300 rounded-lg"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 mb-1">
                          رقم العداد
                        </label>
                        <input
                          type="text"
                          dir="ltr"
                          value={gen.meterNumber}
                          onChange={(e) =>
                            handleMetaFieldChange(gen.id, 'meterNumber', e.target.value)
                          }
                          className="w-full min-h-[38px] px-2.5 py-1.5 text-xs font-bold font-mono-nums border border-slate-300 rounded-lg"
                        />
                      </div>
                    </div>
                    {zones.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {zones.map((z) => {
                          const active = gen.assignedZones.includes(z);
                          return (
                            <button
                              key={z}
                              type="button"
                              onClick={() => handleToggleZoneForGenerator(gen.id, z)}
                              className={`min-h-[34px] px-2.5 py-1 text-xs font-bold rounded-lg border cursor-pointer ${
                                active
                                  ? 'bg-teal-700 text-white border-teal-700'
                                  : 'bg-slate-50 text-slate-700 border-slate-300'
                              }`}
                            >
                              {z}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* Cycle 1 (Mid-Month) and Cycle 2 (End-of-Month) Side by Side */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {renderCycleCard(gen, '1-15', c1)}
                  {renderCycleCard(gen, '16-30', c2)}
                </div>

                {/* Bottom Full-Width Summary: فاقد الشهر في الأسفل */}
                <div className="rounded-xl bg-teal-50/80 border border-teal-200 p-4 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs sm:text-sm font-extrabold text-teal-950">
                      فاقد الشهر ({formatBillingMonthLabelAr(selectedMonthKey)})
                    </span>
                    <span className="px-2.5 py-0.5 text-[11px] font-bold rounded bg-white text-teal-900 border border-teal-300">
                      {cm.hasGeneration
                        ? cm.isComplete
                          ? 'الدورتان مكتملتان'
                          : 'إجمالي المتاح حالياً'
                        : 'لم يسجل توليد بعد'}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
                    <div className="rounded-lg bg-white border border-teal-200/80 p-2.5">
                      <div className="text-[10px] text-slate-500">توليد الشهر</div>
                      <div className="text-sm font-extrabold font-mono-nums text-slate-900 mt-0.5">
                        {cm.hasGeneration ? formatKwh(cm.generationKwh) : 'لم يسجل توليد بعد'}
                      </div>
                    </div>
                    <div className="rounded-lg bg-white border border-teal-200/80 p-2.5">
                      <div className="text-[10px] text-slate-500">إجمالي المباع</div>
                      <div className="text-sm font-extrabold font-mono-nums text-teal-800 mt-0.5">
                        {formatKwh(roundKwh(c1.soldKwh + c2.soldKwh))}
                      </div>
                    </div>
                    <div className="rounded-lg bg-white border border-teal-200/80 p-2.5">
                      <div className="text-[10px] text-slate-500">فاقد منتصف + نهاية الشهر</div>
                      <div className="text-xs font-bold font-mono-nums text-slate-700 mt-1">
                        {formatKwh(c1.lossKwh)} + {formatKwh(c2.lossKwh)}
                      </div>
                    </div>
                    <div className="rounded-lg bg-white border border-teal-300 p-2.5">
                      <div className="text-[10px] text-teal-900 font-bold">فاقد الشهر</div>
                      <div
                        className={`text-sm font-extrabold font-mono-nums mt-0.5 ${
                          !cm.hasGeneration
                            ? 'text-slate-400'
                            : (cm.lossPercent ?? 0) > 20
                              ? 'text-rose-700'
                              : (cm.lossPercent ?? 0) >= 10
                                ? 'text-amber-700'
                                : 'text-emerald-800'
                        }`}
                      >
                        {cm.hasGeneration
                          ? `${formatKwh(cm.lossKwh)}${
                              cm.lossPercent !== null ? ` (${cm.lossPercent.toFixed(1)}%)` : ''
                            }`
                          : '—'}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
};
