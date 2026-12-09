import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Banknote,
  Flame,
  Lock,
  Plus,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import {
  addDieselExpenseInCloud,
  saveStationLocalState,
  type StationLocalState,
} from '../lib/offlineDb';
import { computeDailyReconciliation } from '../lib/accountant';
import { allocatePaymentCycleSplits } from '../lib/reconcileStation';
import { formatCompactYer, formatYer } from '../lib/formatters';
import type { ExpenseCategory } from '../types/station';

interface DieselProfitLossSectionProps {
  state: StationLocalState;
  staffToken: string;
  onUpdateState: (next: StationLocalState) => void;
}

const CATEGORY_LABELS: Record<ExpenseCategory, string> = {
  diesel: 'ديزل / وقود المولد',
  oil_maintenance: 'زيوت وقطع غيار وصيانة',
  salaries: 'رواتب وأجور',
  other: 'مصاريف تشغيلية أخرى',
};

export const DieselProfitLossSection: React.FC<DieselProfitLossSectionProps> = ({
  state,
  staffToken,
  onUpdateState,
}) => {
  const [revenueBasis, setRevenueBasis] = useState<'collected' | 'billed'>(
    'collected',
  );
  const [category, setCategory] = useState<ExpenseCategory>('diesel');
  const [date, setDate] = useState<string>(
    () => new Date().toISOString().slice(0, 10),
  );
  const [litersInput, setLitersInput] = useState('');
  const [pricePerLiterInput, setPricePerLiterInput] = useState('');
  const [amountInput, setAmountInput] = useState('');
  const [noteInput, setNoteInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const expenses = state.expenses ?? [];

  // 1) Independent Revenue Unit (Invoices + Deduped Receipts + Arrears ONLY; zero diesel)
  const revenueUnit = useMemo(() => {
    const rec = computeDailyReconciliation({
      targetDate: 'all',
      receipts: state.receipts,
      payments: state.payments ?? [],
      collectors: state.collectors,
      subscribers: state.subscribers,
      readings: state.readings,
      isTestMode: false,
    });
    const arrearsSplit = allocatePaymentCycleSplits({
      subscribers: state.subscribers,
      readings: state.readings,
      receipts: state.receipts,
      payments: state.payments ?? [],
      isTest: false,
    });
    const totalBilledYer = state.readings
      .filter((r) => r.approvalStatus !== 'rejected' && r.approvalStatus !== 'pending_manager')
      .reduce((sum, r) => sum + Math.max(0, Number(r.currentBillYer) || 0), 0);

    const collectedCashYer = rec.totalTodayYer;
    const totalArrearsYer =
      arrearsSplit.totalCurrentCycleArrearsYer + arrearsSplit.totalOldArrearsYer;
    const activeRevenueYer =
      revenueBasis === 'collected' ? collectedCashYer : totalBilledYer;

    return {
      totalBilledYer,
      collectedCashYer,
      currentCycleCollectedYer: rec.currentCycleCollectedYer,
      oldArrearsCollectedYer: rec.oldArrearsCollectedYer,
      currentCycleArrearsYer: arrearsSplit.totalCurrentCycleArrearsYer,
      oldArrearsYer: arrearsSplit.totalOldArrearsYer,
      totalArrearsYer,
      activeRevenueYer,
      receiptsCount: rec.entriesCount,
    };
  }, [
    state.receipts,
    state.payments,
    state.collectors,
    state.subscribers,
    state.readings,
    revenueBasis,
  ]);

  // 2) Independent Diesel & Expenses Unit (Liters, Liter Price, Expenses ONLY; zero invoices)
  const dieselUnit = useMemo(() => {
    let dieselCostYer = 0;
    let totalLiters = 0;
    let otherExpensesYer = 0;
    let dieselEntriesCount = 0;

    expenses.forEach((exp) => {
      if (exp.category === 'diesel') {
        dieselEntriesCount += 1;
        dieselCostYer += Math.max(0, Number(exp.amountYer) || 0);
        totalLiters += Math.max(0, Number(exp.liters) || 0);
      } else {
        otherExpensesYer += Math.max(0, Number(exp.amountYer) || 0);
      }
    });

    const totalExpensesYer = dieselCostYer + otherExpensesYer;
    const avgCostPerLiter =
      totalLiters > 0 ? Math.round(dieselCostYer / totalLiters) : 0;
    const hasDieselRecorded =
      dieselEntriesCount > 0 || totalLiters > 0 || dieselCostYer > 0;

    return {
      dieselCostYer,
      totalLiters,
      otherExpensesYer,
      totalExpensesYer,
      avgCostPerLiter,
      dieselEntriesCount,
      hasDieselRecorded,
    };
  }, [expenses]);

  // 3) Net Profit Unit (ONLY unit combining Revenues + Diesel/Expenses)
  const profitUnit = useMemo(() => {
    if (!dieselUnit.hasDieselRecorded) {
      return {
        hasDieselRecorded: false,
        netProfitYer: null as number | null,
        profitMarginPct: null as number | null,
      };
    }
    const netProfitYer = revenueUnit.activeRevenueYer - dieselUnit.totalExpensesYer;
    const profitMarginPct =
      revenueUnit.activeRevenueYer > 0
        ? (netProfitYer / revenueUnit.activeRevenueYer) * 100
        : 0;
    return {
      hasDieselRecorded: true,
      netProfitYer,
      profitMarginPct,
    };
  }, [
    dieselUnit.hasDieselRecorded,
    dieselUnit.totalExpensesYer,
    revenueUnit.activeRevenueYer,
  ]);

  const handleLitersOrPriceChange = (nextLiters: string, nextPrice: string) => {
    setLitersInput(nextLiters);
    setPricePerLiterInput(nextPrice);
    const l = Number(nextLiters);
    const p = Number(nextPrice);
    if (
      category === 'diesel' &&
      Number.isFinite(l) &&
      Number.isFinite(p) &&
      l > 0 &&
      p > 0
    ) {
      setAmountInput(String(Math.round(l * p)));
    }
  };

  const handleAddExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const amountVal = Math.round(Number(amountInput) || 0);
    if (amountVal <= 0) {
      setErrorMsg('يرجى إدخال مبلغ صحيح أكبر من الصفر.');
      return;
    }

    const litersVal =
      category === 'diesel' && Number(litersInput) > 0
        ? Number(litersInput)
        : undefined;
    const priceVal =
      category === 'diesel' && Number(pricePerLiterInput) > 0
        ? Number(pricePerLiterInput)
        : undefined;

    setSubmitting(true);
    try {
      const saved = await addDieselExpenseInCloud({
        staffToken,
        stationId: state.station.stationId,
        date,
        category,
        liters: litersVal,
        pricePerLiterYer: priceVal,
        amountYer: amountVal,
        note: noteInput.trim(),
      });
      const nextState: StationLocalState = {
        ...state,
        expenses: [saved, ...expenses],
      };
      await saveStationLocalState(nextState);
      onUpdateState(nextState);
      setLitersInput('');
      setPricePerLiterInput('');
      setAmountInput('');
      setNoteInput('');
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'تعذر تسجيل المصروف في الخادم.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  const isProfit = (profitUnit.netProfitYer ?? 0) >= 0;

  return (
    <div className="space-y-6">
      {/* UNIT 1: Independent Revenues Unit (Invoices + Receipts + Arrears ONLY) */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-slate-200 pb-4">
          <div>
            <h2 className="text-base sm:text-lg font-extrabold text-slate-900 flex items-center gap-2">
              <Banknote className="w-5 h-5 text-teal-700" />
              1. وحدة الإيرادات (مستقلة تماماً)
            </h2>
            <p className="text-xs text-slate-600 mt-1">
              تعتمد حصرياً على الفواتير الصادرة وسندات القبض والمتأخرات دون أي تدخل من حسابات الديزل
            </p>
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start lg:self-auto">
            <button
              type="button"
              onClick={() => setRevenueBasis('collected')}
              className={`px-3 py-1.5 text-xs font-bold rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                revenueBasis === 'collected'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              حسب سندات القبض
            </button>
            <button
              type="button"
              onClick={() => setRevenueBasis('billed')}
              className={`px-3 py-1.5 text-xs font-bold rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                revenueBasis === 'billed'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              حسب الفواتير الصادرة
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="border border-slate-200 rounded-xl p-4 space-y-1">
            <span className="text-xs font-medium text-slate-500">
              إجمالي الفواتير الصادرة (ثابتة)
            </span>
            <div className="text-xl font-extrabold text-slate-900 font-mono-nums">
              {formatCompactYer(revenueUnit.totalBilledYer)}
            </div>
            <div className="text-[11px] text-slate-500">
              لا تتغير الفاتورة بعد السداد
            </div>
          </div>

          <div className="border border-emerald-200 bg-emerald-50/40 rounded-xl p-4 space-y-1">
            <span className="text-xs font-medium text-emerald-800">
              إجمالي سندات القبض ({revenueUnit.receiptsCount})
            </span>
            <div className="text-xl font-extrabold text-emerald-800 font-mono-nums">
              {formatCompactYer(revenueUnit.collectedCashYer)}
            </div>
            <div className="text-[11px] text-emerald-700 font-mono-nums">
              نفس الدورة: {formatCompactYer(revenueUnit.currentCycleCollectedYer)} · قديمة:{' '}
              {formatCompactYer(revenueUnit.oldArrearsCollectedYer)}
            </div>
          </div>

          <div className="border border-rose-200 bg-rose-50/40 rounded-xl p-4 space-y-1">
            <span className="text-xs font-medium text-rose-800">
              المتأخرات القائمة (غير مسددة)
            </span>
            <div className="text-xl font-extrabold text-rose-800 font-mono-nums">
              {formatCompactYer(revenueUnit.totalArrearsYer)}
            </div>
            <div className="text-[11px] text-rose-700 font-mono-nums">
              دورة حالية: {formatCompactYer(revenueUnit.currentCycleArrearsYer)} · قديمة:{' '}
              {formatCompactYer(revenueUnit.oldArrearsYer)}
            </div>
          </div>
        </div>
      </section>

      {/* UNIT 2: Independent Diesel & Operating Expenses Unit (Liters + Price + Expenses ONLY) */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-5">
        <div className="border-b border-slate-200 pb-4">
          <h2 className="text-base sm:text-lg font-extrabold text-slate-900 flex items-center gap-2">
            <Flame className="w-5 h-5 text-amber-600" />
            2. وحدة الديزل والمصاريف (مستقلة تماماً)
          </h2>
          <p className="text-xs text-slate-600 mt-1">
            تعتمد حصرياً على كميات اللترات وسعر اللتر وفواتير الديزل والمصاريف التشغيلية دون أي علاقة بالفواتير أو السندات
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="border border-amber-200 bg-amber-50/40 rounded-xl p-4 space-y-1">
            <span className="text-xs font-medium text-amber-900">
              إجمالي اللترات وتكلفة الديزل
            </span>
            <div className="text-xl font-extrabold text-amber-900 font-mono-nums">
              {formatCompactYer(dieselUnit.dieselCostYer)}
            </div>
            <div className="text-[11px] text-amber-800 font-mono-nums">
              {dieselUnit.totalLiters > 0
                ? `${dieselUnit.totalLiters.toLocaleString('en-US')} لتر · متوسط ${dieselUnit.avgCostPerLiter} ر.ي/لتر`
                : 'لم تسجل لترات ديزل بعد'}
            </div>
          </div>

          <div className="border border-slate-200 rounded-xl p-4 space-y-1">
            <span className="text-xs font-medium text-slate-500">
              مصاريف الصيانة والرواتب والأخرى
            </span>
            <div className="text-xl font-extrabold text-slate-900 font-mono-nums">
              {formatCompactYer(dieselUnit.otherExpensesYer)}
            </div>
            <div className="text-[11px] text-slate-500">
              زيوت، صيانة، رواتب ومصاريف تشغيلية
            </div>
          </div>

          <div className="border border-slate-200 rounded-xl p-4 space-y-1">
            <span className="text-xs font-medium text-slate-500">
              إجمالي تكاليف التشغيل (الديزل + المصاريف)
            </span>
            <div className="text-xl font-extrabold text-rose-800 font-mono-nums">
              {formatCompactYer(dieselUnit.totalExpensesYer)}
            </div>
            <div className="text-[11px] text-slate-500 font-mono-nums">
              عدد القيود المسجلة: {expenses.length}
            </div>
          </div>
        </div>

        {/* Add Diesel / Expense Form */}
        <form
          onSubmit={handleAddExpense}
          className="border border-slate-200 bg-slate-50/70 rounded-xl p-4 space-y-4"
        >
          <div className="text-sm font-bold text-slate-900">
            إضافة فاتورة ديزل أو مصروف تشغيلي جديد
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 items-end">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                البند / الفئة
              </label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value as ExpenseCategory)}
                className="w-full min-h-[46px] px-3 py-2 text-sm font-bold border border-slate-300 rounded-lg bg-white"
              >
                <option value="diesel">ديزل / وقود</option>
                <option value="oil_maintenance">زيوت وصيانة</option>
                <option value="salaries">رواتب وأجور</option>
                <option value="other">مصاريف أخرى</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                التاريخ
              </label>
              <input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="w-full min-h-[46px] px-3 py-2 text-sm font-bold font-mono-nums border border-slate-300 rounded-lg bg-white"
              />
            </div>

            {category === 'diesel' && (
              <>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    الكمية (لتر)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={litersInput}
                    onChange={(e) =>
                      handleLitersOrPriceChange(
                        e.target.value,
                        pricePerLiterInput,
                      )
                    }
                    placeholder="مثال: 1000"
                    className="w-full min-h-[46px] px-3 py-2 text-base font-bold font-mono-nums border border-slate-300 rounded-lg bg-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    سعر اللتر (ر.ي)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={pricePerLiterInput}
                    onChange={(e) =>
                      handleLitersOrPriceChange(litersInput, e.target.value)
                    }
                    placeholder="مثال: 650"
                    className="w-full min-h-[46px] px-3 py-2 text-base font-bold font-mono-nums border border-slate-300 rounded-lg bg-white"
                  />
                </div>
              </>
            )}

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                الإجمالي (ريال يمني)
              </label>
              <input
                type="number"
                min={1}
                required
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                placeholder="المبلغ بالريال"
                className="w-full min-h-[46px] px-3 py-2 text-base font-bold font-mono-nums border border-slate-300 rounded-lg bg-white"
              />
            </div>

            <div
              className={
                category === 'diesel'
                  ? 'sm:col-span-2 lg:col-span-1'
                  : 'sm:col-span-2 lg:col-span-2'
              }
            >
              <label className="block text-xs font-medium text-slate-700 mb-1">
                ملاحظة / البيان
              </label>
              <input
                type="text"
                value={noteInput}
                onChange={(e) => setNoteInput(e.target.value)}
                placeholder="مثال: توريد صهريج ديزل المولد 1"
                className="w-full min-h-[46px] px-3 py-2 text-sm font-bold border border-slate-300 rounded-lg bg-white"
              />
            </div>
          </div>

          {errorMsg && (
            <p className="text-xs text-rose-800 bg-rose-50 border border-rose-200 rounded-lg p-2.5">
              {errorMsg}
            </p>
          )}

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={submitting}
              className="min-h-[44px] px-5 py-2 text-xs font-bold bg-slate-900 hover:bg-slate-800 disabled:bg-slate-300 text-white rounded-lg inline-flex items-center gap-2 whitespace-nowrap cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              {submitting ? 'جاري التسجيل...' : 'تسجيل في دفتر المصاريف'}
            </button>
          </div>
        </form>

        {/* Expenses Ledger Table */}
        <div className="overflow-x-auto border border-slate-200 rounded-xl">
          <table className="w-full text-sm text-right">
            <thead className="bg-slate-50 text-slate-600 text-xs border-b border-slate-200">
              <tr>
                <th className="py-3 px-4 font-medium">التاريخ</th>
                <th className="py-3 px-4 font-medium">البند</th>
                <th className="py-3 px-4 font-medium">الكمية / السعر</th>
                <th className="py-3 px-4 font-medium">المبلغ</th>
                <th className="py-3 px-4 font-medium">البيان</th>
                <th className="py-3 px-4 font-medium text-left">الحماية</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {expenses.map((exp) => (
                <tr key={exp.id} className="hover:bg-slate-50/70">
                  <td className="py-3 px-4 font-mono-nums text-xs text-slate-600">
                    {exp.date}
                  </td>
                  <td className="py-3 px-4 font-bold text-slate-900">
                    {CATEGORY_LABELS[exp.category] || exp.category}
                  </td>
                  <td className="py-3 px-4 font-mono-nums text-xs text-slate-600">
                    {exp.liters
                      ? `${exp.liters} لتر${exp.pricePerLiterYer ? ` × ${exp.pricePerLiterYer} ر.ي` : ''}`
                      : '—'}
                  </td>
                  <td className="py-3 px-4 font-mono-nums font-bold text-rose-800">
                    {formatYer(exp.amountYer)}
                  </td>
                  <td className="py-3 px-4 text-xs text-slate-700">
                    {exp.note || '—'}
                  </td>
                  <td className="py-3 px-4 text-left">
                    <span
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-500"
                      title="المسح مقتصر على الأدمن المطور فقط"
                    >
                      <Lock className="w-3.5 h-3.5 text-slate-400" />
                      محمي (المطور فقط)
                    </span>
                  </td>
                </tr>
              ))}
              {expenses.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-xs text-slate-500">
                    لا توجد مصاريف ديزل أو تشغيل مسجلة حتى الآن.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* UNIT 3: Net Profit Unit (The ONLY unit that combines Revenue & Diesel/Expenses) */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
        <div className="border-b border-slate-200 pb-4">
          <h2 className="text-base sm:text-lg font-extrabold text-slate-900 flex items-center gap-2">
            {isProfit ? (
              <TrendingUp className="w-5 h-5 text-emerald-700" />
            ) : (
              <TrendingDown className="w-5 h-5 text-rose-700" />
            )}
            3. وحدة الأرباح الصافية
          </h2>
          <p className="text-xs text-slate-600 mt-1">
            المعادلة: صافي الربح = الإيرادات − (تكلفة الديزل + المصاريف)
          </p>
        </div>

        {!profitUnit.hasDieselRecorded ? (
          <div className="rounded-xl border-2 border-amber-300 bg-amber-50 p-5 space-y-3">
            <div className="flex items-center gap-2.5 text-amber-950">
              <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0" />
              <span className="text-sm sm:text-base font-extrabold">
                لم يسجل ديزل بعد — يتم عرض الإيرادات فقط
              </span>
            </div>
            <p className="text-xs text-amber-900 leading-relaxed">
              لا تُحتسب نسبة ربح 100% قبل تسجيل فواتير الديزل والمصاريف التشغيلية. الإيرادات المسجلة حتى الآن:
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <div className="bg-white border border-amber-200 rounded-lg p-3.5">
                <div className="text-xs text-slate-500">
                  {revenueBasis === 'collected'
                    ? 'الإيرادات (سندات القبض المحصّلة)'
                    : 'الإيرادات (الفواتير الصادرة)'}
                </div>
                <div className="text-xl font-extrabold text-teal-800 font-mono-nums mt-1">
                  {formatYer(revenueUnit.activeRevenueYer)}
                </div>
              </div>
              <div className="bg-white border border-amber-200 rounded-lg p-3.5 flex flex-col justify-center">
                <div className="text-xs font-bold text-amber-900">حالة الأرباح</div>
                <div className="text-sm font-extrabold text-amber-800 mt-1">
                  لم يسجل ديزل بعد
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-stretch">
            <div className="border border-slate-200 rounded-xl p-4 space-y-1">
              <div className="text-xs text-slate-500">
                {revenueBasis === 'collected'
                  ? 'الإيرادات (سندات القبض)'
                  : 'الإيرادات (الفواتير الصادرة)'}
              </div>
              <div className="text-xl font-extrabold text-teal-800 font-mono-nums">
                {formatYer(revenueUnit.activeRevenueYer)}
              </div>
            </div>

            <div className="border border-slate-200 rounded-xl p-4 space-y-1">
              <div className="text-xs text-slate-500">
                ناقص (تكلفة الديزل + المصاريف)
              </div>
              <div className="text-xl font-extrabold text-rose-800 font-mono-nums">
                - {formatYer(dieselUnit.totalExpensesYer)}
              </div>
              <div className="text-[11px] text-slate-500 font-mono-nums">
                ديزل: {formatCompactYer(dieselUnit.dieselCostYer)} · مصاريف:{' '}
                {formatCompactYer(dieselUnit.otherExpensesYer)}
              </div>
            </div>

            <div
              className={`border rounded-xl p-4 space-y-1 ${
                isProfit
                  ? 'bg-emerald-50 border-emerald-300'
                  : 'bg-rose-50 border-rose-300'
              }`}
            >
              <div className="text-xs font-bold text-slate-700">
                {isProfit ? 'صافي الربح' : 'صافي الخسارة'}
              </div>
              <div
                className={`text-xl font-extrabold font-mono-nums ${
                  isProfit ? 'text-emerald-800' : 'text-rose-800'
                }`}
              >
                {isProfit ? '+' : '-'}
                {formatYer(Math.abs(profitUnit.netProfitYer ?? 0))}
              </div>
              <div
                className={`text-xs font-bold font-mono-nums ${
                  isProfit ? 'text-emerald-700' : 'text-rose-700'
                }`}
              >
                {isProfit ? 'ربح' : 'عجز'} بنسبة{' '}
                {Math.abs(profitUnit.profitMarginPct ?? 0).toFixed(1)}%
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
