import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  FileSpreadsheet,
  FlaskConical,
  KeyRound,
  Plus,
  Rocket,
  Trash2,
  Upload,
  UserCheck,
  UserPlus,
  UserX,
} from 'lucide-react';
import {
  createOrUpdateAccountantInCloud,
  fetchStationAccountingInitial,
  issueAccountantActivationCode,
  toggleAccountantActiveStatus,
} from '../lib/accountant';
import {
  issueCollectorCodeByManager,
  type StationLocalState,
} from '../lib/offlineDb';
import {
  activateOfficialProductionMode,
  clearAllTestModeData,
  deleteFoundationalSubscribersFromStation,
  downloadFoundationalExcelTemplate,
  exportStationSubscribersExcelOnly,
  loadLocalTestModeBundle,
  parseFoundationalSubscribersExcelFile,
  recordTestReading,
  seedSampleTestSubscribers,
  subscribeTestSubscribersRealtime,
  TEST_SUBSCRIBER_NUMBERS,
  uploadFoundationalSubscribersToStation,
  upsertTestSubscriber,
} from '../lib/testMode';
import { formatYer } from '../lib/formatters';
import type {
  AccountantProfile,
  TestSubscriberRecord,
} from '../types/station';

interface ManagerStaffManagementCardProps {
  state: StationLocalState;
  staffToken: string;
  managerName: string;
  onUpdateState: (next: StationLocalState) => void;
}

export const ManagerStaffManagementCard: React.FC<ManagerStaffManagementCardProps> = ({
  state,
  staffToken,
  managerName,
  onUpdateState,
}) => {
  // Add Collector state
  const [colName, setColName] = useState('');
  const [colPhone, setColPhone] = useState('');
  const [colZones, setColZones] = useState('');
  const [colBusy, setColBusy] = useState(false);
  const [colError, setColError] = useState<string | null>(null);
  const [issuedCode, setIssuedCode] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

  // Accountants state
  const [accountants, setAccountants] = useState<AccountantProfile[]>([]);
  const [accName, setAccName] = useState('');
  const [accPhone, setAccPhone] = useState('');
  const [accPassword, setAccPassword] = useState('');
  const [accBusy, setAccBusy] = useState(false);
  const [accError, setAccError] = useState<string | null>(null);
  const [accSuccess, setAccSuccess] = useState<string | null>(null);
  const [issuedAccCode, setIssuedAccCode] = useState<string | null>(null);
  const [copiedAccCode, setCopiedAccCode] = useState<string | null>(null);

  const managerCode =
    staffToken.startsWith('cloud_')
      ? staffToken.slice('cloud_'.length).trim().toUpperCase()
      : state.station.licenseCode;

  useEffect(() => {
    let active = true;
    void fetchStationAccountingInitial(state.station.stationId)
      .then((res) => {
        if (active) setAccountants(res.accountants);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [state.station.stationId, staffToken]);

  const handleIssueCollector = async (e: React.FormEvent) => {
    e.preventDefault();
    setColError(null);
    setIssuedCode(null);
    if (colName.trim().length < 2) {
      setColError('أدخل اسم المحصّل أولاً.');
      return;
    }
    setColBusy(true);
    try {
      const zones = colZones
        .split(/[،,]/)
        .map((z) => z.trim())
        .filter(Boolean);
      const created = await issueCollectorCodeByManager({
        staffToken,
        station: state.station,
        name: colName.trim(),
        phone: colPhone.trim(),
        assignedZones: zones,
        managerCode,
      });
      onUpdateState({
        ...state,
        collectors: [
          ...state.collectors.filter((c) => c.code !== created.code),
          created,
        ],
      });
      setIssuedCode(created.code ?? created.id);
      setColName('');
      setColPhone('');
      setColZones('');
    } catch (err) {
      setColError(err instanceof Error ? err.message : 'تعذر إصدار كود المحصّل.');
    } finally {
      setColBusy(false);
    }
  };

  const handleCreateAccountant = async (e: React.FormEvent) => {
    e.preventDefault();
    setAccError(null);
    setAccSuccess(null);
    setAccBusy(true);
    try {
      const created = await createOrUpdateAccountantInCloud({
        stationId: state.station.stationId,
        stationName: state.station.stationName,
        name: accName,
        phone: accPhone,
        password: accPassword,
        createdBy: managerName || 'مدير المحطة',
        managerCode,
        staffToken: staffToken.startsWith('cloud_') ? undefined : staffToken,
      });
      setAccountants((prev) => [
        created,
        ...prev.filter((a) => a.id !== created.id),
      ]);
      setAccSuccess(`تم حفظ حساب المحاسب: ${created.name} (${created.phone})`);
      setAccName('');
      setAccPhone('');
      setAccPassword('');
    } catch (err) {
      setAccError(err instanceof Error ? err.message : 'تعذر حفظ حساب المحاسب.');
    } finally {
      setAccBusy(false);
    }
  };

  const handleIssueAccountantCode = async (existingAcc?: AccountantProfile) => {
    setAccError(null);
    setAccSuccess(null);
    setIssuedAccCode(null);
    const targetName = existingAcc ? existingAcc.name : accName.trim();
    if (targetName.length < 2) {
      setAccError('يرجى إدخال اسم المحاسب أولاً لتوليد كود التفعيل.');
      return;
    }
    setAccBusy(true);
    try {
      const res = await issueAccountantActivationCode({
        stationId: state.station.stationId,
        stationName: state.station.stationName,
        accountantId: existingAcc?.id,
        name: targetName,
        phone: existingAcc ? existingAcc.phone : accPhone,
        password: existingAcc ? undefined : accPassword,
        existingActivationCode: existingAcc?.activationCode,
        createdBy: managerName || 'مدير المحطة',
        managerCode,
        staffToken: staffToken.startsWith('cloud_') ? undefined : staffToken,
      });
      setAccountants((prev) => [
        res.accountant,
        ...prev.filter((a) => a.id !== res.accountant.id),
      ]);
      setIssuedAccCode(res.activationCode);
      setAccSuccess(
        `تم إصدار كود تفعيل المحاسب (${res.accountant.name}): ${res.activationCode}`,
      );
      if (!existingAcc) {
        setAccName('');
        setAccPhone('');
        setAccPassword('');
      }
    } catch (err) {
      setAccError(
        err instanceof Error ? err.message : 'تعذر توليد كود تفعيل المحاسب.',
      );
    } finally {
      setAccBusy(false);
    }
  };

  const handleToggleAccountant = async (acc: AccountantProfile) => {
    setAccError(null);
    setAccBusy(true);
    try {
      const updated = await toggleAccountantActiveStatus({
        stationId: state.station.stationId,
        accountant: acc,
        active: !acc.active,
        managerCode,
        staffToken: staffToken.startsWith('cloud_') ? undefined : staffToken,
      });
      setAccountants((prev) =>
        prev.map((a) => (a.id === updated.id ? updated : a)),
      );
    } catch (err) {
      setAccError(err instanceof Error ? err.message : 'تعذر تحديث حالة المحاسب.');
    } finally {
      setAccBusy(false);
    }
  };

  const handleCopy = async (txt: string, accTag?: string) => {
    try {
      await navigator.clipboard.writeText(txt);
      if (accTag) {
        setCopiedAccCode(accTag);
        setTimeout(() => setCopiedAccCode(null), 1800);
      } else {
        setCopiedCode(true);
        setTimeout(() => setCopiedCode(false), 1800);
      }
    } catch {
      // ignore
    }
  };

  return (
    <div className="space-y-4 pt-4 border-t border-slate-200">
      {/* 1. Manager creates Collectors directly for their station */}
      <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
        <div className="text-sm font-bold text-slate-900 flex items-center gap-2">
          <UserPlus className="w-4 h-4 text-teal-700" />
          إضافة محصّل وتوليد كود دخول لمحطتك
        </div>
        <form onSubmit={handleIssueCollector} className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <input
            type="text"
            value={colName}
            onChange={(e) => setColName(e.target.value)}
            placeholder="اسم المحصّل"
            className="min-h-[44px] px-3 py-2 text-base sm:text-sm font-bold bg-white border border-slate-300 rounded-lg"
          />
          <input
            type="tel"
            dir="ltr"
            value={colPhone}
            onChange={(e) => setColPhone(e.target.value)}
            placeholder="77xxxxxxx"
            className="min-h-[44px] px-3 py-2 text-base sm:text-sm font-bold font-mono-nums bg-white border border-slate-300 rounded-lg"
          />
          <input
            type="text"
            value={colZones}
            onChange={(e) => setColZones(e.target.value)}
            placeholder="الحارات (اتركه فارغاً للكل)"
            className="min-h-[44px] px-3 py-2 text-base sm:text-sm font-bold bg-white border border-slate-300 rounded-lg"
          />
          <div className="sm:col-span-3 flex items-center gap-2">
            <button
              type="submit"
              disabled={colBusy}
              className="px-4 py-2 bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white text-xs font-bold rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              {colBusy ? 'جاري التوليد...' : 'إصدار كود محصّل'}
            </button>
          </div>
        </form>
        {colError && <p className="text-xs font-bold text-rose-700">{colError}</p>}
        {issuedCode && (
          <div className="flex items-center justify-between gap-2 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2 text-xs">
            <span className="font-bold text-emerald-900">
              كود المحصّل الجديد:{' '}
              <span dir="ltr" className="font-mono-nums text-sm mr-1">
                {issuedCode}
              </span>
            </span>
            <button
              type="button"
              onClick={() => void handleCopy(issuedCode)}
              className="px-2.5 py-1 bg-white border border-emerald-300 rounded text-emerald-800 font-bold inline-flex items-center gap-1 cursor-pointer"
            >
              <Copy className="w-3 h-3" />
              {copiedCode ? 'تم النسخ' : 'نسخ'}
            </button>
          </div>
        )}
      </div>

      {/* 2. Accountant Management (Locked strictly to this 1 station, phone + password OR ACC-... code) */}
      <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
        <div>
          <div className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-slate-700" />
            محاسبو المحطة (برقم الهاتف + كلمة المرور أو كود التفعيل)
          </div>
          <p className="text-[11px] text-slate-500 mt-0.5">
            بدون مدة صلاحية (يعمل حتى إيقافه من المدير) · يرتبط بمحطة ({state.station.stationName}) فقط ويدخل برقم الهاتف وكلمة المرور أو بكود التفعيل (ACC-...) مع إمكانية تعيين كلمة مروره لاحقاً.
          </p>
        </div>

        <form onSubmit={handleCreateAccountant} className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <input
            type="text"
            value={accName}
            onChange={(e) => setAccName(e.target.value)}
            placeholder="اسم المحاسب"
            className="min-h-[44px] px-3 py-2 text-base sm:text-sm font-bold bg-white border border-slate-300 rounded-lg"
          />
          <input
            type="tel"
            dir="ltr"
            maxLength={9}
            value={accPhone}
            onChange={(e) => setAccPhone(e.target.value)}
            placeholder="77xxxxxxx (9 أرقام)"
            className="min-h-[44px] px-3 py-2 text-base sm:text-sm font-bold font-mono-nums bg-white border border-slate-300 rounded-lg"
          />
          <input
            type="text"
            value={accPassword}
            onChange={(e) => setAccPassword(e.target.value)}
            placeholder="كلمة مرور (4+ أحرف)"
            className="min-h-[44px] px-3 py-2 text-base sm:text-sm font-bold bg-white border border-slate-300 rounded-lg"
          />
          <div className="sm:col-span-3 flex flex-wrap items-center gap-2">
            <button
              type="submit"
              disabled={accBusy}
              className="px-4 py-2 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-300 text-white text-xs font-bold rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
            >
              <UserPlus className="w-3.5 h-3.5" />
              {accBusy ? 'جاري الحفظ...' : 'إضافة / تحديث (هاتف + كلمة مرور)'}
            </button>
            <button
              type="button"
              disabled={accBusy}
              onClick={() => void handleIssueAccountantCode()}
              className="px-4 py-2 bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white text-xs font-bold rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
            >
              <KeyRound className="w-3.5 h-3.5" />
              توليد كود تفعيل للمحاسب (ACC-...)
            </button>
          </div>
        </form>

        {accError && <p className="text-xs font-bold text-rose-700">{accError}</p>}
        {accSuccess && (
          <p className="text-xs font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg p-2">
            {accSuccess}
          </p>
        )}
        {issuedAccCode && (
          <div className="flex items-center justify-between gap-2 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2 text-xs">
            <span className="font-bold text-emerald-900">
              كود تفعيل المحاسب:{' '}
              <span dir="ltr" className="font-mono-nums text-sm mr-1">
                {issuedAccCode}
              </span>
            </span>
            <button
              type="button"
              onClick={() => void handleCopy(issuedAccCode, issuedAccCode)}
              className="px-2.5 py-1 bg-white border border-emerald-300 rounded text-emerald-800 font-bold inline-flex items-center gap-1 cursor-pointer"
            >
              <Copy className="w-3 h-3" />
              {copiedAccCode === issuedAccCode ? 'تم النسخ' : 'نسخ'}
            </button>
          </div>
        )}

        {accountants.length > 0 && (
          <div className="divide-y divide-slate-200 bg-white border border-slate-200 rounded-lg">
            {accountants.map((acc) => (
              <div
                key={acc.id}
                className="px-3 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-bold text-slate-900">{acc.name}</span>
                  {acc.phone && (
                    <span dir="ltr" className="font-mono-nums text-slate-500">
                      {acc.phone}
                    </span>
                  )}
                  {acc.activationCode && (
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopy(acc.activationCode!, acc.activationCode)
                      }
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-teal-50 border border-teal-200 text-teal-800 font-mono-nums font-bold text-[11px] cursor-pointer"
                    >
                      <span dir="ltr">{acc.activationCode}</span>
                      <Copy className="w-3 h-3" />
                      {copiedAccCode === acc.activationCode ? 'نُسخ' : ''}
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  {!acc.activationCode && (
                    <button
                      type="button"
                      disabled={accBusy}
                      onClick={() => void handleIssueAccountantCode(acc)}
                      className="px-2.5 py-1 rounded-md text-[11px] font-bold bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-300 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <KeyRound className="w-3 h-3" />
                      إصدار كود
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={accBusy}
                    onClick={() => void handleToggleAccountant(acc)}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer ${
                      acc.active
                        ? 'bg-emerald-50 text-emerald-800 border border-emerald-200 hover:bg-rose-50 hover:text-rose-800'
                        : 'bg-rose-50 text-rose-800 border border-rose-200 hover:bg-emerald-50 hover:text-emerald-800'
                    }`}
                  >
                    {acc.active ? (
                      <>
                        <UserCheck className="w-3 h-3" />
                        مفعّل (إيقاف)
                      </>
                    ) : (
                      <>
                        <UserX className="w-3 h-3" />
                        موقوف (تفعيل)
                      </>
                    )}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

interface ManagerFoundationalExcelCardProps {
  state: StationLocalState;
  staffToken: string;
  onUpdateState: (next: StationLocalState) => void;
}

export const ManagerFoundationalExcelCard: React.FC<ManagerFoundationalExcelCardProps> = ({
  state,
  staffToken,
  onUpdateState,
}) => {
  const [busyAction, setBusyAction] = useState<null | 'upload_excel' | 'delete_excel'>(null);
  const busy = busyAction !== null;
  const [confirmDeleteFoundational, setConfirmDeleteFoundational] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [excelStats, setExcelStats] = useState<string | null>(null);

  const foundationalUploaded = Boolean(state.station.foundationalExcelUploaded);
  const managerCode =
    staffToken.startsWith('cloud_')
      ? staffToken.slice('cloud_'.length).trim().toUpperCase()
      : state.station.licenseCode;

  const latestStateRef = React.useRef(state);
  latestStateRef.current = state;

  const handleFoundationalExcelChange = async (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setErrorMsg(null);
    setSuccessMsg(null);
    setExcelStats(null);
    setBusyAction('upload_excel');
    const safetyTimer = setTimeout(() => {
      setBusyAction((cur) => (cur === 'upload_excel' ? null : cur));
    }, 45000);
    try {
      const parsed = await parseFoundationalSubscribersExcelFile(file);
      const currentState = latestStateRef.current;
      const uploaded = await uploadFoundationalSubscribersToStation({
        station: currentState.station,
        subscribers: parsed.subscribers,
        managerCode,
        staffToken,
      });
      onUpdateState({
        ...latestStateRef.current,
        station: uploaded.station,
        subscribers: uploaded.subscribers,
      });
      const hasPendingSync = uploaded.subscribers.some((s) => s.syncStatus === 'pending');
      setExcelStats(
        `تم حفظ ${uploaded.subscribers.length} مشترك (${parsed.missingMeterCount} بدون عداد، ${parsed.duplicateMeterCount} عداد مكرر للمراجعة).`,
      );
      setConfirmDeleteFoundational(false);
      setSuccessMsg(
        hasPendingSync
          ? 'تم حفظ كشف المشتركين التأسيسي محلياً بجميع أسمائه وسيُرفع سحابياً تلقائياً فور توفر الإنترنت.'
          : 'تم رفع واعتماد كشف المشتركين التأسيسي بنجاح وتحديث بيانات المحطة سحابياً.',
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'تعذر استيراد ملف الإكسل الأساسي.');
    } finally {
      clearTimeout(safetyTimer);
      setBusyAction(null);
    }
  };

  const handleDeleteFoundational = async () => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setExcelStats(null);
    setBusyAction('delete_excel');
    const safetyTimer = setTimeout(() => {
      setBusyAction((cur) => (cur === 'delete_excel' ? null : cur));
    }, 45000);
    try {
      const currentState = latestStateRef.current;
      const nextStation = await deleteFoundationalSubscribersFromStation({
        station: currentState.station,
        managerCode,
        staffToken,
      });
      onUpdateState({
        ...latestStateRef.current,
        station: nextStation,
        subscribers: [],
        readings: [],
        receipts: [],
        payments: [],
        ledger: [],
        alerts: [],
        expenses: [],
      });
      setConfirmDeleteFoundational(false);
      setSuccessMsg(
        typeof navigator !== 'undefined' && navigator.onLine === false
          ? 'تم حذف كشف المشتركين التأسيسي وتصفير كافة البيانات محلياً، وستُحذف البيانات السحابية تلقائياً وتُصفّر جميع اللوحات فور عودة الإنترنت.'
          : 'تم حذف كشف المشتركين التأسيسي وتصفير كافة البيانات بنجاح. يمكنك الآن تعديل الملف وإعادة رفعه في أي وقت.',
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'تعذر حذف كشف المشتركين التأسيسي.');
    } finally {
      clearTimeout(safetyTimer);
      setBusyAction(null);
    }
  };

  return (
    <section className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-3">
      {errorMsg && (
        <div className="flex items-start gap-2 text-xs font-bold text-rose-800 bg-rose-50 border border-rose-200 rounded-xl p-3">
          <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
          <span className="leading-relaxed">{errorMsg}</span>
        </div>
      )}
      {successMsg && (
        <div className="flex items-start gap-2 text-xs font-bold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl p-3">
          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
          <span className="leading-relaxed">{successMsg}</span>
        </div>
      )}

      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-sm sm:text-base font-extrabold text-slate-900 flex items-center gap-2 leading-snug">
            <FileSpreadsheet className="w-4 h-4 text-teal-700 shrink-0" />
            <span>كشف التأسيس الأساسي للمشتركين (الأرقام 1 – 8999)</span>
          </h2>
          {foundationalUploaded || state.subscribers.length > 0 ? (
            <p className="text-xs text-emerald-700 font-bold leading-relaxed">
              تم رفع كشف المشتركين التأسيسي ({state.subscribers.length} مشترك) — يمكنك رفعه أو استبداله أو حذفه متى شئت بدون أي قيود.
            </p>
          ) : (
            <p className="text-xs text-slate-600 leading-relaxed">
              ارفع كشف المشتركين الأساسي مباشرة بدون قيود (يقبل أي ترتيب للصفوف مع إمكانية الاستبدال والحذف وإعادة الرفع في أي وقت).
            </p>
          )}
          {excelStats && (
            <p className="text-xs font-bold text-teal-800 leading-relaxed">{excelStats}</p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => downloadFoundationalExcelTemplate()}
            className="min-h-[40px] px-3.5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold rounded-xl inline-flex items-center justify-center gap-1.5 cursor-pointer leading-snug"
          >
            <Download className="w-3.5 h-3.5 shrink-0" />
            <span>تنزيل نموذج التأسيس</span>
          </button>

          <label
            className={`min-h-[40px] px-4 py-2 text-xs font-extrabold rounded-xl inline-flex items-center justify-center gap-1.5 text-white leading-snug ${
              busy
                ? 'bg-slate-400 cursor-not-allowed'
                : 'bg-teal-700 hover:bg-teal-800 cursor-pointer'
            }`}
          >
            <Upload className="w-3.5 h-3.5 shrink-0" />
            <span>
              {busyAction === 'upload_excel'
                ? 'جاري الرفع والاعتماد...'
                : foundationalUploaded || state.subscribers.length > 0
                  ? 'إعادة رفع كشف التأسيس Excel'
                  : 'رفع كشف التأسيس Excel'}
            </span>
            <input
              type="file"
              accept=".xlsx,.xls,.csv"
              disabled={busy}
              onChange={(e) => void handleFoundationalExcelChange(e)}
              className="hidden"
            />
          </label>

          {(foundationalUploaded || state.subscribers.length > 0) && (
            !confirmDeleteFoundational ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmDeleteFoundational(true)}
                className={`min-h-[40px] px-3.5 py-2 text-white text-xs font-bold rounded-xl inline-flex items-center justify-center gap-1.5 leading-snug ${
                  busy
                    ? 'bg-slate-400 cursor-not-allowed'
                    : 'bg-rose-600 hover:bg-rose-700 cursor-pointer'
                }`}
              >
                <Trash2 className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {busyAction === 'delete_excel'
                    ? 'جاري الحذف...'
                    : `حذف كشف التأسيس (${state.subscribers.length})`}
                </span>
              </button>
            ) : (
              <div className="inline-flex flex-wrap items-center gap-1.5 bg-rose-50 border border-rose-300 rounded-xl px-2.5 py-1.5">
                <span className="text-[11px] font-bold text-rose-900">تأكيد الحذف؟</span>
                <button
                  type="button"
                  disabled={busyAction === 'delete_excel'}
                  onClick={() => void handleDeleteFoundational()}
                  className={`px-3 py-1 text-white text-xs font-bold rounded-lg ${
                    busyAction === 'delete_excel'
                      ? 'bg-slate-400 cursor-not-allowed'
                      : 'bg-rose-700 hover:bg-rose-800 cursor-pointer'
                  }`}
                >
                  {busyAction === 'delete_excel' ? 'جاري الحذف...' : 'نعم، احذف'}
                </button>
                <button
                  type="button"
                  disabled={busyAction === 'delete_excel'}
                  onClick={() => setConfirmDeleteFoundational(false)}
                  className="px-2.5 py-1 text-xs font-bold text-slate-600 cursor-pointer"
                >
                  إلغاء
                </button>
              </div>
            )
          )}

          {(foundationalUploaded || state.subscribers.length > 0) && (
            <button
              type="button"
              onClick={() =>
                exportStationSubscribersExcelOnly(
                  state.station.stationName,
                  state.subscribers,
                )
              }
              className="min-h-[40px] px-3.5 py-2 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold rounded-xl inline-flex items-center justify-center gap-1.5 cursor-pointer leading-snug"
            >
              <Download className="w-3.5 h-3.5 shrink-0" />
              <span>تصدير كشف المشتركين Excel</span>
            </button>
          )}
        </div>
      </div>
    </section>
  );
};

interface ManagerTestAndFoundationalCardProps {
  state: StationLocalState;
  staffToken: string;
  managerName: string;
  onUpdateState: (next: StationLocalState) => void;
}

export const ManagerTestAndFoundationalCard: React.FC<ManagerTestAndFoundationalCardProps> = ({
  state,
  staffToken,
  managerName,
  onUpdateState,
}) => {
  const [testSubs, setTestSubs] = useState<TestSubscriberRecord[]>([]);
  const [selectedTestNum, setSelectedTestNum] = useState<string>('9001');
  const [testMeter, setTestMeter] = useState('');
  const [testName, setTestName] = useState('');
  const [testPhone, setTestPhone] = useState('');
  const [testZone, setTestZone] = useState('حارة أ (تجربة)');
  const [testPrevRd, setTestPrevRd] = useState('100');
  const [testPrevDebt, setTestPrevDebt] = useState('0');
  const [testNewReadingSub, setTestNewReadingSub] = useState('9001');
  const [testNewReadingVal, setTestNewReadingVal] = useState('');

  const [busyAction, setBusyAction] = useState<
    | null
    | 'seed'
    | 'clear_test'
    | 'start_official'
    | 'save_test'
    | 'reading_test'
  >(null);
  const busy = busyAction !== null;
  const [confirmClearTest, setConfirmClearTest] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const officialStarted = Boolean(state.station.officialModeStarted);
  const managerCode =
    staffToken.startsWith('cloud_')
      ? staffToken.slice('cloud_'.length).trim().toUpperCase()
      : state.station.licenseCode;

  useEffect(() => {
    if (officialStarted) return;
    let active = true;
    void loadLocalTestModeBundle(state.station.stationId).then((b) => {
      if (active) setTestSubs(b.subscribers);
    });
    const unsub = subscribeTestSubscribersRealtime(state.station.stationId, (subs) => {
      if (active) setTestSubs(subs);
    });
    return () => {
      active = false;
      unsub();
    };
  }, [state.station.stationId, officialStarted]);

  const handleSaveTestSub = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);
    setBusyAction('save_test');
    try {
      const updated = await upsertTestSubscriber({
        stationId: state.station.stationId,
        subscriberNumber: selectedTestNum,
        meterNumber: testMeter,
        subscriberName: testName,
        phone: testPhone,
        zoneStreet: testZone,
        previousReading: Number(testPrevRd) || 0,
        previousDebtYer: Number(testPrevDebt) || 0,
        managerCode,
        staffToken: staffToken.startsWith('cloud_') ? undefined : staffToken,
      });
      setTestSubs(updated);
      setSuccessMsg(`تم حفظ مشترك التجربة رقم ${selectedTestNum}.`);
      setTestName('');
      setTestMeter('');
      setTestPhone('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'تعذر حفظ مشترك التجربة.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSeedSamples = async () => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setBusyAction('seed');
    try {
      const updated = await seedSampleTestSubscribers({
        stationId: state.station.stationId,
        managerCode,
        staffToken: staffToken.startsWith('cloud_') ? undefined : staffToken,
      });
      setTestSubs(updated);
      setSuccessMsg('تم تجهيز 10 مشتركين تجريبيين (9001 إلى 9010) شاملة حالة بدون عداد وحالة عداد مكرر.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'تعذر إنشاء بيانات التجربة.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRecordTestReading = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);
    setBusyAction('reading_test');
    try {
      const res = await recordTestReading({
        station: state.station,
        subscriberNumber: testNewReadingSub,
        newReading: Number(testNewReadingVal),
        recordedByName: managerName || 'مدير المحطة',
        managerCode,
        staffToken: staffToken.startsWith('cloud_') ? undefined : staffToken,
      });
      setTestSubs(res.subscribers);
      setTestNewReadingVal('');
      setSuccessMsg(
        `تم إصدار فاتورة التجربة بدون دورة: ${formatYer(res.billYer)} للمشترك ${testNewReadingSub}.`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'تعذر تسجيل قراءة التجربة.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleClearTestData = async () => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setBusyAction('clear_test');
    try {
      await clearAllTestModeData({
        stationId: state.station.stationId,
        managerCode,
        staffToken: staffToken.startsWith('cloud_') ? undefined : staffToken,
      });
      setTestSubs([]);
      setConfirmClearTest(false);
      setSuccessMsg('تم مسح جميع بيانات التجربة (9001–9020) بنجاح.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'تعذر مسح بيانات التجربة.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleStartOfficialMode = async () => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setBusyAction('start_official');
    try {
      const nextStation = await activateOfficialProductionMode({
        station: state.station,
        managerCode,
        staffToken,
      });
      onUpdateState({
        ...state,
        station: nextStation,
      });
      setSuccessMsg('تم تفعيل التشغيل الرسمي للمحطة بنجاح.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'تعذر تفعيل التشغيل الرسمي.');
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="space-y-4">
      {errorMsg && (
        <div className="flex items-start gap-2 text-xs font-bold text-rose-800 bg-rose-50 border border-rose-200 rounded-xl p-3">
          <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}
      {successMsg && (
        <div className="flex items-start gap-2 text-xs font-bold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl p-3">
          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
          <span>{successMsg}</span>
        </div>
      )}

      {officialStarted ? (
        <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-3.5 text-xs font-bold text-emerald-900 leading-relaxed">
          النظام يعمل حالياً بالوضع الرسمي للمحطة. يمكنك رفع كشف الإكسل الأساسي أو استبداله أو حذفه مباشرة من تبويب الرئيسية.
        </div>
      ) : (
        <div className="bg-amber-50/70 border border-amber-200 rounded-xl p-4 sm:p-5 space-y-4">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div>
              <h3 className="text-sm sm:text-base font-extrabold text-amber-950 flex items-center gap-2">
                <FlaskConical className="w-4 h-4 text-amber-700 shrink-0" />
                <span>وضع التجربة المبدئي (أرقام مقيدة: 9001 – 9020)</span>
              </h3>
              <p className="text-xs text-amber-800 mt-0.5 leading-relaxed">
                جرّب القراءات والمدفوعات واختبر النظام قبل التشغيل الرسمي، ويمكنك رفع كشف الإكسل الأساسي من الرئيسية في أي وقت بدون قيود.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSeedSamples()}
                className="px-3 py-2 bg-amber-600 hover:bg-amber-700 disabled:bg-slate-300 text-white text-xs font-bold rounded-lg cursor-pointer"
              >
                إنشاء 10 مشتركين للتجربة (9001–9010)
              </button>
              {!confirmClearTest ? (
                <button
                  type="button"
                  disabled={busy || testSubs.length === 0}
                  onClick={() => setConfirmClearTest(true)}
                  className="px-3 py-2 bg-rose-600 hover:bg-rose-700 disabled:bg-slate-300 text-white text-xs font-bold rounded-lg inline-flex items-center gap-1 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  مسح بيانات التجربة ({testSubs.length})
                </button>
              ) : (
                <div className="inline-flex items-center gap-1.5 bg-white border border-rose-300 rounded-lg px-2 py-1">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleClearTestData()}
                    className="px-2.5 py-1 bg-rose-700 text-white text-xs font-bold rounded cursor-pointer"
                  >
                    تأكيد المسح
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearTest(false)}
                    className="px-2 py-1 text-xs font-bold text-slate-600 cursor-pointer"
                  >
                    إلغاء
                  </button>
                </div>
              )}
              <button
                type="button"
                disabled={busy || testSubs.length > 0}
                onClick={() => void handleStartOfficialMode()}
                className="px-3.5 py-2 bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 text-white text-xs font-extrabold rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Rocket className="w-3.5 h-3.5" />
                بدء التشغيل الرسمي
              </button>
            </div>
          </div>

          {/* Add / Edit Single Test Subscriber (Readonly 9001-9020) */}
          <form onSubmit={handleSaveTestSub} className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5">
            <div>
              <label className="block text-[11px] font-bold text-amber-900 mb-1">
                رقم المشترك (مقيد)
              </label>
              <select
                value={selectedTestNum}
                onChange={(e) => setSelectedTestNum(e.target.value)}
                className="w-full min-h-[38px] px-2.5 py-1.5 text-xs font-extrabold font-mono-nums bg-white border border-amber-300 rounded-lg"
              >
                {TEST_SUBSCRIBER_NUMBERS.map((num) => (
                  <option key={num} value={num}>
                    {num}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-bold text-amber-900 mb-1">
                رقم العداد (اختياري)
              </label>
              <input
                type="text"
                dir="ltr"
                value={testMeter}
                onChange={(e) => setTestMeter(e.target.value)}
                placeholder="اختياري"
                className="w-full min-h-[38px] px-2.5 py-1.5 text-xs font-bold bg-white border border-amber-300 rounded-lg"
              />
            </div>
            <div className="col-span-2">
              <label className="block text-[11px] font-bold text-amber-900 mb-1">
                اسم مشترك التجربة
              </label>
              <input
                type="text"
                value={testName}
                onChange={(e) => setTestName(e.target.value)}
                placeholder="الاسم"
                className="w-full min-h-[38px] px-2.5 py-1.5 text-xs font-bold bg-white border border-amber-300 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-amber-900 mb-1">
                القراءة السابقة
              </label>
              <input
                type="number"
                min={0}
                value={testPrevRd}
                onChange={(e) => setTestPrevRd(e.target.value)}
                className="w-full min-h-[38px] px-2.5 py-1.5 text-xs font-bold font-mono-nums bg-white border border-amber-300 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-amber-900 mb-1">
                متأخرات التجربة
              </label>
              <input
                type="number"
                min={0}
                value={testPrevDebt}
                onChange={(e) => setTestPrevDebt(e.target.value)}
                className="w-full min-h-[38px] px-2.5 py-1.5 text-xs font-bold font-mono-nums bg-white border border-amber-300 rounded-lg"
              />
            </div>
            <div className="flex items-end">
              <button
                type="submit"
                disabled={busy}
                className="w-full min-h-[38px] px-3 py-1.5 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-300 text-white text-xs font-bold rounded-lg cursor-pointer"
              >
                حفظ {selectedTestNum}
              </button>
            </div>
          </form>

          {testSubs.length > 0 && (
            <div className="bg-white border border-amber-200 rounded-lg p-3 space-y-3">
              <form onSubmit={handleRecordTestReading} className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-bold text-slate-800">تسجيل قراءة تجربة (بدون دورة):</span>
                <select
                  value={testNewReadingSub}
                  onChange={(e) => setTestNewReadingSub(e.target.value)}
                  className="px-2.5 py-1.5 border border-slate-300 rounded-lg font-bold"
                >
                  {testSubs.map((s) => (
                    <option key={s.id} value={s.subscriberNumber}>
                      #{s.subscriberNumber} - {s.subscriberName} (السابقة: {s.previousReading})
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  min={0}
                  value={testNewReadingVal}
                  onChange={(e) => setTestNewReadingVal(e.target.value)}
                  placeholder="القراءة الجديدة"
                  className="w-36 px-2.5 py-1.5 border border-slate-300 rounded-lg font-mono-nums font-bold"
                />
                <button
                  type="submit"
                  disabled={busy}
                  className="px-3 py-1.5 bg-teal-700 text-white font-bold rounded-lg cursor-pointer"
                >
                  اعتماد قراءة التجربة
                </button>
              </form>

              <div className="overflow-x-auto max-h-56 overflow-y-auto">
                <table className="w-full text-right text-xs">
                  <thead className="bg-amber-50 text-amber-900">
                    <tr>
                      <th className="py-2 px-3">رقم المشترك</th>
                      <th className="py-2 px-3">رقم العداد</th>
                      <th className="py-2 px-3">الاسم</th>
                      <th className="py-2 px-3">السابقة</th>
                      <th className="py-2 px-3">المتأخرات</th>
                      <th className="py-2 px-3">الحالة</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {testSubs.map((ts) => (
                      <tr key={ts.id}>
                        <td className="py-1.5 px-3 font-mono-nums font-extrabold text-teal-800">
                          {ts.subscriberNumber}
                        </td>
                        <td className="py-1.5 px-3 font-mono-nums">
                          {ts.meterNumber || <span className="text-amber-700 font-bold">فارغ</span>}
                        </td>
                        <td className="py-1.5 px-3 font-semibold">{ts.subscriberName}</td>
                        <td className="py-1.5 px-3 font-mono-nums">{ts.previousReading}</td>
                        <td className="py-1.5 px-3 font-mono-nums font-bold text-rose-700">
                          {formatYer(ts.previousDebtYer)}
                        </td>
                        <td className="py-1.5 px-3">
                          {ts.needsMeterNumberCompletion && (
                            <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-900 text-[10px] font-bold">
                              يحتاج إكمال رقم العداد
                            </span>
                          )}
                          {ts.needsMeterReview && (
                            <span className="px-2 py-0.5 rounded bg-rose-100 text-rose-800 text-[10px] font-bold">
                              يحتاج مراجعة (عداد مكرر)
                            </span>
                          )}
                          {!ts.needsMeterNumberCompletion && !ts.needsMeterReview && (
                            <span className="text-emerald-700 font-bold text-[10px]">مكتمل</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
