import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  BellRing,
  Calendar,
  Check,
  Clock,
  Edit3,
  Plus,
  Trash2,
  Zap,
} from 'lucide-react';
import {
  computeCycleGeneration,
  computeGeneratorLossSummaries,
  computeTotalMonthlyGenerationFromGenerators,
  createEmptyGenerator,
  evaluateManagerGenerationNotifications,
  formatBillingMonthLabelAr,
  getDefaultActiveBillingMonthKey,
  getGeneratorCycleEntryForMonth,
  getWindowStatusSummary,
  roundKwh,
  setGeneratorCycleEntryForMonth,
} from '../lib/generationLoss';
import { formatKwh } from '../lib/formatters';
import { saveStationLocalState, saveStationTariffInCloud, type StationLocalState } from '../lib/offlineDb';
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
  // Instant ready draft for when station has no generator object yet (zero extra setup barrier)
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
        const nextArr = updater([{ ...prev, assignedZones: prev.assignedZones.length > 0 ? prev.assignedZones : zones }]);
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
        const current = getGeneratorCycleEntryForMonth(g, cycle, selectedMonthKey);
        const nextEntry = {
          ...current,
          [field]: parsed,
          cycleMonth: selectedMonthKey,
          updatedAt: new Date().toISOString(),
          updatedBy: managerName,
        };
        const computed = computeCycleGeneration(nextEntry);
        nextEntry.generationKwh = computed.generationKwh;
        return setGeneratorCycleEntryForMonth(g, cycle, selectedMonthKey, nextEntry);
      }),
    );
  };

  const handleCarryCycle1EndToCycle2Start = (genId: string) => {
    updateGeneratorList((prev) =>
      prev.map((g) => {
        if (g.id !== genId) return g;
        const c1 = getGeneratorCycleEntryForMonth(g, '1-15', selectedMonthKey);
        if (c1.endReading === null) return g;
        const c2 = getGeneratorCycleEntryForMonth(g, '16-30', selectedMonthKey);
        const nextC2 = {
          ...c2,
          startReading: c1.endReading,
          cycleMonth: selectedMonthKey,
          updatedAt: new Date().toISOString(),
          updatedBy: managerName,
        };
        nextC2.generationKwh = computeCycleGeneration(nextC2).generationKwh;
        return setGeneratorCycleEntryForMonth(g, '16-30', selectedMonthKey, nextC2);
      }),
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
    const listToSave = isUsingVirtualMain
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
            text: `في «${g.name}» (${cKey}): القراءة النهائية أصغر من الابتدائية.`,
          });
          return;
        }
      }
    }

    if (isUsingVirtualMain) {
      setGeneratorsDraft(listToSave);
    }
    await persistGenerators(
      listToSave,
      `تم حفظ قراءات عداد المولد لشهر ${formatBillingMonthLabelAr(selectedMonthKey)} وحساب التوليد والفاقد تلقائياً.`,
    );
  };

  return (
    <div className="space-y-4">
      {/* Manager-Only Generation Notifications */}
      {managerAlerts.length > 0 && (
        <div className="space-y-2">
          {managerAlerts.map((al) => (
            <div
              key={al.id}
              className={`rounded-xl border px-4 py-3 flex items-start gap-3 ${
                al.level === 'critical'
                  ? 'bg-rose-50 border-2 border-rose-500 text-rose-950'
                  : al.level === 'warning'
                    ? 'bg-amber-50 border-amber-300 text-amber-950'
                    : 'bg-sky-50 border-sky-300 text-sky-950'
              }`}
            >
              {al.level === 'critical' ? (
                <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
              ) : (
                <BellRing className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
              )}
              <div className="min-w-0 space-y-0.5">
                <div className="text-xs sm:text-sm font-extrabold">{al.title}</div>
                <div className="text-xs leading-relaxed opacity-90">{al.message}</div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Windows & Non-Blocking Rule Summary (Compact 2-Column Strip) */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div className="rounded-xl bg-white border border-slate-200 p-3.5 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-extrabold text-slate-900 flex items-center gap-1.5">
              <Clock className="w-4 h-4 text-teal-700 shrink-0" />
              قراءة عدادات المشتركين (مرنة ومفتوحة دائماً)
            </span>
            {windowStatus.isSubWindowOpen && (
              <span className="px-2 py-0.5 text-[10px] font-bold rounded bg-emerald-100 text-emerald-900 border border-emerald-200">
                فترة الذروة
              </span>
            )}
          </div>
          <p className="text-xs text-slate-600 leading-relaxed">
            لكل مشترك قراءتان شهرياً (منتصف الشهر ~15 ونهايته ~30 — ويمكن الرفع قبلها بسلاسة)، باستثناء من يفضلون قراءة واحدة شهرياً (1-30).
          </p>
        </div>

        <div className="rounded-xl bg-white border border-slate-200 p-3.5 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-extrabold text-slate-900 flex items-center gap-1.5">
              <Zap className="w-4 h-4 text-teal-700 shrink-0" />
              إدخال قراءة عداد المولد للمدير (بلا تعطيل للعمل)
            </span>
            {windowStatus.isMgrWindowOpen && (
              <span className="px-2 py-0.5 text-[10px] font-bold rounded bg-teal-100 text-teal-900 border border-teal-200">
                موعد القراءة
              </span>
            )}
          </div>
          <p className="text-xs text-slate-600 leading-relaxed">
            التنبيه: منتصف الشهر (15–19) ونهاية الشهر (29–4). اعتماد القراءات والسداد يعمل بانسيابية تامة دائماً ويُحسب الفاقد بأثر رجعي فور إدخال المولد.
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
                {totalMonthlyKwh > 0 ? formatKwh(totalMonthlyKwh) : 'لم يُدخل بعد'}
              </strong>{' '}
              (يُجمع من قراءة منتصف الشهر 1-15 + قراءة نهاية الشهر 16-30)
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
                  الحارات / الشوارع المغذاة من هذا المولد (لعزل الفاقد بدقة):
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

        {/* Generators List (Direct Main Generator Card shown immediately even before first save) */}
        <div className="space-y-4">
          {displayedGenerators.map((gen) => {
            const summary = lossSummaryById.get(gen.id);
            const c1Entry = getGeneratorCycleEntryForMonth(gen, '1-15', selectedMonthKey);
            const c2Entry = getGeneratorCycleEntryForMonth(gen, '16-30', selectedMonthKey);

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
                          ? ` (${summary.semiSubscribersCount} مرتين/شهر · ${summary.monthlySubscribersCount} شهري)`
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

                {/* Edit Meta / Zone Mapping Panel */}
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

                {/* 3 Cycles Cards */}
                <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
                  {/* Cycle 1: 1-15 */}
                  <div className="rounded-xl bg-white border border-slate-200 p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-extrabold text-slate-900">
                        منتصف الشهر (1 - 15)
                      </span>
                      <span
                        className={`px-2 py-0.5 text-[11px] font-bold rounded border ${
                          c1.hasGeneration
                            ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                            : 'bg-amber-50 text-amber-900 border-amber-200'
                        }`}
                      >
                        {c1.hasGeneration
                          ? formatKwh(c1.generationKwh)
                          : 'لم يسجل توليد بعد'}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-[10px] font-bold text-slate-600 mb-1">
                          القراءة الابتدائية
                        </label>
                        <input
                          type="number"
                          min={0}
                          step="any"
                          dir="ltr"
                          value={c1Entry.startReading ?? ''}
                          onChange={(e) =>
                            handleCycleReadingChange(
                              gen.id,
                              '1-15',
                              'startReading',
                              e.target.value,
                            )
                          }
                          placeholder="0"
                          className="w-full min-h-[38px] px-2.5 py-1.5 text-sm font-bold font-mono-nums border border-slate-300 rounded-lg"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-bold text-slate-600 mb-1">
                          القراءة النهائية
                        </label>
                        <input
                          type="number"
                          min={0}
                          step="any"
                          dir="ltr"
                          value={c1Entry.endReading ?? ''}
                          onChange={(e) =>
                            handleCycleReadingChange(
                              gen.id,
                              '1-15',
                              'endReading',
                              e.target.value,
                            )
                          }
                          placeholder="0"
                          className="w-full min-h-[38px] px-2.5 py-1.5 text-sm font-bold font-mono-nums border border-slate-300 rounded-lg"
                        />
                      </div>
                    </div>

                    <div className="pt-1 border-t border-slate-100 space-y-1">
                      <div className="flex items-center justify-between text-xs font-mono-nums">
                        <span className="text-slate-600">
                          المباع (1-15): <strong>{formatKwh(c1.soldKwh)}</strong>
                        </span>
                        {c1.hasGeneration && c1.lossPercent !== null ? (
                          <span
                            className={`font-extrabold ${
                              c1.lossPercent > 20
                                ? 'text-rose-700'
                                : c1.lossPercent >= 10
                                  ? 'text-amber-700'
                                  : 'text-emerald-700'
                            }`}
                          >
                            الفاقد: {formatKwh(c1.lossKwh)} ({c1.lossPercent.toFixed(1)}%)
                          </span>
                        ) : (
                          <span className="text-slate-400 font-sans">الفاقد: —</span>
                        )}
                      </div>
                      {c1.isProvisional && c1.hasGeneration && (
                        <div className="text-[10px] text-amber-800">
                          تقديري — يتضمن سحب المشتركين الشهريين قبل قراءة يوم 30
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Cycle 2: 16-30 */}
                  <div className="rounded-xl bg-white border border-slate-200 p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-extrabold text-slate-900">
                        نهاية الشهر (16 - 30)
                      </span>
                      <span
                        className={`px-2 py-0.5 text-[11px] font-bold rounded border ${
                          c2.hasGeneration
                            ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                            : 'bg-amber-50 text-amber-900 border-amber-200'
                        }`}
                      >
                        {c2.hasGeneration
                          ? formatKwh(c2.generationKwh)
                          : 'لم يسجل توليد بعد'}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <div className="flex items-center justify-between mb-1 gap-1">
                          <label className="text-[10px] font-bold text-slate-600">
                            القراءة الابتدائية
                          </label>
                          {c1Entry.endReading !== null && c2Entry.startReading === null && (
                            <button
                              type="button"
                              onClick={() => handleCarryCycle1EndToCycle2Start(gen.id)}
                              className="text-[10px] font-bold text-teal-700 hover:underline inline-flex items-center gap-0.5 cursor-pointer"
                            >
                              <ArrowDown className="w-2.5 h-2.5" />
                              من نهاية 15
                            </button>
                          )}
                        </div>
                        <input
                          type="number"
                          min={0}
                          step="any"
                          dir="ltr"
                          value={c2Entry.startReading ?? ''}
                          onChange={(e) =>
                            handleCycleReadingChange(
                              gen.id,
                              '16-30',
                              'startReading',
                              e.target.value,
                            )
                          }
                          placeholder={
                            c1Entry.endReading !== null
                              ? String(c1Entry.endReading)
                              : '0'
                          }
                          className="w-full min-h-[38px] px-2.5 py-1.5 text-sm font-bold font-mono-nums border border-slate-300 rounded-lg"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-bold text-slate-600 mb-1">
                          القراءة النهائية
                        </label>
                        <input
                          type="number"
                          min={0}
                          step="any"
                          dir="ltr"
                          value={c2Entry.endReading ?? ''}
                          onChange={(e) =>
                            handleCycleReadingChange(
                              gen.id,
                              '16-30',
                              'endReading',
                              e.target.value,
                            )
                          }
                          placeholder="0"
                          className="w-full min-h-[38px] px-2.5 py-1.5 text-sm font-bold font-mono-nums border border-slate-300 rounded-lg"
                        />
                      </div>
                    </div>

                    <div className="pt-1 border-t border-slate-100 space-y-1">
                      <div className="flex items-center justify-between text-xs font-mono-nums">
                        <span className="text-slate-600">
                          المباع (16-30): <strong>{formatKwh(c2.soldKwh)}</strong>
                        </span>
                        {c2.hasGeneration && c2.lossPercent !== null ? (
                          <span
                            className={`font-extrabold ${
                              c2.lossPercent > 20
                                ? 'text-rose-700'
                                : c2.lossPercent >= 10
                                  ? 'text-amber-700'
                                  : 'text-emerald-700'
                            }`}
                          >
                            الفاقد: {formatKwh(c2.lossKwh)} ({c2.lossPercent.toFixed(1)}%)
                          </span>
                        ) : (
                          <span className="text-slate-400 font-sans">الفاقد: —</span>
                        )}
                      </div>
                      {c2.isProvisional && c2.hasGeneration && (
                        <div className="text-[10px] text-amber-800">
                          تقديري — قراءات الشهريين مدمجة في الإجمالي الشهري أدناه
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Cycle 3: Monthly 1-30 Total (Combined Semi-Monthly + Monthly Subscribers) */}
                  <div className="rounded-xl bg-teal-50/70 border border-teal-200 p-3.5 space-y-2.5 flex flex-col justify-between">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-extrabold text-teal-950">
                        الإجمالي الشهري الشامل (1 - 30)
                      </span>
                      <span className="px-2 py-0.5 text-[10px] font-bold rounded bg-white text-teal-900 border border-teal-300">
                        {cm.hasGeneration && !cm.isComplete ? 'جزئي (نصف شهر)' : 'شامل الكل'}
                      </span>
                    </div>

                    <div className="space-y-1">
                      <div className="text-[11px] text-teal-900">
                        مجموع توليد المولد ({formatBillingMonthLabelAr(selectedMonthKey)}):
                      </div>
                      <div className="text-lg font-extrabold font-mono-nums text-teal-950">
                        {cm.hasGeneration
                          ? formatKwh(cm.generationKwh)
                          : 'لم يسجل توليد بعد'}
                      </div>
                    </div>

                    <div className="pt-1 border-t border-teal-200/70 space-y-1">
                      <div className="flex items-center justify-between text-xs font-mono-nums">
                        <span className="text-teal-900">
                          إجمالي المباع: <strong>{formatKwh(cm.soldKwh)}</strong>
                        </span>
                        {cm.hasGeneration && cm.lossPercent !== null ? (
                          <span
                            className={`font-extrabold ${
                              cm.lossPercent > 20
                                ? 'text-rose-700'
                                : cm.lossPercent >= 10
                                  ? 'text-amber-700'
                                  : 'text-emerald-800'
                            }`}
                          >
                            الفاقد: {formatKwh(cm.lossKwh)} ({cm.lossPercent.toFixed(1)}%)
                          </span>
                        ) : (
                          <span className="text-slate-500 font-sans">الفاقد: —</span>
                        )}
                      </div>
                      {cm.hasGeneration && !cm.isComplete && (
                        <div className="text-[10px] text-teal-900">
                          يظهر الفاقد الشهري الشامل بعد تسجيل قراءة الدورة الثانية أيضاً
                        </div>
                      )}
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
