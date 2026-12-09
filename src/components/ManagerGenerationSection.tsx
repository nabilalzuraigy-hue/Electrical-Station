import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BellRing,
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
  getWindowStatusSummary,
  roundKwh,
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
  onUpdateState,
}) => {
  const [generatorsDraft, setGeneratorsDraft] = useState<StationGenerator[]>(
    () => state.station.generators ?? [],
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

  const lossSummaries = useMemo(
    () =>
      computeGeneratorLossSummaries({
        generators: generatorsDraft,
        subscribers: officialSubscribers,
        readings: state.readings,
      }),
    [generatorsDraft, officialSubscribers, state.readings],
  );

  const lossSummaryById = useMemo(
    () => new Map(lossSummaries.map((s) => [s.generatorId, s])),
    [lossSummaries],
  );

  const managerAlerts = useMemo(
    () => evaluateManagerGenerationNotifications(generatorsDraft),
    [generatorsDraft],
  );

  const windowStatus = useMemo(() => getWindowStatusSummary(), []);

  const totalMonthlyKwh = useMemo(
    () => computeTotalMonthlyGenerationFromGenerators(generatorsDraft),
    [generatorsDraft],
  );

  const persistGenerators = async (nextList: StationGenerator[], successMsg: string) => {
    setSaving(true);
    setNotice(null);
    const nextMonthlyTotal = computeTotalMonthlyGenerationFromGenerators(nextList);
    const nextVersion = Math.max(1, (state.station.tariffVersion ?? 0) + 1);
    const nextStation = {
      ...state.station,
      generators: nextList,
      mainGeneratorKwh: nextMonthlyTotal,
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
            mainGeneratorKwh: nextMonthlyTotal,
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

  const handleCycleReadingChange = (
    genId: string,
    cycle: GeneratorCycleKey,
    field: 'startReading' | 'endReading',
    rawVal: string,
  ) => {
    const parsed = parseNullableReading(rawVal);
    setGeneratorsDraft((prev) =>
      prev.map((g) => {
        if (g.id !== genId) return g;
        const current = g.cycles[cycle];
        const nextEntry = {
          ...current,
          [field]: parsed,
          updatedAt: new Date().toISOString(),
          updatedBy: managerName,
        };
        const computed = computeCycleGeneration(nextEntry);
        nextEntry.generationKwh = computed.generationKwh;
        return {
          ...g,
          cycles: {
            ...g.cycles,
            [cycle]: nextEntry,
          },
          updatedAt: new Date().toISOString(),
        };
      }),
    );
  };

  const handleToggleZoneForGenerator = (genId: string, zone: string) => {
    setGeneratorsDraft((prev) =>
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
    setGeneratorsDraft((prev) =>
      prev.map((g) =>
        g.id === genId
          ? { ...g, [field]: val, updatedAt: new Date().toISOString() }
          : g,
      ),
    );
  };

  const handleDeleteGenerator = async (genId: string) => {
    const nextList = generatorsDraft.filter((g) => g.id !== genId);
    setGeneratorsDraft(nextList);
    setConfirmDeleteId(null);
    await persistGenerators(nextList, 'تم حذف المولد وتحديث إجمالي التوليد.');
  };

  const handleSaveAllGenerators = async () => {
    // Validate end >= start where both provided
    for (const g of generatorsDraft) {
      for (const cKey of ['1-15', '16-30'] as GeneratorCycleKey[]) {
        const entry = g.cycles[cKey];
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
    await persistGenerators(
      generatorsDraft,
      'تم حفظ قراءات المولدات وحساب التوليد والفاقد بأثر رجعي تلقائياً.',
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
              فترات قراءة المشتركين (3 أيام مرنة)
            </span>
            {windowStatus.isSubWindowOpen && (
              <span className="px-2 py-0.5 text-[10px] font-bold rounded bg-emerald-100 text-emerald-900 border border-emerald-200">
                مفتوحة الآن
              </span>
            )}
          </div>
          <p className="text-xs text-slate-600">
            الدورة الأولى (1-15): أيام 15، 16، 17 · الدورة الثانية (16-30) والشهرية (1-30): أيام 30 وحتى نهاية يوم 2
          </p>
        </div>

        <div className="rounded-xl bg-white border border-slate-200 p-3.5 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-extrabold text-slate-900 flex items-center gap-1.5">
              <Zap className="w-4 h-4 text-teal-700 shrink-0" />
              فترات إدخال التوليد للمدير فقط (يومان)
            </span>
            {windowStatus.isMgrWindowOpen && (
              <span className="px-2 py-0.5 text-[10px] font-bold rounded bg-teal-100 text-teal-900 border border-teal-200">
                مفتوحة للمدير
              </span>
            )}
          </div>
          <p className="text-xs text-slate-600">
            الدورة الأولى: يومي 18–19 · الدورة الثانية والشهرية: يومي 3–4 (لا يوقف القراءات أو التحصيل؛ يُحسب الفاقد بأثر رجعي)
          </p>
        </div>
      </div>

      {/* Header + Add Generator + Save All */}
      <section className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 pb-3">
          <div>
            <h2 className="text-base sm:text-lg font-extrabold text-slate-900 flex items-center gap-2">
              <Zap className="w-5 h-5 text-teal-700" />
              إدارة المولدات وتوليد الدورات الثلاث ({generatorsDraft.length})
            </h2>
            <p className="text-xs text-slate-600 mt-0.5">
              إجمالي توليد المحطة الشهري التلقائي:{' '}
              <strong className="font-mono-nums text-teal-800">
                {formatKwh(totalMonthlyKwh)}
              </strong>{' '}
              (يُجمع تلقائياً من الدورة الأولى + الثانية)
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowAddForm((v) => !v)}
              className="min-h-[42px] px-3.5 py-2 text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-900 border border-slate-300 rounded-xl inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <Plus className="w-4 h-4 text-teal-700" />
              {showAddForm ? 'إغلاق الإضافة' : 'إضافة مولد'}
            </button>
            {generatorsDraft.length > 0 && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveAllGenerators()}
                className="min-h-[42px] px-4 py-2 text-xs font-bold bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white rounded-xl inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <Check className="w-4 h-4" />
                {saving ? 'جاري الحفظ...' : 'حفظ التوليد والفاقد'}
              </button>
            )}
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
                  placeholder="مثال: المولد الرئيسي 1 أو مولد حارة الفلاح"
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
                  placeholder="GEN-01"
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

        {/* Generators List */}
        {generatorsDraft.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 p-6 text-center space-y-3">
            <div className="text-sm font-bold text-slate-800">
              لم يُضف أي مولد بعد في نظام الدورات الثلاث
            </div>
            <p className="text-xs text-slate-600 max-w-md mx-auto">
              أضف مولداً واحداً أو عدة مولدات، وحدد الحارات الخاصة بكل مولد لحساب توليد الدورات (1-15، 16-30، 1-30) والفاقد دون خلط.
            </p>
            <button
              type="button"
              onClick={() => {
                setNewName('المولد الرئيسي 1');
                setNewZones(zones);
                setShowAddForm(true);
              }}
              className="min-h-[42px] px-4 py-2 text-xs font-bold bg-teal-700 hover:bg-teal-800 text-white rounded-xl inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              إضافة المولد الرئيسي الأول
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            {generatorsDraft.map((gen) => {
              const summary = lossSummaryById.get(gen.id);
              const c1 = summary?.cycle1 ?? {
                hasGeneration: false,
                generationKwh: 0,
                soldKwh: 0,
                lossKwh: 0,
                lossPercent: null,
              };
              const c2 = summary?.cycle2 ?? {
                hasGeneration: false,
                generationKwh: 0,
                soldKwh: 0,
                lossKwh: 0,
                lossPercent: null,
              };
              const cm = summary?.monthly ?? {
                hasGeneration: false,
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
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-600">
                        الحارات:{' '}
                        {gen.assignedZones.length > 0
                          ? gen.assignedZones.join('، ')
                          : generatorsDraft.length === 1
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
                        {isEditingMeta ? 'تم' : 'تعديل الحارات'}
                      </button>
                      {confirmDeleteId === gen.id ? (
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
                          الدورة الأولى (1 - 15)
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
                            value={gen.cycles['1-15'].startReading ?? ''}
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
                            value={gen.cycles['1-15'].endReading ?? ''}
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

                      <div className="pt-1 border-t border-slate-100 flex items-center justify-between text-xs font-mono-nums">
                        <span className="text-slate-600">
                          المباع: <strong>{formatKwh(c1.soldKwh)}</strong>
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
                    </div>

                    {/* Cycle 2: 16-30 */}
                    <div className="rounded-xl bg-white border border-slate-200 p-3.5 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-extrabold text-slate-900">
                          الدورة الثانية (16 - 30)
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
                          <label className="block text-[10px] font-bold text-slate-600 mb-1">
                            القراءة الابتدائية
                          </label>
                          <input
                            type="number"
                            min={0}
                            step="any"
                            dir="ltr"
                            value={gen.cycles['16-30'].startReading ?? ''}
                            onChange={(e) =>
                              handleCycleReadingChange(
                                gen.id,
                                '16-30',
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
                            value={gen.cycles['16-30'].endReading ?? ''}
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

                      <div className="pt-1 border-t border-slate-100 flex items-center justify-between text-xs font-mono-nums">
                        <span className="text-slate-600">
                          المباع: <strong>{formatKwh(c2.soldKwh)}</strong>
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
                    </div>

                    {/* Cycle 3: Monthly 1-30 (Auto-Calculated Read-Only) */}
                    <div className="rounded-xl bg-teal-50/70 border border-teal-200 p-3.5 space-y-2.5 flex flex-col justify-between">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-extrabold text-teal-950">
                          الدورة الشهرية (1 - 30)
                        </span>
                        <span className="px-2 py-0.5 text-[10px] font-bold rounded bg-white text-teal-900 border border-teal-300">
                          حساب تلقائي
                        </span>
                      </div>

                      <div className="space-y-1">
                        <div className="text-[11px] text-teal-900">
                          مجموع توليد الشهر (الأولى + الثانية):
                        </div>
                        <div className="text-lg font-extrabold font-mono-nums text-teal-950">
                          {cm.hasGeneration
                            ? formatKwh(cm.generationKwh)
                            : 'لم يسجل توليد بعد'}
                        </div>
                      </div>

                      <div className="pt-1 border-t border-teal-200/70 flex items-center justify-between text-xs font-mono-nums">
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
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
