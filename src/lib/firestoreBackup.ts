import {
  Timestamp,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocFromCache,
  getDocFromServer,
  getDocs,
  getDocsFromCache,
  getDocsFromServer,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  ADMIN_GOOGLE_EMAIL,
  auth,
  computeStaffAccessHash,
  db,
  handleFirestoreError,
  isAuthorizedAdminUser,
  normalizeCodeForHash,
  OperationType,
} from './firebase';
import {
  mergeSubscriberRecords,
  reconcileSubscribersWithFullLedger,
} from './reconcileStation';
import {
  mapFirestoreLedgerDoc,
  mapFirestorePaymentDoc,
} from './accountant';
import { idbGet, idbSet } from './indexedDbCache';
import { sanitizeGeneratorList } from './generationLoss';
import {
  compareChronologicalAsc,
  getRecordReceiptSeq,
  parseReceiptNumberSeq,
} from './receiptSequence';
import {
  applyCollectorPermissionMode,
  resolveCollectorPermissionMode,
  type AccessCodeRecord,
  type CollectorLocationRecord,
  type CollectorPermissionMode,
  type CollectorPermissions,
  type CollectorProfile,
  type DieselExpenseEntry,
  type LedgerEntry,
  type ManagerAlert,
  type MeterReading,
  type PaymentReceipt,
  type StationConfig,
  type StationPaymentRecord,
  type StationTariffSettings,
  type Subscriber,
} from '../types/station';

export interface AdminStoreBackupPayload {
  stations: Record<string, StationConfig>;
  codes: Record<string, AccessCodeRecord>;
  deletedCodes?: Record<string, string>;
  stationData: Record<string, unknown>;
  exportedAt?: string;
}

export interface FirestoreVaultSnapshot {
  backup: AdminStoreBackupPayload;
  stationCount: number;
  codeCount: number;
  subscriberCount: number;
  updatedByEmail: string;
  updatedAtIso: string;
}

export interface StaffVaultPayload {
  access: AccessCodeRecord;
  station: StationConfig;
  collectors: AccessCodeRecord[];
  subscribers: Subscriber[];
  readings: MeterReading[];
  receipts: PaymentReceipt[];
  alerts: ManagerAlert[];
  expenses: DieselExpenseEntry[];
  collectorLocations: CollectorLocationRecord[];
  payments?: StationPaymentRecord[];
  ledger?: LedgerEntry[];
}

const MAX_CHUNK_CHARS = 380000;
const MAX_STAFF_VAULT_JSON_CHARS = 760000;
const DELETED_CODES_TOMBSTONE_KEY = 'deleted_access_codes_tombstones_v1';

let _adminMutationDepth = 0;
let _adminMutationCooldownUntil = 0;

export function isAdminMutationPaused(): boolean {
  return _adminMutationDepth > 0 || Date.now() < _adminMutationCooldownUntil;
}

export async function runWithAdminMutationLock<T>(
  fn: () => Promise<T>,
  cooldownMs = 2500,
): Promise<T> {
  _adminMutationDepth += 1;
  try {
    return await fn();
  } finally {
    _adminMutationDepth = Math.max(0, _adminMutationDepth - 1);
    _adminMutationCooldownUntil = Math.max(
      _adminMutationCooldownUntil,
      Date.now() + cooldownMs,
    );
  }
}

export async function loadDeletedCodeTombstones(): Promise<Record<string, string>> {
  try {
    const raw = await idbGet<Record<string, string>>(DELETED_CODES_TOMBSTONE_KEY);
    return raw && typeof raw === 'object' ? { ...raw } : {};
  } catch {
    return {};
  }
}

export async function recordDeletedCodeTombstone(
  codeInput: string,
  deletedAtIso = new Date().toISOString(),
): Promise<void> {
  const code = normalizeCodeForHash(codeInput);
  if (!code) return;
  try {
    const current = await loadDeletedCodeTombstones();
    const prev = current[code] ?? '';
    if (!prev || deletedAtIso > prev) {
      current[code] = deletedAtIso;
      await idbSet(DELETED_CODES_TOMBSTONE_KEY, current);
    }
  } catch {
    // Non-blocking
  }
}

export async function clearDeletedCodeTombstone(codeInput: string): Promise<void> {
  const code = normalizeCodeForHash(codeInput);
  if (!code) return;
  try {
    const current = await loadDeletedCodeTombstones();
    if (code in current) {
      delete current[code];
      await idbSet(DELETED_CODES_TOMBSTONE_KEY, current);
    }
  } catch {
    // Non-blocking
  }
}

export function mergeDeletedCodeTombstones(
  ...maps: Array<Record<string, string> | undefined | null>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const map of maps) {
    if (!map || typeof map !== 'object') continue;
    for (const [rawCode, ts] of Object.entries(map)) {
      const code = normalizeCodeForHash(rawCode);
      if (!code || typeof ts !== 'string' || !ts) continue;
      if (!out[code] || ts > out[code]) {
        out[code] = ts;
      }
    }
  }
  return out;
}

export function filterCodesByTombstones(
  codes: Record<string, AccessCodeRecord>,
  tombstones: Record<string, string>,
): Record<string, AccessCodeRecord> {
  const filtered: Record<string, AccessCodeRecord> = {};
  for (const [rawKey, rec] of Object.entries(codes ?? {})) {
    if (!rec || !rec.code) continue;
    const code = normalizeCodeForHash(rec.code || rawKey);
    const deletedAt = tombstones[code];
    if (deletedAt) {
      const codeTs = String(rec.updatedAt || rec.createdAt || '');
      if (!codeTs || deletedAt >= codeTs) {
        continue;
      }
    }
    filtered[code] = rec;
  }
  return filtered;
}

function normalizeYemeniPhoneForHash(raw: unknown): string {
  const digits = String(raw ?? '')
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/\D/g, '');
  if (digits.startsWith('00967')) return digits.slice(5);
  if (digits.startsWith('967') && digits.length >= 11) return digits.slice(3);
  if (digits.startsWith('0') && digits.length === 10) return digits.slice(1);
  return digits;
}

async function computeAccountantPhoneHashLocal(phone: string): Promise<string> {
  const clean = normalizeYemeniPhoneForHash(phone);
  if (clean.length < 7) return '';
  const data = new TextEncoder().encode(`acc_phone:${clean}`);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function isOfflineFirestoreError(err: unknown): boolean {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : '';
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err ?? '').toLowerCase();
  return (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    msg.includes('unavailable') ||
    msg.includes('offline') ||
    msg.includes('could not reach') ||
    msg.includes('server_timeout') ||
    msg.includes('cache_timeout')
  );
}

async function runWithHardTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function withServerTimeout<T>(
  serverPromise: Promise<T>,
  cacheFallback: () => Promise<T>,
  timeoutMs = 3500,
): Promise<T> {
  try {
    return await runWithHardTimeout(serverPromise, timeoutMs, 'server_timeout');
  } catch (err) {
    if (isOfflineFirestoreError(err)) {
      return runWithHardTimeout(cacheFallback(), 1200, 'cache_timeout');
    }
    try {
      return await runWithHardTimeout(cacheFallback(), 1200, 'cache_timeout');
    } catch {
      throw err;
    }
  }
}

function getAuthenticatedAdminEmail(): string {
  const user = auth.currentUser;
  if (isAuthorizedAdminUser(user) && user?.email) {
    return user.email;
  }
  return 'developer_admin@system.local';
}

function sanitizeVaultDocId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
}

function splitIntoChunks(str: string, size: number): string[] {
  if (!str) return ['{}'];
  const chunks: string[] = [];
  for (let i = 0; i < str.length; i += size) {
    chunks.push(str.slice(i, i + size));
  }
  return chunks;
}

function countSubscribersInStationData(
  stationData: Record<string, unknown>,
): number {
  let total = 0;
  for (const bucket of Object.values(stationData)) {
    if (
      bucket &&
      typeof bucket === 'object' &&
      'subscribers' in bucket &&
      bucket.subscribers &&
      typeof bucket.subscribers === 'object'
    ) {
      total += Object.keys(bucket.subscribers as Record<string, unknown>).length;
    }
  }
  return total;
}

interface RawStationBucket {
  subscribers?: Record<string, Subscriber>;
  readings?: Record<string, MeterReading>;
  receipts?: Record<string, PaymentReceipt>;
  alerts?: Record<string, ManagerAlert>;
  expenses?: Record<string, DieselExpenseEntry>;
  collectorLocations?: Record<string, CollectorLocationRecord>;
  payments?: Record<string, StationPaymentRecord>;
  ledger?: Record<string, LedgerEntry>;
}

function stripPhotosFromStationBucket(bucket: unknown): RawStationBucket {
  if (!bucket || typeof bucket !== 'object') return {};
  const b = bucket as Record<string, unknown>;
  const next: Record<string, unknown> = { ...b };

  if (b.readings && typeof b.readings === 'object' && !Array.isArray(b.readings)) {
    const cleanReadings: Record<string, unknown> = {};
    for (const [k, rawRd] of Object.entries(b.readings as Record<string, unknown>)) {
      if (rawRd && typeof rawRd === 'object') {
        const rd = rawRd as Record<string, unknown>;
        cleanReadings[k] = {
          ...rd,
          photoUrl: '',
          hasLocalPhoto: Boolean(rd.hasLocalPhoto || rd.photoUrl),
        };
      }
    }
    next.readings = cleanReadings;
  }

  if (b.alerts && typeof b.alerts === 'object' && !Array.isArray(b.alerts)) {
    const cleanAlerts: Record<string, unknown> = {};
    for (const [k, rawAl] of Object.entries(b.alerts as Record<string, unknown>)) {
      if (rawAl && typeof rawAl === 'object') {
        const al = rawAl as Record<string, unknown>;
        cleanAlerts[k] = {
          ...al,
          photoUrl: '',
        };
      }
    }
    next.alerts = cleanAlerts;
  }

  return next as RawStationBucket;
}

function buildCompactStaffBucketJson(bucket: RawStationBucket): string {
  const full = JSON.stringify(bucket);
  if (full.length <= MAX_STAFF_VAULT_JSON_CHARS) return full;

  const sortedReadings = Object.entries(bucket.readings ?? {}).sort(([, a], [, b]) =>
    String(b.recordedAt ?? '').localeCompare(String(a.recordedAt ?? '')),
  );
  const sortedReceipts = Object.entries(bucket.receipts ?? {}).sort(([, a], [, b]) =>
    String(b.paidAt ?? '').localeCompare(String(a.paidAt ?? '')),
  );
  const trimmed: RawStationBucket = {
    ...bucket,
    readings: Object.fromEntries(sortedReadings.slice(0, 300)),
    receipts: Object.fromEntries(sortedReceipts.slice(0, 300)),
  };
  let json = JSON.stringify(trimmed);
  if (json.length <= MAX_STAFF_VAULT_JSON_CHARS) return json;

  trimmed.readings = Object.fromEntries(sortedReadings.slice(0, 80));
  trimmed.receipts = Object.fromEntries(sortedReceipts.slice(0, 80));
  json = JSON.stringify(trimmed);
  return json.slice(0, MAX_STAFF_VAULT_JSON_CHARS);
}

// ============================================================
// Top-level Firestore `codes` Collection Operations
// Fields: code, role ('manager'|'collector'), stationId, active, createdBy, ...
// ============================================================

function mapDocToAccessCodeRecord(
  docId: string,
  raw: Record<string, unknown>,
): AccessCodeRecord | null {
  const code = normalizeCodeForHash(String(raw.code ?? docId));
  const role =
    raw.role === 'collector'
      ? 'collector'
      : raw.role === 'manager'
        ? 'manager'
        : raw.role === 'accountant'
          ? 'accountant'
          : null;
  const stationId = String(raw.stationId ?? '').trim();
  if (!code || !role || !stationId) return null;

  const rawPerms = (raw.permissions ?? {}) as Record<string, unknown>;
  const now = new Date().toISOString();

  return {
    code,
    role,
    stationId,
    active: raw.active !== false,
    createdBy: String(raw.createdBy ?? ADMIN_GOOGLE_EMAIL),
    name: String(
      raw.name ??
        (role === 'manager'
          ? 'مدير المحطة'
          : role === 'accountant'
            ? 'محاسب المحطة'
            : 'المحصّل'),
    ),
    phone: String(raw.phone ?? ''),
    stationName: String(raw.stationName ?? stationId),
    assignedZones: Array.isArray(raw.assignedZones)
      ? raw.assignedZones.map((z) => String(z)).filter(Boolean)
      : [],
    permissions:
      role === 'manager'
        ? {
            canRecordReadings: true,
            canCollectCash: true,
            canSendInvoices: true,
            canViewDebts: true,
          }
        : role === 'accountant'
          ? {
              canRecordReadings: false,
              canCollectCash: true,
              canSendInvoices: true,
              canViewDebts: true,
            }
          : {
              canRecordReadings: rawPerms.canRecordReadings !== false,
              canCollectCash: rawPerms.canCollectCash !== false,
              canSendInvoices: rawPerms.canSendInvoices !== false,
              canViewDebts: rawPerms.canViewDebts !== false,
            },
    ...(raw.permissionMode === 'full' ||
    raw.permissionMode === 'read_only' ||
    raw.permissionMode === 'record_no_send' ||
    raw.permissionMode === 'suspended'
      ? { permissionMode: raw.permissionMode }
      : {}),
    ...(typeof raw.accountantId === 'string' && raw.accountantId
      ? { accountantId: raw.accountantId }
      : {}),
    ...(typeof raw.managerCode === 'string' && raw.managerCode
      ? { managerCode: raw.managerCode }
      : {}),
    pinResetAt:
      typeof raw.pinResetAt === 'string' && raw.pinResetAt
        ? raw.pinResetAt
        : null,
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : now,
  };
}

export async function saveAccessCodeToFirestore(
  codeRec: AccessCodeRecord,
): Promise<void> {
  const adminEmail = getAuthenticatedAdminEmail();
  const code = normalizeCodeForHash(codeRec.code);
  if (!code) return;
  const payload = {
    code,
    role: codeRec.role,
    stationId: codeRec.stationId,
    active: Boolean(codeRec.active),
    createdBy: codeRec.createdBy || adminEmail,
    name: (codeRec.name || '').slice(0, 120),
    phone: (codeRec.phone || '').slice(0, 30),
    stationName: (codeRec.stationName || '').slice(0, 120),
    assignedZones: (codeRec.assignedZones ?? []).slice(0, 30),
    permissions:
      codeRec.role === 'manager'
        ? {
            canRecordReadings: true,
            canCollectCash: true,
            canSendInvoices: true,
            canViewDebts: true,
          }
        : {
            canRecordReadings: codeRec.permissions?.canRecordReadings !== false,
            canCollectCash: codeRec.permissions?.canCollectCash !== false,
            canSendInvoices: codeRec.permissions?.canSendInvoices !== false,
            canViewDebts: codeRec.permissions?.canViewDebts !== false,
          },
    ...(codeRec.permissionMode ? { permissionMode: codeRec.permissionMode } : {}),
    ...(codeRec.accountantId ? { accountantId: codeRec.accountantId } : {}),
    ...(codeRec.managerCode ? { managerCode: codeRec.managerCode } : {}),
    pinResetAt: codeRec.pinResetAt ?? null,
    createdAt: codeRec.createdAt || new Date().toISOString(),
    updatedAt: codeRec.updatedAt || new Date().toISOString(),
  };

  try {
    await setDoc(doc(db, 'codes', code), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `codes/${code}`);
  }
}

export async function saveCollectorCodeByManagerToFirestore(params: {
  codeRec: AccessCodeRecord;
  managerCode: string;
}): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  const code = normalizeCodeForHash(params.codeRec.code);
  const managerCode = normalizeCodeForHash(params.managerCode);
  const safeStationId = sanitizeVaultDocId(params.codeRec.stationId);
  if (!code || !managerCode || !safeStationId) return false;

  const mode = resolveCollectorPermissionMode(
    params.codeRec.active,
    params.codeRec.permissions,
    params.codeRec.permissionMode,
  );
  const preset = applyCollectorPermissionMode(mode);

  const codePayload: Record<string, unknown> = {
    code,
    role: 'collector',
    stationId: safeStationId,
    active: preset.active,
    createdBy: params.codeRec.createdBy || 'manager',
    name: (params.codeRec.name || 'المحصّل').slice(0, 120),
    phone: (params.codeRec.phone || '').slice(0, 30),
    stationName: (params.codeRec.stationName || safeStationId).slice(0, 120),
    assignedZones: (params.codeRec.assignedZones ?? []).slice(0, 30),
    permissions: preset.permissions,
    permissionMode: mode,
    managerCode,
    pinResetAt: null,
    createdAt: params.codeRec.createdAt || new Date().toISOString(),
    updatedAt: params.codeRec.updatedAt || new Date().toISOString(),
  };

  const collectorPayload: Record<string, unknown> = {
    code,
    name: (params.codeRec.name || 'المحصّل').slice(0, 120),
    email: '',
    phone: (params.codeRec.phone || '').slice(0, 25),
    assignedZones: (params.codeRec.assignedZones ?? []).slice(0, 50),
    permission: mode,
    permissions: preset.permissions,
    active: preset.active,
    managerCode,
    createdAt: params.codeRec.createdAt || new Date().toISOString(),
    updatedAt: serverTimestamp(),
  };

  try {
    await Promise.all([
      setDoc(doc(db, 'codes', code), codePayload),
      setDoc(
        doc(db, 'stations', safeStationId, 'collectors', code),
        collectorPayload,
        { merge: true },
      ),
    ]);
    return true;
  } catch {
    return false;
  }
}

export async function loadAccessCodeFromFirestore(
  codeInput: string,
  preferServer = true,
): Promise<AccessCodeRecord | null> {
  const code = normalizeCodeForHash(codeInput);
  if (code.length < 4) return null;
  try {
    const ref = doc(db, 'codes', code);
    const snap = preferServer
      ? await withServerTimeout(getDocFromServer(ref), () => getDocFromCache(ref), 3500)
      : await withServerTimeout(getDocFromCache(ref), () => getDocFromServer(ref), 2000);
    if (!snap.exists()) return null;
    return mapDocToAccessCodeRecord(
      snap.id,
      snap.data() as Record<string, unknown>,
    );
  } catch {
    return null;
  }
}

export async function listAccessCodesFromFirestore(
  preferServer = true,
): Promise<AccessCodeRecord[]> {
  getAuthenticatedAdminEmail();
  const colRef = collection(db, 'codes');
  let snap;
  try {
    snap = preferServer
      ? await withServerTimeout(getDocsFromServer(colRef), () => getDocsFromCache(colRef), 4500)
      : await withServerTimeout(getDocsFromCache(colRef), () => getDocsFromServer(colRef), 2500);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'codes');
  }
  const list: AccessCodeRecord[] = [];
  snap.forEach((d) => {
    const mapped = mapDocToAccessCodeRecord(
      d.id,
      d.data() as Record<string, unknown>,
    );
    if (mapped) list.push(mapped);
  });
  return list;
}

export async function deleteAccessCodeFromFirestore(
  codeInput: string,
  codeMeta?: Partial<AccessCodeRecord> | null,
): Promise<void> {
  getAuthenticatedAdminEmail();
  const code = normalizeCodeForHash(codeInput);
  if (!code) return;

  await recordDeletedCodeTombstone(code);

  let resolvedMeta: Partial<AccessCodeRecord> | null = codeMeta ?? null;
  const codeRef = doc(db, 'codes', code);
  const existingCodeSnap = await withServerTimeout(
    getDocFromServer(codeRef),
    () => getDocFromCache(codeRef),
    3500,
  ).catch(() => null);

  if (existingCodeSnap?.exists()) {
    const mapped = mapDocToAccessCodeRecord(
      existingCodeSnap.id,
      existingCodeSnap.data() as Record<string, unknown>,
    );
    if (mapped) {
      resolvedMeta = { ...mapped, ...(resolvedMeta ?? {}) };
    }
  }

  const deletions: Promise<unknown>[] = [];

  if (!existingCodeSnap || existingCodeSnap.exists()) {
    deletions.push(deleteDoc(codeRef).catch(() => {}));
  }

  deletions.push(
    computeStaffAccessHash(code)
      .then((accessHash) => deleteDoc(doc(db, 'staffVault', accessHash)).catch(() => {}))
      .catch(() => {}),
  );

  const stationId = resolvedMeta?.stationId ? sanitizeVaultDocId(resolvedMeta.stationId) : '';
  const inferredRole =
    resolvedMeta?.role ||
    (code.startsWith('ACC-')
      ? 'accountant'
      : code.startsWith('COL-')
        ? 'collector'
        : undefined);

  if (stationId && inferredRole === 'collector') {
    deletions.push(
      deleteDoc(doc(db, 'stations', stationId, 'collectors', code)).catch(() => {}),
    );
  }

  if (stationId && inferredRole === 'accountant') {
    const accId = sanitizeVaultDocId(
      resolvedMeta?.accountantId || `acc_code_${code}`,
    );
    deletions.push(
      deleteDoc(doc(db, 'stations', stationId, 'accountants', accId)).catch(() => {}),
    );
    if (resolvedMeta?.phone) {
      deletions.push(
        computeAccountantPhoneHashLocal(resolvedMeta.phone)
          .then((phoneHash) => {
            if (phoneHash) {
              return deleteDoc(doc(db, 'accountantLogins', phoneHash)).catch(() => {});
            }
            return undefined;
          })
          .catch(() => {}),
      );
    }
  }

  await Promise.all(deletions);
}

export async function syncStaffCachesToFirestore(
  backup: AdminStoreBackupPayload,
  adminEmailOverride?: string,
): Promise<void> {
  const adminEmail = adminEmailOverride || getAuthenticatedAdminEmail();
  const stations = backup.stations ?? {};
  const localTombstones = await loadDeletedCodeTombstones();
  const tombstones = mergeDeletedCodeTombstones(localTombstones, backup.deletedCodes);
  const cleanCodesMap = filterCodesByTombstones(backup.codes ?? {}, tombstones);
  const codes = Object.values(cleanCodesMap);
  const stationData = backup.stationData ?? {};
  const clearedCutoffByStation = new Map<string, string>();
  const resolvedClearedStationByStation = new Map<string, StationConfig>();

  // Sync `stations/{stationId}` and `stations/{stationId}/subscribers/{subId}`
  for (const [stationId, station] of Object.entries(stations)) {
    const safeStationId = sanitizeVaultDocId(stationId);
    const mgrCode =
      codes.find((c) => c.stationId === stationId && c.role === 'manager')?.code || '';
    const validLicenseCode = normalizeCodeForHash(
      station.licenseCode || mgrCode || 'STN-0000',
    );
    const stRef = doc(db, 'stations', safeStationId);
    try {
      const tariffRef = doc(db, 'stations', safeStationId, 'settings', 'tariff');
      const [stSnap, tariffSnap] = await Promise.all([
        withServerTimeout(getDocFromServer(stRef), () => getDocFromCache(stRef), 3500).catch(() => null),
        withServerTimeout(getDocFromServer(tariffRef), () => getDocFromCache(tariffRef), 3000).catch(() => null),
      ]);
      const tariffData =
        tariffSnap && tariffSnap.exists()
          ? (tariffSnap.data() as Record<string, unknown>)
          : null;
      const effectiveKwhPrice =
        tariffData && typeof tariffData.pricePerKwh === 'number'
          ? Math.max(0, Number(tariffData.pricePerKwh))
          : Math.max(0, Number(station.kwhPriceYer ?? 0));
      const effectiveMinFee =
        tariffData && typeof tariffData.minCharge === 'number'
          ? Math.max(0, Number(tariffData.minCharge))
          : Math.max(0, Number(station.minimumFeeYer ?? 0));
      const effectiveGenKwh =
        tariffData && typeof tariffData.mainGeneratorKwh === 'number'
          ? Math.max(0, Number(tariffData.mainGeneratorKwh))
          : Math.max(0, Number(station.mainGeneratorKwh ?? 0));

      let fsClearedAt = '';
      let fsUploadedAt = '';
      let fsClearedFlag: boolean | null = null;
      if (stSnap && stSnap.exists()) {
        const fsData = stSnap.data() as Record<string, unknown>;
        fsClearedAt = typeof fsData.foundationalClearedAt === 'string' ? fsData.foundationalClearedAt : '';
        fsUploadedAt = typeof fsData.foundationalExcelUploadedAt === 'string' ? fsData.foundationalExcelUploadedAt : '';
        fsClearedFlag = typeof fsData.foundationalExcelUploaded === 'boolean' ? fsData.foundationalExcelUploaded : null;
        const existingLic = typeof fsData.licenseCode === 'string' ? fsData.licenseCode.trim() : '';
        const existingOwner = typeof fsData.ownerUid === 'string' ? fsData.ownerUid.trim() : '';
        const updatePatch: Record<string, unknown> = {
          stationName: (station.stationName || 'المحطة').trim().slice(0, 120) || 'المحطة',
          kwhPriceYer: effectiveKwhPrice,
          minimumFeeYer: effectiveMinFee,
          mainGeneratorKwh: effectiveGenKwh,
          licenseStatus: station.licenseStatus === 'suspended' ? 'suspended' : 'active',
          maxCollectors: Math.max(1, Math.min(500, Number(station.maxCollectors ?? 25) || 25)),
          maxSubscribers: Math.max(1, Math.min(100000, Number(station.maxSubscribers ?? 10000) || 10000)),
          ...(existingLic.length < 4
            ? { licenseCode: validLicenseCode.length >= 4 ? validLicenseCode : 'STN-0000' }
            : {}),
          ...(!existingOwner ? { ownerUid: 'developer_admin' } : {}),
          ...(mgrCode ? { managerCode: normalizeCodeForHash(mgrCode) } : {}),
          ...(typeof station.aiPhotoVerificationEnabled === 'boolean'
            ? { aiPhotoVerificationEnabled: station.aiPhotoVerificationEnabled }
            : {}),
          updatedAt: serverTimestamp(),
        };
        await updateDoc(stRef, updatePatch);
      } else {
        await setDoc(stRef, {
          stationName: (station.stationName || 'المحطة').trim().slice(0, 120) || 'المحطة',
          kwhPriceYer: effectiveKwhPrice,
          minimumFeeYer: effectiveMinFee,
          mainGeneratorKwh: effectiveGenKwh,
          licenseCode: validLicenseCode.length >= 4 ? validLicenseCode : 'STN-0000',
          licenseStatus: station.licenseStatus === 'suspended' ? 'suspended' : 'active',
          maxCollectors: Math.max(1, Math.min(500, Number(station.maxCollectors ?? 25) || 25)),
          maxSubscribers: Math.max(1, Math.min(100000, Number(station.maxSubscribers ?? 10000) || 10000)),
          ownerUid: 'developer_admin',
          aiPhotoVerificationEnabled:
            typeof station.aiPhotoVerificationEnabled === 'boolean'
              ? station.aiPhotoVerificationEnabled
              : true,
          ...(mgrCode ? { managerCode: normalizeCodeForHash(mgrCode) } : {}),
          ...(typeof station.officialModeStarted === 'boolean'
            ? { officialModeStarted: station.officialModeStarted }
            : {}),
          ...(typeof station.officialModeStartedAt === 'string'
            ? { officialModeStartedAt: station.officialModeStartedAt }
            : {}),
          ...(typeof station.foundationalExcelUploaded === 'boolean'
            ? { foundationalExcelUploaded: station.foundationalExcelUploaded }
            : {}),
          ...(typeof station.foundationalExcelUploadedAt === 'string'
            ? { foundationalExcelUploadedAt: station.foundationalExcelUploadedAt }
            : {}),
          ...(typeof station.foundationalClearedAt === 'string'
            ? { foundationalClearedAt: station.foundationalClearedAt }
            : {}),
          ...(typeof station.testModeCleared === 'boolean'
            ? { testModeCleared: station.testModeCleared }
            : {}),
          updatedAt: serverTimestamp(),
        });
      }
    } catch {
      // Non-blocking
    }

    // Sync subscribers from backup to `stations/{stationId}/subscribers` if missing or partial
    // (Skip if station foundational sheet was cleared more recently than uploaded, either locally or in Firestore)
    try {
      const liveStSnap = await withServerTimeout(
        getDocFromServer(stRef),
        () => getDocFromCache(stRef),
        3500,
      ).catch(() => null);
      const liveData =
        liveStSnap && liveStSnap.exists()
          ? (liveStSnap.data() as Record<string, unknown>)
          : null;
      const liveClearedAt =
        typeof liveData?.foundationalClearedAt === 'string'
          ? liveData.foundationalClearedAt
          : '';
      const liveUploadedAt =
        typeof liveData?.foundationalExcelUploadedAt === 'string'
          ? liveData.foundationalExcelUploadedAt
          : '';
      const latestUploadedAt = [
        String(station.foundationalExcelUploadedAt ?? ''),
        liveUploadedAt,
      ]
        .filter(Boolean)
        .sort()
        .pop() ?? '';
      const latestClearedAt = [
        String(station.foundationalClearedAt ?? ''),
        liveClearedAt,
      ]
        .filter(Boolean)
        .sort()
        .pop() ?? '';
      const clearedMoreRecently =
        Boolean(latestClearedAt) &&
        (!latestUploadedAt || latestClearedAt >= latestUploadedAt) &&
        (liveData?.foundationalExcelUploaded === false ||
          station.foundationalExcelUploaded === false);
      if (clearedMoreRecently && latestClearedAt) {
        clearedCutoffByStation.set(stationId, latestClearedAt);
        const { foundationalExcelUploadedAt: _droppedUploadAt, ...stationRest } = station;
        const clearedStation: StationConfig = {
          ...stationRest,
          foundationalExcelUploaded: false,
          foundationalClearedAt: latestClearedAt,
        };
        resolvedClearedStationByStation.set(stationId, clearedStation);
      }
      const managerUploadedNewerInFirestore =
        Boolean(liveUploadedAt) &&
        (!station.foundationalExcelUploadedAt ||
          liveUploadedAt > station.foundationalExcelUploadedAt);

      const rawBucket = stationData[stationId] as RawStationBucket | undefined;
      const bucketSubs = Object.values(rawBucket?.subscribers ?? {});
      if (bucketSubs.length > 0 && !clearedMoreRecently && !managerUploadedNewerInFirestore) {
        const subsCol = collection(db, 'stations', safeStationId, 'subscribers');
        const existingSubsSnap = await withServerTimeout(
          getDocsFromServer(subsCol),
          () => getDocsFromCache(subsCol),
          4500,
        ).catch(() => null);
        const existingMap = new Map<string, Record<string, unknown>>();
        existingSubsSnap?.forEach((d) => {
          existingMap.set(d.id, d.data() as Record<string, unknown>);
        });

        const CHUNK = 30;
        for (let i = 0; i < bucketSubs.length; i += CHUNK) {
          const slice = bucketSubs.slice(i, i + CHUNK);
          await Promise.all(
            slice.map(async (sub) => {
              const cleanName = String(sub.subscriberName ?? '').trim().slice(0, 120);
              if (cleanName.length < 2) return;
              const safeSubId = sanitizeVaultDocId(sub.id);
              const curFs = existingMap.get(safeSubId);
              const curHasName = Boolean(curFs && String(curFs.subscriberName ?? '').trim().length >= 2);
              const targetDebt = Math.max(0, Math.round(Number(sub.previousDebtYer) || 0));
              const targetCredit = Math.max(0, Math.round(Number(sub.creditBalanceYer) || 0));
              if (curHasName) {
                const fsDebt = Math.max(0, Math.round(Number(curFs?.previousDebtYer) || 0));
                const fsCredit = Math.max(0, Math.round(Number(curFs?.creditBalanceYer) || 0));
                if (Math.abs(targetDebt - fsDebt) > 0.5 || Math.abs(targetCredit - fsCredit) > 0.5) {
                  await updateDoc(doc(db, 'stations', safeStationId, 'subscribers', safeSubId), {
                    previousDebtYer: targetDebt,
                    creditBalanceYer: targetCredit,
                    updatedAt: serverTimestamp(),
                  }).catch(() => {});
                }
                return;
              }

              const subNum = String(sub.subscriberNumber || sub.id.replace(/^sub_/, '')).trim().slice(0, 40);
              const prevRd = Math.max(0, Number(sub.previousReading) || 0);
              const curRd = Math.max(prevRd, Number(sub.currentReading) || prevRd);

              await setDoc(doc(db, 'stations', safeStationId, 'subscribers', safeSubId), {
                ...(subNum ? { subscriberNumber: subNum } : {}),
                meterNumber: String(sub.meterNumber ?? '').trim().slice(0, 40),
                needsMeterNumberCompletion: Boolean(sub.needsMeterNumberCompletion ?? !sub.meterNumber?.trim()),
                needsMeterReview: Boolean(sub.needsMeterReview),
                ...(typeof sub.previousReadingDate === 'string' && sub.previousReadingDate
                  ? { previousReadingDate: sub.previousReadingDate.slice(0, 40) }
                  : {}),
                subscriberName: cleanName,
                phone: String(sub.phone ?? '').trim().slice(0, 25),
                previousReading: prevRd,
                currentReading: curRd,
                previousDebtYer: targetDebt,
                creditBalanceYer: targetCredit,
                zoneStreet: String(sub.zoneStreet ?? '').trim().slice(0, 120) || 'شارع عام',
                sequenceOrder: Math.max(1, Math.min(100000, Math.round(Number(sub.sequenceOrder) || 1))),
                ...(typeof sub.assignedCollectorId === 'string' && sub.assignedCollectorId.trim()
                  ? { assignedCollectorId: sub.assignedCollectorId.trim().slice(0, 128) }
                  : {}),
                ...(typeof sub.collectorCode === 'string' && normalizeCodeForHash(sub.collectorCode).length >= 4
                  ? { collectorCode: normalizeCodeForHash(sub.collectorCode) }
                  : {}),
                ...(sub.subscriberType === 'monthly' || sub.subscriberType === 'semi_monthly'
                  ? { subscriberType: sub.subscriberType }
                  : {}),
                ...(sub.billingCycle === '1-30' || sub.billingCycle === '1-15' || sub.billingCycle === '16-30'
                  ? { billingCycle: sub.billingCycle }
                  : {}),
                ...(mgrCode ? { managerCode: normalizeCodeForHash(mgrCode) } : {}),
                updatedAt: serverTimestamp(),
              }).catch(() => {});
            }),
          );
        }
      }
    } catch {
      // Non-blocking
    }
  }

  // Sync per-code `codes/{code}` and `staffVault/{accessHash}` docs
  for (const codeRec of codes) {
    try {
      await saveAccessCodeToFirestore(codeRec);
    } catch {
      // Non-blocking
    }

    const baseStation = stations[codeRec.stationId];
    if (!baseStation) continue;
    const clearCutoff = clearedCutoffByStation.get(codeRec.stationId) ?? '';
    const station = resolvedClearedStationByStation.get(codeRec.stationId) ?? baseStation;
    try {
      const accessHash = await computeStaffAccessHash(codeRec.code);
      const rawBucket = stripPhotosFromStationBucket(stationData[codeRec.stationId] ?? {});
      const isAfterVaultClear = (ts?: string) =>
        !clearCutoff || (Boolean(String(ts ?? '').trim()) && String(ts ?? '') > clearCutoff);
      const bucket: RawStationBucket = clearCutoff
        ? {
            ...rawBucket,
            subscribers: Object.fromEntries(
              Object.entries(rawBucket.subscribers ?? {}).filter(([, s]) =>
                isAfterVaultClear(s?.updatedAt),
              ),
            ),
            readings: Object.fromEntries(
              Object.entries(rawBucket.readings ?? {}).filter(([, r]) =>
                isAfterVaultClear(r?.recordedAt),
              ),
            ),
            receipts: Object.fromEntries(
              Object.entries(rawBucket.receipts ?? {}).filter(([, rc]) =>
                isAfterVaultClear(rc?.paidAt),
              ),
            ),
            alerts: Object.fromEntries(
              Object.entries(rawBucket.alerts ?? {}).filter(([, al]) =>
                isAfterVaultClear(al?.createdAt),
              ),
            ),
            payments: Object.fromEntries(
              Object.entries(rawBucket.payments ?? {}).filter(([, p]) =>
                isAfterVaultClear(p?.paidAt),
              ),
            ),
            ledger: Object.fromEntries(
              Object.entries(rawBucket.ledger ?? {}).filter(([, l]) =>
                isAfterVaultClear(l?.date || l?.createdAt),
              ),
            ),
          }
        : rawBucket;
      const stationCollectors =
        codeRec.role === 'manager' || codeRec.role === 'accountant'
          ? codes.filter(
              (c) => c.stationId === codeRec.stationId && c.role === 'collector',
            )
          : [codeRec];

      await setDoc(doc(db, 'staffVault', accessHash), {
        kind: 'staff_vault',
        stationId: codeRec.stationId,
        accessJson: JSON.stringify(codeRec),
        stationJson: JSON.stringify(station),
        collectorsJson: JSON.stringify(stationCollectors),
        stationDataJson: buildCompactStaffBucketJson(bucket),
        updatedByEmail: adminEmail,
        updatedAt: serverTimestamp(),
      });
    } catch {
      // Non-blocking
    }
  }
}

export async function saveAdminStoreToFirestore(
  backup: AdminStoreBackupPayload,
  options?: { allowEmptyOverwrite?: boolean },
): Promise<{
  stationCount: number;
  codeCount: number;
  subscriberCount: number;
  updatedAtIso: string;
  skippedEmptyOverwrite?: boolean;
}> {
  const adminEmail = getAuthenticatedAdminEmail();
  const stationIds = Object.keys(backup.stations ?? {});
  const stationCount = stationIds.length;
  const codeCount = Object.keys(backup.codes ?? {}).length;
  const subscriberCount = countSubscribersInStationData(backup.stationData ?? {});

  // Guard: NEVER wipe a non-empty cloud vault with an empty local/restarted store
  if (stationCount === 0 && codeCount === 0 && !options?.allowEmptyOverwrite) {
    try {
      const metaRef = doc(db, 'adminVault', 'meta');
      const existingSnap = await withServerTimeout(
        getDocFromServer(metaRef),
        () => getDocFromCache(metaRef),
        3500,
      ).catch(() => null);
      if (existingSnap?.exists()) {
        const meta = existingSnap.data() as {
          stationCount?: number;
          codeCount?: number;
          subscriberCount?: number;
          clientUpdatedAt?: string;
          updatedAt?: Timestamp;
        };
        if ((meta.stationCount ?? 0) > 0 || (meta.codeCount ?? 0) > 0) {
          return {
            stationCount: meta.stationCount ?? 0,
            codeCount: meta.codeCount ?? 0,
            subscriberCount: meta.subscriberCount ?? 0,
            updatedAtIso:
              meta.updatedAt?.toDate?.()?.toISOString?.() ||
              meta.clientUpdatedAt ||
              new Date().toISOString(),
            skippedEmptyOverwrite: true,
          };
        }
      }
    } catch {
      // fall through
    }
    return {
      stationCount: 0,
      codeCount: 0,
      subscriberCount: 0,
      updatedAtIso: new Date().toISOString(),
      skippedEmptyOverwrite: true,
    };
  }

  const partDocs: string[] = [];

  for (const stationId of stationIds) {
    const bucket = stripPhotosFromStationBucket(backup.stationData?.[stationId] ?? {});
    const serialized = JSON.stringify(bucket);
    const parts = splitIntoChunks(serialized, MAX_CHUNK_CHARS);

    for (let i = 0; i < parts.length; i++) {
      const partDocId = sanitizeVaultDocId(`station_${stationId}_p${i}`);
      partDocs.push(partDocId);
      const path = `adminVault/${partDocId}`;
      try {
        await setDoc(doc(db, 'adminVault', partDocId), {
          kind: 'station_part',
          stationId,
          partIndex: i,
          totalParts: parts.length,
          payloadChunk: parts[i],
          updatedByEmail: adminEmail,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, path);
      }
    }
  }

  const nowIso = new Date().toISOString();

  const metaDoc = {
    kind: 'meta',
    version: 2,
    stationIds,
    partDocs,
    stationsJson: JSON.stringify(backup.stations ?? {}),
    codesJson: JSON.stringify(backup.codes ?? {}),
    stationCount,
    codeCount,
    subscriberCount,
    updatedByEmail: adminEmail,
    clientUpdatedAt: nowIso,
    updatedAt: serverTimestamp(),
  };

  try {
    await setDoc(doc(db, 'adminVault', 'meta'), metaDoc);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'adminVault/meta');
  }

  // Sync top-level `codes` collection and `staffVault`
  await syncStaffCachesToFirestore(backup, adminEmail);

  return {
    stationCount,
    codeCount,
    subscriberCount,
    updatedAtIso: nowIso,
  };
}

export async function loadAdminStoreFromFirestore(
  preferServer = true,
): Promise<FirestoreVaultSnapshot | null> {
  const adminEmail = getAuthenticatedAdminEmail();
  const metaRef = doc(db, 'adminVault', 'meta');

  let metaSnap;
  try {
    metaSnap = preferServer
      ? await withServerTimeout(getDocFromServer(metaRef), () => getDocFromCache(metaRef), 4500)
      : await withServerTimeout(getDocFromCache(metaRef), () => getDocFromServer(metaRef), 2500);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, 'adminVault/meta');
  }

  const [cloudCodes, tombstones] = await Promise.all([
    listAccessCodesFromFirestore(preferServer),
    loadDeletedCodeTombstones(),
  ]);

  if (!metaSnap.exists()) {
    const codesMap: Record<string, AccessCodeRecord> = {};
    for (const c of cloudCodes) {
      const deletedAt = tombstones[c.code];
      const cTs = String(c.updatedAt || c.createdAt || '');
      if (deletedAt && (!cTs || deletedAt >= cTs)) {
        void deleteAccessCodeFromFirestore(c.code, c).catch(() => {});
        continue;
      }
      codesMap[c.code] = c;
    }
    if (Object.keys(codesMap).length === 0) return null;
    return {
      backup: {
        stations: {},
        codes: codesMap,
        stationData: {},
        exportedAt: new Date().toISOString(),
      },
      stationCount: 0,
      codeCount: Object.keys(codesMap).length,
      subscriberCount: 0,
      updatedByEmail: adminEmail,
      updatedAtIso: new Date().toISOString(),
    };
  }

  const meta = metaSnap.data() as {
    stationIds?: string[];
    partDocs?: string[];
    stationsJson?: string;
    codesJson?: string;
    stationCount?: number;
    codeCount?: number;
    subscriberCount?: number;
    updatedByEmail?: string;
    clientUpdatedAt?: string;
    updatedAt?: Timestamp;
  };

  const stations = JSON.parse(meta.stationsJson || '{}') as Record<
    string,
    StationConfig
  >;
  const rawMetaCodes = JSON.parse(meta.codesJson || '{}') as Record<
    string,
    AccessCodeRecord
  >;
  const codes = filterCodesByTombstones(rawMetaCodes, tombstones);
  const metaUpdatedIso =
    meta.clientUpdatedAt || meta.updatedAt?.toDate?.()?.toISOString?.() || '';

  // Merge newer fields / manager-created codes from `codes` collection WITHOUT resurrecting deleted codes
  for (const cc of cloudCodes) {
    const ccTs = String(cc.updatedAt || cc.createdAt || '');
    const deletedAt = tombstones[cc.code];
    if (deletedAt && (!ccTs || deletedAt >= ccTs)) {
      void deleteAccessCodeFromFirestore(cc.code, cc).catch(() => {});
      continue;
    }
    const existing = codes[cc.code];
    if (existing) {
      if (ccTs >= String(existing.updatedAt || existing.createdAt || '')) {
        codes[cc.code] = cc;
      }
    } else if (!metaUpdatedIso || (ccTs && ccTs > metaUpdatedIso)) {
      codes[cc.code] = cc;
    } else {
      // Orphaned code in `codes/*` that was already removed from `adminVault/meta`
      void deleteAccessCodeFromFirestore(cc.code, cc).catch(() => {});
    }
  }

  const partsByStation = new Map<
    string,
    Array<{ partIndex: number; payloadChunk: string }>
  >();

  for (const partDocId of meta.partDocs ?? []) {
    const path = `adminVault/${partDocId}`;
    const partRef = doc(db, 'adminVault', partDocId);
    let snap;
    try {
      snap = preferServer
        ? await withServerTimeout(getDocFromServer(partRef), () => getDocFromCache(partRef), 4500)
        : await withServerTimeout(getDocFromCache(partRef), () => getDocFromServer(partRef), 2500);
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, path);
    }
    if (!snap.exists()) continue;
    const data = snap.data() as {
      stationId?: string;
      partIndex?: number;
      payloadChunk?: string;
    };
    if (!data.stationId || typeof data.payloadChunk !== 'string') continue;
    const list = partsByStation.get(data.stationId) ?? [];
    list.push({
      partIndex: Number(data.partIndex) || 0,
      payloadChunk: data.payloadChunk,
    });
    partsByStation.set(data.stationId, list);
  }

  const stationData: Record<string, unknown> = {};
  for (const [stationId, list] of partsByStation.entries()) {
    list.sort((a, b) => a.partIndex - b.partIndex);
    const joined = list.map((p) => p.payloadChunk).join('');
    try {
      stationData[stationId] = JSON.parse(joined);
    } catch {
      stationData[stationId] = {};
    }
  }

  const updatedAtIso =
    meta.updatedAt?.toDate?.()?.toISOString?.() ||
    meta.clientUpdatedAt ||
    new Date().toISOString();

  return {
    backup: {
      stations,
      codes,
      stationData,
      exportedAt: updatedAtIso,
    },
    stationCount: Object.keys(stations).length,
    codeCount: Object.keys(codes).length,
    subscriberCount:
      meta.subscriberCount ?? countSubscribersInStationData(stationData),
    updatedByEmail: meta.updatedByEmail || adminEmail,
    updatedAtIso,
  };
}

export async function loadStaffVaultFromFirestore(
  code: string,
  preloadedCodeDoc?: AccessCodeRecord | null,
): Promise<StaffVaultPayload | null> {
  try {
    const normalized = normalizeCodeForHash(code);
    const accessHash = await computeStaffAccessHash(normalized);
    const staffRef = doc(db, 'staffVault', accessHash);
    const [vaultSnap, codeDoc] = await Promise.all([
      withServerTimeout(getDocFromServer(staffRef), () => getDocFromCache(staffRef), 3500).catch(
        () => null,
      ),
      preloadedCodeDoc !== undefined
        ? Promise.resolve(preloadedCodeDoc)
        : loadAccessCodeFromFirestore(normalized, true),
    ]);

    if (!vaultSnap || !vaultSnap.exists()) {
      // Fallback: if code exists in `codes` collection without staffVault yet (e.g. Manager-issued collector or accountant)
      if (!codeDoc) return null;
      const [stationDoc, fsSubs, fsCollectors] = await Promise.all([
        loadStationDocFromFirestore(codeDoc.stationId).catch(() => null),
        loadStationSubscribersFromFirestore(codeDoc.stationId).catch(() => []),
        codeDoc.role === 'manager' || codeDoc.role === 'accountant'
          ? loadStationCollectorsFromFirestore(codeDoc.stationId).catch(() => [])
          : Promise.resolve([]),
      ]);
      const collectorsOut: AccessCodeRecord[] =
        codeDoc.role === 'collector'
          ? [codeDoc]
          : fsCollectors.map((c) => ({
              code: c.code || c.id,
              role: 'collector' as const,
              name: c.name,
              phone: c.phone || '',
              stationId: codeDoc.stationId,
              stationName: stationDoc?.stationName || codeDoc.stationName || 'المحطة',
              assignedZones: c.assignedZones ?? [],
              permissions: c.permissions,
              ...(c.permissionMode ? { permissionMode: c.permissionMode } : {}),
              active: c.active,
              createdBy: 'manager',
              createdAt: c.createdAt,
              updatedAt: c.updatedAt || c.createdAt,
            }));
      const fallbackClearCutoff =
        stationDoc &&
        stationDoc.foundationalExcelUploaded === false &&
        stationDoc.foundationalClearedAt &&
        (!stationDoc.foundationalExcelUploadedAt ||
          String(stationDoc.foundationalClearedAt) >= String(stationDoc.foundationalExcelUploadedAt))
          ? String(stationDoc.foundationalClearedAt)
          : '';
      const filteredFallbackSubs = fallbackClearCutoff
        ? fsSubs.filter(
            (s) => Boolean(String(s.updatedAt ?? '').trim()) && String(s.updatedAt ?? '') > fallbackClearCutoff,
          )
        : fsSubs;
      return {
        access: codeDoc,
        station: stationDoc ?? {
          stationId: codeDoc.stationId,
          stationName: codeDoc.stationName || 'المحطة',
          kwhPriceYer: 0,
          minimumFeeYer: 0,
          mainGeneratorKwh: 0,
          licenseCode: codeDoc.code,
          licenseStatus: 'active',
          maxCollectors: 25,
          maxSubscribers: 10000,
          ownerUid: 'developer_admin',
          aiPhotoVerificationEnabled: true,
          updatedAt: codeDoc.updatedAt,
        },
        collectors: collectorsOut,
        subscribers: filteredFallbackSubs,
        readings: [],
        receipts: [],
        alerts: [],
        expenses: [],
        collectorLocations: [],
        payments: [],
        ledger: [],
      };
    }

    const data = vaultSnap.data() as {
      accessJson?: string;
      stationJson?: string;
      collectorsJson?: string;
      stationDataJson?: string;
    };

    if (!data.accessJson || !data.stationJson) return null;

    const vaultAccess = JSON.parse(data.accessJson) as AccessCodeRecord;
    const access: AccessCodeRecord = codeDoc
      ? {
          ...vaultAccess,
          active: codeDoc.active,
          pinResetAt: codeDoc.pinResetAt ?? vaultAccess.pinResetAt ?? null,
          updatedAt: codeDoc.updatedAt || vaultAccess.updatedAt,
        }
      : vaultAccess;

    const parsedStation = JSON.parse(data.stationJson) as StationConfig;
    const station: StationConfig = {
      ...parsedStation,
      aiPhotoVerificationEnabled:
        typeof parsedStation.aiPhotoVerificationEnabled === 'boolean'
          ? parsedStation.aiPhotoVerificationEnabled
          : true,
    };
    const collectors = JSON.parse(
      data.collectorsJson || '[]',
    ) as AccessCodeRecord[];
    const bucket = JSON.parse(
      data.stationDataJson || '{}',
    ) as RawStationBucket;

    const vaultClearCutoff =
      station.foundationalExcelUploaded === false &&
      station.foundationalClearedAt &&
      (!station.foundationalExcelUploadedAt ||
        String(station.foundationalClearedAt) >= String(station.foundationalExcelUploadedAt))
        ? String(station.foundationalClearedAt)
        : '';
    const isAfterVaultClear = (ts?: string) =>
      !vaultClearCutoff ||
      (Boolean(String(ts ?? '').trim()) && String(ts ?? '') > vaultClearCutoff);

    const rawSubscribers = Object.values(bucket.subscribers ?? {}).filter((s) =>
      isAfterVaultClear(s?.updatedAt),
    );
    const readings = Object.values(bucket.readings ?? {})
      .filter((r) => isAfterVaultClear(r?.recordedAt))
      .sort((a, b) =>
        compareChronologicalAsc(a.recordedAt, b.recordedAt, undefined, undefined, a.id, b.id),
      );
    const receipts = Object.values(bucket.receipts ?? {})
      .filter((rc) => isAfterVaultClear(rc?.paidAt))
      .sort((a, b) =>
        compareChronologicalAsc(a.paidAt, b.paidAt, getRecordReceiptSeq(a), getRecordReceiptSeq(b), a.id, b.id),
      );
    const alerts = Object.values(bucket.alerts ?? {})
      .filter((al) => isAfterVaultClear(al?.createdAt))
      .sort((a, b) =>
        compareChronologicalAsc(a.createdAt, b.createdAt, undefined, undefined, a.id, b.id),
      );
    const expenses = Object.values(bucket.expenses ?? {}).sort((a, b) =>
      compareChronologicalAsc(a.date || a.createdAt, b.date || b.createdAt, undefined, undefined, a.id, b.id),
    );
    const collectorLocations = Object.values(
      bucket.collectorLocations ?? {},
    ).sort((a, b) =>
      compareChronologicalAsc(a.updatedAt, b.updatedAt, undefined, undefined, a.collectorCode, b.collectorCode),
    );
    const payments = Object.values(bucket.payments ?? {})
      .filter((p) => !p.isTest && isAfterVaultClear(p?.paidAt))
      .sort((a, b) =>
        compareChronologicalAsc(a.paidAt, b.paidAt, getRecordReceiptSeq(a), getRecordReceiptSeq(b), a.id, b.id),
      );
    const ledger = Object.values(bucket.ledger ?? {})
      .filter((l) => !l.isTest && isAfterVaultClear(l?.date || l?.createdAt))
      .sort((a, b) =>
        compareChronologicalAsc(a.date || a.createdAt, b.date || b.createdAt, undefined, undefined, a.id, b.id),
      );
    const subscribers = reconcileSubscribersWithFullLedger({
      subscribers: rawSubscribers,
      readings,
      receipts,
      payments,
      ledgerEntries: ledger,
    });

    return {
      access,
      station,
      collectors,
      subscribers,
      readings,
      receipts,
      alerts,
      expenses,
      collectorLocations,
      payments,
      ledger,
    };
  } catch {
    return null;
  }
}

function timestampToIsoOrEmpty(val: unknown): string {
  if (val && typeof val === 'object' && 'toDate' in val && typeof (val as { toDate?: unknown }).toDate === 'function') {
    try {
      return (val as Timestamp).toDate().toISOString();
    } catch {
      return '';
    }
  }
  if (typeof val === 'string' && val.trim()) return val.trim();
  return '';
}

function timestampToIso(val: unknown): string {
  return timestampToIsoOrEmpty(val) || new Date().toISOString();
}

function resolveFirestoreCollectorUid(raw: string): string {
  const trimmed = (raw || 'collector').trim();
  if (/^[a-zA-Z0-9-]+$/.test(trimmed)) {
    const upper = normalizeCodeForHash(trimmed);
    if (upper.length >= 4) return upper;
  }
  return sanitizeVaultDocId(trimmed || 'collector');
}

function isPermissionDeniedError(err: unknown): boolean {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : '';
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err ?? '').toLowerCase();
  return code === 'permission-denied' || msg.includes('permission-denied') || msg.includes('insufficient permissions');
}

async function doesStationSubDocExistInServer(
  stationId: string,
  subName: 'readings' | 'receipts' | 'alerts',
  docId: string,
): Promise<boolean> {
  try {
    const colRef = collection(db, 'stations', sanitizeVaultDocId(stationId), subName);
    const snap = await withServerTimeout(
      getDocsFromServer(colRef),
      () => getDocsFromCache(colRef),
      3500,
    );
    return snap.docs.some((d) => d.id === docId);
  } catch {
    return false;
  }
}

export async function saveCollectorReadingTextToFirestore(params: {
  stationId: string;
  reading: MeterReading;
}): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }

  const { reading, stationId } = params;
  const safeStationId = sanitizeVaultDocId(stationId);
  const safeDocId = sanitizeVaultDocId(reading.id);

  try {
    const recordedDate = new Date(reading.recordedAt);
    const recordedAtTs = Timestamp.fromDate(
      Number.isNaN(recordedDate.getTime()) ? new Date() : recordedDate,
    );
    const collectorUid = resolveFirestoreCollectorUid(reading.collectorUid || 'collector');
    const rawMeter = (reading.meterNumber || '00').trim();
    const safeMeter = rawMeter.length >= 2 ? rawMeter.slice(0, 40) : rawMeter.padStart(2, '0');
    const rawSubName = (reading.subscriberName || 'مشترك').trim();
    const safeSubName = rawSubName.length >= 2 ? rawSubName.slice(0, 120) : rawSubName.padEnd(2, '.');
    const aiStatus =
      reading.aiVerificationStatus === 'matched' ||
      reading.aiVerificationStatus === 'mismatch' ||
      reading.aiVerificationStatus === 'pending_offline'
        ? reading.aiVerificationStatus
        : 'not_checked';

    const payload: Record<string, unknown> = {
      subscriberId: sanitizeVaultDocId(reading.subscriberId),
      meterNumber: safeMeter,
      subscriberName: safeSubName,
      previousReading: Math.max(0, Number(reading.previousReading) || 0),
      currentReading: Math.max(0, Number(reading.currentReading) || 0),
      consumptionKwh: Math.max(0, Number(reading.consumptionKwh) || 0),
      kwhPriceYer: Math.max(0, Number(reading.kwhPriceYer) || 0),
      currentBillYer: Math.max(0, Number(reading.currentBillYer) || 0),
      previousDebtYer: Math.max(0, Number(reading.previousDebtYer) || 0),
      totalDueYer: Math.max(0, Number(reading.totalDueYer) || 0),
      photoUrl: '',
      photoSizeKb: 0,
      hasLocalPhoto: Boolean(!reading.manualNoPhoto && (reading.hasLocalPhoto || reading.photoUrl)),
      aiVerificationStatus: aiStatus,
      collectorUid,
      collectorName: (reading.collectorName || 'المحصّل').slice(0, 120),
      recordedAt: recordedAtTs,
      createdAt: serverTimestamp(),
    };

    if (reading.manualNoPhoto) {
      payload.manualNoPhoto = true;
    }
    if (reading.noPhotoReason) {
      payload.noPhotoReason = reading.noPhotoReason.trim().slice(0, 300);
    }
    if (reading.readingNote) {
      payload.readingNote = reading.readingNote.trim().slice(0, 400);
    }
    if (typeof reading.aiDetectedReading === 'number' && Number.isFinite(reading.aiDetectedReading)) {
      payload.aiDetectedReading = reading.aiDetectedReading;
    }
    if (typeof reading.aiConfidence === 'number' && Number.isFinite(reading.aiConfidence)) {
      const conf = reading.aiConfidence > 1 ? reading.aiConfidence / 100 : reading.aiConfidence;
      payload.aiConfidence = Math.min(1, Math.max(0, conf));
    }
    if (reading.aiVerificationReason) {
      payload.aiVerificationReason = reading.aiVerificationReason.slice(0, 300);
    }

    await setDoc(doc(db, 'stations', safeStationId, 'readings', safeDocId), payload);
    return true;
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      return await doesStationSubDocExistInServer(safeStationId, 'readings', safeDocId);
    }
    return false;
  }
}

export async function saveCollectorReceiptTextToFirestore(params: {
  stationId: string;
  receipt: PaymentReceipt;
}): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  if (!(Number(params.receipt.amountPaidYer) > 0)) return false;

  const { receipt, stationId } = params;
  const safeStationId = sanitizeVaultDocId(stationId);
  const safeDocId = sanitizeVaultDocId(receipt.id);

  try {
    const paidDate = new Date(receipt.paidAt);
    const paidAtTs = Timestamp.fromDate(
      Number.isNaN(paidDate.getTime()) ? new Date() : paidDate,
    );
    const collectorUid = resolveFirestoreCollectorUid(receipt.collectorUid || 'collector');
    const rawMeter = (receipt.meterNumber || '00').trim();
    const safeMeter = rawMeter.length >= 2 ? rawMeter.slice(0, 40) : rawMeter.padStart(2, '0');
    const rawSubName = (receipt.subscriberName || 'مشترك').trim();
    const safeSubName = rawSubName.length >= 2 ? rawSubName.slice(0, 120) : rawSubName.padEnd(2, '.');

    const rcSeq =
      typeof receipt.receiptSeq === 'number' && Number.isInteger(receipt.receiptSeq) && receipt.receiptSeq >= 1
        ? receipt.receiptSeq
        : parseReceiptNumberSeq(receipt.receiptNumber);

    await setDoc(doc(db, 'stations', safeStationId, 'receipts', safeDocId), {
      subscriberId: sanitizeVaultDocId(receipt.subscriberId),
      meterNumber: safeMeter,
      subscriberName: safeSubName,
      readingId: sanitizeVaultDocId(receipt.readingId || `cash_${Date.now()}`),
      amountPaidYer: Math.max(1, Number(receipt.amountPaidYer)),
      remainingBalanceYer: Math.max(0, Number(receipt.remainingBalanceYer) || 0),
      collectorUid,
      collectorName: (receipt.collectorName || 'المحصّل').slice(0, 120),
      ...(rcSeq >= 1 ? { receiptSeq: rcSeq } : {}),
      ...(receipt.receiptNumber ? { receiptNumber: String(receipt.receiptNumber).slice(0, 40) } : {}),
      ...(typeof receipt.receiptProvisional === 'boolean'
        ? { receiptProvisional: receipt.receiptProvisional }
        : {}),
      paidAt: paidAtTs,
      createdAt: serverTimestamp(),
    });
    return true;
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      return await doesStationSubDocExistInServer(safeStationId, 'receipts', safeDocId);
    }
    return false;
  }
}

export async function saveCollectorAlertTextToFirestore(params: {
  stationId: string;
  alert: ManagerAlert;
}): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  if (params.alert.alertType === 'manual_edit') {
    return true;
  }

  const { alert, stationId } = params;
  const safeStationId = sanitizeVaultDocId(stationId);
  const safeDocId = sanitizeVaultDocId(alert.id);

  try {
    const msg =
      alert.alertType === 'lower_reading'
        ? `قراءة أقل من السابقة (${alert.editedReading} مقابل ${alert.previousReading})`
        : alert.alertType === 'high_consumption'
          ? `استهلاك مرتفع (${alert.consumptionKwh ?? 0} ك.و.س مقابل متوسط ${alert.avg3MonthsKwh ?? 0})`
          : alert.alertType === 'manual_no_photo'
            ? `اعتماد يدوي بدون صورة${alert.noPhotoReason ? `: ${alert.noPhotoReason}` : ''}`
            : alert.aiVerificationReason || 'عدم تطابق قراءة العداد مع الصورة';

    const rawMeter = (alert.meterNumber || '00').trim();
    const safeMeter = rawMeter.length >= 2 ? rawMeter.slice(0, 40) : rawMeter.padStart(2, '0');
    const rawSubName = (alert.subscriberName || 'مشترك').trim();
    const safeSubName = rawSubName.length >= 2 ? rawSubName.slice(0, 120) : rawSubName.padEnd(2, '.');

    const payload: Record<string, unknown> = {
      stationId: safeStationId,
      subscriberId: sanitizeVaultDocId(alert.subscriberId),
      meterNumber: safeMeter,
      subscriberName: safeSubName,
      collectorName: (alert.collectorName || 'المحصّل').slice(0, 120),
      alertType:
        alert.alertType === 'photo_mismatch' ||
        alert.alertType === 'lower_reading' ||
        alert.alertType === 'high_consumption' ||
        alert.alertType === 'manual_no_photo'
          ? alert.alertType
          : 'lower_reading',
      editedReading: Number(alert.editedReading) || 0,
      hasLocalPhoto: alert.alertType !== 'manual_no_photo',
      message: msg.length >= 2 ? msg.slice(0, 500) : 'تنبيه قراءة',
      severity: alert.severity === 'critical' ? 'critical' : 'warning',
      resolved: alert.status !== 'pending',
      createdAt: serverTimestamp(),
    };

    if (alert.collectorCode) {
      payload.collectorCode = resolveFirestoreCollectorUid(alert.collectorCode).slice(0, 60);
    }
    if (alert.noPhotoReason) {
      payload.noPhotoReason = alert.noPhotoReason.trim().slice(0, 300);
    }
    if (typeof alert.aiDetectedReading === 'number' && Number.isFinite(alert.aiDetectedReading)) {
      payload.aiDetectedReading = alert.aiDetectedReading;
    }
    if (typeof alert.aiConfidence === 'number' && Number.isFinite(alert.aiConfidence)) {
      const conf = alert.aiConfidence > 1 ? alert.aiConfidence / 100 : alert.aiConfidence;
      payload.aiConfidence = Math.min(1, Math.max(0, conf));
    }
    if (alert.aiVerificationReason) {
      payload.aiVerificationReason = alert.aiVerificationReason.slice(0, 300);
    }

    await setDoc(doc(db, 'stations', safeStationId, 'alerts', safeDocId), payload);
    return true;
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      return await doesStationSubDocExistInServer(safeStationId, 'alerts', safeDocId);
    }
    return false;
  }
}

export async function resolveManagerAlertInFirestore(params: {
  stationId: string;
  alertId: string;
  managerCode?: string;
}): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  try {
    const updatePayload: Record<string, unknown> = {
      resolved: true,
    };
    if (params.managerCode) {
      updatePayload.resolvedByCode = normalizeCodeForHash(params.managerCode);
    }
    await setDoc(
      doc(db, 'stations', params.stationId, 'alerts', sanitizeVaultDocId(params.alertId)),
      updatePayload,
      { merge: true },
    );
    return true;
  } catch {
    return false;
  }
}

export async function saveCollectorLocationToFirestore(params: {
  stationId: string;
  collectorCode: string;
  collectorName: string;
  lat: number;
  lng: number;
  accuracy?: number;
}): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  const code = normalizeCodeForHash(params.collectorCode);
  if (!code) return false;
  try {
    const payload: Record<string, unknown> = {
      collectorCode: code,
      collectorName: (params.collectorName || 'المحصّل').slice(0, 120),
      lat: params.lat,
      lng: params.lng,
      updatedAt: serverTimestamp(),
    };
    if (typeof params.accuracy === 'number' && Number.isFinite(params.accuracy) && params.accuracy >= 0) {
      payload.accuracyMeters = Math.round(params.accuracy);
    }
    await setDoc(doc(db, 'stations', params.stationId, 'collectorLocations', code), payload);
    return true;
  } catch {
    return false;
  }
}

export async function loadStationCloudActivityFromFirestore(stationId: string): Promise<{
  readings: MeterReading[];
  receipts: PaymentReceipt[];
  alerts: ManagerAlert[];
  collectorLocations: CollectorLocationRecord[];
  payments: StationPaymentRecord[];
  ledger: LedgerEntry[];
}> {
  const safeId = sanitizeVaultDocId(stationId);
  const fetchCol = async (subName: string) => {
    const colRef = collection(db, 'stations', safeId, subName);
    try {
      return await withServerTimeout(getDocsFromServer(colRef), () => getDocsFromCache(colRef), 3500);
    } catch {
      return null;
    }
  };

  const [rdSnap, rcSnap, alSnap, locSnap, paySnap, ledSnap] = await Promise.all([
    fetchCol('readings'),
    fetchCol('receipts'),
    fetchCol('alerts'),
    fetchCol('collectorLocations'),
    fetchCol('payments'),
    fetchCol('ledger'),
  ]);

  const readings: MeterReading[] = [];
  rdSnap?.forEach((d) => {
    const x = d.data() as Record<string, unknown>;
    readings.push({
      id: d.id,
      subscriberId: String(x.subscriberId ?? ''),
      meterNumber: String(x.meterNumber ?? ''),
      subscriberName: String(x.subscriberName ?? ''),
      previousReading: Number(x.previousReading ?? 0),
      currentReading: Number(x.currentReading ?? 0),
      consumptionKwh: Number(x.consumptionKwh ?? 0),
      kwhPriceYer: Number(x.kwhPriceYer ?? 0),
      currentBillYer: Number(x.currentBillYer ?? 0),
      previousDebtYer: Number(x.previousDebtYer ?? 0),
      totalDueYer: Number(x.totalDueYer ?? 0),
      photoUrl: '',
      photoSizeKb: 0,
      hasLocalPhoto: Boolean(x.hasLocalPhoto),
      ...(x.manualNoPhoto ? { manualNoPhoto: true } : {}),
      ...(typeof x.noPhotoReason === 'string' ? { noPhotoReason: x.noPhotoReason } : {}),
      ...(typeof x.readingNote === 'string' ? { readingNote: x.readingNote } : {}),
      ...(x.aiVerificationStatus === 'matched' ||
      x.aiVerificationStatus === 'mismatch' ||
      x.aiVerificationStatus === 'pending_offline'
        ? { aiVerificationStatus: x.aiVerificationStatus }
        : {}),
      ...(typeof x.aiDetectedReading === 'number'
        ? { aiDetectedReading: x.aiDetectedReading }
        : {}),
      ...(typeof x.aiConfidence === 'number'
        ? { aiConfidence: x.aiConfidence }
        : {}),
      ...(typeof x.aiVerificationReason === 'string'
        ? { aiVerificationReason: x.aiVerificationReason }
        : {}),
      collectorUid: String(x.collectorUid ?? ''),
      collectorName: String(x.collectorName ?? 'المحصّل'),
      recordedAt: timestampToIsoOrEmpty(x.recordedAt ?? x.createdAt),
      syncStatus: 'synced',
    });
  });

  const receipts: PaymentReceipt[] = [];
  rcSnap?.forEach((d) => {
    const x = d.data() as Record<string, unknown>;
    const rcSeq =
      typeof x.receiptSeq === 'number' && Number.isFinite(x.receiptSeq) && x.receiptSeq >= 1
        ? Math.round(x.receiptSeq)
        : undefined;
    receipts.push({
      id: d.id,
      subscriberId: String(x.subscriberId ?? ''),
      meterNumber: String(x.meterNumber ?? ''),
      subscriberName: String(x.subscriberName ?? ''),
      readingId: String(x.readingId ?? ''),
      amountPaidYer: Number(x.amountPaidYer ?? 0),
      remainingBalanceYer: Number(x.remainingBalanceYer ?? 0),
      collectorUid: String(x.collectorUid ?? ''),
      collectorName: String(x.collectorName ?? 'المحصّل'),
      ...(rcSeq ? { receiptSeq: rcSeq } : {}),
      ...(typeof x.receiptNumber === 'string' && x.receiptNumber
        ? { receiptNumber: x.receiptNumber }
        : {}),
      ...(typeof x.receiptProvisional === 'boolean'
        ? { receiptProvisional: x.receiptProvisional }
        : {}),
      paidAt: timestampToIsoOrEmpty(x.paidAt ?? x.createdAt),
      syncStatus: 'synced',
    });
  });

  const alerts: ManagerAlert[] = [];
  alSnap?.forEach((d) => {
    const x = d.data() as Record<string, unknown>;
    alerts.push({
      id: d.id,
      stationId: String(x.stationId ?? safeId),
      alertType:
        x.alertType === 'photo_mismatch' ||
        x.alertType === 'high_consumption' ||
        x.alertType === 'lower_reading' ||
        x.alertType === 'manual_no_photo'
          ? x.alertType
          : 'lower_reading',
      severity: x.severity === 'critical' ? 'critical' : 'warning',
      status: x.resolved === true ? 'approved' : 'pending',
      readingId: String(x.readingId ?? d.id),
      subscriberId: String(x.subscriberId ?? ''),
      subscriberName: String(x.subscriberName ?? ''),
      meterNumber: String(x.meterNumber ?? ''),
      collectorName: String(x.collectorName ?? 'المحصّل'),
      ...(typeof x.collectorCode === 'string'
        ? { collectorCode: x.collectorCode }
        : {}),
      editedReading: Number(x.editedReading ?? 0),
      previousReading: Number(x.previousReading ?? 0),
      ...(typeof x.aiDetectedReading === 'number'
        ? { aiDetectedReading: x.aiDetectedReading }
        : {}),
      ...(typeof x.aiConfidence === 'number'
        ? { aiConfidence: x.aiConfidence }
        : {}),
      ...(typeof x.aiVerificationReason === 'string'
        ? { aiVerificationReason: x.aiVerificationReason }
        : {}),
      ...(typeof x.noPhotoReason === 'string'
        ? { noPhotoReason: x.noPhotoReason }
        : {}),
      photoUrl: '',
      createdAt: timestampToIsoOrEmpty(x.createdAt),
      syncStatus: 'synced',
    });
  });

  const collectorLocations: CollectorLocationRecord[] = [];
  locSnap?.forEach((d) => {
    const x = d.data() as Record<string, unknown>;
    collectorLocations.push({
      collectorCode: String(x.collectorCode ?? d.id),
      collectorName: String(x.collectorName ?? 'المحصّل'),
      lat: Number(x.lat ?? 0),
      lng: Number(x.lng ?? 0),
      ...(typeof x.accuracyMeters === 'number'
        ? { accuracy: x.accuracyMeters }
        : {}),
      updatedAt: timestampToIso(x.updatedAt),
    });
  });

  const payments: StationPaymentRecord[] = [];
  paySnap?.forEach((d) => {
    const mapped = mapFirestorePaymentDoc(d.id, safeId, d.data() as Record<string, unknown>);
    if (!mapped.isTest) {
      payments.push(mapped);
    }
  });

  const ledger: LedgerEntry[] = [];
  ledSnap?.forEach((d) => {
    const mapped = mapFirestoreLedgerDoc(d.id, safeId, d.data() as Record<string, unknown>);
    if (!mapped.isTest) {
      ledger.push(mapped);
    }
  });

  readings.sort((a, b) =>
    compareChronologicalAsc(a.recordedAt, b.recordedAt, undefined, undefined, a.id, b.id),
  );
  receipts.sort((a, b) =>
    compareChronologicalAsc(a.paidAt, b.paidAt, getRecordReceiptSeq(a), getRecordReceiptSeq(b), a.id, b.id),
  );
  alerts.sort((a, b) =>
    compareChronologicalAsc(a.createdAt, b.createdAt, undefined, undefined, a.id, b.id),
  );
  collectorLocations.sort((a, b) =>
    compareChronologicalAsc(a.updatedAt, b.updatedAt, undefined, undefined, a.collectorCode, b.collectorCode),
  );
  payments.sort((a, b) =>
    compareChronologicalAsc(a.paidAt, b.paidAt, getRecordReceiptSeq(a), getRecordReceiptSeq(b), a.id, b.id),
  );
  ledger.sort((a, b) =>
    compareChronologicalAsc(a.date || a.createdAt, b.date || b.createdAt, undefined, undefined, a.id, b.id),
  );

  return { readings, receipts, alerts, collectorLocations, payments, ledger };
}

export async function mergeCloudActivityIntoAdminBackup(
  backup: AdminStoreBackupPayload,
): Promise<AdminStoreBackupPayload> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return backup;
  }

  const stationIds = Object.keys(backup.stations ?? {});
  if (stationIds.length === 0) return backup;

  const nextStations: Record<string, StationConfig> = { ...(backup.stations ?? {}) };
  const nextStationData: Record<string, unknown> = { ...(backup.stationData ?? {}) };

  await Promise.all(
    stationIds.map(async (stationId) => {
      try {
        const safeId = sanitizeVaultDocId(stationId);
        const subsCol = collection(db, 'stations', safeId, 'subscribers');
        const [activity, fsStation, fsSubsSnap] = await Promise.all([
          loadStationCloudActivityFromFirestore(stationId),
          loadStationDocFromFirestore(stationId).catch(() => null),
          withServerTimeout(
            getDocsFromServer(subsCol),
            () => getDocsFromCache(subsCol),
            4000,
          ).catch(() => null),
        ]);
        const fsSubscribers: Subscriber[] | null = fsSubsSnap
          ? (() => {
              const arr: Subscriber[] = [];
              fsSubsSnap.forEach((d) => {
                const mapped = mapSnapshotSubscriberDoc(
                  d.id,
                  d.data() as Record<string, unknown>,
                );
                if (mapped.subscriberName.trim()) {
                  arr.push(mapped);
                }
              });
              return arr;
            })()
          : null;

        const curStation = nextStations[stationId];
        const curUp = String(curStation?.foundationalExcelUploadedAt ?? '');
        const fsUp = String(fsStation?.foundationalExcelUploadedAt ?? '');
        const curClr = String(curStation?.foundationalClearedAt ?? '');
        const fsClr = String(fsStation?.foundationalClearedAt ?? '');
        const latestUp = curUp >= fsUp ? curUp : fsUp;
        const latestClr = curClr >= fsClr ? curClr : fsClr;
        const clearedMoreRecently = Boolean(latestClr && latestClr >= latestUp);

        if (curStation && fsStation) {
          nextStations[stationId] = {
            ...curStation,
            officialModeStarted: Boolean(
              curStation.officialModeStarted || fsStation.officialModeStarted,
            ),
            officialModeStartedAt:
              fsStation.officialModeStartedAt || curStation.officialModeStartedAt,
            testModeCleared: Boolean(
              curStation.testModeCleared || fsStation.testModeCleared,
            ),
            foundationalExcelUploaded: clearedMoreRecently
              ? false
              : Boolean(
                  curStation.foundationalExcelUploaded ||
                    fsStation.foundationalExcelUploaded,
                ),
            foundationalExcelUploadedAt: clearedMoreRecently
              ? undefined
              : latestUp || undefined,
            foundationalClearedAt: clearedMoreRecently ? latestClr : undefined,
          };
        }

        const rawBucket = stripPhotosFromStationBucket(nextStationData[stationId] ?? {});
        const isPostBackupClear = (ts?: string) =>
          !clearedMoreRecently || (Boolean(String(ts ?? '').trim()) && String(ts ?? '') > latestClr);

        const readingsMap: Record<string, MeterReading> = {};
        for (const [k, r] of Object.entries(rawBucket.readings ?? {})) {
          if (r && isPostBackupClear(r.recordedAt)) {
            readingsMap[k] = r;
          }
        }
        for (const r of activity.readings) {
          if (!readingsMap[r.id] && isPostBackupClear(r.recordedAt)) {
            readingsMap[r.id] = { ...r, syncStatus: 'synced' };
          }
        }

        const receiptsMap: Record<string, PaymentReceipt> = {};
        for (const [k, rc] of Object.entries(rawBucket.receipts ?? {})) {
          if (rc && isPostBackupClear(rc.paidAt)) {
            receiptsMap[k] = rc;
          }
        }
        for (const rc of activity.receipts) {
          if (!receiptsMap[rc.id] && isPostBackupClear(rc.paidAt)) {
            receiptsMap[rc.id] = { ...rc, syncStatus: 'synced' };
          }
        }

        const alertsMap: Record<string, ManagerAlert> = {};
        for (const [k, al] of Object.entries(rawBucket.alerts ?? {})) {
          if (al && isPostBackupClear(al.createdAt)) {
            alertsMap[k] = al;
          }
        }
        for (const al of activity.alerts) {
          if (!isPostBackupClear(al.createdAt)) continue;
          const existing = alertsMap[al.id];
          if (!existing) {
            alertsMap[al.id] = { ...al, syncStatus: 'synced' };
          } else if (existing.status === 'pending' && al.status !== 'pending') {
            alertsMap[al.id] = { ...existing, ...al, syncStatus: 'synced' };
          }
        }

        const locsMap: Record<string, CollectorLocationRecord> = {
          ...(rawBucket.collectorLocations ?? {}),
        };
        for (const loc of activity.collectorLocations) {
          const cur = locsMap[loc.collectorCode];
          if (!cur || String(loc.updatedAt).localeCompare(String(cur.updatedAt)) >= 0) {
            locsMap[loc.collectorCode] = loc;
          }
        }

        let baseSubsMap: Record<string, Subscriber> = { ...(rawBucket.subscribers ?? {}) };
        const managerUploadedNewer = Boolean(fsUp && (!curUp || fsUp > curUp));
        if (clearedMoreRecently) {
          baseSubsMap = {};
          if (fsSubscribers) {
            for (const sub of fsSubscribers) {
              if (isPostBackupClear(sub.updatedAt)) {
                baseSubsMap[sub.id] = sub;
              }
            }
          }
        } else if (managerUploadedNewer && fsSubscribers) {
          baseSubsMap = {};
          for (const sub of fsSubscribers) {
            baseSubsMap[sub.id] = mergeSubscriberRecords(rawBucket.subscribers?.[sub.id], sub);
          }
        } else if (fsSubscribers && fsSubscribers.length > 0) {
          for (const sub of fsSubscribers) {
            const curSub = baseSubsMap[sub.id];
            baseSubsMap[sub.id] = curSub
              ? mergeSubscriberRecords(curSub, sub)
              : sub;
          }
        }

        const paymentsMap: Record<string, StationPaymentRecord> = {};
        for (const [k, v] of Object.entries(rawBucket.payments ?? {})) {
          if (v && !v.isTest && isPostBackupClear(v.paidAt)) paymentsMap[k] = v;
        }
        for (const p of activity.payments) {
          if (!p.isTest && isPostBackupClear(p.paidAt)) {
            paymentsMap[p.id] = { ...p, syncStatus: 'synced' };
          }
        }

        const ledgerMap: Record<string, LedgerEntry> = {};
        for (const [k, v] of Object.entries(rawBucket.ledger ?? {})) {
          if (v && !v.isTest && isPostBackupClear(v.date || v.createdAt)) ledgerMap[k] = v;
        }
        for (const l of activity.ledger) {
          if (!l.isTest && isPostBackupClear(l.date || l.createdAt)) {
            ledgerMap[l.id] = { ...l, syncStatus: 'synced' };
          }
        }

        const subsList = Object.values(baseSubsMap);
        const reconciledSubs = reconcileSubscribersWithFullLedger({
          subscribers: subsList,
          readings: Object.values(readingsMap),
          receipts: Object.values(receiptsMap),
          payments: Object.values(paymentsMap),
          ledgerEntries: Object.values(ledgerMap),
        });
        const subscribersMap: Record<string, Subscriber> = {};
        for (const s of reconciledSubs) {
          subscribersMap[s.id] = s;
        }

        const expensesMap: typeof rawBucket.expenses = {};
        for (const [k, e] of Object.entries(rawBucket.expenses ?? {})) {
          if (e && isPostBackupClear(e.date || e.createdAt)) {
            expensesMap[k] = e;
          }
        }

        nextStationData[stationId] = {
          ...rawBucket,
          subscribers: subscribersMap,
          readings: readingsMap,
          receipts: receiptsMap,
          alerts: alertsMap,
          expenses: expensesMap,
          collectorLocations: locsMap,
          payments: paymentsMap,
          ledger: ledgerMap,
        };
      } catch {
        // Keep original station bucket if Firestore subcollection fetch fails
      }
    }),
  );

  return {
    ...backup,
    stations: nextStations,
    stationData: nextStationData,
  };
}

function mapSnapshotReading(id: string, x: Record<string, unknown>): MeterReading {
  return {
    id,
    subscriberId: String(x.subscriberId ?? ''),
    meterNumber: String(x.meterNumber ?? ''),
    subscriberName: String(x.subscriberName ?? ''),
    previousReading: Number(x.previousReading ?? 0),
    currentReading: Number(x.currentReading ?? 0),
    consumptionKwh: Number(x.consumptionKwh ?? 0),
    kwhPriceYer: Number(x.kwhPriceYer ?? 0),
    currentBillYer: Number(x.currentBillYer ?? 0),
    previousDebtYer: Number(x.previousDebtYer ?? 0),
    totalDueYer: Number(x.totalDueYer ?? 0),
    photoUrl: '',
    photoSizeKb: 0,
    hasLocalPhoto: Boolean(x.hasLocalPhoto),
    ...(x.manualNoPhoto ? { manualNoPhoto: true } : {}),
    ...(typeof x.noPhotoReason === 'string' ? { noPhotoReason: x.noPhotoReason } : {}),
    ...(typeof x.readingNote === 'string' ? { readingNote: x.readingNote } : {}),
    ...(x.aiVerificationStatus === 'matched' ||
    x.aiVerificationStatus === 'mismatch' ||
    x.aiVerificationStatus === 'pending_offline'
      ? { aiVerificationStatus: x.aiVerificationStatus }
      : {}),
    ...(typeof x.aiDetectedReading === 'number'
      ? { aiDetectedReading: x.aiDetectedReading }
      : {}),
    ...(typeof x.aiConfidence === 'number'
      ? { aiConfidence: x.aiConfidence }
      : {}),
    ...(typeof x.aiVerificationReason === 'string'
      ? { aiVerificationReason: x.aiVerificationReason }
      : {}),
    collectorUid: String(x.collectorUid ?? ''),
    collectorName: String(x.collectorName ?? 'المحصّل'),
    recordedAt: timestampToIsoOrEmpty(x.recordedAt ?? x.createdAt),
    syncStatus: 'synced',
    firestoreSynced: true,
  };
}

function mapSnapshotReceipt(id: string, x: Record<string, unknown>): PaymentReceipt {
  const rcSeq =
    typeof x.receiptSeq === 'number' && Number.isFinite(x.receiptSeq) && x.receiptSeq >= 1
      ? Math.round(x.receiptSeq)
      : undefined;
  return {
    id,
    subscriberId: String(x.subscriberId ?? ''),
    meterNumber: String(x.meterNumber ?? ''),
    subscriberName: String(x.subscriberName ?? ''),
    readingId: String(x.readingId ?? ''),
    amountPaidYer: Number(x.amountPaidYer ?? 0),
    remainingBalanceYer: Number(x.remainingBalanceYer ?? 0),
    collectorUid: String(x.collectorUid ?? ''),
    collectorName: String(x.collectorName ?? 'المحصّل'),
    ...(rcSeq ? { receiptSeq: rcSeq } : {}),
    ...(typeof x.receiptNumber === 'string' && x.receiptNumber
      ? { receiptNumber: x.receiptNumber }
      : {}),
    ...(typeof x.receiptProvisional === 'boolean'
      ? { receiptProvisional: x.receiptProvisional }
      : {}),
    paidAt: timestampToIsoOrEmpty(x.paidAt ?? x.createdAt),
    syncStatus: 'synced',
    firestoreSynced: true,
  };
}

function mapSnapshotAlert(
  id: string,
  safeStationId: string,
  x: Record<string, unknown>,
): ManagerAlert {
  return {
    id,
    stationId: String(x.stationId ?? safeStationId),
    alertType:
      x.alertType === 'photo_mismatch' ||
      x.alertType === 'high_consumption' ||
      x.alertType === 'lower_reading' ||
      x.alertType === 'manual_no_photo'
        ? x.alertType
        : 'lower_reading',
    severity: x.severity === 'critical' ? 'critical' : 'warning',
    status: x.resolved === true ? 'approved' : 'pending',
    readingId: String(x.readingId ?? id),
    subscriberId: String(x.subscriberId ?? ''),
    subscriberName: String(x.subscriberName ?? ''),
    meterNumber: String(x.meterNumber ?? ''),
    collectorName: String(x.collectorName ?? 'المحصّل'),
    ...(typeof x.collectorCode === 'string' ? { collectorCode: x.collectorCode } : {}),
    editedReading: Number(x.editedReading ?? 0),
    previousReading: Number(x.previousReading ?? 0),
    ...(typeof x.aiDetectedReading === 'number'
      ? { aiDetectedReading: x.aiDetectedReading }
      : {}),
    ...(typeof x.aiConfidence === 'number'
      ? { aiConfidence: x.aiConfidence }
      : {}),
    ...(typeof x.aiVerificationReason === 'string'
      ? { aiVerificationReason: x.aiVerificationReason }
      : {}),
    ...(typeof x.noPhotoReason === 'string'
      ? { noPhotoReason: x.noPhotoReason }
      : {}),
    photoUrl: '',
    createdAt: timestampToIsoOrEmpty(x.createdAt),
    syncStatus: 'synced',
    firestoreSynced: true,
  };
}

function mapSnapshotLocation(id: string, x: Record<string, unknown>): CollectorLocationRecord {
  return {
    collectorCode: String(x.collectorCode ?? id),
    collectorName: String(x.collectorName ?? 'المحصّل'),
    lat: Number(x.lat ?? 0),
    lng: Number(x.lng ?? 0),
    ...(typeof x.accuracyMeters === 'number'
      ? { accuracy: x.accuracyMeters }
      : {}),
    updatedAt: timestampToIso(x.updatedAt),
  };
}

function mapSnapshotCollectorProfile(
  id: string,
  x: Record<string, unknown>,
): CollectorProfile {
  const mode = resolveCollectorPermissionMode(
    x.active !== false,
    (x.permissions as Partial<CollectorPermissions>) ?? undefined,
    typeof x.permission === 'string'
      ? (x.permission as CollectorPermissionMode)
      : undefined,
  );
  const preset = applyCollectorPermissionMode(mode);
  const code = String(x.code ?? id);
  return {
    id: code,
    code,
    name: String(x.name ?? 'المحصّل'),
    email: String(x.email ?? ''),
    phone: String(x.phone ?? ''),
    assignedZones: Array.isArray(x.assignedZones)
      ? x.assignedZones.map((z) => String(z)).slice(0, 50)
      : [],
    permissions: preset.permissions,
    permissionMode: mode,
    active: preset.active,
    inviteCode: code,
    createdAt:
      typeof x.createdAt === 'string'
        ? x.createdAt
        : timestampToIso(x.createdAt),
    updatedAt: timestampToIso(x.updatedAt ?? x.createdAt),
  };
}

function sanitizeZoneCycleMap(raw: unknown): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [zKey, cObj] of Object.entries(raw as Record<string, unknown>)) {
    const cleanZone = zKey.trim().slice(0, 60);
    if (!cleanZone || !cObj || typeof cObj !== 'object' || Array.isArray(cObj)) continue;
    const inner: Record<string, number> = {};
    for (const [cKey, cVal] of Object.entries(cObj as Record<string, unknown>)) {
      const n = Number(cVal);
      if (['1-15', '16-30', '1-30'].includes(cKey) && Number.isFinite(n) && n >= 0) {
        inner[cKey] = n;
      }
    }
    if (Object.keys(inner).length > 0) {
      out[cleanZone] = inner;
    }
  }
  return out;
}

function sanitizeNumericMap(raw: unknown, maxVal = 100000000): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = k.trim().slice(0, 60);
    const n = Number(v);
    if (cleanKey && Number.isFinite(n) && n >= 0 && n <= maxVal) {
      out[cleanKey] = Math.round(n * 100) / 100;
    }
  }
  return out;
}

function mapSnapshotTariffSettings(x: Record<string, unknown>): StationTariffSettings {
  const zoneGen = sanitizeNumericMap(x.zoneGeneratorKwh);
  const zoneCycleGen = sanitizeZoneCycleMap(x.zoneCycleGeneratorKwh);
  const zoneQuotaPercents = sanitizeNumericMap(x.zoneQuotaPercents, 100);
  const zoneCycleTotalGenKwh = sanitizeNumericMap(x.zoneCycleTotalGenKwh);
  const generators = sanitizeGeneratorList(x.generators);
  return {
    pricePerKwh: Math.max(0, Number(x.pricePerKwh ?? 0)),
    minCharge: Math.max(0, Number(x.minCharge ?? 0)),
    stationName: String(x.stationName ?? ''),
    mainGeneratorKwh: Math.max(0, Number(x.mainGeneratorKwh ?? 0)),
    ...(Object.keys(zoneGen).length > 0 ? { zoneGeneratorKwh: zoneGen } : {}),
    ...(Object.keys(zoneCycleGen).length > 0 ? { zoneCycleGeneratorKwh: zoneCycleGen } : {}),
    ...(Object.keys(zoneQuotaPercents).length > 0 ? { zoneQuotaPercents } : {}),
    ...(typeof x.zoneQuotaPercentsLocked === 'boolean'
      ? { zoneQuotaPercentsLocked: x.zoneQuotaPercentsLocked }
      : {}),
    ...(Object.keys(zoneCycleTotalGenKwh).length > 0 ? { zoneCycleTotalGenKwh } : {}),
    ...(generators.length > 0 ? { generators } : {}),
    updatedAt: timestampToIso(x.updatedAt),
    updatedBy: String(x.updatedBy ?? 'manager'),
    version: Math.max(1, Number(x.version ?? 1)),
  };
}

export async function saveStationTariffSettingsToFirestore(params: {
  station: StationConfig;
  updatedBy: string;
  managerCode?: string;
}): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  const safeStationId = sanitizeVaultDocId(params.station.stationId);
  try {
    const cleanZoneGen: Record<string, number> = {};
    if (params.station.zoneGeneratorKwh && typeof params.station.zoneGeneratorKwh === 'object') {
      for (const [k, v] of Object.entries(params.station.zoneGeneratorKwh)) {
        const cleanKey = k.trim().slice(0, 60);
        if (cleanKey && typeof v === 'number' && Number.isFinite(v) && v >= 0) {
          cleanZoneGen[cleanKey] = v;
        }
      }
    }
    const cleanZoneCycleGen = sanitizeZoneCycleMap(params.station.zoneCycleGeneratorKwh);
    const cleanZoneQuotaPercents = sanitizeNumericMap(params.station.zoneQuotaPercents, 100);
    const cleanZoneCycleTotalGen = sanitizeNumericMap(params.station.zoneCycleTotalGenKwh);
    const cleanGenerators = sanitizeGeneratorList(params.station.generators).slice(0, 50);

    const legacyPayload: Record<string, unknown> = {
      pricePerKwh: Math.max(0, Number(params.station.kwhPriceYer) || 0),
      minCharge: Math.max(0, Number(params.station.minimumFeeYer) || 0),
      stationName: (params.station.stationName || 'المحطة').trim().slice(0, 120) || 'المحطة',
      mainGeneratorKwh: Math.max(0, Number(params.station.mainGeneratorKwh) || 0),
      updatedAt: serverTimestamp(),
      updatedBy: (params.updatedBy || 'manager').slice(0, 120),
      version: Math.max(1, Number(params.station.tariffVersion ?? 1)),
    };
    if (Object.keys(cleanZoneGen).length > 0) {
      legacyPayload.zoneGeneratorKwh = cleanZoneGen;
    }
    if (params.managerCode) {
      legacyPayload.managerCode = normalizeCodeForHash(params.managerCode);
    }

    const extraQuotaFields: Record<string, unknown> = {
      ...(Object.keys(cleanZoneCycleGen).length > 0
        ? { zoneCycleGeneratorKwh: cleanZoneCycleGen }
        : {}),
      ...(Object.keys(cleanZoneQuotaPercents).length > 0
        ? { zoneQuotaPercents: cleanZoneQuotaPercents }
        : {}),
      ...(typeof params.station.zoneQuotaPercentsLocked === 'boolean'
        ? { zoneQuotaPercentsLocked: params.station.zoneQuotaPercentsLocked }
        : {}),
      ...(Object.keys(cleanZoneCycleTotalGen).length > 0
        ? { zoneCycleTotalGenKwh: cleanZoneCycleTotalGen }
        : {}),
      ...(cleanGenerators.length > 0 ? { generators: cleanGenerators } : {}),
    };

    const payload: Record<string, unknown> = {
      ...legacyPayload,
      ...extraQuotaFields,
    };

    const tariffRef = doc(db, 'stations', safeStationId, 'settings', 'tariff');
    try {
      await setDoc(tariffRef, payload, { merge: true });
    } catch {
      await setDoc(tariffRef, legacyPayload, { merge: true });
    }

    const stationRef = doc(db, 'stations', safeStationId);
    const stationSnap = await withServerTimeout(
      getDocFromServer(stationRef),
      () => getDocFromCache(stationRef),
      3500,
    ).catch(() => null);
    if (stationSnap && stationSnap.exists()) {
      const legacyStationPatch: Record<string, unknown> = {
        stationName: legacyPayload.stationName,
        kwhPriceYer: legacyPayload.pricePerKwh,
        minimumFeeYer: legacyPayload.minCharge,
        mainGeneratorKwh: legacyPayload.mainGeneratorKwh,
        ...(Object.keys(cleanZoneGen).length > 0 ? { zoneGeneratorKwh: cleanZoneGen } : {}),
        ...(typeof params.station.aiPhotoVerificationEnabled === 'boolean'
          ? { aiPhotoVerificationEnabled: params.station.aiPhotoVerificationEnabled }
          : {}),
        ...(params.managerCode ? { managerCode: normalizeCodeForHash(params.managerCode) } : {}),
        updatedAt: serverTimestamp(),
      };
      const extendedStationPatch: Record<string, unknown> = {
        ...legacyStationPatch,
        ...extraQuotaFields,
      };
      await updateDoc(stationRef, extendedStationPatch).catch(() =>
        updateDoc(stationRef, legacyStationPatch).catch(() => {}),
      );
    } else {
      const licCode = normalizeCodeForHash(
        params.station.licenseCode || params.managerCode || 'STN-0000',
      );
      const legacyDoc: Record<string, unknown> = {
        stationName: legacyPayload.stationName,
        kwhPriceYer: legacyPayload.pricePerKwh,
        minimumFeeYer: legacyPayload.minCharge,
        mainGeneratorKwh: legacyPayload.mainGeneratorKwh,
        ...(Object.keys(cleanZoneGen).length > 0 ? { zoneGeneratorKwh: cleanZoneGen } : {}),
        licenseCode: licCode.length >= 4 ? licCode : 'STN-0000',
        licenseStatus: params.station.licenseStatus === 'suspended' ? 'suspended' : 'active',
        maxCollectors: Math.max(1, Math.min(500, Number(params.station.maxCollectors ?? 25) || 25)),
        maxSubscribers: Math.max(1, Math.min(100000, Number(params.station.maxSubscribers ?? 10000) || 10000)),
        ownerUid: params.station.ownerUid || 'developer_admin',
        ...(typeof params.station.aiPhotoVerificationEnabled === 'boolean'
          ? { aiPhotoVerificationEnabled: params.station.aiPhotoVerificationEnabled }
          : {}),
        ...(params.managerCode ? { managerCode: normalizeCodeForHash(params.managerCode) } : {}),
        updatedAt: serverTimestamp(),
      };
      const extendedDoc: Record<string, unknown> = {
        ...legacyDoc,
        ...extraQuotaFields,
      };
      await setDoc(stationRef, extendedDoc).catch(() =>
        setDoc(stationRef, legacyDoc).catch(() => {}),
      );
    }
    return true;
  } catch {
    return false;
  }
}

export async function loadStationTariffSettingsFromFirestore(
  stationId: string,
): Promise<StationTariffSettings | null> {
  try {
    const safeStationId = sanitizeVaultDocId(stationId);
    const ref = doc(db, 'stations', safeStationId, 'settings', 'tariff');
    const snap = await withServerTimeout(
      getDocFromServer(ref),
      () => getDocFromCache(ref),
      3000,
    );
    if (!snap.exists()) return null;
    return mapSnapshotTariffSettings(snap.data() as Record<string, unknown>);
  } catch {
    return null;
  }
}

export async function saveCollectorPermissionDocToFirestore(params: {
  stationId: string;
  collector: CollectorProfile;
  managerCode?: string;
}): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  const safeStationId = sanitizeVaultDocId(params.stationId);
  const code = normalizeCodeForHash(params.collector.code || params.collector.id);
  if (!code) return false;
  const mode = resolveCollectorPermissionMode(
    params.collector.active,
    params.collector.permissions,
    params.collector.permissionMode,
  );
  const preset = applyCollectorPermissionMode(mode);
  try {
    const payload: Record<string, unknown> = {
      code,
      name: (params.collector.name || 'المحصّل').trim().slice(0, 120) || 'المحصّل',
      email: (params.collector.email || '').trim().slice(0, 160),
      phone: (params.collector.phone || '').trim().slice(0, 40),
      assignedZones: (params.collector.assignedZones ?? []).slice(0, 50),
      permission: mode,
      permissions: preset.permissions,
      active: preset.active,
      createdAt: params.collector.createdAt || new Date().toISOString(),
      updatedAt: serverTimestamp(),
    };
    if (params.managerCode) {
      payload.managerCode = normalizeCodeForHash(params.managerCode);
    }
    await setDoc(doc(db, 'stations', safeStationId, 'collectors', code), payload, {
      merge: true,
    });

    await setDoc(
      doc(db, 'codes', code),
      {
        active: preset.active,
        permissionMode: mode,
        permissions: preset.permissions,
        ...(params.managerCode
          ? { managerCode: normalizeCodeForHash(params.managerCode) }
          : {}),
        updatedAt: new Date().toISOString(),
      },
      { merge: true },
    ).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

export async function saveStationSubscriberToFirestore(params: {
  stationId: string;
  subscriber: Subscriber;
  managerCode?: string;
  accountantId?: string;
  accountantCode?: string;
  collectorCode?: string;
}): Promise<boolean> {
  const safeStationId = sanitizeVaultDocId(params.stationId);
  const subId = sanitizeVaultDocId(params.subscriber.id);
  const subNum = String(
    params.subscriber.subscriberNumber || params.subscriber.id.replace(/^sub_/, ''),
  )
    .trim()
    .slice(0, 40);
  const cleanName =
    String(params.subscriber.subscriberName ?? '').trim().slice(0, 120) ||
    `مشترك ${subNum}`;
  const cleanMeter = String(params.subscriber.meterNumber ?? '').trim().slice(0, 40);
  const prevRd = Math.max(0, Number(params.subscriber.previousReading) || 0);
  const curRd = Math.max(prevRd, Number(params.subscriber.currentReading) || prevRd);
  const mgrCode = params.managerCode ? normalizeCodeForHash(params.managerCode) : '';
  const accCode = params.accountantCode
    ? normalizeCodeForHash(params.accountantCode)
    : '';
  const colCode = (params.collectorCode || params.subscriber.collectorCode || '')
    ? normalizeCodeForHash(params.collectorCode || params.subscriber.collectorCode || '')
    : '';

  const subRef = doc(db, 'stations', safeStationId, 'subscribers', subId);
  const needsPartialMergeCheck =
    params.subscriber.pendingAction === 'meter' ||
    params.subscriber.pendingAction === 'balance' ||
    params.subscriber.pendingAction === 'reading';
  try {
    const snap = needsPartialMergeCheck
      ? await withServerTimeout(
          getDocFromServer(subRef),
          () => getDocFromCache(subRef),
          1800,
        ).catch(() => null)
      : null;
    const existingData =
      snap && snap.exists() ? (snap.data() as Record<string, unknown>) : null;
    const hasValidExisting = Boolean(
      existingData && String(existingData.subscriberName ?? '').trim().length >= 2,
    );

    if (hasValidExisting && params.subscriber.pendingAction === 'meter') {
      await updateDoc(subRef, {
        meterNumber: cleanMeter,
        needsMeterNumberCompletion: !cleanMeter,
        needsMeterReview: Boolean(params.subscriber.needsMeterReview),
        ...(mgrCode
          ? { managerCode: mgrCode }
          : {
              ...(params.accountantId ? { accountantId: params.accountantId } : {}),
              ...(accCode ? { accountantCode: accCode } : {}),
            }),
        updatedAt: serverTimestamp(),
      });
      return true;
    }

    if (hasValidExisting && params.subscriber.pendingAction === 'balance') {
      await updateDoc(subRef, {
        previousDebtYer: Math.max(0, Math.round(Number(params.subscriber.previousDebtYer) || 0)),
        creditBalanceYer: Math.max(0, Math.round(Number(params.subscriber.creditBalanceYer) || 0)),
        ...(mgrCode
          ? { managerCode: mgrCode }
          : colCode
            ? { collectorCode: colCode }
            : {
                ...(params.accountantId ? { accountantId: params.accountantId } : {}),
                ...(accCode ? { accountantCode: accCode } : {}),
              }),
        updatedAt: serverTimestamp(),
      });
      return true;
    }

    if (hasValidExisting && params.subscriber.pendingAction === 'reading') {
      await updateDoc(subRef, {
        previousReading: prevRd,
        currentReading: curRd,
        ...(typeof params.subscriber.previousReadingDate === 'string' &&
        params.subscriber.previousReadingDate
          ? { previousReadingDate: params.subscriber.previousReadingDate.slice(0, 40) }
          : {}),
        previousDebtYer: Math.max(0, Math.round(Number(params.subscriber.previousDebtYer) || 0)),
        ...(mgrCode ? { managerCode: mgrCode } : {}),
        ...(colCode ? { collectorCode: colCode } : {}),
        updatedAt: serverTimestamp(),
      });
      return true;
    }

    // Never allow a balance/meter repair patch to resurrect a deleted subscriber
    if (
      params.subscriber.pendingAction === 'balance' ||
      params.subscriber.pendingAction === 'meter'
    ) {
      return false;
    }
    if (params.subscriber.pendingAction === 'reading') {
      const stationSnap = await loadStationDocFromFirestore(safeStationId).catch(() => null);
      if (
        stationSnap &&
        stationSnap.foundationalExcelUploaded === false &&
        stationSnap.foundationalClearedAt &&
        (!stationSnap.foundationalExcelUploadedAt ||
          String(stationSnap.foundationalClearedAt) >= String(stationSnap.foundationalExcelUploadedAt))
      ) {
        return false;
      }
    }

    const explicitAssignedId = String(params.subscriber.assignedCollectorId ?? '')
      .trim()
      .slice(0, 128);
    const explicitColCode = normalizeCodeForHash(
      params.subscriber.collectorCode || explicitAssignedId || '',
    );

    const payload: Record<string, unknown> = {
      ...(subNum ? { subscriberNumber: subNum } : {}),
      meterNumber: cleanMeter,
      needsMeterNumberCompletion: Boolean(
        params.subscriber.needsMeterNumberCompletion ?? !cleanMeter,
      ),
      needsMeterReview: Boolean(params.subscriber.needsMeterReview),
      ...(typeof params.subscriber.previousReadingDate === 'string' &&
      params.subscriber.previousReadingDate
        ? { previousReadingDate: params.subscriber.previousReadingDate.slice(0, 40) }
        : {}),
      subscriberName: cleanName.length >= 2 ? cleanName : `مشترك ${subNum}`,
      phone: String(params.subscriber.phone ?? '').trim().slice(0, 25),
      previousReading: prevRd,
      currentReading: curRd,
      previousDebtYer: Math.max(0, Number(params.subscriber.previousDebtYer) || 0),
      creditBalanceYer: Math.max(0, Number(params.subscriber.creditBalanceYer) || 0),
      zoneStreet:
        String(params.subscriber.zoneStreet ?? '').trim().slice(0, 120) ||
        'شارع عام',
      sequenceOrder: Math.max(
        1,
        Math.min(100000, Math.round(Number(params.subscriber.sequenceOrder) || 1)),
      ),
      ...(explicitAssignedId ? { assignedCollectorId: explicitAssignedId } : {}),
      ...(params.subscriber.subscriberType === 'monthly' ||
      params.subscriber.subscriberType === 'semi_monthly'
        ? { subscriberType: params.subscriber.subscriberType }
        : {}),
      ...(params.subscriber.billingCycle === '1-30' ||
      params.subscriber.billingCycle === '1-15' ||
      params.subscriber.billingCycle === '16-30'
        ? { billingCycle: params.subscriber.billingCycle }
        : {}),
      ...(mgrCode ? { managerCode: mgrCode } : {}),
      ...(params.accountantId ? { accountantId: params.accountantId } : {}),
      ...(accCode ? { accountantCode: accCode } : {}),
      ...(explicitColCode.length >= 4
        ? { collectorCode: explicitColCode }
        : colCode.length >= 4
          ? { collectorCode: colCode }
          : {}),
      updatedAt: serverTimestamp(),
    };
    await setDoc(subRef, payload, { merge: true });
    return true;
  } catch {
    return false;
  }
}

export async function assignSubscriberCollectorInFirestore(params: {
  stationId: string;
  subscriber: Subscriber;
  collectorCode: string; // empty string unassigns
  managerCode?: string;
}): Promise<boolean> {
  const safeStationId = sanitizeVaultDocId(params.stationId);
  const subId = sanitizeVaultDocId(params.subscriber.id);
  const normCol = normalizeCodeForHash(params.collectorCode);
  const mgrCode = params.managerCode ? normalizeCodeForHash(params.managerCode) : '';
  const subRef = doc(db, 'stations', safeStationId, 'subscribers', subId);
  try {
    const snap = await withServerTimeout(
      getDocFromServer(subRef),
      () => getDocFromCache(subRef),
      3500,
    ).catch(() => null);
    const existingData =
      snap && snap.exists() ? (snap.data() as Record<string, unknown>) : null;
    if (existingData && String(existingData.subscriberName ?? '').trim().length >= 2) {
      await updateDoc(subRef, {
        assignedCollectorId: normCol,
        collectorCode: normCol.length >= 4 ? normCol : deleteField(),
        ...(mgrCode ? { managerCode: mgrCode } : {}),
        updatedAt: serverTimestamp(),
      });
      return true;
    }
    return await saveStationSubscriberToFirestore({
      stationId: safeStationId,
      subscriber: {
        ...params.subscriber,
        assignedCollectorId: normCol || undefined,
        collectorCode: normCol.length >= 4 ? normCol : undefined,
      },
      managerCode: params.managerCode,
    });
  } catch {
    return false;
  }
}

export async function updateSubscriberReadingTypeInFirestore(params: {
  stationId: string;
  subscriber: Subscriber;
  subscriberType: 'monthly' | 'semi_monthly';
  managerCode?: string;
}): Promise<boolean> {
  const safeStationId = sanitizeVaultDocId(params.stationId);
  const subId = sanitizeVaultDocId(params.subscriber.id);
  const mgrCode = params.managerCode ? normalizeCodeForHash(params.managerCode) : '';
  const billingCycle: '1-30' | '1-15' =
    params.subscriberType === 'monthly' ? '1-30' : '1-15';
  const subRef = doc(db, 'stations', safeStationId, 'subscribers', subId);
  try {
    const snap = await withServerTimeout(
      getDocFromServer(subRef),
      () => getDocFromCache(subRef),
      3500,
    ).catch(() => null);
    const existingData =
      snap && snap.exists() ? (snap.data() as Record<string, unknown>) : null;
    if (existingData && String(existingData.subscriberName ?? '').trim().length >= 2) {
      await updateDoc(subRef, {
        subscriberType: params.subscriberType,
        billingCycle,
        ...(mgrCode ? { managerCode: mgrCode } : {}),
        updatedAt: serverTimestamp(),
      });
      return true;
    }
    return await saveStationSubscriberToFirestore({
      stationId: safeStationId,
      subscriber: {
        ...params.subscriber,
        subscriberType: params.subscriberType,
        billingCycle,
      },
      managerCode: params.managerCode,
    });
  } catch {
    return false;
  }
}

export async function deleteStationSubscriberFromFirestore(params: {
  stationId: string;
  subscriberId: string;
  totalRemaining?: number;
}): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  const safeStationId = sanitizeVaultDocId(params.stationId);
  const safeSubId = sanitizeVaultDocId(params.subscriberId);
  try {
    await deleteDoc(doc(db, 'stations', safeStationId, 'subscribers', safeSubId));
    if (params.totalRemaining === 0) {
      const nowIso = new Date().toISOString();
      const stRef = doc(db, 'stations', safeStationId);
      const stSnap = await withServerTimeout(
        getDocFromServer(stRef),
        () => getDocFromCache(stRef),
        3000,
      ).catch(() => null);
      if (stSnap && stSnap.exists()) {
        const existingData = (stSnap.data() ?? {}) as Record<string, unknown>;
        await updateDoc(stRef, {
          foundationalExcelUploaded: false,
          ...(existingData.foundationalExcelUploadedAt !== undefined
            ? { foundationalExcelUploadedAt: deleteField() }
            : {}),
          foundationalClearedAt: nowIso,
          updatedAt: serverTimestamp(),
        }).catch(() => {});
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function syncStationSubscribersBatchToFirestore(params: {
  stationId: string;
  subscribers: Subscriber[];
  replaceAll?: boolean;
  managerCode?: string;
}): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  const safeStationId = sanitizeVaultDocId(params.stationId);
  const nowIso = new Date().toISOString();
  try {
    if (params.replaceAll) {
      const subsCol = collection(db, 'stations', safeStationId, 'subscribers');
      const existingSnap = await withServerTimeout(
        getDocsFromServer(subsCol),
        () => getDocsFromCache(subsCol),
        4500,
      ).catch(() => null);
      if (existingSnap && !existingSnap.empty) {
        const newIds = new Set(params.subscribers.map((s) => sanitizeVaultDocId(s.id)));
        const stale = existingSnap.docs.filter((d) => !newIds.has(d.id));
        const DEL_CHUNK = 40;
        for (let i = 0; i < stale.length; i += DEL_CHUNK) {
          await Promise.all(
            stale.slice(i, i + DEL_CHUNK).map((d) => deleteDoc(d.ref).catch(() => {})),
          );
        }
      }
    }

    const CHUNK = 30;
    for (let i = 0; i < params.subscribers.length; i += CHUNK) {
      await Promise.all(
        params.subscribers.slice(i, i + CHUNK).map((sub) =>
          saveStationSubscriberToFirestore({
            stationId: safeStationId,
            subscriber: sub,
            managerCode: params.managerCode,
          }),
        ),
      );
    }

    const stRef = doc(db, 'stations', safeStationId);
    const stSnap = await withServerTimeout(
      getDocFromServer(stRef),
      () => getDocFromCache(stRef),
      3500,
    ).catch(() => null);
    if (stSnap && stSnap.exists()) {
      const existingData = (stSnap.data() ?? {}) as Record<string, unknown>;
      await updateDoc(stRef, {
        foundationalExcelUploaded: params.subscribers.length > 0,
        ...(params.subscribers.length > 0
          ? { foundationalExcelUploadedAt: nowIso }
          : {}),
        ...(existingData.foundationalClearedAt !== undefined &&
        params.subscribers.length > 0
          ? { foundationalClearedAt: deleteField() }
          : {}),
        updatedAt: serverTimestamp(),
      }).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

export function mapSnapshotStationDoc(
  stationId: string,
  x: Record<string, unknown>,
): StationConfig {
  return {
    stationId,
    stationName: String(x.stationName ?? 'المحطة'),
    kwhPriceYer: Math.max(0, Number(x.kwhPriceYer ?? 0)),
    minimumFeeYer: Math.max(0, Number(x.minimumFeeYer ?? 0)),
    mainGeneratorKwh: Math.max(0, Number(x.mainGeneratorKwh ?? 0)),
    ...(x.zoneGeneratorKwh && typeof x.zoneGeneratorKwh === 'object'
      ? { zoneGeneratorKwh: x.zoneGeneratorKwh as Record<string, number> }
      : {}),
    ...(() => {
      const zc = sanitizeZoneCycleMap(x.zoneCycleGeneratorKwh);
      return Object.keys(zc).length > 0 ? { zoneCycleGeneratorKwh: zc } : {};
    })(),
    ...(() => {
      const zp = sanitizeNumericMap(x.zoneQuotaPercents, 100);
      return Object.keys(zp).length > 0 ? { zoneQuotaPercents: zp } : {};
    })(),
    ...(typeof x.zoneQuotaPercentsLocked === 'boolean'
      ? { zoneQuotaPercentsLocked: x.zoneQuotaPercentsLocked }
      : {}),
    ...(() => {
      const zt = sanitizeNumericMap(x.zoneCycleTotalGenKwh);
      return Object.keys(zt).length > 0 ? { zoneCycleTotalGenKwh: zt } : {};
    })(),
    ...(() => {
      const gens = sanitizeGeneratorList(x.generators);
      return gens.length > 0 ? { generators: gens } : {};
    })(),
    licenseCode: String(x.licenseCode ?? ''),
    licenseStatus: x.licenseStatus === 'suspended' ? 'suspended' : 'active',
    maxCollectors: Number(x.maxCollectors ?? 25),
    maxSubscribers: Number(x.maxSubscribers ?? 10000),
    ownerUid: String(x.ownerUid ?? 'developer_admin'),
    aiPhotoVerificationEnabled:
      typeof x.aiPhotoVerificationEnabled === 'boolean'
        ? x.aiPhotoVerificationEnabled
        : true,
    ...(typeof x.officialModeStarted === 'boolean'
      ? { officialModeStarted: x.officialModeStarted }
      : {}),
    ...(typeof x.officialModeStartedAt === 'string'
      ? { officialModeStartedAt: x.officialModeStartedAt }
      : {}),
    ...(typeof x.foundationalExcelUploaded === 'boolean'
      ? { foundationalExcelUploaded: x.foundationalExcelUploaded }
      : {}),
    ...(typeof x.foundationalExcelUploadedAt === 'string'
      ? { foundationalExcelUploadedAt: x.foundationalExcelUploadedAt }
      : {}),
    ...(typeof x.foundationalClearedAt === 'string'
      ? { foundationalClearedAt: x.foundationalClearedAt }
      : {}),
    ...(typeof x.testModeCleared === 'boolean'
      ? { testModeCleared: x.testModeCleared }
      : {}),
    updatedAt: timestampToIso(x.updatedAt),
  };
}

export function mapSnapshotSubscriberDoc(
  docId: string,
  x: Record<string, unknown>,
): Subscriber {
  const subNum =
    typeof x.subscriberNumber === 'string' && x.subscriberNumber.trim()
      ? x.subscriberNumber.trim()
      : docId.replace(/^sub_/, '');
  const assignedId =
    typeof x.assignedCollectorId === 'string' && x.assignedCollectorId.trim()
      ? x.assignedCollectorId.trim()
      : undefined;
  const colCode =
    typeof x.collectorCode === 'string' && x.collectorCode.trim()
      ? normalizeCodeForHash(x.collectorCode)
      : undefined;
  return {
    id: docId,
    subscriberNumber: subNum,
    meterNumber: String(x.meterNumber ?? ''),
    ...(typeof x.needsMeterNumberCompletion === 'boolean'
      ? { needsMeterNumberCompletion: x.needsMeterNumberCompletion }
      : {}),
    ...(typeof x.needsMeterReview === 'boolean'
      ? { needsMeterReview: x.needsMeterReview }
      : {}),
    ...(typeof x.previousReadingDate === 'string'
      ? { previousReadingDate: x.previousReadingDate }
      : {}),
    subscriberName: String(x.subscriberName ?? ''),
    phone: String(x.phone ?? ''),
    previousReading: Number(x.previousReading ?? 0),
    currentReading: Number(x.currentReading ?? x.previousReading ?? 0),
    previousDebtYer: Number(x.previousDebtYer ?? 0),
    creditBalanceYer: Number(x.creditBalanceYer ?? 0),
    zoneStreet: String(x.zoneStreet ?? 'شارع عام'),
    sequenceOrder: Number(x.sequenceOrder ?? 1),
    ...(assignedId ? { assignedCollectorId: assignedId } : {}),
    ...(colCode ? { collectorCode: colCode } : {}),
    ...(x.subscriberType === 'monthly' || x.subscriberType === 'semi_monthly'
      ? { subscriberType: x.subscriberType }
      : {}),
    ...(x.billingCycle === '1-30' || x.billingCycle === '1-15' || x.billingCycle === '16-30'
      ? { billingCycle: x.billingCycle }
      : {}),
    syncStatus: 'synced',
    updatedAt: timestampToIsoOrEmpty(x.updatedAt),
  };
}

export async function loadStationCollectorsFromFirestore(
  stationId: string,
): Promise<CollectorProfile[]> {
  try {
    const safeStationId = sanitizeVaultDocId(stationId);
    const colRef = collection(db, 'stations', safeStationId, 'collectors');
    const snap = await withServerTimeout(getDocsFromServer(colRef), () => getDocsFromCache(colRef), 3500);
    const list: CollectorProfile[] = [];
    snap.forEach((d) => {
      list.push(
        mapSnapshotCollectorProfile(d.id, d.data() as Record<string, unknown>),
      );
    });
    return list;
  } catch {
    return [];
  }
}

export async function loadStationDocFromFirestore(
  stationId: string,
): Promise<StationConfig | null> {
  try {
    const safeStationId = sanitizeVaultDocId(stationId);
    const ref = doc(db, 'stations', safeStationId);
    const snap = await withServerTimeout(getDocFromServer(ref), () => getDocFromCache(ref), 3500);
    if (!snap.exists()) return null;
    return mapSnapshotStationDoc(safeStationId, snap.data() as Record<string, unknown>);
  } catch {
    return null;
  }
}

export async function loadStationSubscribersFromFirestore(
  stationId: string,
): Promise<Subscriber[]> {
  try {
    const safeStationId = sanitizeVaultDocId(stationId);
    const colRef = collection(db, 'stations', safeStationId, 'subscribers');
    const snap = await withServerTimeout(getDocsFromServer(colRef), () => getDocsFromCache(colRef), 4500);
    const list: Subscriber[] = [];
    snap.forEach((d) => {
      const mapped = mapSnapshotSubscriberDoc(d.id, d.data() as Record<string, unknown>);
      if (mapped.subscriberName.trim()) {
        list.push(mapped);
      }
    });
    return list;
  } catch {
    return [];
  }
}

// Single lock to prevent overlapping realtime sync processing
let _isSyncing = false;

export function getRealtimeSyncActiveLock(): boolean {
  return _isSyncing;
}

export interface RealtimeSyncSubscriptionParams {
  role: 'admin' | 'manager' | 'collector' | 'accountant';
  stationId?: string;
  collectorCode?: string;
  accountantId?: string;
  onTariffUpdate?: (tariff: StationTariffSettings) => void;
  onActivityUpdate?: (activity: {
    readings?: MeterReading[];
    receipts?: PaymentReceipt[];
    alerts?: ManagerAlert[];
    collectorLocations?: CollectorLocationRecord[];
    collectors?: CollectorProfile[];
    subscribers?: Subscriber[];
    station?: StationConfig;
    payments?: StationPaymentRecord[];
    ledger?: LedgerEntry[];
  }) => void;
  onCollectorAccessUpdate?: (update: {
    active: boolean;
    permissionMode: CollectorPermissionMode;
    permissions: CollectorPermissions;
    updatedAt?: string;
  }) => void;
  onCollectorSuspended?: (reason: string) => void;
  onAccountantSuspended?: (reason: string) => void;
  onAdminCloudChanged?: () => void;
}

export function subscribeRoleRealtimeSync(
  params: RealtimeSyncSubscriptionParams,
): Unsubscribe {
  const unsubscribers: Unsubscribe[] = [];
  let closed = false;

  const runGuarded = (fn: () => void) => {
    if (closed || _isSyncing) return;
    _isSyncing = true;
    try {
      fn();
    } finally {
      _isSyncing = false;
    }
  };

  if (params.role === 'admin') {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const triggerAdminChange = () => {
      if (closed || isAdminMutationPaused()) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (closed || isAdminMutationPaused()) return;
        runGuarded(() => {
          params.onAdminCloudChanged?.();
        });
      }, 350);
    };

    unsubscribers.push(
      onSnapshot(
        doc(db, 'adminVault', 'meta'),
        () => triggerAdminChange(),
        () => {},
      ),
    );
    unsubscribers.push(
      onSnapshot(
        collection(db, 'codes'),
        () => triggerAdminChange(),
        () => {},
      ),
    );
    unsubscribers.push(
      onSnapshot(
        collection(db, 'stations'),
        () => triggerAdminChange(),
        () => {},
      ),
    );

    return () => {
      closed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubscribers.forEach((u) => {
        try {
          u();
        } catch {
          // ignore
        }
      });
    };
  }

  if (!params.stationId) {
    return () => {
      closed = true;
    };
  }

  const safeStationId = sanitizeVaultDocId(params.stationId);

  let pendingActivity: Parameters<NonNullable<RealtimeSyncSubscriptionParams['onActivityUpdate']>>[0] = {};
  let activityFlushTimer: ReturnType<typeof setTimeout> | null = null;

  const enqueueActivityUpdate = (
    partial: Parameters<NonNullable<RealtimeSyncSubscriptionParams['onActivityUpdate']>>[0],
  ) => {
    if (closed) return;
    pendingActivity = {
      ...pendingActivity,
      ...partial,
    };
    if (activityFlushTimer) clearTimeout(activityFlushTimer);
    activityFlushTimer = setTimeout(() => {
      activityFlushTimer = null;
      if (closed) return;
      const payload = pendingActivity;
      pendingActivity = {};
      runGuarded(() => {
        params.onActivityUpdate?.(payload);
      });
    }, 180);
  };

  unsubscribers.push(() => {
    if (activityFlushTimer) {
      clearTimeout(activityFlushTimer);
      activityFlushTimer = null;
    }
    pendingActivity = {};
  });

  // 1. Live Tariff settings listener (Manager -> Collector & Manager)
  unsubscribers.push(
    onSnapshot(
      doc(db, 'stations', safeStationId, 'settings', 'tariff'),
      (snap) => {
        if (!snap.exists()) return;
        const tariff = mapSnapshotTariffSettings(snap.data() as Record<string, unknown>);
        runGuarded(() => {
          params.onTariffUpdate?.(tariff);
        });
      },
      () => {},
    ),
  );

  // 2. Readings live listener
  unsubscribers.push(
    onSnapshot(
      collection(db, 'stations', safeStationId, 'readings'),
      (snap) => {
        const readings: MeterReading[] = [];
        snap.forEach((d) =>
          readings.push(mapSnapshotReading(d.id, d.data() as Record<string, unknown>)),
        );
        readings.sort((a, b) =>
          compareChronologicalAsc(a.recordedAt, b.recordedAt, undefined, undefined, a.id, b.id),
        );
        enqueueActivityUpdate({ readings });
      },
      () => {},
    ),
  );

  // 3. Receipts live listener
  unsubscribers.push(
    onSnapshot(
      collection(db, 'stations', safeStationId, 'receipts'),
      (snap) => {
        const receipts: PaymentReceipt[] = [];
        snap.forEach((d) =>
          receipts.push(mapSnapshotReceipt(d.id, d.data() as Record<string, unknown>)),
        );
        receipts.sort((a, b) =>
          compareChronologicalAsc(a.paidAt, b.paidAt, getRecordReceiptSeq(a), getRecordReceiptSeq(b), a.id, b.id),
        );
        enqueueActivityUpdate({ receipts });
      },
      () => {},
    ),
  );

  // 4. Alerts live listener
  unsubscribers.push(
    onSnapshot(
      collection(db, 'stations', safeStationId, 'alerts'),
      (snap) => {
        const alerts: ManagerAlert[] = [];
        snap.forEach((d) =>
          alerts.push(
            mapSnapshotAlert(d.id, safeStationId, d.data() as Record<string, unknown>),
          ),
        );
        alerts.sort((a, b) =>
          compareChronologicalAsc(a.createdAt, b.createdAt, undefined, undefined, a.id, b.id),
        );
        enqueueActivityUpdate({ alerts });
      },
      () => {},
    ),
  );

  // 5. Collector GPS locations live listener
  unsubscribers.push(
    onSnapshot(
      collection(db, 'stations', safeStationId, 'collectorLocations'),
      (snap) => {
        const collectorLocations: CollectorLocationRecord[] = [];
        snap.forEach((d) =>
          collectorLocations.push(
            mapSnapshotLocation(d.id, d.data() as Record<string, unknown>),
          ),
        );
        collectorLocations.sort((a, b) =>
          compareChronologicalAsc(a.updatedAt, b.updatedAt, undefined, undefined, a.collectorCode, b.collectorCode),
        );
        enqueueActivityUpdate({ collectorLocations });
      },
      () => {},
    ),
  );

  // 6. Manager & Accountant collectors list live listener
  if (params.role === 'manager' || params.role === 'accountant') {
    unsubscribers.push(
      onSnapshot(
        collection(db, 'stations', safeStationId, 'collectors'),
        (snap) => {
          const collectors: CollectorProfile[] = [];
          snap.forEach((d) =>
            collectors.push(
              mapSnapshotCollectorProfile(d.id, d.data() as Record<string, unknown>),
            ),
          );
          if (collectors.length > 0) {
            enqueueActivityUpdate({ collectors });
          }
        },
        () => {},
      ),
    );
  }

  // 6b. Station doc & Subscribers live listeners (syncs official mode flags, manual payments, meter replacements)
  unsubscribers.push(
    onSnapshot(
      doc(db, 'stations', safeStationId),
      (snap) => {
        if (!snap.exists()) return;
        const station = mapSnapshotStationDoc(
          safeStationId,
          snap.data() as Record<string, unknown>,
        );
        enqueueActivityUpdate({ station });
      },
      () => {},
    ),
  );

  unsubscribers.push(
    onSnapshot(
      collection(db, 'stations', safeStationId, 'subscribers'),
      (snap) => {
        const subscribers: Subscriber[] = [];
        snap.forEach((d) => {
          const mapped = mapSnapshotSubscriberDoc(d.id, d.data() as Record<string, unknown>);
          if (mapped.subscriberName.trim()) {
            subscribers.push(mapped);
          }
        });
        enqueueActivityUpdate({ subscribers });
      },
      () => {},
    ),
  );

  // 6c. Payments & Ledger live listeners (reflects reversals and manual payments across all panels)
  unsubscribers.push(
    onSnapshot(
      collection(db, 'stations', safeStationId, 'payments'),
      (snap) => {
        const payments: StationPaymentRecord[] = [];
        snap.forEach((d) => {
          const mapped = mapFirestorePaymentDoc(
            d.id,
            safeStationId,
            d.data() as Record<string, unknown>,
          );
          if (!mapped.isTest) {
            payments.push(mapped);
          }
        });
        payments.sort((a, b) =>
          compareChronologicalAsc(a.paidAt, b.paidAt, getRecordReceiptSeq(a), getRecordReceiptSeq(b), a.id, b.id),
        );
        enqueueActivityUpdate({ payments });
      },
      () => {},
    ),
  );

  unsubscribers.push(
    onSnapshot(
      collection(db, 'stations', safeStationId, 'ledger'),
      (snap) => {
        const ledger: LedgerEntry[] = [];
        snap.forEach((d) => {
          const mapped = mapFirestoreLedgerDoc(
            d.id,
            safeStationId,
            d.data() as Record<string, unknown>,
          );
          if (!mapped.isTest) {
            ledger.push(mapped);
          }
        });
        ledger.sort((a, b) =>
          compareChronologicalAsc(a.date || a.createdAt, b.date || b.createdAt, undefined, undefined, a.id, b.id),
        );
        enqueueActivityUpdate({ ledger });
      },
      () => {},
    ),
  );

  // 7. Collector live permission + suspension listener
  if (params.role === 'collector' && params.collectorCode) {
    const code = normalizeCodeForHash(params.collectorCode);
    const handleAccessDoc = (x: Record<string, unknown> | undefined) => {
      if (!x) return;
      const mode = resolveCollectorPermissionMode(
        x.active !== false,
        (x.permissions as Partial<CollectorPermissions>) ?? undefined,
        typeof x.permission === 'string'
          ? (x.permission as CollectorPermissionMode)
          : typeof x.permissionMode === 'string'
            ? (x.permissionMode as CollectorPermissionMode)
            : undefined,
      );
      const preset = applyCollectorPermissionMode(mode);
      const updatedAt = timestampToIso(x.updatedAt);
      runGuarded(() => {
        params.onCollectorAccessUpdate?.({
          active: preset.active,
          permissionMode: mode,
          permissions: preset.permissions,
          updatedAt,
        });
        if (!preset.active || mode === 'suspended') {
          params.onCollectorSuspended?.('تم إيقاف حسابك من قبل المدير، راجع مدير المحطة');
        }
      });
    };

    unsubscribers.push(
      onSnapshot(
        doc(db, 'stations', safeStationId, 'collectors', code),
        (snap) => {
          if (snap.exists()) {
            handleAccessDoc(snap.data() as Record<string, unknown>);
          }
        },
        () => {},
      ),
    );

    unsubscribers.push(
      onSnapshot(
        doc(db, 'codes', code),
        (snap) => {
          if (snap.exists()) {
            const x = snap.data() as Record<string, unknown>;
            if (x.active === false) {
              runGuarded(() => {
                params.onCollectorSuspended?.('تم إيقاف حسابك من قبل المدير، راجع مدير المحطة');
              });
            }
          }
        },
        () => {},
      ),
    );
  }

  // 8. Accountant live suspension listener (both profile doc & optional activation code doc)
  if (params.role === 'accountant' && params.accountantId) {
    unsubscribers.push(
      onSnapshot(
        doc(db, 'stations', safeStationId, 'accountants', params.accountantId),
        (snap) => {
          if (snap.exists() && snap.data().active === false) {
            runGuarded(() => {
              params.onAccountantSuspended?.('تم إيقاف حسابك من قبل المدير، راجع مدير المحطة');
            });
          }
        },
        () => {},
      ),
    );
    if (params.collectorCode) {
      const accCode = normalizeCodeForHash(params.collectorCode);
      unsubscribers.push(
        onSnapshot(
          doc(db, 'codes', accCode),
          (snap) => {
            if (snap.exists() && snap.data().active === false) {
              runGuarded(() => {
                params.onAccountantSuspended?.('تم إيقاف حسابك من قبل المدير، راجع مدير المحطة');
              });
            }
          },
          () => {},
        ),
      );
    }
  }

  return () => {
    closed = true;
    unsubscribers.forEach((u) => {
      try {
        u();
      } catch {
        // ignore
      }
    });
  };
}


