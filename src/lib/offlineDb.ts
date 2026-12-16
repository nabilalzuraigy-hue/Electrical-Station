import * as XLSX from 'xlsx';
import { idbGet, idbSet } from './indexedDbCache';
import {
  assignSubscriberCollectorInFirestore,
  clearDeletedCodeTombstone,
  deleteAccessCodeFromFirestore,
  deleteStationSubscriberFromFirestore,
  filterCodesByTombstones,
  getRealtimeSyncActiveLock,
  loadAccessCodeFromFirestore,
  loadAdminStoreFromFirestore,
  loadDeletedCodeTombstones,
  loadStaffVaultFromFirestore,
  loadStationCloudActivityFromFirestore,
  loadStationCollectorsFromFirestore,
  loadStationDocFromFirestore,
  loadStationSubscribersFromFirestore,
  loadStationTariffSettingsFromFirestore,
  mergeCloudActivityIntoAdminBackup,
  recordDeletedCodeTombstone,
  resolveManagerAlertInFirestore,
  runWithAdminMutationLock,
  saveAccessCodeToFirestore,
  saveCollectorAlertTextToFirestore,
  saveCollectorCodeByManagerToFirestore,
  saveCollectorLocationToFirestore,
  saveCollectorPermissionDocToFirestore,
  saveCollectorReadingTextToFirestore,
  saveCollectorReceiptTextToFirestore,
  saveStationSubscriberToFirestore,
  saveStationTariffSettingsToFirestore,
  syncStaffCachesToFirestore,
  syncStationSubscribersBatchToFirestore,
  updateSubscriberReadingTypeInFirestore,
  type AdminStoreBackupPayload,
} from './firestoreBackup';
import {
  countPendingAccountingLocal,
  loadStationAccountingLocal,
  mergeLedgerLists,
  mergePaymentLists,
  saveStationAccountingLocal,
  syncPendingAccountantQueue,
} from './accountant';
import {
  mergeAlertLists,
  mergeSubscriberRecords,
  normalizeCollectorIdentityCode,
  receiptBelongsToCollector,
  reconcileSubscribersWithFullLedger,
} from './reconcileStation';
import {
  verifyDeveloperPasscodeStatic,
} from './devicePinAuth';
import {
  compareChronologicalAsc,
  getRecordReceiptSeq,
  resolveReceiptSequenceForSync,
  setLocalReceiptCounterFloor,
} from './receiptSequence';
import {
  clearPendingFoundationalLifecycle,
  getPendingLifecycleMirror,
  loadPendingFoundationalLifecycle,
  savePendingFoundationalLifecycle,
} from './foundationalLifecycleQueue';
import {
  syncFoundationalDeleteToCloud,
  syncFoundationalUploadToCloud,
} from './testMode';
import {
  clearCloudVaultLocalCache,
  CLOUD_ADMIN_TOKEN,
  canUseCloudAdminFallback,
  cloudAdminCreateManualSubscriber,
  cloudAdminCreateStation,
  cloudAdminDeleteAccessCode,
  cloudAdminDeleteRecord,
  cloudAdminDeleteStation,
  cloudAdminDeleteSubscriber,
  cloudAdminFetchBackup,
  cloudAdminFetchStationDetails,
  cloudAdminFetchStationSubscribers,
  cloudAdminGenerateAccessCode,
  cloudAdminLookupAccessCode,
  cloudAdminOverview,
  cloudAdminResetCodePin,
  cloudAdminRestoreBackup,
  cloudAdminRegisterIssuedCode,
  cloudAdminToggleAccessCode,
  cloudAdminToggleAiVerification,
  cloudAdminToggleStationStatus,
  cloudAdminUploadSubscribersChunked,
  isCloudAdminToken,
} from './cloudAdminStore';
export { CLOUD_ADMIN_TOKEN, isCloudAdminToken };
import {
  applyCollectorPermissionMode,
  resolveCollectorPermissionMode,
  type AccessCodeRecord,
  type AccountantProfile,
  type CollectorLocationRecord,
  type CollectorPermissions,
  type CollectorProfile,
  type DieselExpenseEntry,
  type ExpenseCategory,
  type LedgerEntry,
  type ManagerAlert,
  type MeterReading,
  type PaymentReceipt,
  type StationConfig,
  type StationPaymentRecord,
  type StationTariffSettings,
  type Subscriber,
  type SyncProgress,
} from '../types/station';
import { clearStationAlertsHistory } from './alertsHistory';
import { clearLocalMeterPhotos } from './localMeterPhotos';
import { clearStationMatchCaches } from './silentMatchQueue';

const IDB_KEY_PREFIX = 'station_state_v3_';

export interface StationLocalState {
  station: StationConfig;
  collectors: CollectorProfile[];
  subscribers: Subscriber[];
  readings: MeterReading[];
  receipts: PaymentReceipt[];
  alerts?: ManagerAlert[];
  expenses?: DieselExpenseEntry[];
  collectorLocations?: CollectorLocationRecord[];
  payments?: StationPaymentRecord[];
  ledger?: LedgerEntry[];
}

export function sanitizeFirestoreId(raw: string): string {
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  return clean.slice(0, 120) || `id_${Date.now()}`;
}

export function normalizeActivationCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
}

export async function loadStationLocalState(
  stationId: string,
): Promise<StationLocalState | null> {
  return idbGet<StationLocalState>(`${IDB_KEY_PREFIX}${stationId}`);
}

export async function saveStationLocalState(
  state: StationLocalState,
): Promise<void> {
  await idbSet(`${IDB_KEY_PREFIX}${state.station.stationId}`, state);
}

export class StaticHostingNoBackendError extends Error {
  constructor() {
    super('لا يوجد خادم API خلفي متاح على هذه الاستضافة الثابتة.');
    this.name = 'StaticHostingNoBackendError';
  }
}

async function apiRequest<T>(
  url: string,
  options: RequestInit = {},
  bearerToken?: string | null,
  timeoutMs = 10000,
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }
  const controller = typeof AbortController !== 'undefined' && !options.signal ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let res: Response;
  try {
    res = await fetch(url, {
      ...options,
      headers,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new StaticHostingNoBackendError();
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
  const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
  if (!contentType.includes('application/json')) {
    throw new StaticHostingNoBackendError();
  }
  let data: T & { error?: string };
  try {
    data = (await res.json()) as T & { error?: string };
  } catch {
    throw new StaticHostingNoBackendError();
  }
  if (!res.ok) {
    throw new Error(data.error || `خطأ في الاتصال بالخادم (${res.status})`);
  }
  return data;
}

async function withCloudAdmin<T>(
  adminToken: string | null | undefined,
  cloudFn: () => Promise<T>,
  apiFn: () => Promise<T>,
): Promise<T> {
  if (isCloudAdminToken(adminToken)) {
    return cloudFn();
  }
  try {
    return await apiFn();
  } catch (err) {
    if (err instanceof StaticHostingNoBackendError && canUseCloudAdminFallback()) {
      return cloudFn();
    }
    throw err;
  }
}

// ============================================================
// Developer Admin API (Server-verified scrypt / Cloud Firestore Admin)
// ============================================================

export async function hasLiveExpressBackend(): Promise<boolean> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 3500) : null;
  try {
    const res = await fetch('/api/admin/status', {
      ...(controller ? { signal: controller.signal } : {}),
    });
    const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
    return res.ok && contentType.includes('application/json');
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function getAdminStatus(): Promise<{ configured: boolean }> {
  try {
    return await apiRequest<{ configured: boolean }>('/api/admin/status');
  } catch (err) {
    if (err instanceof StaticHostingNoBackendError) {
      return { configured: true };
    }
    throw err;
  }
}

export async function claimAdminPasscode(
  passcode: string,
): Promise<{ token: string; name: string }> {
  try {
    return await apiRequest<{ token: string; name: string }>('/api/admin/claim', {
      method: 'POST',
      body: JSON.stringify({ passcode }),
    });
  } catch (err) {
    if (err instanceof StaticHostingNoBackendError || err instanceof TypeError) {
      const ok = await verifyDeveloperPasscodeStatic(passcode);
      if (ok) {
        return { token: CLOUD_ADMIN_TOKEN, name: 'الأدمن المطور' };
      }
      throw new Error('كلمة مرور المطور غير صحيحة.');
    }
    throw err;
  }
}

export async function loginAdminPasscode(
  passcode: string,
): Promise<{ token: string; name: string }> {
  try {
    return await apiRequest<{ token: string; name: string }>('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({ passcode }),
    });
  } catch (err) {
    if (err instanceof StaticHostingNoBackendError || err instanceof TypeError) {
      const ok = await verifyDeveloperPasscodeStatic(passcode);
      if (ok) {
        return { token: CLOUD_ADMIN_TOKEN, name: 'الأدمن المطور' };
      }
      throw new Error('كلمة مرور المطور غير صحيحة.');
    }
    throw err;
  }
}

export async function loginAdminWithGoogle(
  idToken: string,
): Promise<{ token: string; name: string }> {
  try {
    return await apiRequest<{ token: string; name: string }>(
      '/api/admin/firebase-google',
      {
        method: 'POST',
        body: JSON.stringify({ idToken }),
      },
    );
  } catch (err) {
    if (err instanceof StaticHostingNoBackendError) {
      return { token: CLOUD_ADMIN_TOKEN, name: 'نبيل الزريقي' };
    }
    throw err;
  }
}

export async function fetchAdminOverview(adminToken: string): Promise<{
  stations: StationConfig[];
  codes: AccessCodeRecord[];
}> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminOverview(false),
    () =>
      apiRequest<{
        stations: StationConfig[];
        codes: AccessCodeRecord[];
      }>('/api/admin/overview', {}, adminToken),
  );
}

export async function refreshOverviewFromFirestoreAdmin(
  adminToken: string,
): Promise<{
  stations: StationConfig[];
  codes: AccessCodeRecord[];
  subscriberCount: number;
  updatedAtIso: string | null;
}> {
  if (isCloudAdminToken(adminToken)) {
    const overview = await cloudAdminOverview(true);
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      void cloudAdminFetchBackup()
        .then((backup) => syncStaffCachesToFirestore(backup))
        .catch(() => {});
    }
    const subscriberCount = overview.stations.reduce(
      (sum, st) => sum + (st.subscriberCount ?? 0),
      0,
    );
    return {
      stations: overview.stations,
      codes: overview.codes,
      subscriberCount,
      updatedAtIso: new Date().toISOString(),
    };
  }

  let updatedAtIso: string | null = null;
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    await clearCloudVaultLocalCache();
    const [snap, tombstones] = await Promise.all([
      loadAdminStoreFromFirestore(true).catch(() => null),
      loadDeletedCodeTombstones(),
    ]);
    updatedAtIso = snap?.updatedAtIso ?? null;
    if (snap && (snap.stationCount > 0 || snap.codeCount > 0)) {
      const cleanedBackup: AdminStoreBackupPayload = {
        ...snap.backup,
        codes: filterCodesByTombstones(snap.backup.codes ?? {}, tombstones),
        deletedCodes: tombstones,
      };
      const enrichedBackup = await mergeCloudActivityIntoAdminBackup(cleanedBackup).catch(
        () => cleanedBackup,
      );
      await restoreAdminBackup(adminToken, enrichedBackup, 'merge');
      void syncStaffCachesToFirestore(enrichedBackup).catch(() => {});
    }
  }
  const overview = await fetchAdminOverview(adminToken);
  const subscriberCount = overview.stations.reduce(
    (sum, st) => sum + (st.subscriberCount ?? 0),
    0,
  );
  return {
    stations: overview.stations,
    codes: overview.codes,
    subscriberCount,
    updatedAtIso,
  };
}

export async function createStationAdmin(
  adminToken: string,
  params: {
    stationName: string;
    kwhPriceYer?: number;
    maxCollectors?: number;
    maxSubscribers?: number;
  },
): Promise<{ station: StationConfig }> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminCreateStation(params),
    () =>
      apiRequest<{ station: StationConfig }>(
        '/api/admin/stations',
        {
          method: 'POST',
          body: JSON.stringify(params),
        },
        adminToken,
      ),
  );
}

export async function toggleStationStatusAdmin(
  adminToken: string,
  stationId: string,
  licenseStatus: 'active' | 'suspended',
): Promise<{ station: StationConfig }> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminToggleStationStatus(stationId, licenseStatus),
    () =>
      apiRequest<{ station: StationConfig }>(
        `/api/admin/stations/${encodeURIComponent(stationId)}/status`,
        {
          method: 'POST',
          body: JSON.stringify({ licenseStatus }),
        },
        adminToken,
      ),
  );
}

export async function toggleStationAiVerificationAdmin(
  adminToken: string,
  stationId: string,
  enabled: boolean,
): Promise<{ station: StationConfig }> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminToggleAiVerification(stationId, enabled),
    () =>
      apiRequest<{ station: StationConfig }>(
        `/api/admin/stations/${encodeURIComponent(stationId)}/ai-verification`,
        {
          method: 'POST',
          body: JSON.stringify({ enabled }),
        },
        adminToken,
      ),
  );
}

export async function generateAccessCodeAdmin(
  adminToken: string,
  params: {
    name: string;
    role: 'manager' | 'collector' | 'accountant';
    stationId?: string;
    newStationName?: string;
    phone?: string;
    assignedZones?: string[];
    permissions?: CollectorPermissions;
    customCode?: string;
  },
): Promise<{ codeRecord: AccessCodeRecord; station: StationConfig }> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminGenerateAccessCode(params),
    () =>
      runWithAdminMutationLock(async () => {
        const res = await apiRequest<{
          codeRecord: AccessCodeRecord;
          station: StationConfig;
        }>(
          '/api/admin/codes',
          {
            method: 'POST',
            body: JSON.stringify(params),
          },
          adminToken,
        );
        await clearDeletedCodeTombstone(res.codeRecord.code);
        await saveAccessCodeToFirestore(res.codeRecord).catch(() => {});
        return res;
      }),
  );
}

export async function toggleAccessCodeAdmin(
  adminToken: string,
  code: string,
  updates: {
    active?: boolean;
    permissions?: CollectorPermissions;
    assignedZones?: string[];
  },
): Promise<{ codeRecord: AccessCodeRecord }> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminToggleAccessCode(code, updates),
    () =>
      runWithAdminMutationLock(async () => {
        const res = await apiRequest<{ codeRecord: AccessCodeRecord }>(
          `/api/admin/codes/${encodeURIComponent(code)}/toggle`,
          {
            method: 'POST',
            body: JSON.stringify(updates),
          },
          adminToken,
        );
        await saveAccessCodeToFirestore(res.codeRecord).catch(() => {});
        return res;
      }),
  );
}

export async function resetCodePinAdmin(
  adminToken: string,
  code: string,
): Promise<{ codeRecord: AccessCodeRecord }> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminResetCodePin(code),
    () =>
      runWithAdminMutationLock(async () => {
        const res = await apiRequest<{ codeRecord: AccessCodeRecord }>(
          `/api/admin/codes/${encodeURIComponent(code)}/reset-pin`,
          {
            method: 'POST',
            body: JSON.stringify({}),
          },
          adminToken,
        );
        await saveAccessCodeToFirestore(res.codeRecord).catch(() => {});
        return res;
      }),
  );
}

export async function deleteAccessCodeAdmin(
  adminToken: string,
  code: string,
  codeMeta?: Partial<AccessCodeRecord> | null,
): Promise<{ deleted: boolean; code: string }> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminDeleteAccessCode(code),
    () =>
      runWithAdminMutationLock(async () => {
        await recordDeletedCodeTombstone(code);
        const res = await apiRequest<{ deleted: boolean; code: string }>(
          `/api/admin/codes/${encodeURIComponent(code)}`,
          {
            method: 'DELETE',
          },
          adminToken,
        );
        await deleteAccessCodeFromFirestore(code, codeMeta).catch(() => {});
        return res;
      }),
  );
}

export async function uploadSubscribersChunkedAdmin(
  adminToken: string,
  params: {
    stationId: string;
    subscribers: Subscriber[];
    replaceAll?: boolean;
    onProgress?: (uploaded: number, total: number) => void;
  },
): Promise<{ totalSubscribers: number }> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminUploadSubscribersChunked(params),
    async () => {
      const chunkSize = 400;
      let uploaded = 0;
      let totalSubscribers = 0;

      for (let i = 0; i < params.subscribers.length; i += chunkSize) {
        const chunk = params.subscribers.slice(i, i + chunkSize);
        const res = await apiRequest<{
          importedCount: number;
          totalSubscribers: number;
        }>(
          `/api/admin/stations/${encodeURIComponent(params.stationId)}/subscribers/upload-chunk`,
          {
            method: 'POST',
            body: JSON.stringify({
              subscribers: chunk,
              replaceAll: Boolean(params.replaceAll && i === 0),
            }),
          },
          adminToken,
        );
        uploaded += chunk.length;
        totalSubscribers = res.totalSubscribers;
        params.onProgress?.(uploaded, params.subscribers.length);
      }

      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        await syncStationSubscribersBatchToFirestore({
          stationId: params.stationId,
          subscribers: params.subscribers,
          replaceAll: Boolean(params.replaceAll),
        }).catch(() => false);
      }

      return { totalSubscribers };
    },
  );
}

export async function fetchStationSubscribersAdmin(
  adminToken: string,
  stationId: string,
): Promise<Subscriber[]> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminFetchStationSubscribers(stationId),
    async () => {
      const [res, fsStation, fsSubs, activity, localAcc] = await Promise.all([
        apiRequest<{ subscribers: Array<Omit<Subscriber, 'syncStatus'>> }>(
          `/api/admin/stations/${encodeURIComponent(stationId)}/subscribers`,
          {},
          adminToken,
        ),
        loadStationDocFromFirestore(stationId).catch(() => null),
        loadStationSubscribersFromFirestore(stationId).catch(() => []),
        loadStationCloudActivityFromFirestore(stationId).catch(() => null),
        loadStationAccountingLocal(stationId).catch(() => ({ payments: [], ledger: [] })),
      ]);
      const serverSubs = (res.subscribers ?? []).map((s) => ({
        ...s,
        syncStatus: 'synced' as const,
      }));
      const fsClearCutoff = getStationClearCutoff(fsStation);
      let baseSubs: Subscriber[] = serverSubs;
      if (fsClearCutoff) {
        baseSubs = fsSubs.filter((s) => isPostClearTimestamp(s.updatedAt, fsClearCutoff));
      } else if (fsSubs.length > 0) {
        const subMap = new Map<string, Subscriber>();
        serverSubs.forEach((s) => subMap.set(s.id, s));
        fsSubs.forEach((s) => subMap.set(s.id, mergeSubscriberRecords(subMap.get(s.id), s)));
        baseSubs = Array.from(subMap.values());
      }
      if (!activity && localAcc.payments.length === 0 && localAcc.ledger.length === 0) {
        return baseSubs;
      }
      return reconcileSubscribersWithFullLedger({
        subscribers: baseSubs,
        readings: (activity?.readings ?? []).filter((r) => isPostClearTimestamp(r.recordedAt, fsClearCutoff)),
        receipts: (activity?.receipts ?? []).filter((rc) => isPostClearTimestamp(rc.paidAt, fsClearCutoff)),
        payments: mergePaymentLists(activity?.payments ?? [], localAcc.payments).filter(
          (p) => !p.isTest && isPostClearTimestamp(p.paidAt, fsClearCutoff),
        ),
        ledgerEntries: mergeLedgerLists(activity?.ledger ?? [], localAcc.ledger).filter(
          (l) => !l.isTest && isPostClearTimestamp(l.date || l.createdAt, fsClearCutoff),
        ),
      });
    },
  );
}

export async function createManualSubscriberAdmin(
  adminToken: string,
  params: {
    stationId: string;
    subscriberNumber: string;
    subscriberName: string;
    meterNumber?: string;
    phone: string;
    previousReading: number;
    previousDebtYer: number;
    last3MonthsAvgKwh?: number;
    zoneStreet: string;
    sequenceOrder?: number;
  },
): Promise<{ subscriber: Subscriber; totalSubscribers: number }> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminCreateManualSubscriber(params),
    async () => {
      const res = await apiRequest<{
        subscriber: Omit<Subscriber, 'syncStatus'>;
        totalSubscribers: number;
      }>(
        `/api/admin/stations/${encodeURIComponent(params.stationId)}/subscribers`,
        {
          method: 'POST',
          body: JSON.stringify(params),
        },
        adminToken,
      );
      const created: Subscriber = { ...res.subscriber, syncStatus: 'synced' };
      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        await saveStationSubscriberToFirestore({
          stationId: params.stationId,
          subscriber: created,
        }).catch(() => false);
      }
      return {
        subscriber: created,
        totalSubscribers: res.totalSubscribers,
      };
    },
  );
}

export async function deleteSubscriberAdmin(
  adminToken: string,
  stationId: string,
  subscriberId: string,
): Promise<{ deleted: boolean; totalSubscribers: number }> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminDeleteSubscriber(stationId, subscriberId),
    async () => {
      const res = await apiRequest<{ deleted: boolean; totalSubscribers: number }>(
        `/api/admin/stations/${encodeURIComponent(stationId)}/subscribers/${encodeURIComponent(subscriberId)}`,
        {
          method: 'DELETE',
        },
        adminToken,
      );
      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        await deleteStationSubscriberFromFirestore({
          stationId,
          subscriberId,
          totalRemaining: res.totalSubscribers,
        }).catch(() => false);
      }
      return res;
    },
  );
}

export async function fetchAdminBackup(adminToken: string): Promise<{
  stations: Record<string, StationConfig>;
  codes: Record<string, AccessCodeRecord>;
  stationData: Record<string, unknown>;
  exportedAt: string;
}> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminFetchBackup(),
    () =>
      apiRequest<{
        stations: Record<string, StationConfig>;
        codes: Record<string, AccessCodeRecord>;
        stationData: Record<string, unknown>;
        exportedAt: string;
      }>('/api/admin/backup', {}, adminToken),
  );
}

export async function restoreAdminBackup(
  adminToken: string,
  backup: {
    stations: Record<string, StationConfig>;
    codes: Record<string, AccessCodeRecord>;
    stationData: Record<string, unknown>;
  },
  mode: 'merge' | 'replace' = 'merge',
): Promise<{
  ok: boolean;
  stationCount: number;
  codeCount: number;
  subscriberCount: number;
}> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminRestoreBackup(backup as AdminStoreBackupPayload, mode),
    () =>
      apiRequest<{
        ok: boolean;
        stationCount: number;
        codeCount: number;
        subscriberCount: number;
      }>(
        '/api/admin/restore',
        {
          method: 'POST',
          body: JSON.stringify({ ...backup, mode }),
        },
        adminToken,
      ),
  );
}

export async function fetchCloudAutoBackup(params: {
  adminToken?: string | null;
  firebaseIdToken?: string | null;
}): Promise<
  AdminStoreBackupPayload & {
    counts: { stationCount: number; codeCount: number; subscriberCount: number };
    hasData: boolean;
  }
> {
  const headers: Record<string, string> = {};
  if (params.firebaseIdToken) {
    headers['X-Firebase-Id-Token'] = params.firebaseIdToken;
  }
  return apiRequest<
    AdminStoreBackupPayload & {
      counts: { stationCount: number; codeCount: number; subscriberCount: number };
      hasData: boolean;
    }
  >('/api/admin/cloud-auto-backup', { headers }, params.adminToken);
}

export async function restoreCloudAutoBackup(params: {
  adminToken?: string | null;
  firebaseIdToken?: string | null;
  backup: AdminStoreBackupPayload;
  mode?: 'merge' | 'replace';
}): Promise<{
  ok: boolean;
  stationCount: number;
  codeCount: number;
  subscriberCount: number;
}> {
  const headers: Record<string, string> = {};
  if (params.firebaseIdToken) {
    headers['X-Firebase-Id-Token'] = params.firebaseIdToken;
  }
  return apiRequest<{
    ok: boolean;
    stationCount: number;
    codeCount: number;
    subscriberCount: number;
  }>(
    '/api/admin/cloud-auto-restore',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...params.backup, mode: params.mode ?? 'merge' }),
    },
    params.adminToken,
  );
}

export async function fetchStationDetailsAdmin(
  adminToken: string,
  stationId: string,
): Promise<{
  station: StationConfig;
  readings: MeterReading[];
  receipts: PaymentReceipt[];
  expenses: DieselExpenseEntry[];
  alerts: ManagerAlert[];
}> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminFetchStationDetails(stationId),
    () =>
      apiRequest<{
        station: StationConfig;
        readings: MeterReading[];
        receipts: PaymentReceipt[];
        expenses: DieselExpenseEntry[];
        alerts: ManagerAlert[];
      }>(`/api/admin/stations/${encodeURIComponent(stationId)}/details`, {}, adminToken),
  );
}

export async function deleteStationAdmin(
  adminToken: string,
  stationId: string,
): Promise<{ deleted: boolean; stationId: string }> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminDeleteStation(stationId),
    () =>
      apiRequest<{ deleted: boolean; stationId: string }>(
        `/api/admin/stations/${encodeURIComponent(stationId)}`,
        { method: 'DELETE' },
        adminToken,
      ),
  );
}

export async function deleteReadingAdmin(
  adminToken: string,
  stationId: string,
  readingId: string,
): Promise<{ deleted: boolean; id: string }> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminDeleteRecord(stationId, 'readings', readingId),
    () =>
      apiRequest<{ deleted: boolean; id: string }>(
        `/api/admin/stations/${encodeURIComponent(stationId)}/readings/${encodeURIComponent(readingId)}`,
        { method: 'DELETE' },
        adminToken,
      ),
  );
}

export async function deleteReceiptAdmin(
  adminToken: string,
  stationId: string,
  receiptId: string,
): Promise<{ deleted: boolean; id: string }> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminDeleteRecord(stationId, 'receipts', receiptId),
    () =>
      apiRequest<{ deleted: boolean; id: string }>(
        `/api/admin/stations/${encodeURIComponent(stationId)}/receipts/${encodeURIComponent(receiptId)}`,
        { method: 'DELETE' },
        adminToken,
      ),
  );
}

export async function deleteExpenseAdmin(
  adminToken: string,
  stationId: string,
  expenseId: string,
): Promise<{ deleted: boolean; id: string }> {
  return withCloudAdmin(
    adminToken,
    () => cloudAdminDeleteRecord(stationId, 'expenses', expenseId),
    () =>
      apiRequest<{ deleted: boolean; id: string }>(
        `/api/admin/stations/${encodeURIComponent(stationId)}/expenses/${encodeURIComponent(expenseId)}`,
        { method: 'DELETE' },
        adminToken,
      ),
  );
}

// ============================================================
// Public Code Entry & Staff Session Operations
// ============================================================

function mapServerState(raw: {
  station: StationConfig;
  collectors?: AccessCodeRecord[];
  subscribers?: Subscriber[];
  readings?: MeterReading[];
  receipts?: PaymentReceipt[];
  alerts?: ManagerAlert[];
  expenses?: DieselExpenseEntry[];
  collectorLocations?: CollectorLocationRecord[];
  payments?: StationPaymentRecord[];
  ledger?: LedgerEntry[];
}): StationLocalState {
  const collectors: CollectorProfile[] = (raw.collectors ?? []).map((c) => {
    const mode = resolveCollectorPermissionMode(
      c.active,
      c.permissions,
      c.permissionMode,
    );
    const preset = applyCollectorPermissionMode(mode);
    return {
      id: c.code,
      code: c.code,
      name: c.name,
      email: '',
      phone: c.phone,
      assignedZones: c.assignedZones ?? [],
      permissions: preset.permissions,
      permissionMode: mode,
      active: preset.active,
      inviteCode: c.code,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    };
  });

  return {
    station: {
      ...raw.station,
      aiPhotoVerificationEnabled:
        typeof raw.station.aiPhotoVerificationEnabled === 'boolean'
          ? raw.station.aiPhotoVerificationEnabled
          : true,
    },
    collectors,
    subscribers: (raw.subscribers ?? []).map((s) => ({
      ...s,
      syncStatus: 'synced',
    })),
    readings: (raw.readings ?? [])
      .map((r) => ({ ...r, syncStatus: 'synced' as const }))
      .sort((a, b) =>
        compareChronologicalAsc(a.recordedAt, b.recordedAt, undefined, undefined, a.id, b.id),
      ),
    receipts: (raw.receipts ?? [])
      .map((rc) => ({ ...rc, syncStatus: 'synced' as const }))
      .sort((a, b) =>
        compareChronologicalAsc(a.paidAt, b.paidAt, getRecordReceiptSeq(a), getRecordReceiptSeq(b), a.id, b.id),
      ),
    alerts: (raw.alerts ?? [])
      .map((al) => ({ ...al, syncStatus: 'synced' as const }))
      .sort((a, b) =>
        compareChronologicalAsc(a.createdAt, b.createdAt, undefined, undefined, a.id, b.id),
      ),
    expenses: (raw.expenses ?? []).sort((a, b) =>
      compareChronologicalAsc(a.date || a.createdAt, b.date || b.createdAt, undefined, undefined, a.id, b.id),
    ),
    collectorLocations: raw.collectorLocations ?? [],
    payments: (raw.payments ?? [])
      .filter((p) => !p.isTest)
      .map((p) => ({ ...p, syncStatus: 'synced' as const }))
      .sort((a, b) =>
        compareChronologicalAsc(a.paidAt, b.paidAt, getRecordReceiptSeq(a), getRecordReceiptSeq(b), a.id, b.id),
      ),
    ledger: (raw.ledger ?? [])
      .filter((l) => !l.isTest)
      .map((l) => ({ ...l, syncStatus: 'synced' as const }))
      .sort((a, b) =>
        compareChronologicalAsc(a.date || a.createdAt, b.date || b.createdAt, undefined, undefined, a.id, b.id),
      ),
  };
}

function mergeCloudActivityIntoState(
  state: StationLocalState,
  activity: {
    readings: MeterReading[];
    receipts: PaymentReceipt[];
    alerts: ManagerAlert[];
    collectorLocations: CollectorLocationRecord[];
    payments?: StationPaymentRecord[];
    ledger?: LedgerEntry[];
  },
): StationLocalState {
  const clearedAt = getStationClearCutoff(state.station);
  const isAfterClear = (ts?: string) => isPostClearTimestamp(ts, clearedAt);

  const rdMap = new Map<string, MeterReading>();
  activity.readings
    .filter((r) => isAfterClear(r.recordedAt))
    .forEach((r) =>
      rdMap.set(r.id, { ...r, syncStatus: 'synced', firestoreSynced: true }),
    );
  state.readings
    .filter((r) => isAfterClear(r.recordedAt))
    .forEach((r) => {
      const existing = rdMap.get(r.id);
      if (!existing) {
        rdMap.set(r.id, r);
      } else {
        rdMap.set(r.id, {
          ...existing,
          ...r,
          photoUrl: r.photoUrl || existing.photoUrl || '',
          hasLocalPhoto: Boolean(r.photoUrl || r.hasLocalPhoto || existing.hasLocalPhoto),
          syncStatus: r.syncStatus === 'pending' ? 'pending' : 'synced',
          firestoreSynced: true,
          serverSynced: r.serverSynced ?? existing.serverSynced,
        });
      }
    });
  const readings = Array.from(rdMap.values()).sort((a, b) =>
    compareChronologicalAsc(a.recordedAt, b.recordedAt, undefined, undefined, a.id, b.id),
  );

  const rcMap = new Map<string, PaymentReceipt>();
  activity.receipts
    .filter((rc) => isAfterClear(rc.paidAt))
    .forEach((rc) =>
      rcMap.set(rc.id, { ...rc, syncStatus: 'synced', firestoreSynced: true }),
    );
  state.receipts
    .filter((rc) => isAfterClear(rc.paidAt))
    .forEach((rc) => {
      const existing = rcMap.get(rc.id);
      if (!existing) {
        rcMap.set(rc.id, rc);
      } else {
        rcMap.set(rc.id, {
          ...existing,
          ...rc,
          syncStatus: rc.syncStatus === 'pending' ? 'pending' : 'synced',
          firestoreSynced: true,
          serverSynced: rc.serverSynced ?? existing.serverSynced,
        });
      }
    });
  const receipts = Array.from(rcMap.values()).sort((a, b) =>
    compareChronologicalAsc(a.paidAt, b.paidAt, getRecordReceiptSeq(a), getRecordReceiptSeq(b), a.id, b.id),
  );

  const cloudAlertsSynced = activity.alerts
    .filter((al) => isAfterClear(al.createdAt))
    .map((al) => ({
      ...al,
      syncStatus: 'synced' as const,
      firestoreSynced: true,
    }));
  const localAlertsFiltered = (state.alerts ?? []).filter((al) =>
    isAfterClear(al.createdAt),
  );
  const alerts = mergeAlertLists(localAlertsFiltered, cloudAlertsSynced);

  const locMap = new Map<string, CollectorLocationRecord>();
  (state.collectorLocations ?? []).forEach((l) => locMap.set(l.collectorCode, l));
  activity.collectorLocations.forEach((l) => {
    const cur = locMap.get(l.collectorCode);
    if (!cur || String(l.updatedAt).localeCompare(String(cur.updatedAt)) >= 0) {
      locMap.set(l.collectorCode, l);
    }
  });
  const collectorLocations = Array.from(locMap.values()).sort((a, b) =>
    compareChronologicalAsc(a.updatedAt, b.updatedAt, undefined, undefined, a.collectorCode, b.collectorCode),
  );

  const payments = mergePaymentLists(
    (activity.payments ?? []).filter((p) => !p.isTest && isAfterClear(p.paidAt)),
    (state.payments ?? []).filter((p) => !p.isTest && isAfterClear(p.paidAt)),
  ).filter((p) => !p.isTest && isAfterClear(p.paidAt));
  const ledger = mergeLedgerLists(
    (activity.ledger ?? []).filter(
      (l) => !l.isTest && isAfterClear(l.date || l.createdAt),
    ),
    (state.ledger ?? []).filter(
      (l) => !l.isTest && isAfterClear(l.date || l.createdAt),
    ),
  ).filter((l) => !l.isTest && isAfterClear(l.date || l.createdAt));

  const subscribers = reconcileSubscribersWithFullLedger({
    subscribers: state.subscribers,
    readings,
    receipts,
    payments,
    ledgerEntries: ledger,
  });

  return {
    ...state,
    subscribers,
    readings,
    receipts,
    alerts,
    expenses: (state.expenses ?? []).filter((e) => isAfterClear(e.date || e.createdAt)),
    collectorLocations,
    payments,
    ledger,
  };
}

export function applyTariffSettingsToState(
  state: StationLocalState,
  tariff: StationTariffSettings,
): StationLocalState {
  const localVer = Number(state.station.tariffVersion ?? 0);
  const incomingVer = Number(tariff.version ?? 1);
  if (incomingVer < localVer) {
    return state;
  }
  if (
    incomingVer === localVer &&
    state.station.updatedAt &&
    tariff.updatedAt &&
    tariff.updatedAt <= state.station.updatedAt
  ) {
    return state;
  }
  return {
    ...state,
    station: {
      ...state.station,
      stationName: tariff.stationName || state.station.stationName,
      kwhPriceYer: tariff.pricePerKwh,
      minimumFeeYer: tariff.minCharge,
      mainGeneratorKwh: tariff.mainGeneratorKwh,
      ...(tariff.zoneGeneratorKwh
        ? { zoneGeneratorKwh: tariff.zoneGeneratorKwh }
        : state.station.zoneGeneratorKwh
          ? { zoneGeneratorKwh: state.station.zoneGeneratorKwh }
          : {}),
      ...(tariff.zoneCycleGeneratorKwh
        ? { zoneCycleGeneratorKwh: tariff.zoneCycleGeneratorKwh }
        : state.station.zoneCycleGeneratorKwh
          ? { zoneCycleGeneratorKwh: state.station.zoneCycleGeneratorKwh }
          : {}),
      ...(tariff.zoneQuotaPercents
        ? { zoneQuotaPercents: tariff.zoneQuotaPercents }
        : state.station.zoneQuotaPercents
          ? { zoneQuotaPercents: state.station.zoneQuotaPercents }
          : {}),
      ...(typeof tariff.zoneQuotaPercentsLocked === 'boolean'
        ? { zoneQuotaPercentsLocked: tariff.zoneQuotaPercentsLocked }
        : typeof state.station.zoneQuotaPercentsLocked === 'boolean'
          ? { zoneQuotaPercentsLocked: state.station.zoneQuotaPercentsLocked }
          : {}),
      ...(tariff.zoneCycleTotalGenKwh
        ? { zoneCycleTotalGenKwh: tariff.zoneCycleTotalGenKwh }
        : state.station.zoneCycleTotalGenKwh
          ? { zoneCycleTotalGenKwh: state.station.zoneCycleTotalGenKwh }
          : {}),
      ...(tariff.generators
        ? { generators: tariff.generators }
        : state.station.generators
          ? { generators: state.station.generators }
          : {}),
      updatedAt: tariff.updatedAt || state.station.updatedAt,
      tariffVersion: incomingVer,
      tariffUpdatedBy: tariff.updatedBy,
    },
  };
}

export function getStationClearCutoff(
  station?: Partial<StationConfig> | null,
): string {
  if (
    !station ||
    station.foundationalExcelUploaded !== false ||
    !station.foundationalClearedAt
  ) {
    return '';
  }
  const clearedAt = String(station.foundationalClearedAt);
  const uploadedAt = String(station.foundationalExcelUploadedAt ?? '');
  if (uploadedAt && uploadedAt > clearedAt) {
    return '';
  }
  return clearedAt;
}

export function isPostClearTimestamp(
  ts: string | undefined | null,
  clearCutoff: string,
): boolean {
  if (!clearCutoff) return true;
  const v = String(ts ?? '').trim();
  return Boolean(v) && v > clearCutoff;
}

function mergeStationConfigSafely(
  currentStation: StationConfig,
  incomingStation: StationConfig,
): StationConfig {
  const curVer = Number(currentStation.tariffVersion ?? 0);
  const incVer = Number(incomingStation.tariffVersion ?? 0);
  const curAt = String(currentStation.updatedAt ?? '');
  const incAt = String(incomingStation.updatedAt ?? '');
  const keepCurrentTariff =
    curVer > incVer || (curVer === incVer && Boolean(curAt) && curAt > incAt);

  return {
    ...currentStation,
    ...incomingStation,
    ...(keepCurrentTariff
      ? {
          stationName: currentStation.stationName,
          kwhPriceYer: currentStation.kwhPriceYer,
          minimumFeeYer: currentStation.minimumFeeYer,
          mainGeneratorKwh: currentStation.mainGeneratorKwh,
          ...(currentStation.zoneGeneratorKwh
            ? { zoneGeneratorKwh: currentStation.zoneGeneratorKwh }
            : {}),
          ...(currentStation.zoneCycleGeneratorKwh
            ? { zoneCycleGeneratorKwh: currentStation.zoneCycleGeneratorKwh }
            : {}),
          ...(currentStation.zoneQuotaPercents
            ? { zoneQuotaPercents: currentStation.zoneQuotaPercents }
            : {}),
          ...(typeof currentStation.zoneQuotaPercentsLocked === 'boolean'
            ? { zoneQuotaPercentsLocked: currentStation.zoneQuotaPercentsLocked }
            : {}),
          ...(currentStation.zoneCycleTotalGenKwh
            ? { zoneCycleTotalGenKwh: currentStation.zoneCycleTotalGenKwh }
            : {}),
          ...(currentStation.generators
            ? { generators: currentStation.generators }
            : {}),
          ...(typeof currentStation.tariffVersion === 'number'
            ? { tariffVersion: currentStation.tariffVersion }
            : {}),
          ...(currentStation.tariffUpdatedBy
            ? { tariffUpdatedBy: currentStation.tariffUpdatedBy }
            : {}),
          ...(typeof currentStation.aiPhotoVerificationEnabled === 'boolean'
            ? { aiPhotoVerificationEnabled: currentStation.aiPhotoVerificationEnabled }
            : {}),
          updatedAt: currentStation.updatedAt,
        }
      : {
          ...(incomingStation.zoneCycleGeneratorKwh
            ? { zoneCycleGeneratorKwh: incomingStation.zoneCycleGeneratorKwh }
            : currentStation.zoneCycleGeneratorKwh
              ? { zoneCycleGeneratorKwh: currentStation.zoneCycleGeneratorKwh }
              : {}),
          ...(incomingStation.zoneQuotaPercents
            ? { zoneQuotaPercents: incomingStation.zoneQuotaPercents }
            : currentStation.zoneQuotaPercents
              ? { zoneQuotaPercents: currentStation.zoneQuotaPercents }
              : {}),
          ...(typeof incomingStation.zoneQuotaPercentsLocked === 'boolean'
            ? { zoneQuotaPercentsLocked: incomingStation.zoneQuotaPercentsLocked }
            : typeof currentStation.zoneQuotaPercentsLocked === 'boolean'
              ? { zoneQuotaPercentsLocked: currentStation.zoneQuotaPercentsLocked }
              : {}),
          ...(incomingStation.zoneCycleTotalGenKwh
            ? { zoneCycleTotalGenKwh: incomingStation.zoneCycleTotalGenKwh }
            : currentStation.zoneCycleTotalGenKwh
              ? { zoneCycleTotalGenKwh: currentStation.zoneCycleTotalGenKwh }
              : {}),
          ...(incomingStation.generators
            ? { generators: incomingStation.generators }
            : currentStation.generators
              ? { generators: currentStation.generators }
              : {}),
          aiPhotoVerificationEnabled:
            typeof incomingStation.aiPhotoVerificationEnabled === 'boolean'
              ? incomingStation.aiPhotoVerificationEnabled
              : typeof currentStation.aiPhotoVerificationEnabled === 'boolean'
                ? currentStation.aiPhotoVerificationEnabled
                : true,
        }),
    officialModeStarted: Boolean(
      currentStation.officialModeStarted || incomingStation.officialModeStarted,
    ),
    officialModeStartedAt:
      incomingStation.officialModeStartedAt || currentStation.officialModeStartedAt,
    ...(() => {
      const curUp = String(currentStation.foundationalExcelUploadedAt ?? '');
      const incUp = String(incomingStation.foundationalExcelUploadedAt ?? '');
      const curClr = String(currentStation.foundationalClearedAt ?? '');
      const incClr = String(incomingStation.foundationalClearedAt ?? '');
      const latestUp = curUp >= incUp ? curUp : incUp;
      const latestClr = curClr >= incClr ? curClr : incClr;
      const clearedMoreRecently = Boolean(latestClr && latestClr >= latestUp);
      return {
        foundationalExcelUploaded: clearedMoreRecently
          ? false
          : Boolean(
              currentStation.foundationalExcelUploaded ||
                incomingStation.foundationalExcelUploaded,
            ),
        foundationalExcelUploadedAt: clearedMoreRecently
          ? undefined
          : latestUp || undefined,
        foundationalClearedAt: clearedMoreRecently ? latestClr : undefined,
      };
    })(),
    testModeCleared: Boolean(
      currentStation.testModeCleared || incomingStation.testModeCleared,
    ),
  };
}

export function mergeRealtimeActivityIntoState(
  local: StationLocalState,
  activity: {
    readings?: MeterReading[];
    receipts?: PaymentReceipt[];
    alerts?: ManagerAlert[];
    collectorLocations?: CollectorLocationRecord[];
    collectors?: CollectorProfile[];
    subscribers?: Subscriber[];
    station?: StationConfig;
    payments?: StationPaymentRecord[];
    ledger?: LedgerEntry[];
  },
): StationLocalState {
  const pendingLifecycle = getPendingLifecycleMirror(local.station.stationId);
  let nextStation = local.station;
  if (activity.station && activity.station.stationId === local.station.stationId) {
    nextStation = mergeStationConfigSafely(local.station, activity.station);
  }

  // Respect pending local foundational delete/upload if remote hasn't superseded it
  if (pendingLifecycle?.action === 'delete') {
    const incUp = String(activity.station?.foundationalExcelUploadedAt ?? '');
    if (!incUp || incUp <= pendingLifecycle.timestamp) {
      nextStation = {
        ...nextStation,
        foundationalExcelUploaded: false,
        foundationalExcelUploadedAt: undefined,
        foundationalClearedAt:
          nextStation.foundationalClearedAt &&
          String(nextStation.foundationalClearedAt) >= pendingLifecycle.timestamp
            ? nextStation.foundationalClearedAt
            : pendingLifecycle.timestamp,
      };
    }
  } else if (pendingLifecycle?.action === 'upload') {
    const incClr = String(activity.station?.foundationalClearedAt ?? '');
    if (!incClr || pendingLifecycle.timestamp > incClr) {
      nextStation = {
        ...nextStation,
        foundationalExcelUploaded: true,
        foundationalExcelUploadedAt: pendingLifecycle.timestamp,
        foundationalClearedAt: undefined,
      };
    }
  }

  let baseSubscribers = local.subscribers;
  const clearCutoff = getStationClearCutoff(nextStation);
  const isPostClear = (ts?: string) => isPostClearTimestamp(ts, clearCutoff);
  const hasPendingUpload =
    pendingLifecycle?.action === 'upload' ||
    local.subscribers.some((s) => Boolean(s.importedLocally));

  if (activity.subscribers !== undefined) {
    const incomingSubs = clearCutoff
      ? activity.subscribers.filter((s) => isPostClear(s.updatedAt))
      : activity.subscribers;

    if (incomingSubs.length === 0) {
      if (clearCutoff) {
        baseSubscribers = local.subscribers.filter(
          (s) => s.syncStatus === 'pending' && isPostClear(s.updatedAt),
        );
      } else if (hasPendingUpload) {
        baseSubscribers = local.subscribers.filter(
          (s) => s.syncStatus === 'pending' || Boolean(s.importedLocally),
        );
      }
    } else {
      const incUploadedAt = String(nextStation.foundationalExcelUploadedAt ?? '');
      const localUploadedAt = String(local.station.foundationalExcelUploadedAt ?? '');
      const freshReupload = Boolean(incUploadedAt && incUploadedAt > localUploadedAt);
      const liveIds = new Set(incomingSubs.map((s) => s.id));

      const subMap = new Map<string, Subscriber>();
      if (clearCutoff) {
        local.subscribers
          .filter((s) => s.syncStatus === 'pending' && isPostClear(s.updatedAt))
          .forEach((s) => subMap.set(s.id, s));
      } else if (freshReupload) {
        local.subscribers
          .filter((s) => s.syncStatus === 'pending' || Boolean(s.importedLocally))
          .forEach((s) => subMap.set(s.id, s));
      } else {
        local.subscribers
          .filter(
            (s) =>
              s.syncStatus === 'pending' ||
              Boolean(s.importedLocally) ||
              liveIds.has(s.id),
          )
          .forEach((s) => subMap.set(s.id, s));
      }

      incomingSubs.forEach((inc) => {
        const existing = subMap.get(inc.id);
        const incHasName = Boolean(String(inc.subscriberName ?? '').trim());
        if (!existing) {
          if (incHasName) {
            subMap.set(inc.id, inc);
          }
        } else if (existing.syncStatus === 'pending' || existing.importedLocally) {
          subMap.set(inc.id, mergeSubscriberRecords(inc, existing));
        } else {
          const incNewer =
            !existing.updatedAt ||
            !inc.updatedAt ||
            String(inc.updatedAt).localeCompare(String(existing.updatedAt)) >= 0;
          const merged = incNewer
            ? mergeSubscriberRecords(existing, inc)
            : mergeSubscriberRecords(inc, existing);
          subMap.set(
            inc.id,
            incNewer && incHasName
              ? {
                  ...merged,
                  meterNumber: inc.meterNumber,
                  needsMeterNumberCompletion: inc.needsMeterNumberCompletion,
                  needsMeterReview: inc.needsMeterReview,
                  previousDebtYer: inc.previousDebtYer,
                  creditBalanceYer: inc.creditBalanceYer,
                }
              : merged,
          );
        }
      });
      baseSubscribers = Array.from(subMap.values());
    }
  } else if (clearCutoff) {
    baseSubscribers = local.subscribers.filter((s) => isPostClear(s.updatedAt));
  }

  const baseState: StationLocalState = {
    ...local,
    station: nextStation,
    subscribers: baseSubscribers,
    readings: clearCutoff
      ? local.readings.filter((r) => isPostClear(r.recordedAt))
      : local.readings,
    receipts: clearCutoff
      ? local.receipts.filter((rc) => isPostClear(rc.paidAt))
      : local.receipts,
    alerts: clearCutoff
      ? (local.alerts ?? []).filter((al) => isPostClear(al.createdAt))
      : local.alerts,
    expenses: clearCutoff
      ? (local.expenses ?? []).filter((e) => isPostClear(e.date || e.createdAt))
      : local.expenses,
    payments: clearCutoff
      ? (local.payments ?? []).filter((p) => isPostClear(p.paidAt))
      : local.payments,
    ledger: clearCutoff
      ? (local.ledger ?? []).filter((l) => isPostClear(l.date || l.createdAt))
      : local.ledger,
  };

  const mergedPartial = mergeCloudActivityIntoState(baseState, {
    readings: activity.readings ?? baseState.readings,
    receipts: activity.receipts ?? baseState.receipts,
    alerts: activity.alerts ?? (baseState.alerts ?? []),
    collectorLocations: activity.collectorLocations ?? (local.collectorLocations ?? []),
    payments: activity.payments ?? (baseState.payments ?? []),
    ledger: activity.ledger ?? (baseState.ledger ?? []),
  });

  let nextCollectors = local.collectors;
  if (activity.collectors && activity.collectors.length > 0) {
    const colMap = new Map<string, CollectorProfile>();
    local.collectors.forEach((c) => colMap.set(c.code || c.id, c));
    activity.collectors.forEach((c) => {
      const key = c.code || c.id;
      const prev = colMap.get(key);
      if (
        !prev ||
        !prev.updatedAt ||
        !c.updatedAt ||
        String(c.updatedAt).localeCompare(String(prev.updatedAt)) >= 0
      ) {
        colMap.set(key, {
          ...prev,
          ...c,
        });
      }
    });
    nextCollectors = Array.from(colMap.values());
  }

  return {
    ...mergedPartial,
    collectors: nextCollectors,
  };
}

function mergeLocalPendingWithCloud(
  local: StationLocalState | null,
  cloud: StationLocalState,
): StationLocalState {
  const cloudPayments = (cloud.payments ?? []).filter((p) => !p.isTest);
  const cloudLedger = (cloud.ledger ?? []).filter((l) => !l.isTest);
  const pendingLifecycle = getPendingLifecycleMirror(cloud.station.stationId);

  if (!local || local.station.stationId !== cloud.station.stationId) {
    return {
      ...cloud,
      payments: cloudPayments,
      ledger: cloudLedger,
      subscribers: reconcileSubscribersWithFullLedger({
        subscribers: cloud.subscribers,
        readings: cloud.readings,
        receipts: cloud.receipts,
        payments: cloudPayments,
        ledgerEntries: cloudLedger,
      }),
    };
  }

  const subMap = new Map<string, Subscriber>();
  let effectiveStation = mergeStationConfigSafely(local.station, cloud.station);
  if (pendingLifecycle?.action === 'delete') {
    const cloudUp = String(cloud.station.foundationalExcelUploadedAt ?? '');
    if (!cloudUp || cloudUp <= pendingLifecycle.timestamp) {
      effectiveStation = {
        ...effectiveStation,
        foundationalExcelUploaded: false,
        foundationalExcelUploadedAt: undefined,
        foundationalClearedAt:
          effectiveStation.foundationalClearedAt &&
          String(effectiveStation.foundationalClearedAt) >= pendingLifecycle.timestamp
            ? effectiveStation.foundationalClearedAt
            : pendingLifecycle.timestamp,
      };
    }
  } else if (pendingLifecycle?.action === 'upload') {
    const cloudClr = String(cloud.station.foundationalClearedAt ?? '');
    if (!cloudClr || pendingLifecycle.timestamp > cloudClr) {
      effectiveStation = {
        ...effectiveStation,
        foundationalExcelUploaded: true,
        foundationalExcelUploadedAt: pendingLifecycle.timestamp,
        foundationalClearedAt: undefined,
      };
    }
  }

  const rawCloudCutoff = getStationClearCutoff(effectiveStation);
  const localUploadedNewer = Boolean(
    rawCloudCutoff &&
      local.station.foundationalExcelUploaded &&
      String(local.station.foundationalExcelUploadedAt ?? '') > rawCloudCutoff,
  );
  const effectiveClearCutoff = localUploadedNewer ? '' : rawCloudCutoff;
  const isPostClear = (ts?: string) => isPostClearTimestamp(ts, effectiveClearCutoff);

  const filteredCloudSubs = effectiveClearCutoff
    ? cloud.subscribers.filter((s) => isPostClear(s.updatedAt))
    : cloud.subscribers;

  // Guard: never wipe cached subscribers unexpectedly, EXCEPT when foundational sheet was explicitly deleted
  if (filteredCloudSubs.length === 0 && local.subscribers.length > 0) {
    if (effectiveClearCutoff) {
      local.subscribers
        .filter((s) => s.syncStatus === 'pending' && isPostClear(s.updatedAt))
        .forEach((s) => subMap.set(s.id, s));
    } else {
      local.subscribers.forEach((s) => subMap.set(s.id, s));
    }
  } else {
    filteredCloudSubs.forEach((s) => subMap.set(s.id, s));
    local.subscribers.forEach((s) => {
      if (effectiveClearCutoff && !isPostClear(s.updatedAt)) return;
      const existingCloud = subMap.get(s.id);
      if (
        s.syncStatus === 'pending' ||
        (!effectiveClearCutoff && s.importedLocally && !existingCloud)
      ) {
        subMap.set(s.id, mergeSubscriberRecords(existingCloud, s));
      } else if (existingCloud) {
        // Always union tracking IDs and never regress debt/reading from an older local/cloud snapshot
        subMap.set(s.id, mergeSubscriberRecords(s, existingCloud));
      }
    });
  }

  // Preserve meter photos stored locally in the collector's phone IndexedDB memory
  const localPhotoByReadingId = new Map<string, string>();
  local.readings.forEach((r) => {
    if (r.photoUrl && isPostClear(r.recordedAt)) {
      localPhotoByReadingId.set(r.id, r.photoUrl);
    }
  });
  const localPhotoByAlertId = new Map<string, string>();
  (local.alerts ?? []).forEach((al) => {
    if (al.photoUrl && isPostClear(al.createdAt)) {
      localPhotoByAlertId.set(al.id, al.photoUrl);
    }
  });

  // Never drop local readings/receipts that are pending OR not yet confirmed in Firestore
  const keepLocalReadings = local.readings.filter(
    (r) =>
      isPostClear(r.recordedAt) &&
      (r.syncStatus === 'pending' || r.firestoreSynced === false),
  );
  const filteredCloudReadings = cloud.readings.filter((r) => isPostClear(r.recordedAt));
  const rdIds = new Set(filteredCloudReadings.map((r) => r.id));
  const mergedCloudReadings = filteredCloudReadings.map((r) => {
    const localPhoto = localPhotoByReadingId.get(r.id);
    return localPhoto
      ? { ...r, photoUrl: localPhoto, hasLocalPhoto: true }
      : r;
  });
  const mergedReadings = [
    ...keepLocalReadings.filter((r) => !rdIds.has(r.id)),
    ...mergedCloudReadings,
  ].sort((a, b) =>
    compareChronologicalAsc(a.recordedAt, b.recordedAt, undefined, undefined, a.id, b.id),
  );

  const keepLocalReceipts = local.receipts.filter(
    (rc) =>
      isPostClear(rc.paidAt) &&
      (rc.syncStatus === 'pending' || rc.firestoreSynced === false),
  );
  const filteredCloudReceipts = cloud.receipts.filter((rc) => isPostClear(rc.paidAt));
  const rcIds = new Set(filteredCloudReceipts.map((rc) => rc.id));
  const mergedReceipts = [
    ...keepLocalReceipts.filter((rc) => !rcIds.has(rc.id)),
    ...filteredCloudReceipts,
  ].sort((a, b) =>
    compareChronologicalAsc(a.paidAt, b.paidAt, getRecordReceiptSeq(a), getRecordReceiptSeq(b), a.id, b.id),
  );

  const pendingAlerts = (local.alerts ?? []).filter(
    (al) =>
      isPostClear(al.createdAt) &&
      (al.syncStatus === 'pending' || al.firestoreSynced === false),
  );
  const filteredCloudAlerts = (cloud.alerts ?? []).filter((al) => isPostClear(al.createdAt));
  const mergedCloudAlerts = filteredCloudAlerts.map((al) => {
    const localPhoto = localPhotoByAlertId.get(al.id);
    return localPhoto ? { ...al, photoUrl: localPhoto } : al;
  });
  const mergedAlerts = mergeAlertLists(mergedCloudAlerts, pendingAlerts);

  const mergedPayments = mergePaymentLists(
    cloudPayments.filter((p) => isPostClear(p.paidAt)),
    (local.payments ?? []).filter((p) => !p.isTest && isPostClear(p.paidAt)),
  ).filter((p) => !p.isTest && isPostClear(p.paidAt));
  const mergedLedger = mergeLedgerLists(
    cloudLedger.filter((l) => isPostClear(l.date || l.createdAt)),
    (local.ledger ?? []).filter((l) => !l.isTest && isPostClear(l.date || l.createdAt)),
  ).filter((l) => !l.isTest && isPostClear(l.date || l.createdAt));

  const reconciledSubscribers = reconcileSubscribersWithFullLedger({
    subscribers: Array.from(subMap.values()),
    readings: mergedReadings,
    receipts: mergedReceipts,
    payments: mergedPayments,
    ledgerEntries: mergedLedger,
  });

  return {
    ...cloud,
    station: effectiveStation,
    subscribers: reconciledSubscribers,
    readings: mergedReadings,
    receipts: mergedReceipts,
    alerts: mergedAlerts,
    expenses: (cloud.expenses ?? []).filter((e) => isPostClear(e.date || e.createdAt)),
    payments: mergedPayments,
    ledger: mergedLedger,
  };
}

export type UnifiedLoginResult =
  | { kind: 'admin'; token: string; name: string }
  | {
      kind: 'staff';
      token: string;
      access: AccessCodeRecord;
      state: StationLocalState;
    }
  | {
      kind: 'accountant';
      token: string;
      access: AccessCodeRecord;
      accountant: AccountantProfile;
      state: StationLocalState;
    };

export async function loginUnified(
  input: string | { username: string; password: string },
): Promise<UnifiedLoginResult> {
  const payload =
    typeof input === 'string'
      ? { credential: input.trim() }
      : {
          username: input.username.trim(),
          password: input.password.trim(),
          credential: input.password.trim() || input.username.trim(),
        };

  if (!payload.credential && !('username' in payload && payload.username)) {
    throw new Error('يرجى إدخال اسم المستخدم أو كلمة المرور.');
  }

  try {
    const res = await apiRequest<
      | { kind: 'admin'; token: string; name: string }
      | {
          kind: 'staff';
          token: string;
          access: AccessCodeRecord;
          state: {
            station: StationConfig;
            collectors?: AccessCodeRecord[];
            subscribers?: Subscriber[];
            readings?: MeterReading[];
            receipts?: PaymentReceipt[];
            alerts?: ManagerAlert[];
            expenses?: DieselExpenseEntry[];
            collectorLocations?: CollectorLocationRecord[];
            payments?: StationPaymentRecord[];
            ledger?: LedgerEntry[];
          };
        }
      | {
          kind: 'accountant';
          token: string;
          access: AccessCodeRecord;
          accountant: AccountantProfile;
          state: {
            station: StationConfig;
            collectors?: AccessCodeRecord[];
            subscribers?: Subscriber[];
            readings?: MeterReading[];
            receipts?: PaymentReceipt[];
            alerts?: ManagerAlert[];
            expenses?: DieselExpenseEntry[];
            collectorLocations?: CollectorLocationRecord[];
            payments?: StationPaymentRecord[];
            ledger?: LedgerEntry[];
          };
        }
    >('/api/auth/unified', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    if (res.kind === 'staff' || res.kind === 'accountant') {
      let cloudState = mapServerState(res.state);
      const localAcc = await loadStationAccountingLocal(cloudState.station.stationId).catch(() => ({
        payments: [],
        ledger: [],
      }));
      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        const activity = await loadStationCloudActivityFromFirestore(
          cloudState.station.stationId,
        ).catch(() => null);
        cloudState = mergeCloudActivityIntoState(cloudState, {
          readings: activity?.readings ?? [],
          receipts: activity?.receipts ?? [],
          alerts: activity?.alerts ?? [],
          collectorLocations: activity?.collectorLocations ?? [],
          payments: mergePaymentLists(activity?.payments ?? [], localAcc.payments),
          ledger: mergeLedgerLists(activity?.ledger ?? [], localAcc.ledger),
        });
      } else if (localAcc.payments.length > 0 || localAcc.ledger.length > 0) {
        cloudState = mergeCloudActivityIntoState(cloudState, {
          readings: [],
          receipts: [],
          alerts: [],
          collectorLocations: [],
          payments: localAcc.payments,
          ledger: localAcc.ledger,
        });
      }
      const local = await loadStationLocalState(cloudState.station.stationId);
      const merged = mergeLocalPendingWithCloud(local, cloudState);
      await saveStationLocalState(merged);
      if ((merged.payments?.length ?? 0) > 0 || (merged.ledger?.length ?? 0) > 0) {
        await saveStationAccountingLocal(merged.station.stationId, {
          payments: mergePaymentLists(merged.payments ?? [], localAcc.payments),
          ledger: mergeLedgerLists(merged.ledger ?? [], localAcc.ledger),
        });
      }
      if (res.kind === 'accountant') {
        return {
          kind: 'accountant',
          token: res.token,
          access: res.access,
          accountant: res.accountant,
          state: merged,
        };
      }
      return {
        kind: 'staff',
        token: res.token,
        access: res.access,
        state: merged,
      };
    }

    return res;
  } catch (primaryErr) {
    // Cloud Firestore SDK fallback (supports multi-device restore & static Firebase Hosting)
    const candidates = Array.from(
      new Set(
        [
          'password' in payload ? payload.password : '',
          payload.credential ?? '',
          'username' in payload ? payload.username : '',
        ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0),
      ),
    );

    for (const cand of candidates) {
      const codeCand = normalizeActivationCode(cand);
      if (codeCand.length < 4) continue;
      const staffVault = await loadStaffVaultFromFirestore(codeCand);
      if (staffVault) {
        if (!staffVault.access.active) {
          throw new Error(
            staffVault.access.role === 'collector' || staffVault.access.role === 'accountant'
              ? 'تم إيقاف حسابك من قبل المدير، راجع مدير المحطة'
              : 'هذا الكود موقوف حالياً من الإدارة.',
          );
        }
        if (staffVault.station.licenseStatus !== 'active') {
          throw new Error('تم إيقاف ترخيص هذه المحطة من قِبل الإدارة.');
        }
        const stationId = staffVault.station.stationId;
        const [activity, fsSubs, fsStation, localAcc] = await Promise.all([
          loadStationCloudActivityFromFirestore(stationId).catch(() => null),
          loadStationSubscribersFromFirestore(stationId).catch(() => []),
          loadStationDocFromFirestore(stationId).catch(() => null),
          loadStationAccountingLocal(stationId).catch(() => ({ payments: [], ledger: [] })),
        ]);
        const mergedStationCfg = fsStation
          ? mergeStationConfigSafely(staffVault.station, fsStation)
          : staffVault.station;
        const clearCutoff = getStationClearCutoff(mergedStationCfg);
        const allowEmptySubs = Boolean(clearCutoff);
        const filteredFsSubs = clearCutoff
          ? fsSubs.filter((s) => isPostClearTimestamp(s.updatedAt, clearCutoff))
          : fsSubs;
        const filteredVaultSubs = clearCutoff
          ? staffVault.subscribers.filter((s) => isPostClearTimestamp(s.updatedAt, clearCutoff))
          : staffVault.subscribers;
        let cloudState = mapServerState({
          station: mergedStationCfg,
          collectors: staffVault.collectors,
          subscribers:
            filteredFsSubs.length > 0 || allowEmptySubs ? filteredFsSubs : filteredVaultSubs,
          readings: staffVault.readings.filter((r) => isPostClearTimestamp(r.recordedAt, clearCutoff)),
          receipts: staffVault.receipts.filter((rc) => isPostClearTimestamp(rc.paidAt, clearCutoff)),
          alerts: staffVault.alerts.filter((al) => isPostClearTimestamp(al.createdAt, clearCutoff)),
          expenses: staffVault.expenses.filter((e) =>
            isPostClearTimestamp(e.date || e.createdAt, clearCutoff),
          ),
          collectorLocations: staffVault.collectorLocations,
          payments: (staffVault.payments ?? []).filter((p) => isPostClearTimestamp(p.paidAt, clearCutoff)),
          ledger: (staffVault.ledger ?? []).filter((l) =>
            isPostClearTimestamp(l.date || l.createdAt, clearCutoff),
          ),
        });
        cloudState = mergeCloudActivityIntoState(cloudState, {
          readings: activity?.readings ?? [],
          receipts: activity?.receipts ?? [],
          alerts: activity?.alerts ?? [],
          collectorLocations: activity?.collectorLocations ?? [],
          payments: mergePaymentLists(activity?.payments ?? [], localAcc.payments),
          ledger: mergeLedgerLists(activity?.ledger ?? [], localAcc.ledger),
        });
        const local = await loadStationLocalState(stationId);
        const merged = mergeLocalPendingWithCloud(local, cloudState);
        await saveStationLocalState(merged);
        if (clearCutoff || (merged.payments?.length ?? 0) > 0 || (merged.ledger?.length ?? 0) > 0) {
          await saveStationAccountingLocal(stationId, {
            payments: merged.payments ?? [],
            ledger: merged.ledger ?? [],
          });
        }
        if (staffVault.access.role === 'accountant') {
          const accProfile: AccountantProfile = {
            id: staffVault.access.accountantId || `acc_code_${codeCand}`,
            stationId: cloudState.station.stationId,
            stationName: cloudState.station.stationName,
            name: staffVault.access.name || 'محاسب المحطة',
            phone: staffVault.access.phone || '',
            active: true,
            activationCode: codeCand,
            createdBy: staffVault.access.createdBy,
            createdAt: staffVault.access.createdAt,
            updatedAt: staffVault.access.updatedAt,
          };
          return {
            kind: 'accountant',
            token: `cloud_${codeCand}`,
            access: staffVault.access,
            accountant: accProfile,
            state: merged,
          };
        }
        return {
          kind: 'staff',
          token: `cloud_${codeCand}`,
          access: staffVault.access,
          state: merged,
        };
      }
      const localVaultMatch = await cloudAdminLookupAccessCode(codeCand);
      if (localVaultMatch) {
        if (!localVaultMatch.access.active) {
          throw new Error(
            localVaultMatch.access.role === 'collector' ||
              localVaultMatch.access.role === 'accountant'
              ? 'تم إيقاف حسابك من قبل المدير، راجع مدير المحطة'
              : 'هذا الكود موقوف حالياً من الإدارة.',
          );
        }
        if (localVaultMatch.station.licenseStatus !== 'active') {
          throw new Error('تم إيقاف ترخيص هذه المحطة من قِبل الإدارة.');
        }
        const stationId = localVaultMatch.station.stationId;
        const [localAcc, fsStation] = await Promise.all([
          loadStationAccountingLocal(stationId).catch(() => ({
            payments: [],
            ledger: [],
          })),
          typeof navigator === 'undefined' || navigator.onLine !== false
            ? loadStationDocFromFirestore(stationId).catch(() => null)
            : Promise.resolve(null),
        ]);
        const mergedLocalVaultStation = fsStation
          ? mergeStationConfigSafely(localVaultMatch.station, fsStation)
          : localVaultMatch.station;
        const clearCutoff = getStationClearCutoff(mergedLocalVaultStation);
        const cloudState = mapServerState({
          station: mergedLocalVaultStation,
          collectors: localVaultMatch.collectors,
          subscribers: Object.values(localVaultMatch.bucket.subscribers).filter((s) =>
            isPostClearTimestamp(s.updatedAt, clearCutoff),
          ),
          readings: Object.values(localVaultMatch.bucket.readings).filter((r) =>
            isPostClearTimestamp(r.recordedAt, clearCutoff),
          ),
          receipts: Object.values(localVaultMatch.bucket.receipts).filter((rc) =>
            isPostClearTimestamp(rc.paidAt, clearCutoff),
          ),
          alerts: Object.values(localVaultMatch.bucket.alerts).filter((al) =>
            isPostClearTimestamp(al.createdAt, clearCutoff),
          ),
          expenses: Object.values(localVaultMatch.bucket.expenses).filter((e) =>
            isPostClearTimestamp(e.date || e.createdAt, clearCutoff),
          ),
          collectorLocations: Object.values(localVaultMatch.bucket.collectorLocations),
          payments: mergePaymentLists(
            Object.values(localVaultMatch.bucket.payments).filter((p) =>
              isPostClearTimestamp(p.paidAt, clearCutoff),
            ),
            localAcc.payments.filter((p) => isPostClearTimestamp(p.paidAt, clearCutoff)),
          ),
          ledger: mergeLedgerLists(
            Object.values(localVaultMatch.bucket.ledger).filter((l) =>
              isPostClearTimestamp(l.date || l.createdAt, clearCutoff),
            ),
            localAcc.ledger.filter((l) =>
              isPostClearTimestamp(l.date || l.createdAt, clearCutoff),
            ),
          ),
        });
        const local = await loadStationLocalState(stationId);
        const merged = mergeLocalPendingWithCloud(local, cloudState);
        await saveStationLocalState(merged);
        if (clearCutoff || (merged.payments?.length ?? 0) > 0 || (merged.ledger?.length ?? 0) > 0) {
          await saveStationAccountingLocal(stationId, {
            payments: merged.payments ?? [],
            ledger: merged.ledger ?? [],
          });
        }
        if (localVaultMatch.access.role === 'accountant') {
          const accProfile: AccountantProfile = {
            id: localVaultMatch.access.accountantId || `acc_code_${codeCand}`,
            stationId: cloudState.station.stationId,
            stationName: cloudState.station.stationName,
            name: localVaultMatch.access.name || 'محاسب المحطة',
            phone: localVaultMatch.access.phone || '',
            active: true,
            activationCode: codeCand,
            createdBy: localVaultMatch.access.createdBy,
            createdAt: localVaultMatch.access.createdAt,
            updatedAt: localVaultMatch.access.updatedAt,
          };
          return {
            kind: 'accountant',
            token: `cloud_${codeCand}`,
            access: localVaultMatch.access,
            accountant: accProfile,
            state: merged,
          };
        }
        return {
          kind: 'staff',
          token: `cloud_${codeCand}`,
          access: localVaultMatch.access,
          state: merged,
        };
      }
    }

    if (primaryErr instanceof StaticHostingNoBackendError) {
      throw new Error('كود التفعيل غير صحيح أو موقوف حالياً.');
    }

    throw primaryErr;
  }
}

export async function loginWithAccessCode(codeInput: string): Promise<{
  token: string;
  access: AccessCodeRecord;
  accountant?: AccountantProfile;
  state: StationLocalState;
}> {
  const code = normalizeActivationCode(codeInput);
  if (!code || code.length < 4) {
    throw new Error('يرجى إدخال كود التفعيل الصحيح.');
  }

  // Always check Firestore `codes/{code}` first when online so `active` & `pinResetAt` are authoritative
  const cloudCodeDoc =
    typeof navigator === 'undefined' || navigator.onLine !== false
      ? await loadAccessCodeFromFirestore(code, true)
      : null;

  if (cloudCodeDoc && !cloudCodeDoc.active) {
    throw new Error(
      cloudCodeDoc.role === 'collector' || cloudCodeDoc.role === 'accountant'
        ? 'تم إيقاف حسابك من قبل المدير، راجع مدير المحطة'
        : 'تم إلغاء تفعيل هذا الكود من الإدارة.',
    );
  }

  try {
    const res = await apiRequest<{
      token: string;
      access: AccessCodeRecord;
      accountant?: AccountantProfile;
      state: {
        station: StationConfig;
        collectors?: AccessCodeRecord[];
        subscribers?: Subscriber[];
        readings?: MeterReading[];
        receipts?: PaymentReceipt[];
        alerts?: ManagerAlert[];
        expenses?: DieselExpenseEntry[];
        collectorLocations?: CollectorLocationRecord[];
        payments?: StationPaymentRecord[];
        ledger?: LedgerEntry[];
      };
    }>(
      '/api/auth/code',
      {
        method: 'POST',
        body: JSON.stringify({ code }),
      },
      undefined,
      5500,
    );

    const mergedAccess: AccessCodeRecord = cloudCodeDoc
      ? {
          ...res.access,
          active: cloudCodeDoc.active,
          pinResetAt: cloudCodeDoc.pinResetAt ?? res.access.pinResetAt ?? null,
        }
      : res.access;

    if (!mergedAccess.active) {
      throw new Error(
        mergedAccess.role === 'collector' || mergedAccess.role === 'accountant'
          ? 'تم إيقاف حسابك من قبل المدير، راجع مدير المحطة'
          : 'تم إلغاء تفعيل هذا الكود من الإدارة.',
      );
    }

    const stationId = res.state.station.stationId;
    const localAcc = await loadStationAccountingLocal(stationId).catch(() => ({
      payments: [],
      ledger: [],
    }));
    let cloudState = mapServerState(res.state);
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      const [activity, tariffDoc, fsStation, fsSubs, fsCollectors] = await Promise.all([
        loadStationCloudActivityFromFirestore(stationId).catch(() => null),
        loadStationTariffSettingsFromFirestore(stationId).catch(() => null),
        loadStationDocFromFirestore(stationId).catch(() => null),
        loadStationSubscribersFromFirestore(stationId).catch(() => []),
        loadStationCollectorsFromFirestore(stationId).catch(() => []),
      ]);
      const mergedStationCfg = fsStation
        ? mergeStationConfigSafely(cloudState.station, fsStation)
        : cloudState.station;
      const clearCutoff = getStationClearCutoff(mergedStationCfg);
      const allowEmptyFsSubs = Boolean(clearCutoff);
      const filteredFsSubs = clearCutoff
        ? fsSubs.filter((s) => isPostClearTimestamp(s.updatedAt, clearCutoff))
        : fsSubs;
      const filteredServerSubs = clearCutoff
        ? cloudState.subscribers.filter((s) => isPostClearTimestamp(s.updatedAt, clearCutoff))
        : cloudState.subscribers;
      const authoritativeSubs =
        filteredFsSubs.length > 0 || allowEmptyFsSubs ? filteredFsSubs : filteredServerSubs;
      cloudState = {
        ...cloudState,
        station: mergedStationCfg,
        subscribers: authoritativeSubs,
        readings: cloudState.readings.filter((r) => isPostClearTimestamp(r.recordedAt, clearCutoff)),
        receipts: cloudState.receipts.filter((rc) => isPostClearTimestamp(rc.paidAt, clearCutoff)),
        alerts: (cloudState.alerts ?? []).filter((al) =>
          isPostClearTimestamp(al.createdAt, clearCutoff),
        ),
        payments: (cloudState.payments ?? []).filter((p) =>
          isPostClearTimestamp(p.paidAt, clearCutoff),
        ),
        ledger: (cloudState.ledger ?? []).filter((l) =>
          isPostClearTimestamp(l.date || l.createdAt, clearCutoff),
        ),
        ...(fsCollectors.length > 0 &&
        (mergedAccess.role === 'manager' || mergedAccess.role === 'accountant')
          ? { collectors: fsCollectors }
          : {}),
      };
      if (tariffDoc) {
        cloudState = applyTariffSettingsToState(cloudState, tariffDoc);
      }
      cloudState = mergeCloudActivityIntoState(cloudState, {
        readings: activity?.readings ?? [],
        receipts: activity?.receipts ?? [],
        alerts: activity?.alerts ?? [],
        collectorLocations: activity?.collectorLocations ?? [],
        payments: mergePaymentLists(activity?.payments ?? [], localAcc.payments),
        ledger: mergeLedgerLists(activity?.ledger ?? [], localAcc.ledger),
      });
    } else if (localAcc.payments.length > 0 || localAcc.ledger.length > 0) {
      cloudState = mergeCloudActivityIntoState(cloudState, {
        readings: [],
        receipts: [],
        alerts: [],
        collectorLocations: [],
        payments: localAcc.payments,
        ledger: localAcc.ledger,
      });
    }
    const local = await loadStationLocalState(cloudState.station.stationId);
    const merged = mergeLocalPendingWithCloud(local, cloudState);
    const finalClearCutoff = getStationClearCutoff(merged.station);
    await saveStationLocalState(merged);
    if (finalClearCutoff || (merged.payments?.length ?? 0) > 0 || (merged.ledger?.length ?? 0) > 0) {
      await saveStationAccountingLocal(merged.station.stationId, {
        payments: merged.payments ?? [],
        ledger: merged.ledger ?? [],
      });
    }

    return {
      token: res.token,
      access: mergedAccess,
      ...(res.accountant ? { accountant: res.accountant } : {}),
      state: merged,
    };
  } catch (err) {
    const staffVault = await loadStaffVaultFromFirestore(code, cloudCodeDoc);
    if (staffVault) {
      const effectiveActive = cloudCodeDoc ? cloudCodeDoc.active : staffVault.access.active;
      if (!effectiveActive) {
        throw new Error(
          staffVault.access.role === 'collector' || staffVault.access.role === 'accountant'
            ? 'تم إيقاف حسابك من قبل المدير، راجع مدير المحطة'
            : 'تم إلغاء تفعيل هذا الكود من الإدارة.',
        );
      }
      if (staffVault.station.licenseStatus !== 'active') {
        throw new Error('تم إيقاف ترخيص هذه المحطة من قِبل الإدارة.');
      }
      const stationId = staffVault.station.stationId;
      const [activity, tariffDoc, fsStation, fsSubs, fsCollectors, localAcc] = await Promise.all([
        loadStationCloudActivityFromFirestore(stationId).catch(() => null),
        loadStationTariffSettingsFromFirestore(stationId).catch(() => null),
        loadStationDocFromFirestore(stationId).catch(() => null),
        loadStationSubscribersFromFirestore(stationId).catch(() => []),
        loadStationCollectorsFromFirestore(stationId).catch(() => []),
        loadStationAccountingLocal(stationId).catch(() => ({ payments: [], ledger: [] })),
      ]);
      const mergedStationCfg = fsStation
        ? mergeStationConfigSafely(staffVault.station, fsStation)
        : staffVault.station;
      const clearCutoff = getStationClearCutoff(mergedStationCfg);
      const allowEmptySubs = Boolean(clearCutoff);
      const filteredFsSubs = clearCutoff
        ? fsSubs.filter((s) => isPostClearTimestamp(s.updatedAt, clearCutoff))
        : fsSubs;
      const filteredVaultSubs = clearCutoff
        ? staffVault.subscribers.filter((s) => isPostClearTimestamp(s.updatedAt, clearCutoff))
        : staffVault.subscribers;
      let cloudState = mapServerState({
        station: mergedStationCfg,
        collectors: staffVault.collectors,
        subscribers:
          filteredFsSubs.length > 0 || allowEmptySubs ? filteredFsSubs : filteredVaultSubs,
        readings: staffVault.readings.filter((r) => isPostClearTimestamp(r.recordedAt, clearCutoff)),
        receipts: staffVault.receipts.filter((rc) => isPostClearTimestamp(rc.paidAt, clearCutoff)),
        alerts: staffVault.alerts.filter((al) => isPostClearTimestamp(al.createdAt, clearCutoff)),
        expenses: staffVault.expenses.filter((e) =>
          isPostClearTimestamp(e.date || e.createdAt, clearCutoff),
        ),
        collectorLocations: staffVault.collectorLocations,
        payments: (staffVault.payments ?? []).filter((p) => isPostClearTimestamp(p.paidAt, clearCutoff)),
        ledger: (staffVault.ledger ?? []).filter((l) =>
          isPostClearTimestamp(l.date || l.createdAt, clearCutoff),
        ),
      });
      if (
        (staffVault.access.role === 'manager' || staffVault.access.role === 'accountant') &&
        fsCollectors.length > 0
      ) {
        cloudState = { ...cloudState, collectors: fsCollectors };
      }
      if (tariffDoc) {
        cloudState = applyTariffSettingsToState(cloudState, tariffDoc);
      }
      cloudState = mergeCloudActivityIntoState(cloudState, {
        readings: activity?.readings ?? [],
        receipts: activity?.receipts ?? [],
        alerts: activity?.alerts ?? [],
        collectorLocations: activity?.collectorLocations ?? [],
        payments: mergePaymentLists(activity?.payments ?? [], localAcc.payments),
        ledger: mergeLedgerLists(activity?.ledger ?? [], localAcc.ledger),
      });
      const local = await loadStationLocalState(stationId);
      const merged = mergeLocalPendingWithCloud(local, cloudState);
      await saveStationLocalState(merged);
      if (clearCutoff || (merged.payments?.length ?? 0) > 0 || (merged.ledger?.length ?? 0) > 0) {
        await saveStationAccountingLocal(stationId, {
          payments: merged.payments ?? [],
          ledger: merged.ledger ?? [],
        });
      }
      const accessOut: AccessCodeRecord = {
        ...staffVault.access,
        active: effectiveActive,
        pinResetAt: cloudCodeDoc?.pinResetAt ?? staffVault.access.pinResetAt ?? null,
      };
      const accountantOut: AccountantProfile | undefined =
        accessOut.role === 'accountant'
          ? {
              id: accessOut.accountantId || `acc_code_${code}`,
              stationId: cloudState.station.stationId,
              stationName: cloudState.station.stationName,
              name: accessOut.name || 'محاسب المحطة',
              phone: accessOut.phone || '',
              active: true,
              activationCode: code,
              createdBy: accessOut.createdBy,
              createdAt: accessOut.createdAt,
              updatedAt: accessOut.updatedAt,
            }
          : undefined;
      return {
        token: `cloud_${code}`,
        access: accessOut,
        ...(accountantOut ? { accountant: accountantOut } : {}),
        state: merged,
      };
    }
    const localVaultMatch = await cloudAdminLookupAccessCode(code);
    if (localVaultMatch) {
      const effectiveActive = cloudCodeDoc
        ? cloudCodeDoc.active
        : localVaultMatch.access.active;
      if (!effectiveActive) {
        throw new Error(
          localVaultMatch.access.role === 'collector' ||
            localVaultMatch.access.role === 'accountant'
            ? 'تم إيقاف حسابك من قبل المدير، راجع مدير المحطة'
            : 'تم إلغاء تفعيل هذا الكود من الإدارة.',
        );
      }
      if (localVaultMatch.station.licenseStatus !== 'active') {
        throw new Error('تم إيقاف ترخيص هذه المحطة من قِبل الإدارة.');
      }
      const stationId = localVaultMatch.station.stationId;
      const [localAcc, fsStation] = await Promise.all([
        loadStationAccountingLocal(stationId).catch(() => ({
          payments: [],
          ledger: [],
        })),
        typeof navigator === 'undefined' || navigator.onLine !== false
          ? loadStationDocFromFirestore(stationId).catch(() => null)
          : Promise.resolve(null),
      ]);
      const mergedLocalVaultStation = fsStation
        ? mergeStationConfigSafely(localVaultMatch.station, fsStation)
        : localVaultMatch.station;
      const clearCutoff = getStationClearCutoff(mergedLocalVaultStation);
      const cloudState = mapServerState({
        station: mergedLocalVaultStation,
        collectors: localVaultMatch.collectors,
        subscribers: Object.values(localVaultMatch.bucket.subscribers).filter((s) =>
          isPostClearTimestamp(s.updatedAt, clearCutoff),
        ),
        readings: Object.values(localVaultMatch.bucket.readings).filter((r) =>
          isPostClearTimestamp(r.recordedAt, clearCutoff),
        ),
        receipts: Object.values(localVaultMatch.bucket.receipts).filter((rc) =>
          isPostClearTimestamp(rc.paidAt, clearCutoff),
        ),
        alerts: Object.values(localVaultMatch.bucket.alerts).filter((al) =>
          isPostClearTimestamp(al.createdAt, clearCutoff),
        ),
        expenses: Object.values(localVaultMatch.bucket.expenses).filter((e) =>
          isPostClearTimestamp(e.date || e.createdAt, clearCutoff),
        ),
        collectorLocations: Object.values(localVaultMatch.bucket.collectorLocations),
        payments: mergePaymentLists(
          Object.values(localVaultMatch.bucket.payments).filter((p) =>
            isPostClearTimestamp(p.paidAt, clearCutoff),
          ),
          localAcc.payments.filter((p) => isPostClearTimestamp(p.paidAt, clearCutoff)),
        ),
        ledger: mergeLedgerLists(
          Object.values(localVaultMatch.bucket.ledger).filter((l) =>
            isPostClearTimestamp(l.date || l.createdAt, clearCutoff),
          ),
          localAcc.ledger.filter((l) =>
            isPostClearTimestamp(l.date || l.createdAt, clearCutoff),
          ),
        ),
      });
      const local = await loadStationLocalState(stationId);
      const merged = mergeLocalPendingWithCloud(local, cloudState);
      await saveStationLocalState(merged);
      if (clearCutoff || (merged.payments?.length ?? 0) > 0 || (merged.ledger?.length ?? 0) > 0) {
        await saveStationAccountingLocal(stationId, {
          payments: merged.payments ?? [],
          ledger: merged.ledger ?? [],
        });
      }
      const accessOut: AccessCodeRecord = {
        ...localVaultMatch.access,
        active: effectiveActive,
        pinResetAt:
          cloudCodeDoc?.pinResetAt ?? localVaultMatch.access.pinResetAt ?? null,
      };
      const accountantOut: AccountantProfile | undefined =
        accessOut.role === 'accountant'
          ? {
              id: accessOut.accountantId || `acc_code_${code}`,
              stationId: cloudState.station.stationId,
              stationName: cloudState.station.stationName,
              name: accessOut.name || 'محاسب المحطة',
              phone: accessOut.phone || '',
              active: true,
              activationCode: code,
              createdBy: accessOut.createdBy,
              createdAt: accessOut.createdAt,
              updatedAt: accessOut.updatedAt,
            }
          : undefined;
      return {
        token: `cloud_${code}`,
        access: accessOut,
        ...(accountantOut ? { accountant: accountantOut } : {}),
        state: merged,
      };
    }

    if (err instanceof StaticHostingNoBackendError) {
      throw new Error('كود التفعيل غير صحيح أو غير محفوظ بعد في السحابة.');
    }
    throw err;
  }
}

export async function checkBoundCodeStatus(
  boundCode: string,
  localBoundAt: string,
): Promise<
  | { status: 'offline' }
  | { status: 'deactivated' }
  | { status: 'pin_reset'; access: AccessCodeRecord }
  | { status: 'ok'; token: string; access: AccessCodeRecord; state: StationLocalState }
> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { status: 'offline' };
  }

  const code = normalizeActivationCode(boundCode);
  try {
    const cloudCodeDoc = await loadAccessCodeFromFirestore(code, true);
    if (cloudCodeDoc) {
      if (!cloudCodeDoc.active) {
        return { status: 'deactivated' };
      }
      if (
        cloudCodeDoc.pinResetAt &&
        new Date(cloudCodeDoc.pinResetAt).getTime() >
          new Date(localBoundAt).getTime()
      ) {
        return { status: 'pin_reset', access: cloudCodeDoc };
      }
    }

    const hasCachedLocal = cloudCodeDoc?.stationId
      ? Boolean(await loadStationLocalState(cloudCodeDoc.stationId).catch(() => null))
      : false;

    const loginPromise = loginWithAccessCode(code);
    const res = hasCachedLocal
      ? await Promise.race([
          loginPromise,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('unlock_timeout')), 3500),
          ),
        ])
      : await loginPromise;

    if (!res.access.active) {
      return { status: 'deactivated' };
    }
    if (
      res.access.pinResetAt &&
      new Date(res.access.pinResetAt).getTime() >
        new Date(localBoundAt).getTime()
    ) {
      return { status: 'pin_reset', access: res.access };
    }
    return { status: 'ok', token: res.token, access: res.access, state: res.state };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('إلغاء تفعيل') || msg.includes('موقوف')) {
      return { status: 'deactivated' };
    }
    return { status: 'offline' };
  }
}

export async function refreshStationState(
  stationId: string,
  staffToken: string,
): Promise<StationLocalState> {
  const local = await loadStationLocalState(stationId);
  const localAcc = await loadStationAccountingLocal(stationId).catch(() => ({
    payments: [],
    ledger: [],
  }));

  if (staffToken.startsWith('cloud_')) {
    if (staffToken.startsWith('cloud_acc_')) {
      const [stationDoc, tariffDoc, fsSubs, fsCollectors, activity] = await Promise.all([
        loadStationDocFromFirestore(stationId).catch(() => null),
        loadStationTariffSettingsFromFirestore(stationId).catch(() => null),
        loadStationSubscribersFromFirestore(stationId).catch(() => []),
        loadStationCollectorsFromFirestore(stationId).catch(() => []),
        loadStationCloudActivityFromFirestore(stationId).catch(() => null),
      ]);
      const freshestLocal = (await loadStationLocalState(stationId)) ?? local;
      if (freshestLocal) {
        const allowEmptySubSync =
          fsSubs.length > 0 ||
          (stationDoc?.foundationalExcelUploaded === false &&
            Boolean(stationDoc?.foundationalClearedAt));
        let next = mergeRealtimeActivityIntoState(freshestLocal, {
          ...(stationDoc ? { station: stationDoc } : {}),
          ...(allowEmptySubSync ? { subscribers: fsSubs } : {}),
          ...(fsCollectors.length > 0 ? { collectors: fsCollectors } : {}),
          ...(activity ?? {}),
          payments: mergePaymentLists(activity?.payments ?? [], localAcc.payments),
          ledger: mergeLedgerLists(activity?.ledger ?? [], localAcc.ledger),
        });
        if (tariffDoc) {
          next = applyTariffSettingsToState(next, tariffDoc);
        }
        const clearCutoff = getStationClearCutoff(next.station);
        const filteredPayments = (next.payments ?? []).filter((p) =>
          isPostClearTimestamp(p.paidAt, clearCutoff),
        );
        const filteredLedger = (next.ledger ?? []).filter((l) =>
          isPostClearTimestamp(l.date || l.createdAt, clearCutoff),
        );
        next = {
          ...next,
          payments: filteredPayments,
          ledger: filteredLedger,
        };
        await saveStationLocalState(next);
        if (clearCutoff || filteredPayments.length > 0 || filteredLedger.length > 0) {
          await saveStationAccountingLocal(stationId, {
            payments: filteredPayments,
            ledger: filteredLedger,
          });
        }
        return next;
      }
      throw new StaticHostingNoBackendError();
    }

    const code = normalizeActivationCode(staffToken.slice('cloud_'.length));
    const [staffVault, activity, fsSubs, fsCollectors, fsStation, tariffDoc] = await Promise.all([
      code ? loadStaffVaultFromFirestore(code) : Promise.resolve(null),
      loadStationCloudActivityFromFirestore(stationId).catch(() => null),
      loadStationSubscribersFromFirestore(stationId).catch(() => []),
      loadStationCollectorsFromFirestore(stationId).catch(() => []),
      loadStationDocFromFirestore(stationId).catch(() => null),
      loadStationTariffSettingsFromFirestore(stationId).catch(() => null),
    ]);

    if (staffVault) {
      const mergedStationCfg = fsStation
        ? mergeStationConfigSafely(staffVault.station, fsStation)
        : staffVault.station;
      const clearCutoff = getStationClearCutoff(mergedStationCfg);
      const allowEmptySubs = Boolean(clearCutoff);
      const filteredFsSubs = clearCutoff
        ? fsSubs.filter((s) => isPostClearTimestamp(s.updatedAt, clearCutoff))
        : fsSubs;
      const filteredVaultSubs = clearCutoff
        ? staffVault.subscribers.filter((s) => isPostClearTimestamp(s.updatedAt, clearCutoff))
        : staffVault.subscribers;
      let cloudState = mapServerState({
        station: mergedStationCfg,
        collectors: staffVault.collectors,
        subscribers:
          filteredFsSubs.length > 0 || allowEmptySubs ? filteredFsSubs : filteredVaultSubs,
        readings: staffVault.readings,
        receipts: staffVault.receipts,
        alerts: staffVault.alerts,
        expenses: staffVault.expenses.filter((e) =>
          isPostClearTimestamp(e.date || e.createdAt, clearCutoff),
        ),
        collectorLocations: staffVault.collectorLocations,
        payments: staffVault.payments,
        ledger: staffVault.ledger,
      });
      if (
        (staffVault.access.role === 'manager' || staffVault.access.role === 'accountant') &&
        fsCollectors.length > 0
      ) {
        cloudState = { ...cloudState, collectors: fsCollectors };
      }
      if (tariffDoc) {
        cloudState = applyTariffSettingsToState(cloudState, tariffDoc);
      }
      cloudState = mergeCloudActivityIntoState(cloudState, {
        readings: activity?.readings ?? [],
        receipts: activity?.receipts ?? [],
        alerts: activity?.alerts ?? [],
        collectorLocations: activity?.collectorLocations ?? [],
        payments: mergePaymentLists(activity?.payments ?? [], localAcc.payments),
        ledger: mergeLedgerLists(activity?.ledger ?? [], localAcc.ledger),
      });
      const freshestLocal = (await loadStationLocalState(stationId)) ?? local;
      const merged = mergeLocalPendingWithCloud(freshestLocal, cloudState);
      await saveStationLocalState(merged);
      if (clearCutoff || (merged.payments?.length ?? 0) > 0 || (merged.ledger?.length ?? 0) > 0) {
        await saveStationAccountingLocal(stationId, {
          payments: merged.payments ?? [],
          ledger: merged.ledger ?? [],
        });
      }
      return merged;
    }

    const freshestLocal = (await loadStationLocalState(stationId)) ?? local;
    if (freshestLocal) {
      const allowEmptySubSync =
        fsSubs.length > 0 ||
        (fsStation?.foundationalExcelUploaded === false &&
          Boolean(fsStation?.foundationalClearedAt));
      let mergedLocal = mergeRealtimeActivityIntoState(freshestLocal, {
        ...(fsStation ? { station: fsStation } : {}),
        ...(allowEmptySubSync ? { subscribers: fsSubs } : {}),
        ...(activity ?? {}),
        payments: mergePaymentLists(activity?.payments ?? [], localAcc.payments),
        ledger: mergeLedgerLists(activity?.ledger ?? [], localAcc.ledger),
      });
      if (tariffDoc) {
        mergedLocal = applyTariffSettingsToState(mergedLocal, tariffDoc);
      }
      const clearCutoff = getStationClearCutoff(mergedLocal.station);
      await saveStationLocalState(mergedLocal);
      if (clearCutoff || (mergedLocal.payments?.length ?? 0) > 0 || (mergedLocal.ledger?.length ?? 0) > 0) {
        await saveStationAccountingLocal(stationId, {
          payments: mergedLocal.payments ?? [],
          ledger: mergedLocal.ledger ?? [],
        });
      }
      return mergedLocal;
    }
    throw new StaticHostingNoBackendError();
  }

  try {
    const [res, activity, tariffDoc, fsStation, fsSubs, fsCollectors] = await Promise.all([
      apiRequest<{
        station: StationConfig;
        collectors?: AccessCodeRecord[];
        subscribers?: Subscriber[];
        readings?: MeterReading[];
        receipts?: PaymentReceipt[];
        alerts?: ManagerAlert[];
        expenses?: DieselExpenseEntry[];
        collectorLocations?: CollectorLocationRecord[];
        payments?: StationPaymentRecord[];
        ledger?: LedgerEntry[];
      }>(`/api/stations/${encodeURIComponent(stationId)}/state`, {}, staffToken, 6000),
      loadStationCloudActivityFromFirestore(stationId).catch(() => null),
      loadStationTariffSettingsFromFirestore(stationId).catch(() => null),
      loadStationDocFromFirestore(stationId).catch(() => null),
      loadStationSubscribersFromFirestore(stationId).catch(() => []),
      loadStationCollectorsFromFirestore(stationId).catch(() => []),
    ]);

    const mergedStationCfg = fsStation
      ? mergeStationConfigSafely(res.station, fsStation)
      : res.station;
    const clearCutoff = getStationClearCutoff(mergedStationCfg);
    const allowEmptyFsSubs = Boolean(clearCutoff);
    const filteredFsSubs = clearCutoff
      ? fsSubs.filter((s) => isPostClearTimestamp(s.updatedAt, clearCutoff))
      : fsSubs;
    const filteredResSubs = clearCutoff
      ? (res.subscribers ?? []).filter((s) => isPostClearTimestamp(s.updatedAt, clearCutoff))
      : res.subscribers;
    const authoritativeSubs =
      filteredFsSubs.length > 0 || allowEmptyFsSubs ? filteredFsSubs : filteredResSubs;

    let cloudState = mapServerState({
      ...res,
      station: mergedStationCfg,
      subscribers: authoritativeSubs,
    });
    if (fsCollectors.length > 0 && !staffToken.startsWith('cloud_')) {
      const colMap = new Map<string, CollectorProfile>();
      cloudState.collectors.forEach((c) => colMap.set(c.code || c.id, c));
      fsCollectors.forEach((c) => colMap.set(c.code || c.id, c));
      cloudState = { ...cloudState, collectors: Array.from(colMap.values()) };
    }
    if (tariffDoc) {
      cloudState = applyTariffSettingsToState(cloudState, tariffDoc);
    }
    cloudState = mergeCloudActivityIntoState(cloudState, {
      readings: activity?.readings ?? [],
      receipts: activity?.receipts ?? [],
      alerts: activity?.alerts ?? [],
      collectorLocations: activity?.collectorLocations ?? [],
      payments: mergePaymentLists(activity?.payments ?? [], localAcc.payments),
      ledger: mergeLedgerLists(activity?.ledger ?? [], localAcc.ledger),
    });
    if (activity) {
      // Bridge any Firestore field readings/receipts/alerts missing on Express back to Express
      // (strictly skip pre-clear records so foundational deletion is never resurrected)
      const serverRdIds = new Set((res.readings ?? []).map((r) => r.id));
      const serverRcIds = new Set((res.receipts ?? []).map((rc) => rc.id));
      const serverAlIds = new Set((res.alerts ?? []).map((al) => al.id));
      const missingRds = activity.readings.filter(
        (r) => !serverRdIds.has(r.id) && isPostClearTimestamp(r.recordedAt, clearCutoff),
      );
      const missingRcs = activity.receipts.filter(
        (rc) => !serverRcIds.has(rc.id) && isPostClearTimestamp(rc.paidAt, clearCutoff),
      );
      const missingAls = activity.alerts.filter(
        (al) =>
          al.alertType !== 'manual_edit' &&
          !serverAlIds.has(al.id) &&
          isPostClearTimestamp(al.createdAt, clearCutoff),
      );
      if (missingRds.length > 0 || missingRcs.length > 0 || missingAls.length > 0) {
        const subMap = new Map<string, Subscriber>();
        cloudState.subscribers.forEach((s) => subMap.set(s.id, s));
        const affectedSubs = Array.from(
          new Set([
            ...missingRds.map((r) => r.subscriberId),
            ...missingRcs.map((rc) => rc.subscriberId),
          ]),
        )
          .map((id) => subMap.get(id))
          .filter((s): s is Subscriber => Boolean(s));

        void apiRequest(
          `/api/stations/${encodeURIComponent(stationId)}/sync-batch`,
          {
            method: 'POST',
            body: JSON.stringify({
              subscribers: affectedSubs.slice(0, 50),
              readings: missingRds.slice(0, 50).map((r) => ({ ...r, photoUrl: '' })),
              receipts: missingRcs.slice(0, 50),
              alerts: missingAls.slice(0, 50).map((al) => ({ ...al, photoUrl: '' })),
            }),
          },
          staffToken,
        ).catch(() => {});
      }
    }
    const freshestLocal = (await loadStationLocalState(stationId)) ?? local;
    const merged = mergeLocalPendingWithCloud(freshestLocal, cloudState);
    await saveStationLocalState(merged);
    if (clearCutoff || (merged.payments?.length ?? 0) > 0 || (merged.ledger?.length ?? 0) > 0) {
      await saveStationAccountingLocal(stationId, {
        payments: merged.payments ?? [],
        ledger: merged.ledger ?? [],
      });
    }
    return merged;
  } catch (err) {
    const freshestLocal = (await loadStationLocalState(stationId)) ?? local;
    if (err instanceof StaticHostingNoBackendError && freshestLocal) {
      const [fsStation, fsSubs, activity, tariffDoc] = await Promise.all([
        loadStationDocFromFirestore(stationId).catch(() => null),
        loadStationSubscribersFromFirestore(stationId).catch(() => []),
        loadStationCloudActivityFromFirestore(stationId).catch(() => null),
        loadStationTariffSettingsFromFirestore(stationId).catch(() => null),
      ]);
      const allowEmptySubSync =
        fsSubs.length > 0 ||
        (fsStation?.foundationalExcelUploaded === false &&
          Boolean(fsStation?.foundationalClearedAt));
      let mergedLocal = mergeRealtimeActivityIntoState(freshestLocal, {
        ...(fsStation ? { station: fsStation } : {}),
        ...(allowEmptySubSync ? { subscribers: fsSubs } : {}),
        readings: activity?.readings ?? [],
        receipts: activity?.receipts ?? [],
        alerts: activity?.alerts ?? [],
        collectorLocations: activity?.collectorLocations ?? [],
        payments: mergePaymentLists(activity?.payments ?? [], localAcc.payments),
        ledger: mergeLedgerLists(activity?.ledger ?? [], localAcc.ledger),
      });
      if (tariffDoc) {
        mergedLocal = applyTariffSettingsToState(mergedLocal, tariffDoc);
      }
      const clearCutoff = getStationClearCutoff(mergedLocal.station);
      await saveStationLocalState(mergedLocal);
      if (clearCutoff) {
        await saveStationAccountingLocal(stationId, {
          payments: mergedLocal.payments ?? [],
          ledger: mergedLocal.ledger ?? [],
        });
      }
      return mergedLocal;
    }
    throw err;
  }
}

export async function saveStationTariffInCloud(
  staffToken: string,
  station: StationConfig,
  role: 'manager' | 'collector' | 'admin' | 'accountant' = 'manager',
  updatedBy = 'manager',
  explicitManagerCode?: string,
): Promise<{ ok: boolean; station?: StationConfig }> {
  if (role !== 'manager') {
    throw new Error('تعديل التعرفة مخصص لمدير المحطة فقط.');
  }

  const resolvedManagerCode = normalizeActivationCode(
    explicitManagerCode ||
      (staffToken.startsWith('cloud_') ? staffToken.slice('cloud_'.length) : '') ||
      station.licenseCode ||
      '',
  );
  const managerCode = resolvedManagerCode || undefined;

  let apiOk = false;
  let serverStation: StationConfig | undefined;
  if (staffToken && !staffToken.startsWith('cloud_')) {
    try {
      const apiRes = await apiRequest<{ station?: StationConfig }>(
        `/api/stations/${encodeURIComponent(station.stationId)}/config`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            stationName: station.stationName,
            kwhPriceYer: station.kwhPriceYer,
            minimumFeeYer: station.minimumFeeYer,
            mainGeneratorKwh: station.mainGeneratorKwh,
            tariffVersion: station.tariffVersion ?? 1,
            tariffUpdatedBy: updatedBy,
            ...(typeof station.aiPhotoVerificationEnabled === 'boolean'
              ? { aiPhotoVerificationEnabled: station.aiPhotoVerificationEnabled }
              : {}),
            ...(station.zoneGeneratorKwh
              ? { zoneGeneratorKwh: station.zoneGeneratorKwh }
              : {}),
            ...(station.zoneCycleGeneratorKwh
              ? { zoneCycleGeneratorKwh: station.zoneCycleGeneratorKwh }
              : {}),
            ...(station.zoneQuotaPercents
              ? { zoneQuotaPercents: station.zoneQuotaPercents }
              : {}),
            ...(typeof station.zoneQuotaPercentsLocked === 'boolean'
              ? { zoneQuotaPercentsLocked: station.zoneQuotaPercentsLocked }
              : {}),
            ...(station.zoneCycleTotalGenKwh
              ? { zoneCycleTotalGenKwh: station.zoneCycleTotalGenKwh }
              : {}),
            ...(station.generators
              ? { generators: station.generators }
              : {}),
          }),
        },
        staffToken,
      );
      apiOk = true;
      serverStation = apiRes?.station;
    } catch (err) {
      if (!(err instanceof StaticHostingNoBackendError)) {
        apiOk = false;
      }
    }
  }

  const fsOk = await saveStationTariffSettingsToFirestore({
    station: serverStation ?? station,
    updatedBy,
    managerCode,
  });

  const ok = fsOk || apiOk;
  if (!ok) {
    await markStationTariffPending(station.stationId, true);
  } else {
    await markStationTariffPending(station.stationId, false);
  }
  return { ok, ...(serverStation ? { station: serverStation } : {}) };
}

export async function addDieselExpenseInCloud(params: {
  staffToken: string;
  stationId: string;
  date: string;
  category: ExpenseCategory;
  liters?: number;
  pricePerLiterYer?: number;
  amountYer: number;
  note: string;
}): Promise<DieselExpenseEntry> {
  const res = await apiRequest<{ expense: DieselExpenseEntry }>(
    `/api/stations/${encodeURIComponent(params.stationId)}/expenses`,
    {
      method: 'POST',
      body: JSON.stringify({
        date: params.date,
        category: params.category,
        ...(typeof params.liters === 'number' ? { liters: params.liters } : {}),
        ...(typeof params.pricePerLiterYer === 'number'
          ? { pricePerLiterYer: params.pricePerLiterYer }
          : {}),
        amountYer: params.amountYer,
        note: params.note,
      }),
    },
    params.staffToken,
  );
  return res.expense;
}

export async function sendCollectorLocationInCloud(params: {
  staffToken: string;
  stationId: string;
  collectorCode?: string;
  collectorName: string;
  lat: number;
  lng: number;
  accuracy?: number;
  lastSubscriberName?: string;
  lastMeterNumber?: string;
  zoneStreet?: string;
}): Promise<CollectorLocationRecord> {
  const fallbackLoc: CollectorLocationRecord = {
    collectorCode: params.collectorCode || 'collector',
    collectorName: params.collectorName,
    lat: params.lat,
    lng: params.lng,
    ...(typeof params.accuracy === 'number' ? { accuracy: params.accuracy } : {}),
    ...(params.lastSubscriberName ? { lastSubscriberName: params.lastSubscriberName } : {}),
    ...(params.lastMeterNumber ? { lastMeterNumber: params.lastMeterNumber } : {}),
    ...(params.zoneStreet ? { zoneStreet: params.zoneStreet } : {}),
    updatedAt: new Date().toISOString(),
  };

  if (params.staffToken.startsWith('cloud_')) {
    if (params.collectorCode) {
      await saveCollectorLocationToFirestore({
        stationId: params.stationId,
        collectorCode: params.collectorCode,
        collectorName: params.collectorName,
        lat: params.lat,
        lng: params.lng,
        accuracy: params.accuracy,
      });
    }
    return fallbackLoc;
  }

  try {
    const res = await apiRequest<{ location: CollectorLocationRecord }>(
      `/api/stations/${encodeURIComponent(params.stationId)}/collector-location`,
      {
        method: 'POST',
        body: JSON.stringify({
          collectorCode: params.collectorCode,
          collectorName: params.collectorName,
          lat: params.lat,
          lng: params.lng,
          accuracy: params.accuracy,
          lastSubscriberName: params.lastSubscriberName,
          lastMeterNumber: params.lastMeterNumber,
          zoneStreet: params.zoneStreet,
        }),
      },
      params.staffToken,
    );
    if (params.collectorCode) {
      void saveCollectorLocationToFirestore({
        stationId: params.stationId,
        collectorCode: params.collectorCode,
        collectorName: params.collectorName,
        lat: params.lat,
        lng: params.lng,
        accuracy: params.accuracy,
      });
    }
    return res.location;
  } catch (err) {
    if (err instanceof StaticHostingNoBackendError) {
      if (params.collectorCode) {
        await saveCollectorLocationToFirestore({
          stationId: params.stationId,
          collectorCode: params.collectorCode,
          collectorName: params.collectorName,
          lat: params.lat,
          lng: params.lng,
          accuracy: params.accuracy,
        });
      }
      return fallbackLoc;
    }
    throw err;
  }
}

export async function updateCollectorInCloud(params: {
  staffToken: string;
  stationId: string;
  collector: CollectorProfile;
  managerCode?: string;
}): Promise<void> {
  const code = params.collector.code || params.collector.id;
  const mode = resolveCollectorPermissionMode(
    params.collector.active,
    params.collector.permissions,
    params.collector.permissionMode,
  );
  const preset = applyCollectorPermissionMode(mode);
  const resolvedCollector: CollectorProfile = {
    ...params.collector,
    active: preset.active,
    permissionMode: mode,
    permissions: preset.permissions,
    updatedAt: new Date().toISOString(),
  };

  const derivedManagerCode =
    params.managerCode ||
    (params.staffToken.startsWith('cloud_')
      ? normalizeActivationCode(params.staffToken.slice('cloud_'.length))
      : undefined);

  const fsPromise = saveCollectorPermissionDocToFirestore({
    stationId: params.stationId,
    collector: resolvedCollector,
    managerCode: derivedManagerCode,
  });

  if (params.staffToken && !params.staffToken.startsWith('cloud_')) {
    try {
      await apiRequest(
        `/api/stations/${encodeURIComponent(params.stationId)}/collectors/${encodeURIComponent(code)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            active: resolvedCollector.active,
            permissionMode: resolvedCollector.permissionMode,
            permissions: resolvedCollector.permissions,
          }),
        },
        params.staffToken,
      );
    } catch (err) {
      if (!(err instanceof StaticHostingNoBackendError)) {
        // Still allow Firestore write to complete silently
      }
    }
  }
  await fsPromise;
}

function generateLocalCollectorCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const block = () =>
    Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  return `COL-${block()}-${block()}`;
}

export async function issueCollectorCodeByManager(params: {
  staffToken: string;
  station: StationConfig;
  name: string;
  phone: string;
  assignedZones: string[];
  managerCode?: string;
}): Promise<CollectorProfile> {
  const cleanName = params.name.trim();
  if (cleanName.length < 2) {
    throw new Error('يرجى إدخال اسم المحصّل.');
  }
  const derivedManagerCode = normalizeActivationCode(
    params.managerCode ||
      params.station.licenseCode ||
      (params.staffToken.startsWith('cloud_')
        ? params.staffToken.slice('cloud_'.length)
        : ''),
  );
  const nowIso = new Date().toISOString();
  const preset = applyCollectorPermissionMode('full');

  let codeRec: AccessCodeRecord = {
    code: generateLocalCollectorCode(),
    role: 'collector',
    stationId: params.station.stationId,
    stationName: params.station.stationName,
    name: cleanName,
    phone: params.phone.trim(),
    assignedZones: params.assignedZones,
    permissions: preset.permissions,
    permissionMode: 'full',
    active: true,
    createdBy: `manager:${derivedManagerCode || 'station'}`,
    pinResetAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  if (params.staffToken && !params.staffToken.startsWith('cloud_')) {
    try {
      const res = await apiRequest<{ codeRecord: AccessCodeRecord }>(
        `/api/stations/${encodeURIComponent(params.station.stationId)}/collectors/issue`,
        {
          method: 'POST',
          body: JSON.stringify({
            name: cleanName,
            phone: params.phone.trim(),
            assignedZones: params.assignedZones,
          }),
        },
        params.staffToken,
      );
      if (res.codeRecord) {
        codeRec = res.codeRecord;
      }
    } catch (err) {
      if (!(err instanceof StaticHostingNoBackendError)) {
        throw err;
      }
    }
  }

  if (derivedManagerCode) {
    await saveCollectorCodeByManagerToFirestore({
      codeRec,
      managerCode: derivedManagerCode,
    }).catch(() => false);
  }

  await cloudAdminRegisterIssuedCode(codeRec).catch(() => {});

  const newCollector: CollectorProfile = {
    id: codeRec.code,
    code: codeRec.code,
    name: codeRec.name,
    email: '',
    phone: codeRec.phone,
    assignedZones: codeRec.assignedZones,
    permissions: codeRec.permissions,
    permissionMode: 'full',
    active: true,
    inviteCode: codeRec.code,
    createdAt: codeRec.createdAt,
    updatedAt: codeRec.updatedAt,
  };

  try {
    const cachedState = await idbGet<{
      station: StationConfig;
      collectors?: CollectorProfile[];
      [key: string]: unknown;
    }>(`station_state_v3_${params.station.stationId}`);
    if (cachedState) {
      const existingCols = cachedState.collectors ?? [];
      const updatedCols = existingCols
        .filter((c) => c.code !== newCollector.code)
        .concat(newCollector);
      await idbSet(`station_state_v3_${params.station.stationId}`, {
        ...cachedState,
        collectors: updatedCols,
      });
    }
  } catch {
    // Non-blocking
  }

  return newCollector;
}

export async function assignSubscribersCollectorAsManager(params: {
  stationId: string;
  subscribers: Subscriber[];
  collectorCode: string; // empty string unassigns
  managerCode?: string;
  staffToken?: string | null;
}): Promise<Subscriber[]> {
  const normCol = normalizeCollectorIdentityCode(params.collectorCode);
  const nowIso = new Date().toISOString();
  const updatedSubs = params.subscribers.map((sub) => ({
    ...sub,
    assignedCollectorId: normCol || undefined,
    collectorCode: normCol.length >= 4 ? normCol : undefined,
    updatedAt: nowIso,
  }));

  if (params.staffToken && !params.staffToken.startsWith('cloud_')) {
    await apiRequest(
      `/api/stations/${encodeURIComponent(params.stationId)}/subscribers/assign-collector`,
      {
        method: 'POST',
        body: JSON.stringify({
          subscriberIds: params.subscribers.map((s) => s.id),
          collectorCode: normCol,
        }),
      },
      params.staffToken,
    ).catch(() => {});
  }

  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    const CHUNK = 20;
    for (let i = 0; i < updatedSubs.length; i += CHUNK) {
      await Promise.all(
        updatedSubs.slice(i, i + CHUNK).map((sub) =>
          assignSubscriberCollectorInFirestore({
            stationId: params.stationId,
            subscriber: sub,
            collectorCode: normCol,
            managerCode: params.managerCode,
          }).catch(() => false),
        ),
      );
    }
  }

  return updatedSubs;
}

export async function updateSubscribersReadingTypeAsManager(params: {
  stationId: string;
  subscribers: Subscriber[];
  subscriberType: 'monthly' | 'semi_monthly';
  managerCode?: string;
  staffToken?: string | null;
}): Promise<Subscriber[]> {
  const nowIso = new Date().toISOString();
  const billingCycle: '1-30' | '1-15' =
    params.subscriberType === 'monthly' ? '1-30' : '1-15';
  const updatedSubs = params.subscribers.map((sub) => ({
    ...sub,
    subscriberType: params.subscriberType,
    billingCycle,
    updatedAt: nowIso,
  }));

  if (params.staffToken && !params.staffToken.startsWith('cloud_')) {
    await apiRequest(
      `/api/stations/${encodeURIComponent(params.stationId)}/subscribers/reading-type`,
      {
        method: 'POST',
        body: JSON.stringify({
          subscriberIds: params.subscribers.map((s) => s.id),
          subscriberType: params.subscriberType,
        }),
      },
      params.staffToken,
    ).catch(() => {});
  }

  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    const CHUNK = 20;
    for (let i = 0; i < updatedSubs.length; i += CHUNK) {
      await Promise.all(
        updatedSubs.slice(i, i + CHUNK).map((sub) =>
          updateSubscriberReadingTypeInFirestore({
            stationId: params.stationId,
            subscriber: sub,
            subscriberType: params.subscriberType,
            managerCode: params.managerCode,
          }).catch(() => false),
        ),
      );
    }
  }

  return updatedSubs;
}

export async function loadAccountantStationState(
  accountant: AccountantProfile,
  token: string,
): Promise<StationLocalState> {
  const stationId = accountant.stationId;
  const fallbackStation: StationConfig = {
    stationId,
    stationName: accountant.stationName || 'المحطة',
    kwhPriceYer: 0,
    minimumFeeYer: 0,
    mainGeneratorKwh: 0,
    licenseCode: '',
    licenseStatus: 'active',
    maxCollectors: 25,
    maxSubscribers: 10000,
    ownerUid: 'developer_admin',
    updatedAt: new Date().toISOString(),
  };
  const localAcc = await loadStationAccountingLocal(stationId).catch(() => ({
    payments: [],
    ledger: [],
  }));

  if (token && !token.startsWith('cloud_acc_')) {
    try {
      const [res, activity, fsSubs, fsStation, tariffDoc] = await Promise.all([
        apiRequest<{
          station: StationConfig;
          collectors?: AccessCodeRecord[];
          subscribers?: Subscriber[];
          readings?: MeterReading[];
          receipts?: PaymentReceipt[];
          alerts?: ManagerAlert[];
          expenses?: DieselExpenseEntry[];
          collectorLocations?: CollectorLocationRecord[];
          payments?: StationPaymentRecord[];
          ledger?: LedgerEntry[];
        }>(`/api/stations/${encodeURIComponent(stationId)}/state`, {}, token),
        loadStationCloudActivityFromFirestore(stationId).catch(() => null),
        loadStationSubscribersFromFirestore(stationId).catch(() => []),
        loadStationDocFromFirestore(stationId).catch(() => null),
        loadStationTariffSettingsFromFirestore(stationId).catch(() => null),
      ]);
      const mergedStationCfg = fsStation
        ? mergeStationConfigSafely(res.station, fsStation)
        : res.station;
      const allowEmptyFsSubs =
        mergedStationCfg.foundationalExcelUploaded === false &&
        Boolean(mergedStationCfg.foundationalClearedAt);
      let cloudState = mapServerState({
        ...res,
        station: mergedStationCfg,
        subscribers:
          fsSubs.length > 0 || allowEmptyFsSubs ? fsSubs : res.subscribers,
      });
      if (tariffDoc) {
        cloudState = applyTariffSettingsToState(cloudState, tariffDoc);
      }
      cloudState = mergeCloudActivityIntoState(cloudState, {
        readings: activity?.readings ?? [],
        receipts: activity?.receipts ?? [],
        alerts: activity?.alerts ?? [],
        collectorLocations: activity?.collectorLocations ?? [],
        payments: mergePaymentLists(activity?.payments ?? [], localAcc.payments),
        ledger: mergeLedgerLists(activity?.ledger ?? [], localAcc.ledger),
      });
      const local = await loadStationLocalState(stationId);
      const merged = mergeLocalPendingWithCloud(local, cloudState);
      await saveStationLocalState(merged);
      if ((merged.payments?.length ?? 0) > 0 || (merged.ledger?.length ?? 0) > 0) {
        await saveStationAccountingLocal(stationId, {
          payments: mergePaymentLists(merged.payments ?? [], localAcc.payments),
          ledger: mergeLedgerLists(merged.ledger ?? [], localAcc.ledger),
        });
      }
      return merged;
    } catch (err) {
      if (!(err instanceof StaticHostingNoBackendError)) {
        throw err;
      }
    }
  }

  const [stationDoc, tariffDoc, fsSubs, fsCollectors, activity, local] = await Promise.all([
    loadStationDocFromFirestore(stationId).catch(() => null),
    loadStationTariffSettingsFromFirestore(stationId).catch(() => null),
    loadStationSubscribersFromFirestore(stationId).catch(() => []),
    loadStationCollectorsFromFirestore(stationId).catch(() => []),
    loadStationCloudActivityFromFirestore(stationId).catch(() => null),
    loadStationLocalState(stationId).catch(() => null),
  ]);

  const fallbackAllowEmptySubs =
    stationDoc?.foundationalExcelUploaded === false &&
    Boolean(stationDoc?.foundationalClearedAt);
  let cloudState = mapServerState({
    station: stationDoc ?? local?.station ?? fallbackStation,
    collectors: [],
    subscribers:
      fsSubs.length > 0 || fallbackAllowEmptySubs
        ? fsSubs
        : local?.subscribers ?? [],
    readings: activity?.readings ?? local?.readings ?? [],
    receipts: activity?.receipts ?? local?.receipts ?? [],
    alerts: activity?.alerts ?? local?.alerts ?? [],
    expenses: local?.expenses ?? [],
    collectorLocations: activity?.collectorLocations ?? local?.collectorLocations ?? [],
    payments: mergePaymentLists(activity?.payments ?? [], localAcc.payments),
    ledger: mergeLedgerLists(activity?.ledger ?? [], localAcc.ledger),
  });
  if (fsCollectors.length > 0) {
    cloudState = { ...cloudState, collectors: fsCollectors };
  } else if (local?.collectors && local.collectors.length > 0) {
    cloudState = { ...cloudState, collectors: local.collectors };
  }
  if (tariffDoc) {
    cloudState = applyTariffSettingsToState(cloudState, tariffDoc);
  }
  cloudState = mergeCloudActivityIntoState(cloudState, {
    readings: activity?.readings ?? [],
    receipts: activity?.receipts ?? [],
    alerts: activity?.alerts ?? [],
    collectorLocations: activity?.collectorLocations ?? [],
    payments: mergePaymentLists(activity?.payments ?? [], localAcc.payments),
    ledger: mergeLedgerLists(activity?.ledger ?? [], localAcc.ledger),
  });
  const merged = mergeLocalPendingWithCloud(local, cloudState);
  await saveStationLocalState(merged);
  if ((merged.payments?.length ?? 0) > 0 || (merged.ledger?.length ?? 0) > 0) {
    await saveStationAccountingLocal(stationId, {
      payments: mergePaymentLists(merged.payments ?? [], localAcc.payments),
      ledger: mergeLedgerLists(merged.ledger ?? [], localAcc.ledger),
    });
  }
  return merged;
}

export function computeSubscriber3MonthAvgKwh(
  subscriber: Subscriber,
  readings: MeterReading[],
): number {
  const recent = readings
    .filter(
      (r) =>
        r.subscriberId === subscriber.id &&
        r.approvalStatus !== 'rejected' &&
        r.consumptionKwh > 0,
    )
    .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))
    .slice(0, 3);

  if (recent.length > 0) {
    const sum = recent.reduce((acc, r) => acc + r.consumptionKwh, 0);
    return Math.round((sum / recent.length) * 100) / 100;
  }
  return subscriber.last3MonthsAvgKwh ?? 0;
}

export function getSubscriberPreviousBaseline(
  subscriber: Subscriber,
  readings: MeterReading[],
): number {
  const latestApproved = readings
    .filter(
      (r) =>
        (r.subscriberId === subscriber.id ||
          (Boolean(subscriber.meterNumber) &&
            r.meterNumber === subscriber.meterNumber)) &&
        r.approvalStatus !== 'rejected' &&
        r.approvalStatus !== 'pending_manager',
    )
    .sort((a, b) =>
      String(b.recordedAt ?? '').localeCompare(String(a.recordedAt ?? '')),
    )[0];

  const subPrev = Math.max(0, Number(subscriber.previousReading) || 0);
  const subCurr = Math.max(0, Number(subscriber.currentReading) || 0);
  const baseFromSub = Math.max(subPrev, subCurr);

  if (latestApproved) {
    return Math.max(baseFromSub, Number(latestApproved.currentReading) || 0);
  }
  return baseFromSub;
}

export interface GeminiPhotoVerificationResult {
  enabled: boolean;
  matched: boolean;
  detectedReading: number | null;
  rawDigits: string;
  confidence: number;
  discrepancyReason: string;
  alert?: ManagerAlert;
}

export async function verifyMeterPhotoWithGemini(params: {
  staffToken: string;
  stationId: string;
  imageBase64: string;
  claimedReading: number;
  previousReading: number;
  subscriberId: string;
  subscriberName: string;
  meterNumber: string;
  readingId: string;
  collectorName: string;
}): Promise<GeminiPhotoVerificationResult> {
  return apiRequest<GeminiPhotoVerificationResult>(
    `/api/stations/${encodeURIComponent(params.stationId)}/verify-meter-photo`,
    {
      method: 'POST',
      body: JSON.stringify({
        imageBase64: params.imageBase64,
        claimedReading: params.claimedReading,
        previousReading: params.previousReading,
        subscriberId: params.subscriberId,
        subscriberName: params.subscriberName,
        meterNumber: params.meterNumber,
        readingId: params.readingId,
        collectorName: params.collectorName,
      }),
    },
    params.staffToken,
  );
}

export async function sendInstantManagerAlert(params: {
  staffToken: string;
  stationId: string;
  alert: ManagerAlert;
  reading?: MeterReading;
}): Promise<{ alert: ManagerAlert }> {
  // Never upload meter photos to cloud/Firestore; photos remain on collector phone
  const textOnlyAlert: ManagerAlert = { ...params.alert, photoUrl: '' };
  const textOnlyReading: MeterReading | undefined = params.reading
    ? {
        ...params.reading,
        photoUrl: '',
        hasLocalPhoto: Boolean(
          !params.reading.manualNoPhoto &&
            (params.reading.photoUrl || params.reading.hasLocalPhoto),
        ),
      }
    : undefined;

  if (params.staffToken.startsWith('cloud_')) {
    const ok = await saveCollectorAlertTextToFirestore({
      stationId: params.stationId,
      alert: textOnlyAlert,
    });
    if (!ok) {
      throw new StaticHostingNoBackendError();
    }
    return { alert: { ...textOnlyAlert, syncStatus: 'synced' } };
  }

  try {
    const res = await apiRequest<{ alert: ManagerAlert }>(
      `/api/stations/${encodeURIComponent(params.stationId)}/alerts`,
      {
        method: 'POST',
        body: JSON.stringify({
          alert: textOnlyAlert,
          ...(textOnlyReading ? { reading: textOnlyReading } : {}),
        }),
      },
      params.staffToken,
    );
    void saveCollectorAlertTextToFirestore({
      stationId: params.stationId,
      alert: textOnlyAlert,
    });
    return res;
  } catch (err) {
    if (err instanceof StaticHostingNoBackendError) {
      const ok = await saveCollectorAlertTextToFirestore({
        stationId: params.stationId,
        alert: textOnlyAlert,
      });
      if (ok) {
        return { alert: { ...textOnlyAlert, syncStatus: 'synced' } };
      }
    }
    throw err;
  }
}

export async function resolveManagerAlert(params: {
  staffToken: string;
  stationId: string;
  alertId: string;
  decision: 'approved' | 'rejected';
  managerNote?: string;
}): Promise<{
  alert: ManagerAlert;
  reading: MeterReading | null;
  subscriber: Subscriber | null;
}> {
  const resolveLocallyAndFirestore = async () => {
    const managerCode = params.staffToken.startsWith('cloud_')
      ? normalizeActivationCode(params.staffToken.slice('cloud_'.length))
      : undefined;
    await resolveManagerAlertInFirestore({
      stationId: params.stationId,
      alertId: params.alertId,
      managerCode,
    });
    const local = await loadStationLocalState(params.stationId);
    const now = new Date().toISOString();
    const existingAlert = (local?.alerts ?? []).find((a) => a.id === params.alertId);
    const updatedAlert: ManagerAlert = existingAlert
      ? {
          ...existingAlert,
          status: params.decision,
          resolvedAt: now,
          ...(params.managerNote ? { managerNote: params.managerNote } : {}),
          syncStatus: 'synced',
        }
      : {
          id: params.alertId,
          stationId: params.stationId,
          alertType: 'lower_reading',
          severity: 'warning',
          status: params.decision,
          readingId: '',
          subscriberId: '',
          subscriberName: '',
          meterNumber: '',
          collectorName: '',
          editedReading: 0,
          previousReading: 0,
          photoUrl: '',
          createdAt: now,
          resolvedAt: now,
          syncStatus: 'synced',
        };
    const existingReading = local?.readings.find((r) => r.id === updatedAlert.readingId);
    const updatedReading: MeterReading | null = existingReading
      ? {
          ...existingReading,
          approvalStatus: params.decision === 'approved' ? 'approved' : 'rejected',
        }
      : null;
    const existingSub = local?.subscribers.find((s) => s.id === updatedAlert.subscriberId);
    const candidatePrev =
      updatedReading && updatedAlert.lowerReadingReason === 'meter_replaced'
        ? (updatedAlert.openingReading ?? updatedReading.currentReading)
        : updatedReading?.previousReading ?? 0;
    const nextPrevOnApprove =
      updatedReading && candidatePrev <= updatedReading.currentReading
        ? candidatePrev
        : updatedReading?.currentReading ?? 0;
    const updatedSubscriber: Subscriber | null =
      existingSub && updatedReading && params.decision === 'approved'
        ? {
            ...existingSub,
            ...(updatedAlert.lowerReadingReason === 'meter_replaced' &&
            updatedAlert.newMeterNumber
              ? { meterNumber: updatedAlert.newMeterNumber }
              : {}),
            previousReading: nextPrevOnApprove,
            currentReading: updatedReading.currentReading,
            previousReadingDate: updatedReading.recordedAt,
            previousDebtYer: updatedReading.totalDueYer,
            updatedAt: now,
          }
        : null;
    return {
      alert: updatedAlert,
      reading: updatedReading,
      subscriber: updatedSubscriber,
    };
  };

  if (params.staffToken.startsWith('cloud_')) {
    return resolveLocallyAndFirestore();
  }

  try {
    const res = await apiRequest<{
      alert: ManagerAlert;
      reading: MeterReading | null;
      subscriber: Subscriber | null;
    }>(
      `/api/stations/${encodeURIComponent(params.stationId)}/alerts/${encodeURIComponent(params.alertId)}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify({
          decision: params.decision,
          ...(params.managerNote ? { managerNote: params.managerNote } : {}),
        }),
      },
      params.staffToken,
    );
    void resolveManagerAlertInFirestore({
      stationId: params.stationId,
      alertId: params.alertId,
    });
    return res;
  } catch (err) {
    if (err instanceof StaticHostingNoBackendError) {
      return resolveLocallyAndFirestore();
    }
    throw err;
  }
}

// ============================================================
// Chunked Batch Offline Sync (20 readings per batch)
// ============================================================

export async function syncStationPendingBatches(params: {
  state: StationLocalState;
  staffToken: string;
  role: 'manager' | 'collector' | 'accountant';
  accountantId?: string;
  accountantCode?: string;
  managerCode?: string;
  onProgress?: (progress: SyncProgress) => void;
}): Promise<{
  updatedState: StationLocalState;
  syncedCount: number;
}> {
  let working = { ...params.state };
  const stationId = working.station.stationId;
  const isCloudOnly = params.staffToken.startsWith('cloud_');
  const clearCutoff = getStationClearCutoff(working.station);

  if (params.role === 'manager' && !isCloudOnly) {
    await saveStationTariffInCloud(params.staffToken, working.station).catch((err) => {
      if (!(err instanceof StaticHostingNoBackendError)) throw err;
    });
  }

  const pendingSubs = working.subscribers.filter(
    (s) => s.syncStatus === 'pending' && isPostClearTimestamp(s.updatedAt, clearCutoff),
  );
  const pendingReadings = working.readings.filter(
    (r) =>
      (r.syncStatus === 'pending' || r.firestoreSynced === false) &&
      isPostClearTimestamp(r.recordedAt, clearCutoff),
  );
  const pendingReceipts = working.receipts.filter(
    (rc) =>
      (rc.syncStatus === 'pending' || rc.firestoreSynced === false) &&
      isPostClearTimestamp(rc.paidAt, clearCutoff),
  );
  const pendingAlerts = (working.alerts ?? []).filter(
    (al) =>
      (al.syncStatus === 'pending' || al.firestoreSynced === false) &&
      isPostClearTimestamp(al.createdAt, clearCutoff),
  );

  const subChunkSize = 300;
  const readingChunkSize = 20;

  const subBatches: Subscriber[][] = [];
  for (let i = 0; i < pendingSubs.length; i += subChunkSize) {
    subBatches.push(pendingSubs.slice(i, i + subChunkSize));
  }

  const readingBatches: MeterReading[][] = [];
  for (let i = 0; i < pendingReadings.length; i += readingChunkSize) {
    readingBatches.push(pendingReadings.slice(i, i + readingChunkSize));
  }

  const receiptBatches: PaymentReceipt[][] = [];
  for (let i = 0; i < pendingReceipts.length; i += readingChunkSize) {
    receiptBatches.push(pendingReceipts.slice(i, i + readingChunkSize));
  }

  const alertBatches: ManagerAlert[][] = [];
  for (let i = 0; i < pendingAlerts.length; i += 10) {
    alertBatches.push(pendingAlerts.slice(i, i + 10));
  }

  const totalItems =
    pendingSubs.length +
    pendingReadings.length +
    pendingReceipts.length +
    pendingAlerts.length;
  const totalBatches =
    subBatches.length +
    readingBatches.length +
    receiptBatches.length +
    alertBatches.length;

  let completed = 0;
  let currentBatch = 0;
  let syncedCount = 0;

  const subById = new Map(working.subscribers.map((s) => [s.id, s]));

  const commitLocalProgress = async (
    syncedSubIds: Set<string>,
    syncedRdStatus: Map<string, { synced: boolean; serverSynced?: boolean; firestoreSynced?: boolean }>,
    syncedRcStatus: Map<string, { synced: boolean; serverSynced?: boolean; firestoreSynced?: boolean }>,
    syncedAlStatus: Map<string, { synced: boolean; serverSynced?: boolean; firestoreSynced?: boolean }>,
    subStatusMap?: Map<string, { synced: boolean; serverSynced?: boolean; firestoreSynced?: boolean }>,
  ) => {
    working = {
      ...working,
      subscribers: working.subscribers.map((s) => {
        const subSt = subStatusMap?.get(s.id);
        if (subSt) {
          return {
            ...s,
            syncStatus: subSt.synced ? 'synced' : 'pending',
            pendingAction: subSt.synced ? undefined : s.pendingAction,
            ...(subSt.serverSynced !== undefined ? { serverSynced: subSt.serverSynced } : {}),
            ...(subSt.firestoreSynced !== undefined ? { firestoreSynced: subSt.firestoreSynced } : {}),
          };
        }
        return syncedSubIds.has(s.id)
          ? { ...s, syncStatus: 'synced', pendingAction: undefined }
          : s;
      }),
      readings: working.readings.map((r) => {
        const st = syncedRdStatus.get(r.id);
        if (!st) return r;
        return {
          ...r,
          syncStatus: st.synced ? 'synced' : 'pending',
          ...(st.serverSynced !== undefined ? { serverSynced: st.serverSynced } : {}),
          ...(st.firestoreSynced !== undefined ? { firestoreSynced: st.firestoreSynced } : {}),
        };
      }),
      receipts: working.receipts.map((rc) => {
        const st = syncedRcStatus.get(rc.id);
        if (!st) return rc;
        return {
          ...rc,
          syncStatus: st.synced ? 'synced' : 'pending',
          ...(st.serverSynced !== undefined ? { serverSynced: st.serverSynced } : {}),
          ...(st.firestoreSynced !== undefined ? { firestoreSynced: st.firestoreSynced } : {}),
        };
      }),
      alerts: (working.alerts ?? []).map((al) => {
        const st = syncedAlStatus.get(al.id);
        if (!st) return al;
        return {
          ...al,
          syncStatus: st.synced ? 'synced' : 'pending',
          ...(st.serverSynced !== undefined ? { serverSynced: st.serverSynced } : {}),
          ...(st.firestoreSynced !== undefined ? { firestoreSynced: st.firestoreSynced } : {}),
        };
      }),
    };
    await saveStationLocalState(working);
  };

  for (const batch of subBatches) {
    currentBatch++;
    let serverOk = isCloudOnly;
    if (!isCloudOnly) {
      const serverPayload = batch.filter(
        (s) => s.syncStatus === 'pending' && s.serverSynced !== true,
      );
      if (serverPayload.length === 0) {
        serverOk = true;
      } else {
        try {
          await apiRequest(
            `/api/stations/${encodeURIComponent(stationId)}/sync-batch`,
            {
              method: 'POST',
              body: JSON.stringify({ subscribers: serverPayload, readings: [], receipts: [] }),
            },
            params.staffToken,
            4500,
          );
          serverOk = true;
        } catch (err) {
          if (!(err instanceof StaticHostingNoBackendError)) {
            serverOk = false;
          } else {
            serverOk = true;
          }
        }
      }
    }

    const fsResults: boolean[] = [];
    const fsChunkSize = 15;
    for (let j = 0; j < batch.length; j += fsChunkSize) {
      const slice = batch.slice(j, j + fsChunkSize);
      const sliceResults = await Promise.all(
        slice.map((sub) =>
          sub.firestoreSynced === true
            ? Promise.resolve(true)
            : saveStationSubscriberToFirestore({
                stationId,
                subscriber: sub,
                managerCode: params.managerCode || working.station.licenseCode,
                accountantId: params.accountantId,
                accountantCode: params.accountantCode,
                ...(params.role === 'collector' && params.staffToken.startsWith('cloud_')
                  ? { collectorCode: normalizeActivationCode(params.staffToken.slice('cloud_'.length)) }
                  : {}),
              }),
        ),
      );
      fsResults.push(...sliceResults);
    }

    const subStatusMap = new Map<
      string,
      { synced: boolean; serverSynced?: boolean; firestoreSynced?: boolean }
    >();
    const syncedSubIds = new Set<string>();
    batch.forEach((sub, idx) => {
      const fsOk = Boolean(fsResults[idx]);
      const overallOk = isCloudOnly ? fsOk : serverOk || fsOk;
      subStatusMap.set(sub.id, {
        synced: overallOk,
        serverSynced: isCloudOnly ? sub.serverSynced : serverOk,
        firestoreSynced: fsOk,
      });
      if (overallOk) {
        syncedSubIds.add(sub.id);
        syncedCount++;
      }
    });

    await commitLocalProgress(syncedSubIds, new Map(), new Map(), new Map(), subStatusMap);
    completed += batch.length;
    params.onProgress?.({ completed, total: totalItems, currentBatch, totalBatches });
  }

  for (const batch of readingBatches) {
    currentBatch++;
    // Photos stay strictly local; secret Gemini matching runs asynchronously via silentMatchQueue
    const verifiedBatch: MeterReading[] = batch;

    const payloadReadings = verifiedBatch.map((r) => ({
      ...r,
      photoUrl: '',
      hasLocalPhoto: Boolean(!r.manualNoPhoto && (r.photoUrl || r.hasLocalPhoto)),
    }));
    const affectedSubs = Array.from(
      new Set(payloadReadings.map((r) => r.subscriberId)),
    )
      .map((id) => subById.get(id))
      .filter((s): s is Subscriber => Boolean(s));

    let serverOk = false;
    if (!isCloudOnly) {
      const serverPayload = payloadReadings.filter(
        (r) => r.syncStatus === 'pending' || !r.serverSynced,
      );
      if (serverPayload.length === 0) {
        serverOk = true;
      } else {
        try {
          await apiRequest(
            `/api/stations/${encodeURIComponent(stationId)}/sync-batch`,
            {
              method: 'POST',
              body: JSON.stringify({
                subscribers: affectedSubs,
                readings: serverPayload,
                receipts: [],
              }),
            },
            params.staffToken,
            4500,
          );
          serverOk = true;
        } catch (err) {
          serverOk = err instanceof StaticHostingNoBackendError;
        }
      }
    }

    const firestoreResults = await Promise.all(
      payloadReadings.map((rd) =>
        rd.firestoreSynced === true
          ? Promise.resolve(true)
          : saveCollectorReadingTextToFirestore({ stationId, reading: rd }),
      ),
    );

    const verifiedById = new Map(verifiedBatch.map((v) => [v.id, v]));
    working = {
      ...working,
      readings: working.readings.map((r) => verifiedById.get(r.id) ?? r),
    };

    const rdStatusMap = new Map<
      string,
      { synced: boolean; serverSynced?: boolean; firestoreSynced?: boolean }
    >();
    const syncedSubIds = new Set<string>();

    payloadReadings.forEach((rd, idx) => {
      const fsOk = Boolean(firestoreResults[idx]);
      const overallOk = isCloudOnly ? fsOk : serverOk || fsOk;
      rdStatusMap.set(rd.id, {
        synced: overallOk,
        serverSynced: isCloudOnly ? rd.serverSynced : serverOk,
        firestoreSynced: fsOk,
      });
      if (overallOk) {
        syncedSubIds.add(rd.subscriberId);
        syncedCount++;
      }
    });

    await commitLocalProgress(syncedSubIds, rdStatusMap, new Map(), new Map());
    completed += batch.length;
    params.onProgress?.({ completed, total: totalItems, currentBatch, totalBatches });
  }

  for (const batch of receiptBatches) {
    currentBatch++;
    const fallbackCode = isCloudOnly
      ? normalizeActivationCode(params.staffToken.slice('cloud_'.length))
      : '';
    const resolvedBatch: PaymentReceipt[] = [];
    for (const rc of batch) {
      let updatedRc =
        fallbackCode && !/^[A-Z0-9-]+$/.test(rc.collectorUid || '')
          ? { ...rc, collectorUid: fallbackCode }
          : rc;
      if (!updatedRc.receiptSeq || updatedRc.receiptProvisional) {
        const resolved = await resolveReceiptSequenceForSync({
          stationId,
          itemId: updatedRc.id,
          currentSeq: updatedRc.receiptSeq,
          currentNumber: updatedRc.receiptNumber,
          currentProvisional: updatedRc.receiptProvisional,
          existingReceipts: [
            ...working.receipts.filter((w) => !resolvedBatch.some((rb) => rb.id === w.id)),
            ...resolvedBatch,
          ],
          existingPayments: working.payments,
          staffToken: params.staffToken,
          managerCode: params.managerCode || working.station.licenseCode,
          collectorCode: updatedRc.collectorUid,
          accountantId: params.accountantId,
          accountantCode: params.accountantCode,
          updatedBy: updatedRc.collectorName,
        });
        updatedRc = {
          ...updatedRc,
          receiptSeq: resolved.receiptSeq,
          receiptNumber: resolved.receiptNumber,
          receiptProvisional: resolved.receiptProvisional,
        };
      }
      resolvedBatch.push(updatedRc);
    }

    const resolvedById = new Map(resolvedBatch.map((r) => [r.id, r]));
    working = {
      ...working,
      receipts: working.receipts.map((rc) => resolvedById.get(rc.id) ?? rc),
    };

    const affectedSubs = Array.from(
      new Set(resolvedBatch.map((rc) => rc.subscriberId)),
    )
      .map((id) => subById.get(id))
      .filter((s): s is Subscriber => Boolean(s));

    let serverOk = false;
    if (!isCloudOnly) {
      const serverPayload = resolvedBatch.filter(
        (rc) => rc.syncStatus === 'pending' || !rc.serverSynced,
      );
      if (serverPayload.length === 0) {
        serverOk = true;
      } else {
        try {
          const batchResp = await apiRequest<{
            ok?: boolean;
            reassignedReceipts?: Array<{
              id: string;
              receiptSeq: number;
              receiptNumber: string;
            }>;
          }>(
            `/api/stations/${encodeURIComponent(stationId)}/sync-batch`,
            {
              method: 'POST',
              body: JSON.stringify({
                subscribers: affectedSubs,
                readings: [],
                receipts: serverPayload,
              }),
            },
            params.staffToken,
            4500,
          );
          if (Array.isArray(batchResp?.reassignedReceipts)) {
            for (const item of batchResp.reassignedReceipts) {
              const cur = resolvedById.get(item.id);
              if (cur && item.receiptSeq >= 1) {
                const updated: PaymentReceipt = {
                  ...cur,
                  receiptSeq: item.receiptSeq,
                  receiptNumber: item.receiptNumber,
                  receiptProvisional: false,
                };
                resolvedById.set(item.id, updated);
                setLocalReceiptCounterFloor(stationId, item.receiptSeq);
              }
            }
            working = {
              ...working,
              receipts: working.receipts.map((rc) => resolvedById.get(rc.id) ?? rc),
            };
          }
          serverOk = true;
        } catch (err) {
          serverOk = err instanceof StaticHostingNoBackendError;
        }
      }
    }

    const finalSafeBatch = resolvedBatch.map((rc) => resolvedById.get(rc.id) ?? rc);
    const firestoreResults = await Promise.all(
      finalSafeBatch.map((rc) =>
        rc.firestoreSynced === true && !rc.receiptProvisional
          ? Promise.resolve(true)
          : saveCollectorReceiptTextToFirestore({
              stationId,
              receipt: { ...rc, receiptProvisional: false },
            }),
      ),
    );

    const rcStatusMap = new Map<
      string,
      { synced: boolean; serverSynced?: boolean; firestoreSynced?: boolean }
    >();
    const syncedSubIds = new Set<string>();

    finalSafeBatch.forEach((rc, idx) => {
      const fsOk = Boolean(firestoreResults[idx]);
      const overallOk = isCloudOnly ? fsOk : serverOk || fsOk;
      if (fsOk && rc.receiptProvisional) {
        const finalized = { ...rc, receiptProvisional: false };
        resolvedById.set(rc.id, finalized);
        working = {
          ...working,
          receipts: working.receipts.map((item) =>
            item.id === rc.id ? finalized : item,
          ),
        };
      }
      rcStatusMap.set(rc.id, {
        synced: overallOk,
        serverSynced: isCloudOnly ? rc.serverSynced : serverOk,
        firestoreSynced: fsOk,
      });
      if (overallOk) {
        syncedSubIds.add(rc.subscriberId);
        syncedCount++;
      }
    });

    await commitLocalProgress(syncedSubIds, new Map(), rcStatusMap, new Map());
    completed += batch.length;
    params.onProgress?.({ completed, total: totalItems, currentBatch, totalBatches });
  }

  for (const batch of alertBatches) {
    currentBatch++;
    const textOnlyAlerts = batch
      .filter((al) => al.alertType !== 'manual_edit')
      .map((al) => ({ ...al, photoUrl: '' }));
    let serverOk = false;

    if (textOnlyAlerts.length > 0 && !isCloudOnly) {
      const serverPayload = textOnlyAlerts.filter(
        (al) => al.syncStatus === 'pending' || !al.serverSynced,
      );
      if (serverPayload.length === 0) {
        serverOk = true;
      } else {
        try {
          await apiRequest(
            `/api/stations/${encodeURIComponent(stationId)}/sync-batch`,
            {
              method: 'POST',
              body: JSON.stringify({
                subscribers: [],
                readings: [],
                receipts: [],
                alerts: serverPayload,
              }),
            },
            params.staffToken,
            4500,
          );
          serverOk = true;
        } catch (err) {
          serverOk = err instanceof StaticHostingNoBackendError;
        }
      }
    }

    const firestoreResults =
      textOnlyAlerts.length > 0
        ? await Promise.all(
            textOnlyAlerts.map((al) =>
              al.firestoreSynced === true
                ? Promise.resolve(true)
                : saveCollectorAlertTextToFirestore({ stationId, alert: al }),
            ),
          )
        : [];

    const alStatusMap = new Map<
      string,
      { synced: boolean; serverSynced?: boolean; firestoreSynced?: boolean }
    >();
    const fsById = new Map<string, boolean>();
    textOnlyAlerts.forEach((al, idx) => fsById.set(al.id, Boolean(firestoreResults[idx])));

    batch.forEach((al) => {
      if (al.alertType === 'manual_edit') {
        alStatusMap.set(al.id, { synced: true, serverSynced: true, firestoreSynced: true });
        syncedCount++;
        return;
      }
      const fsOk = Boolean(fsById.get(al.id));
      const overallOk = isCloudOnly ? fsOk : serverOk || fsOk;
      alStatusMap.set(al.id, {
        synced: overallOk,
        serverSynced: isCloudOnly ? al.serverSynced : serverOk,
        firestoreSynced: fsOk,
      });
      if (overallOk) syncedCount++;
    });

    await commitLocalProgress(new Set(), new Map(), new Map(), alStatusMap);
    completed += batch.length;
    params.onProgress?.({ completed, total: totalItems, currentBatch, totalBatches });
  }

  return { updatedState: working, syncedCount };
}

/**
 * Sends an approved reading (number + meterNumber + recordedAt ONLY, zero photo)
 * to Firestore and backend in the background immediately upon collector approval.
 */
export async function dispatchReadingToCloudBackground(params: {
  stationId: string;
  staffToken: string;
  reading: MeterReading;
  subscriber?: Subscriber;
  receipt?: PaymentReceipt;
  alerts?: ManagerAlert[];
}): Promise<{
  synced: boolean;
  serverSynced: boolean;
  firestoreReadingSynced: boolean;
  firestoreReceiptSynced: boolean;
  updatedReceipt?: PaymentReceipt;
}> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return {
      synced: false,
      serverSynced: false,
      firestoreReadingSynced: false,
      firestoreReceiptSynced: false,
    };
  }

  const isCloudOnly = !params.staffToken || params.staffToken.startsWith('cloud_');
  const textOnlyReading: MeterReading = {
    ...params.reading,
    photoUrl: '',
    hasLocalPhoto: Boolean(
      !params.reading.manualNoPhoto &&
        (params.reading.photoUrl || params.reading.hasLocalPhoto),
    ),
  };

  let canonicalReceipt = params.receipt;
  let serverSynced = false;

  if (!isCloudOnly) {
    try {
      const syncResp = await apiRequest<{
        ok?: boolean;
        reassignedReceipts?: Array<{
          id: string;
          receiptSeq: number;
          receiptNumber: string;
        }>;
      }>(
        `/api/stations/${encodeURIComponent(params.stationId)}/sync-batch`,
        {
          method: 'POST',
          body: JSON.stringify({
            subscribers: params.subscriber ? [params.subscriber] : [],
            readings: [textOnlyReading],
            receipts: canonicalReceipt ? [canonicalReceipt] : [],
            alerts: (params.alerts ?? []).map((a) => ({ ...a, photoUrl: '' })),
          }),
        },
        params.staffToken,
      );
      if (canonicalReceipt && Array.isArray(syncResp?.reassignedReceipts)) {
        const match = syncResp.reassignedReceipts.find(
          (r) => r.id === canonicalReceipt!.id,
        );
        if (match && match.receiptSeq >= 1) {
          canonicalReceipt = {
            ...canonicalReceipt,
            receiptSeq: match.receiptSeq,
            receiptNumber: match.receiptNumber,
            receiptProvisional: false,
          };
          setLocalReceiptCounterFloor(params.stationId, match.receiptSeq);
        }
      }
      serverSynced = true;
    } catch {
      // Keep local pending status if offline or API unreachable
    }
  }

  const fallbackCode = params.staffToken.startsWith('cloud_')
    ? normalizeActivationCode(params.staffToken.slice('cloud_'.length))
    : '';
  const collectorCodeForSub =
    fallbackCode ||
    (params.reading.collectorUid && /^[A-Z0-9-]+$/.test(params.reading.collectorUid)
      ? params.reading.collectorUid
      : '');

  const [readingOk, receiptOk] = await Promise.all([
    saveCollectorReadingTextToFirestore({
      stationId: params.stationId,
      reading: textOnlyReading,
    }),
    canonicalReceipt
      ? saveCollectorReceiptTextToFirestore({
          stationId: params.stationId,
          receipt: { ...canonicalReceipt, receiptProvisional: false },
        })
      : Promise.resolve(true),
    params.subscriber && collectorCodeForSub
      ? saveStationSubscriberToFirestore({
          stationId: params.stationId,
          subscriber: {
            ...params.subscriber,
            pendingAction:
              params.reading.approvalStatus === 'pending_manager'
                ? 'balance'
                : 'reading',
            collectorCode: collectorCodeForSub,
          },
          collectorCode: collectorCodeForSub,
        })
      : Promise.resolve(true),
    ...(params.alerts ?? []).map((al) =>
      saveCollectorAlertTextToFirestore({
        stationId: params.stationId,
        alert: al,
      }),
    ),
  ]);

  if (canonicalReceipt && receiptOk) {
    canonicalReceipt = { ...canonicalReceipt, receiptProvisional: false };
    const st = await loadStationLocalState(params.stationId);
    if (st) {
      await saveStationLocalState({
        ...st,
        receipts: st.receipts.map((item) =>
          item.id === canonicalReceipt!.id
            ? { ...item, ...canonicalReceipt, firestoreSynced: true, syncStatus: 'synced' }
            : item,
        ),
      });
    }
  }

  const synced = isCloudOnly
    ? readingOk && receiptOk
    : serverSynced || (readingOk && receiptOk);

  return {
    synced,
    serverSynced,
    firestoreReadingSynced: readingOk,
    firestoreReceiptSynced: receiptOk,
    ...(canonicalReceipt ? { updatedReceipt: canonicalReceipt } : {}),
  };
}

/**
 * Sends a cash-only receipt in the background immediately when online.
 */
export async function dispatchReceiptToCloudBackground(params: {
  stationId: string;
  staffToken: string;
  receipt: PaymentReceipt;
  subscriber?: Subscriber;
}): Promise<{
  synced: boolean;
  serverSynced: boolean;
  firestoreSynced: boolean;
  updatedReceipt?: PaymentReceipt;
}> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { synced: false, serverSynced: false, firestoreSynced: false };
  }

  const isCloudOnly = !params.staffToken || params.staffToken.startsWith('cloud_');
  const fallbackCode = params.staffToken.startsWith('cloud_')
    ? normalizeActivationCode(params.staffToken.slice('cloud_'.length))
    : '';
  let safeReceipt: PaymentReceipt =
    fallbackCode && !/^[A-Z0-9-]+$/.test(params.receipt.collectorUid || '')
      ? { ...params.receipt, collectorUid: fallbackCode }
      : params.receipt;
  const collectorCodeForSub =
    fallbackCode ||
    (safeReceipt.collectorUid && /^[A-Z0-9-]+$/.test(safeReceipt.collectorUid)
      ? safeReceipt.collectorUid
      : '');

  let serverSynced = false;
  if (!isCloudOnly) {
    try {
      const syncResp = await apiRequest<{
        ok?: boolean;
        reassignedReceipts?: Array<{
          id: string;
          receiptSeq: number;
          receiptNumber: string;
        }>;
      }>(
        `/api/stations/${encodeURIComponent(params.stationId)}/sync-batch`,
        {
          method: 'POST',
          body: JSON.stringify({
            subscribers: params.subscriber ? [params.subscriber] : [],
            readings: [],
            receipts: [safeReceipt],
          }),
        },
        params.staffToken,
      );
      if (Array.isArray(syncResp?.reassignedReceipts)) {
        const match = syncResp.reassignedReceipts.find((r) => r.id === safeReceipt.id);
        if (match && match.receiptSeq >= 1) {
          safeReceipt = {
            ...safeReceipt,
            receiptSeq: match.receiptSeq,
            receiptNumber: match.receiptNumber,
            receiptProvisional: false,
          };
          setLocalReceiptCounterFloor(params.stationId, match.receiptSeq);
        }
      }
      serverSynced = true;
    } catch {
      // fallback to Firestore
    }
  }

  const [firestoreSynced] = await Promise.all([
    saveCollectorReceiptTextToFirestore({
      stationId: params.stationId,
      receipt: { ...safeReceipt, receiptProvisional: false },
    }),
    params.subscriber && collectorCodeForSub
      ? saveStationSubscriberToFirestore({
          stationId: params.stationId,
          subscriber: {
            ...params.subscriber,
            pendingAction: 'balance',
            collectorCode: collectorCodeForSub,
          },
          collectorCode: collectorCodeForSub,
        })
      : Promise.resolve(true),
  ]);

  if (firestoreSynced) {
    safeReceipt = { ...safeReceipt, receiptProvisional: false };
    const st = await loadStationLocalState(params.stationId);
    if (st) {
      await saveStationLocalState({
        ...st,
        receipts: st.receipts.map((item) =>
          item.id === safeReceipt.id
            ? { ...item, ...safeReceipt, firestoreSynced: true, syncStatus: 'synced' }
            : item,
        ),
      });
    }
  }

  return {
    synced: isCloudOnly ? firestoreSynced : serverSynced || firestoreSynced,
    serverSynced,
    firestoreSynced,
    updatedReceipt: safeReceipt,
  };
}

// ============================================================
// Silent Background Queue Worker (10s -> 30s Retry, Zero UI Popups)
// ============================================================

const TARIFF_PENDING_KEY_PREFIX = 'tariff_pending_v1_';

async function markStationTariffPending(stationId: string, pending: boolean): Promise<void> {
  try {
    await idbSet(`${TARIFF_PENDING_KEY_PREFIX}${stationId}`, pending);
  } catch {
    // ignore
  }
}

async function isStationTariffPending(stationId: string): Promise<boolean> {
  try {
    return Boolean(await idbGet<boolean>(`${TARIFF_PENDING_KEY_PREFIX}${stationId}`));
  } catch {
    return false;
  }
}

export function countPendingQueueItems(state: StationLocalState | null): number {
  if (!state) return 0;
  const subs = state.subscribers.filter((s) => s.syncStatus === 'pending').length;
  const rds = state.readings.filter(
    (r) => r.syncStatus === 'pending' || r.firestoreSynced === false,
  ).length;
  const rcs = state.receipts.filter(
    (rc) => rc.syncStatus === 'pending' || rc.firestoreSynced === false,
  ).length;
  const als = (state.alerts ?? []).filter(
    (al) => al.syncStatus === 'pending' || al.firestoreSynced === false,
  ).length;
  const lifecyclePending = getPendingLifecycleMirror(state.station.stationId) ? 1 : 0;
  return subs + rds + rcs + als + lifecyclePending;
}

let _queueSyncing = false;
let _retryTimer: ReturnType<typeof setTimeout> | null = null;
let _retryAttempt = 0;

export function clearSilentSyncRetryTimer(): void {
  if (_retryTimer) {
    clearTimeout(_retryTimer);
    _retryTimer = null;
  }
  _retryAttempt = 0;
}

export async function runSilentQueueSync(params: {
  stationId: string;
  staffToken: string;
  role: 'manager' | 'collector' | 'accountant';
  updatedBy?: string;
  accountantId?: string;
  accountantCode?: string;
  managerCode?: string;
  onStateSynced?: (updatedState: StationLocalState) => void;
}): Promise<void> {
  if (_queueSyncing) {
    scheduleSilentQueueRetry(params, 800);
    return;
  }
  if (getRealtimeSyncActiveLock()) {
    scheduleSilentQueueRetry(params, 450);
    return;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    scheduleSilentQueueRetry(params);
    return;
  }

  _queueSyncing = true;
  try {
    const [latestLocal, remoteStation, initialPendingLifecycle] = await Promise.all([
      loadStationLocalState(params.stationId),
      loadStationDocFromFirestore(params.stationId).catch(() => null),
      loadPendingFoundationalLifecycle(params.stationId).catch(() => null),
    ]);
    if (!latestLocal) return;

    let currentState = latestLocal;
    let pendingLifecycle = initialPendingLifecycle;

    // Resolve conflicts between a pending offline lifecycle action and a newer remote lifecycle event
    if (pendingLifecycle && remoteStation && remoteStation.stationId === latestLocal.station.stationId) {
      const remUp = String(remoteStation.foundationalExcelUploadedAt ?? '');
      const remClr = String(remoteStation.foundationalClearedAt ?? '');
      if (
        pendingLifecycle.action === 'delete' &&
        remoteStation.foundationalExcelUploaded &&
        remUp > pendingLifecycle.clearedAt
      ) {
        await clearPendingFoundationalLifecycle(params.stationId);
        pendingLifecycle = null;
      } else if (
        pendingLifecycle.action === 'upload' &&
        remoteStation.foundationalExcelUploaded === false &&
        remClr > pendingLifecycle.uploadedAt
      ) {
        await clearPendingFoundationalLifecycle(params.stationId);
        pendingLifecycle = null;
      }
    }

    // 1. Execute queued offline foundational delete or re-upload BEFORE regular item batches
    if (pendingLifecycle?.action === 'delete' && params.role === 'manager') {
      const delRes = await syncFoundationalDeleteToCloud({
        station: currentState.station,
        clearedAt: pendingLifecycle.clearedAt,
        managerCode:
          pendingLifecycle.managerCode || params.managerCode || currentState.station.licenseCode,
        staffToken: params.staffToken,
        skipExpress: pendingLifecycle.expressDone,
        skipFirestore: pendingLifecycle.firestoreDone,
      });
      if (delRes.expressDone && delRes.firestoreDone) {
        await clearPendingFoundationalLifecycle(params.stationId);
        pendingLifecycle = null;
      } else {
        pendingLifecycle = {
          ...pendingLifecycle,
          expressDone: delRes.expressDone,
          firestoreDone: delRes.firestoreDone,
          updatedAt: new Date().toISOString(),
        };
        await savePendingFoundationalLifecycle(pendingLifecycle);
      }
    } else if (pendingLifecycle?.action === 'upload' && params.role === 'manager') {
      const subsToSync = currentState.subscribers;
      if (subsToSync.length === 0) {
        await clearPendingFoundationalLifecycle(params.stationId);
        pendingLifecycle = null;
      } else {
        const upRes = await syncFoundationalUploadToCloud({
          station: currentState.station,
          subscribers: subsToSync,
          uploadedAt: pendingLifecycle.uploadedAt,
          managerCode:
            pendingLifecycle.managerCode || params.managerCode || currentState.station.licenseCode,
          staffToken: params.staffToken,
          skipExpress: pendingLifecycle.expressDone,
          skipFirestore: pendingLifecycle.firestoreDone,
        });
        if (upRes.expressDone && upRes.firestoreDone) {
          const isCloudOnly = !params.staffToken || params.staffToken.startsWith('cloud_');
          currentState = {
            ...currentState,
            station: {
              ...currentState.station,
              foundationalExcelUploaded: true,
              foundationalExcelUploadedAt: pendingLifecycle.uploadedAt,
              foundationalClearedAt: undefined,
            },
            subscribers: currentState.subscribers.map((s) => ({
              ...s,
              syncStatus: 'synced',
              importedLocally: false,
              ...(isCloudOnly ? {} : { serverSynced: true }),
              firestoreSynced: true,
            })),
          };
          await saveStationLocalState(currentState);
          await clearPendingFoundationalLifecycle(params.stationId);
          pendingLifecycle = null;
          params.onStateSynced?.(currentState);
        } else {
          pendingLifecycle = {
            ...pendingLifecycle,
            expressDone: upRes.expressDone,
            firestoreDone: upRes.firestoreDone,
            updatedAt: new Date().toISOString(),
          };
          await savePendingFoundationalLifecycle(pendingLifecycle);
        }
      }
    }

    const skipRemoteClearBecauseLocalUploadNewer = Boolean(
      pendingLifecycle?.action === 'upload' &&
        (!remoteStation?.foundationalClearedAt ||
          pendingLifecycle.uploadedAt > String(remoteStation.foundationalClearedAt)),
    );

    if (
      !skipRemoteClearBecauseLocalUploadNewer &&
      remoteStation &&
      remoteStation.stationId === latestLocal.station.stationId
    ) {
      const mergedStation = mergeStationConfigSafely(currentState.station, remoteStation);
      const remoteClearCutoff = getStationClearCutoff(mergedStation);
      if (remoteClearCutoff) {
        const purgedSubs = currentState.subscribers.filter((s) =>
          isPostClearTimestamp(s.updatedAt, remoteClearCutoff),
        );
        const purgedReadings = currentState.readings.filter((r) =>
          isPostClearTimestamp(r.recordedAt, remoteClearCutoff),
        );
        const purgedReceipts = currentState.receipts.filter((rc) =>
          isPostClearTimestamp(rc.paidAt, remoteClearCutoff),
        );
        const purgedAlerts = (currentState.alerts ?? []).filter((al) =>
          isPostClearTimestamp(al.createdAt, remoteClearCutoff),
        );
        const purgedExpenses = (currentState.expenses ?? []).filter((e) =>
          isPostClearTimestamp(e.date || e.createdAt, remoteClearCutoff),
        );
        const purgedPayments = (currentState.payments ?? []).filter((p) =>
          isPostClearTimestamp(p.paidAt, remoteClearCutoff),
        );
        const purgedLedger = (currentState.ledger ?? []).filter((l) =>
          isPostClearTimestamp(l.date || l.createdAt, remoteClearCutoff),
        );
        const hadPreClearItems =
          purgedSubs.length !== currentState.subscribers.length ||
          purgedReadings.length !== currentState.readings.length ||
          purgedReceipts.length !== currentState.receipts.length ||
          purgedAlerts.length !== (currentState.alerts ?? []).length ||
          purgedExpenses.length !== (currentState.expenses ?? []).length ||
          purgedPayments.length !== (currentState.payments ?? []).length ||
          purgedLedger.length !== (currentState.ledger ?? []).length ||
          mergedStation.foundationalClearedAt !== currentState.station.foundationalClearedAt;
        if (hadPreClearItems) {
          currentState = {
            ...currentState,
            station: mergedStation,
            subscribers: purgedSubs,
            readings: purgedReadings,
            receipts: purgedReceipts,
            alerts: purgedAlerts,
            expenses: purgedExpenses,
            payments: purgedPayments,
            ledger: purgedLedger,
          };
          await saveStationLocalState(currentState);
          await saveStationAccountingLocal(params.stationId, {
            payments: purgedPayments,
            ledger: purgedLedger,
          });
          if (purgedSubs.length === 0 && purgedReadings.length === 0) {
            void Promise.all([
              clearStationAlertsHistory(params.stationId).catch(() => {}),
              clearLocalMeterPhotos(params.stationId).catch(() => {}),
              clearStationMatchCaches(params.stationId).catch(() => {}),
            ]);
          }
          params.onStateSynced?.(currentState);
        }
      }
    }

    if (params.role === 'manager' && (await isStationTariffPending(params.stationId))) {
      await saveStationTariffInCloud(
        params.staffToken,
        currentState.station,
        'manager',
        params.updatedBy || 'manager',
      );
    }

    const initialClearedAt = String(currentState.station.foundationalClearedAt ?? '');
    const initialUploadedAt = String(currentState.station.foundationalExcelUploadedAt ?? '');

    const hasNewerLifecycleMutation = async () => {
      const check = await loadStationLocalState(params.stationId);
      if (!check) return false;
      return (
        String(check.station.foundationalClearedAt ?? '') !== initialClearedAt ||
        String(check.station.foundationalExcelUploadedAt ?? '') !== initialUploadedAt
      );
    };

    const hasPendingRowItems =
      currentState.subscribers.some((s) => s.syncStatus === 'pending') ||
      currentState.readings.some((r) => r.syncStatus === 'pending' || r.firestoreSynced === false) ||
      currentState.receipts.some((rc) => rc.syncStatus === 'pending' || rc.firestoreSynced === false) ||
      (currentState.alerts ?? []).some((al) => al.syncStatus === 'pending' || al.firestoreSynced === false);

    if (hasPendingRowItems && (!pendingLifecycle || pendingLifecycle.action !== 'upload')) {
      const result = await syncStationPendingBatches({
        state: currentState,
        staffToken: params.staffToken,
        role: params.role,
        accountantId: params.accountantId,
        accountantCode: params.accountantCode,
        managerCode: params.managerCode || currentState.station.licenseCode,
      });
      currentState = result.updatedState;
      if (!(await hasNewerLifecycleMutation())) {
        params.onStateSynced?.(currentState);
      }
    }

    let remainingAccounting = 0;
    if (params.role === 'accountant' || params.role === 'manager') {
      if (!(await hasNewerLifecycleMutation())) {
        const accPendingBefore = await countPendingAccountingLocal(params.stationId);
        if (accPendingBefore > 0) {
          const accRes = await syncPendingAccountantQueue({
            stationId: params.stationId,
            staffToken: params.staffToken,
            accountantId: params.accountantId,
            accountantCode: params.accountantCode,
            managerCode: params.managerCode || currentState.station.licenseCode,
            localSubscribers: currentState.subscribers,
          });
          remainingAccounting = accRes.remainingCount;
          if (accRes.syncedCount > 0 && !(await hasNewerLifecycleMutation())) {
            params.onStateSynced?.(currentState);
          }
        }
      }
    }

    const totalRemaining = countPendingQueueItems(currentState) + remainingAccounting;
    if (totalRemaining > 0) {
      scheduleSilentQueueRetry(params);
    } else {
      clearSilentSyncRetryTimer();
    }
  } catch {
    scheduleSilentQueueRetry(params);
  } finally {
    _queueSyncing = false;
  }
}

export function scheduleSilentQueueRetry(
  params: {
    stationId: string;
    staffToken: string;
    role: 'manager' | 'collector' | 'accountant';
    updatedBy?: string;
    accountantId?: string;
    accountantCode?: string;
    managerCode?: string;
    onStateSynced?: (updatedState: StationLocalState) => void;
  },
  overrideDelayMs?: number,
): void {
  if (_retryTimer) {
    if (typeof overrideDelayMs !== 'number') return;
    clearTimeout(_retryTimer);
    _retryTimer = null;
  }
  const delayMs =
    typeof overrideDelayMs === 'number'
      ? overrideDelayMs
      : _retryAttempt === 0
        ? 3000
        : _retryAttempt === 1
          ? 10000
          : 25000;
  if (typeof overrideDelayMs !== 'number') {
    _retryAttempt = Math.min(_retryAttempt + 1, 2);
  }
  _retryTimer = setTimeout(() => {
    _retryTimer = null;
    void runSilentQueueSync(params);
  }, delayMs);
}

export async function syncTariffIfAvailable(stationId: string, state: StationLocalState): Promise<StationLocalState> {
  const tariff = await loadStationTariffSettingsFromFirestore(stationId);
  if (!tariff) return state;
  return applyTariffSettingsToState(state, tariff);
}

// ============================================================
// Excel Import & Export
// ============================================================

function normalizeArabicDigits(raw: string): string {
  return raw
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
}

function normalizeExcelHeader(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[\u064B-\u065F]/g, '')
    .replace(/[_/\\\-:،,.\s()]+/g, '')
    .toLowerCase();
}

function parseExcelNumber(raw: unknown): number {
  const cleaned = normalizeArabicDigits(String(raw ?? ''))
    .replace(/[,،\s]/g, '')
    .replace(/[^\d.-]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

const EXCEL_HEADER_ALIASES = {
  subscriberNumber: [
    'subscribernumber',
    'subscriberno',
    'subno',
    'subnumber',
    'رقمالمشترك',
    'رقمالاشتراك',
    'كودالمشترك',
    'معرفالمشترك',
  ],
  meterNumber: [
    'meternumber',
    'meter',
    'meterno',
    'رقمالعداد',
    'رقمعداد',
    'العداد',
    'كودالعداد',
  ],
  subscriberName: [
    'subscribername',
    'name',
    'fullname',
    'customername',
    'اسمالمشترك',
    'الاسم',
    'اسمالعميل',
    'الاسمالكامل',
    'المشترك',
    'اسمالمشتركين',
  ],
  phone: [
    'phone',
    'phonenumber',
    'mobile',
    'tel',
    'رقمهاتف',
    'رقمالهاف',
    'رقمالھاتف',
    'رقمالهاتف',
    'الهاتف',
    'التلفون',
    'رقمتلفون',
    'رقمالجوال',
    'الجوال',
    'رقمالموبايل',
    'الموبايل',
    'جوال',
    'تلفون',
  ],
  previousReading: [
    'previousreading',
    'prevreading',
    'القراءهالسابقه',
    'قراءهسابقه',
    'السابقه',
  ],
  previousDebt: [
    'previousdebt',
    'debt',
    'balance',
    'المتاخرات',
    'متاخرات',
    'الرصيدالسابق',
    'الديون',
    'المتبقي',
    'مديونيه',
  ],
  zoneStreet: [
    'zonestreet',
    'zone',
    'street',
    'area',
    'الحارهالشارع',
    'الحاره',
    'الشارع',
    'المنطقه',
    'المربع',
    'الحي',
  ],
  sequenceOrder: [
    'sequenceorder',
    'sequence',
    'seq',
    'order',
    'ترتيبالبيت',
    'الترتيب',
    'تسلسل',
    'التسلسل',
    'رقمالسلسله',
    'م',
  ],
};

export async function parseSubscribersExcelFile(
  file: File,
  options?: { importedLocally?: boolean },
): Promise<Subscriber[]> {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: 'array' });
  const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(firstSheet, {
    header: 1,
    defval: '',
  });

  if (matrix.length === 0) return [];

  // Auto-detect actual header row in first 10 rows
  let headerRowIndex = 0;
  let bestScore = -1;
  const maxScan = Math.min(10, matrix.length);
  const allKnownHeaders = new Set(Object.values(EXCEL_HEADER_ALIASES).flat());

  for (let r = 0; r < maxScan; r++) {
    const row = matrix[r] ?? [];
    let score = 0;
    for (const cell of row) {
      const norm = normalizeExcelHeader(cell);
      if (norm && allKnownHeaders.has(norm)) score++;
    }
    if (score > bestScore) {
      bestScore = score;
      headerRowIndex = r;
    }
  }

  const headerCells = (matrix[headerRowIndex] ?? []).map(normalizeExcelHeader);
  const findColIndex = (aliases: string[]): number =>
    headerCells.findIndex((h) => h && aliases.includes(h));

  const idxSubNum = findColIndex(EXCEL_HEADER_ALIASES.subscriberNumber);
  const idxMeter = findColIndex(EXCEL_HEADER_ALIASES.meterNumber);
  const idxName = findColIndex(EXCEL_HEADER_ALIASES.subscriberName);
  const idxPhone = findColIndex(EXCEL_HEADER_ALIASES.phone);
  const idxPrevReading = findColIndex(EXCEL_HEADER_ALIASES.previousReading);
  const idxPrevDebt = findColIndex(EXCEL_HEADER_ALIASES.previousDebt);
  const idxZone = findColIndex(EXCEL_HEADER_ALIASES.zoneStreet);
  const idxSeq = findColIndex(EXCEL_HEADER_ALIASES.sequenceOrder);

  if (idxSubNum === -1) {
    throw new Error('عمود "رقم المشترك" (1 إلى 8999) إلزامي في ملف Excel.');
  }
  if (idxName === -1) {
    throw new Error('عمود "اسم المشترك" إلزامي في ملف Excel.');
  }

  const ts = new Date().toISOString();
  const parsed: Subscriber[] = [];
  const seenSubNums = new Set<string>();

  for (let r = headerRowIndex + 1; r < matrix.length; r++) {
    const row = matrix[r] ?? [];
    const excelRowNum = r + 1;
    const rawSubNum = normalizeArabicDigits(String(row[idxSubNum] ?? ''))
      .replace(/\.0+$/, '')
      .trim();
    const subscriberName = String(row[idxName] ?? '')
      .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!rawSubNum && !subscriberName) continue;

    if (!rawSubNum) {
      throw new Error(`رقم المشترك فارغ في السطر ${excelRowNum}. رقم المشترك إلزامي (1 إلى 8999).`);
    }
    if (!/^\d+$/.test(rawSubNum)) {
      throw new Error(`رقم المشترك غير صالح في السطر ${excelRowNum} (${rawSubNum}). يجب أن يكون رقماً صحيحاً من 1 إلى 8999.`);
    }
    const subInt = Number(rawSubNum);
    if (subInt >= 9001 && subInt <= 9020) {
      throw new Error(`رقم المشترك في السطر ${excelRowNum} (${subInt}) مخصص لوضع التجربة فقط (9001–9020).`);
    }
    if (!Number.isInteger(subInt) || subInt < 1 || subInt > 8999) {
      throw new Error(`رقم المشترك في السطر ${excelRowNum} (${subInt}) خارج النطاق المسموح (1 إلى 8999).`);
    }
    const normalizedSubNum = String(subInt);
    if (seenSubNums.has(normalizedSubNum)) {
      throw new Error(`رقم المشترك مكرر في السطر ${excelRowNum} (${normalizedSubNum}).`);
    }
    seenSubNums.add(normalizedSubNum);

    if (!subscriberName) {
      throw new Error(`اسم المشترك فارغ في السطر ${excelRowNum}.`);
    }

    const meterNumber =
      idxMeter >= 0 ? normalizeArabicDigits(String(row[idxMeter] ?? '')).trim().slice(0, 40) : '';

    const rawPhone =
      idxPhone >= 0
        ? normalizeArabicDigits(String(row[idxPhone] ?? ''))
            .replace(/[^\d+]/g, '')
            .trim()
        : '';

    const prevReading =
      idxPrevReading >= 0 ? parseExcelNumber(row[idxPrevReading]) : 0;
    const prevDebt = idxPrevDebt >= 0 ? parseExcelNumber(row[idxPrevDebt]) : 0;
    const zoneStreet =
      (idxZone >= 0 ? String(row[idxZone] ?? '').trim() : '') || 'شارع عام';
    const seqOrder =
      idxSeq >= 0 && parseExcelNumber(row[idxSeq]) > 0
        ? parseExcelNumber(row[idxSeq])
        : parsed.length + 1;

    const subId = sanitizeFirestoreId(`sub_${normalizedSubNum}`);

    parsed.push({
      id: subId,
      subscriberNumber: normalizedSubNum,
      meterNumber,
      needsMeterNumberCompletion: !meterNumber,
      needsMeterReview: false,
      subscriberName,
      phone: rawPhone,
      previousReading: Math.max(0, prevReading),
      currentReading: Math.max(0, prevReading),
      previousDebtYer: Math.max(0, prevDebt),
      zoneStreet,
      sequenceOrder: Math.max(1, Math.round(seqOrder)),
      ...(options?.importedLocally ? { importedLocally: true } : {}),
      syncStatus: 'synced',
      updatedAt: ts,
    });
  }

  return parsed;
}

export function downloadExcelTemplate(): void {
  const sampleRows = [
    {
      'رقم المشترك': 1123,
      'رقم العداد': '50101',
      'اسم المشترك': 'محمد علي صالح الحداد',
      'رقم الهاتف': '771112233',
      'القراءة السابقة': 1250,
      'المتأخرات': 0,
      'الحارة/الشارع': 'شارع تعز - جولة سواد',
      'ترتيب البيت': 1,
    },
    {
      'رقم المشترك': 45,
      'رقم العداد': '',
      'اسم المشترك': 'عبدالله أحمد قاسم',
      'رقم الهاتف': '773334455',
      'القراءة السابقة': 840,
      'المتأخرات': 3500,
      'الحارة/الشارع': 'شارع تعز - جولة سواد',
      'ترتيب البيت': 2,
    },
  ];

  const guideRows = [
    {
      'رأس العمود المطلوب (عربي)': 'رقم المشترك',
      'البديل الإنجليزي المقبول': 'subscriber_number',
      'الحالة': 'إلزامي (1 إلى 8999)',
      'التوضيح': 'رقم المشترك الثابت الذي يضعه المحاسب (يُحفظ كما هو بدون ترتيب أو إعادة ترقيم)',
    },
    {
      'رأس العمود المطلوب (عربي)': 'اسم المشترك',
      'البديل الإنجليزي المقبول': 'subscriber_name',
      'الحالة': 'إلزامي',
      'التوضيح': 'الاسم الكامل للمشترك للبحث في تطبيق المحصّل ولوحة المدير والمحاسب',
    },
    {
      'رأس العمود المطلوب (عربي)': 'رقم العداد',
      'البديل الإنجليزي المقبول': 'meter_number',
      'الحالة': 'اختياري (ثانوي)',
      'التوضيح': 'رقم العداد ثانوي ويمكن تركه فارغاً أو تعديله لاحقاً عند تغيير العداد',
    },
    {
      'رأس العمود المطلوب (عربي)': 'رقم الهاتف',
      'البديل الإنجليزي المقبول': 'phone',
      'الحالة': 'اختياري',
      'التوضيح': 'رقم الهاتف المسجل (مثال: 771112233) لإرسال إشعارات الفاتورة والسند',
    },
    {
      'رأس العمود المطلوب (عربي)': 'القراءة السابقة',
      'البديل الإنجليزي المقبول': 'previous_reading',
      'الحالة': 'اختياري (الافتراضي 0)',
      'التوضيح': 'آخر قراءة معتمدة للعداد بالكيلوواط ساعة',
    },
    {
      'رأس العمود المطلوب (عربي)': 'المتأخرات',
      'البديل الإنجليزي المقبول': 'previous_debt',
      'الحالة': 'اختياري (الافتراضي 0)',
      'التوضيح': 'الرصيد المتبقي أو المديونية السابقة بالريال اليمني',
    },
    {
      'رأس العمود المطلوب (عربي)': 'الحارة/الشارع',
      'البديل الإنجليزي المقبول': 'zone_street',
      'الحالة': 'اختياري',
      'التوضيح': 'اسم الحارة أو الشارع لتوزيع خط سير المحصّلين',
    },
    {
      'رأس العمود المطلوب (عربي)': 'ترتيب البيت',
      'البديل الإنجليزي المقبول': 'sequence_order',
      'الحالة': 'اختياري',
      'التوضيح': 'ملاحظة ترتيب ميداني اختيارية ولا تغير رقم المشترك',
    },
  ];

  const mainSheet = XLSX.utils.json_to_sheet(sampleRows);
  mainSheet['!cols'] = [
    { wch: 14 },
    { wch: 14 },
    { wch: 28 },
    { wch: 15 },
    { wch: 16 },
    { wch: 14 },
    { wch: 26 },
    { wch: 14 },
  ];

  const guideSheet = XLSX.utils.json_to_sheet(guideRows);
  guideSheet['!cols'] = [
    { wch: 26 },
    { wch: 24 },
    { wch: 20 },
    { wch: 52 },
  ];

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, mainSheet, 'كشف_المشتركين');
  XLSX.utils.book_append_sheet(workbook, guideSheet, 'توضيح_الأعمدة');
  XLSX.writeFile(workbook, 'نموذج_كشف_المشتركين_المعتمد.xlsx');
}

export function exportCollectorReadingsExcel(
  state: StationLocalState,
  collectorName?: string,
  scope?: {
    allowedSubscriberIds?: Set<string>;
    collectorCode?: string;
    collectorId?: string;
  },
): void {
  const scopedReadings = scope?.allowedSubscriberIds
    ? state.readings.filter((r) => scope.allowedSubscriberIds!.has(r.subscriberId))
    : state.readings;
  const scopedReceipts = scope
    ? state.receipts.filter((rc) =>
        receiptBelongsToCollector(rc, {
          code: scope.collectorCode,
          id: scope.collectorId,
          name: collectorName,
        }),
      )
    : state.receipts;

  const readingRows = scopedReadings.map((r) => ({
    'رقم العداد': r.meterNumber,
    'اسم المشترك': r.subscriberName,
    'القراءة السابقة': r.previousReading,
    'القراءة الحالية': r.currentReading,
    'الاستهلاك (ك.و.س)': r.consumptionKwh,
    'سعر الوحدة (ر.ي)': r.kwhPriceYer,
    'مبلغ الاستهلاك (ر.ي)': r.currentBillYer,
    'المتأخرات السابقة (ر.ي)': r.previousDebtYer,
    'الإجمالي المستحق (ر.ي)': r.totalDueYer,
    'صورة محفوظة بالهاتف': r.photoUrl || r.hasLocalPhoto ? 'نعم' : 'لا',
    'المحصّل': r.collectorName,
    'وقت القراءة': new Date(r.recordedAt).toLocaleString('ar-YE'),
    'حالة المزامنة': r.syncStatus === 'synced' ? 'متزامن' : 'محلي غير مرفوع',
  }));

  const receiptRows = scopedReceipts.map((rc) => ({
    'رقم السند': rc.receiptNumber || rc.id,
    'رقم العداد': rc.meterNumber,
    'اسم المشترك': rc.subscriberName,
    'المبلغ المدفوع (ر.ي)': rc.amountPaidYer,
    'الرصيد المتبقي (ر.ي)': rc.remainingBalanceYer,
    'المحصّل': rc.collectorName,
    'التاريخ': new Date(rc.paidAt).toLocaleString('ar-YE'),
    'حالة المزامنة': rc.syncStatus === 'synced' ? 'متزامن' : 'محلي غير مرفوع',
  }));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(
      readingRows.length > 0
        ? readingRows
        : [{ ملاحظة: 'لا توجد قراءات مسجلة حتى الآن' }],
    ),
    'القراءات_المسجلة',
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(
      receiptRows.length > 0
        ? receiptRows
        : [{ ملاحظة: 'لا توجد سندات قبض مسجلة حتى الآن' }],
    ),
    'سندات_القبض',
  );

  const safeDate = new Date().toISOString().slice(0, 10);
  const safeName = (collectorName || state.station.stationName)
    .trim()
    .replace(/\s+/g, '_');
  XLSX.writeFile(wb, `قراءات_${safeName}_${safeDate}.xlsx`);
}

export function exportStationReportExcel(state: StationLocalState): void {
  const subscriberRows = state.subscribers.map((sub) => {
    const kwh = Math.max(0, sub.currentReading - sub.previousReading);
    return {
      'ترتيب البيت': sub.sequenceOrder,
      'رقم العداد': sub.meterNumber,
      'اسم المشترك': sub.subscriberName,
      'رقم الهاتف': sub.phone,
      'الحارة / الشارع': sub.zoneStreet,
      'القراءة السابقة': sub.previousReading,
      'القراءة الحالية': sub.currentReading,
      'الاستهلاك (ك.و.س)': kwh,
      'المتأخرات (ريال يمني)': sub.previousDebtYer,
      'حالة المزامنة': sub.syncStatus === 'synced' ? 'متزامن' : 'معلق',
    };
  });

  const receiptRows = state.receipts.map((r) => ({
    'رقم السند': r.receiptNumber || r.id,
    'رقم العداد': r.meterNumber,
    'اسم المشترك': r.subscriberName,
    'المبلغ المدفوع (ريال يمني)': r.amountPaidYer,
    'الرصيد المتبقي (ريال يمني)': r.remainingBalanceYer,
    'المحصّل': r.collectorName,
    'التاريخ': new Date(r.paidAt).toLocaleString('ar-YE'),
  }));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(subscriberRows),
    'كشف_المشتركين',
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(receiptRows),
    'سندات_القبض',
  );
  XLSX.writeFile(
    wb,
    `تقرير_${state.station.stationName.replace(/\s+/g, '_')}.xlsx`,
  );
}
