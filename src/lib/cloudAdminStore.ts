import { deleteDoc, doc, setDoc } from 'firebase/firestore';
import { auth, db, isAuthorizedAdminUser } from './firebase';

import {
  clearDeletedCodeTombstone,
  deleteAccessCodeFromFirestore,
  deleteStationSubscriberFromFirestore,
  loadAdminStoreFromFirestore,
  loadDeletedCodeTombstones,
  loadStationCloudActivityFromFirestore,
  loadStationDocFromFirestore,
  loadStationSubscribersFromFirestore,
  mergeCloudActivityIntoAdminBackup,
  recordDeletedCodeTombstone,
  runWithAdminMutationLock,
  saveAccessCodeToFirestore,
  saveAdminStoreToFirestore,
  saveStationSubscriberToFirestore,
  syncStationSubscribersBatchToFirestore,
  filterCodesByTombstones,
  type AdminStoreBackupPayload,
} from './firestoreBackup';
import {
  mergeAlertLists,
  mergeSubscriberRecords,
  reconcileSubscribersWithFullLedger,
} from './reconcileStation';
import { idbDel, idbGet, idbSet } from './indexedDbCache';
import type {
  AccessCodeRecord,
  CollectorLocationRecord,
  CollectorPermissions,
  DieselExpenseEntry,
  LedgerEntry,
  ManagerAlert,
  MeterReading,
  PaymentReceipt,
  StationConfig,
  StationPaymentRecord,
  Subscriber,
} from '../types/station';

export const CLOUD_ADMIN_TOKEN = 'firebase_admin_cloud';
const CLOUD_VAULT_CACHE_KEY = 'cloud_admin_vault_cache_v1';

export interface CloudStationBucket {
  subscribers: Record<string, Subscriber>;
  readings: Record<string, MeterReading>;
  receipts: Record<string, PaymentReceipt>;
  alerts: Record<string, ManagerAlert>;
  expenses: Record<string, DieselExpenseEntry>;
  collectorLocations: Record<string, CollectorLocationRecord>;
  payments: Record<string, StationPaymentRecord>;
  ledger: Record<string, LedgerEntry>;
}

export interface CloudAdminVault {
  stations: Record<string, StationConfig>;
  codes: Record<string, AccessCodeRecord>;
  stationData: Record<string, CloudStationBucket>;
}

export function isCloudAdminToken(token?: string | null): boolean {
  return token === CLOUD_ADMIN_TOKEN;
}

export function canUseCloudAdminFallback(): boolean {
  return true;
}

export async function clearCloudVaultLocalCache(): Promise<void> {
  await idbDel(CLOUD_VAULT_CACHE_KEY);
}

function isVaultNonEmpty(vault: CloudAdminVault | null | undefined): boolean {
  if (!vault) return false;
  return (
    Object.keys(vault.stations ?? {}).length > 0 ||
    Object.keys(vault.codes ?? {}).length > 0
  );
}

function isPermissionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err ?? '').toLowerCase();
  return (
    msg.includes('permission-denied') ||
    msg.includes('insufficient permissions') ||
    msg.includes('google')
  );
}

function emptyBucket(): CloudStationBucket {
  return {
    subscribers: {},
    readings: {},
    receipts: {},
    alerts: {},
    expenses: {},
    collectorLocations: {},
    payments: {},
    ledger: {},
  };
}

function normalizeBucket(raw: unknown): CloudStationBucket {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Partial<CloudStationBucket>;
  return {
    subscribers: b.subscribers && typeof b.subscribers === 'object' ? { ...b.subscribers } : {},
    readings: b.readings && typeof b.readings === 'object' ? { ...b.readings } : {},
    receipts: b.receipts && typeof b.receipts === 'object' ? { ...b.receipts } : {},
    alerts: b.alerts && typeof b.alerts === 'object' ? { ...b.alerts } : {},
    expenses: b.expenses && typeof b.expenses === 'object' ? { ...b.expenses } : {},
    collectorLocations:
      b.collectorLocations && typeof b.collectorLocations === 'object'
        ? { ...b.collectorLocations }
        : {},
    payments: b.payments && typeof b.payments === 'object' ? { ...b.payments } : {},
    ledger: b.ledger && typeof b.ledger === 'object' ? { ...b.ledger } : {},
  };
}

function normalizeVault(payload?: AdminStoreBackupPayload | null): CloudAdminVault {
  const stations = { ...(payload?.stations ?? {}) };
  const codes = { ...(payload?.codes ?? {}) };
  const rawData = payload?.stationData ?? {};
  const stationData: Record<string, CloudStationBucket> = {};
  for (const [sid, bucket] of Object.entries(rawData)) {
    stationData[sid] = normalizeBucket(bucket);
  }
  for (const sid of Object.keys(stations)) {
    if (!stationData[sid]) {
      stationData[sid] = emptyBucket();
    }
  }
  return { stations, codes, stationData };
}

async function loadCloudVault(forceServer = false): Promise<CloudAdminVault> {
  if (forceServer) {
    await idbDel(CLOUD_VAULT_CACHE_KEY);
  }

  try {
    const snap = await loadAdminStoreFromFirestore(true).catch(() => null);
    if (snap) {
      const enriched = await mergeCloudActivityIntoAdminBackup(snap.backup).catch(
        () => snap.backup,
      );
      const vault = normalizeVault(enriched);
      if (isVaultNonEmpty(vault)) {
        await idbSet(CLOUD_VAULT_CACHE_KEY, vault);
      }
      return vault;
    }
  } catch {
    // fallback to cache
  }

  const cached = await idbGet<CloudAdminVault>(CLOUD_VAULT_CACHE_KEY);
  if (isVaultNonEmpty(cached)) {
    return normalizeVault(cached);
  }
  return normalizeVault(null);
}

async function saveCloudVault(
  vault: CloudAdminVault,
  options?: { allowEmptyOverwrite?: boolean },
): Promise<void> {
  if (isVaultNonEmpty(vault) || options?.allowEmptyOverwrite) {
    await idbSet(CLOUD_VAULT_CACHE_KEY, vault);
  }
  await saveAdminStoreToFirestore(vault, options).catch(() => false);
}

function normalizeCode(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '');
}

function normalizeId(raw: string): string {
  const clean = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 120);
  return clean || `id_${Date.now()}`;
}

function getClearCutoff(st?: StationConfig | null): string {
  if (!st || st.foundationalExcelUploaded !== false || !st.foundationalClearedAt) {
    return '';
  }
  const clr = String(st.foundationalClearedAt);
  const up = String(st.foundationalExcelUploadedAt ?? '');
  if (up && up > clr) return '';
  return clr;
}

function isAfterClear(ts: unknown, cutoff: string): boolean {
  if (!cutoff) return true;
  if (typeof ts !== 'string' || !ts) return false;
  return ts > cutoff;
}

function pickNewerStationConfig(
  base?: StationConfig | null,
  incoming?: StationConfig | null,
): StationConfig | undefined {
  if (!base) return incoming ?? undefined;
  if (!incoming) return base;
  const baseTs = String(
    base.updatedAt ||
      base.foundationalClearedAt ||
      base.foundationalExcelUploadedAt ||
      '',
  );
  const incTs = String(
    incoming.updatedAt ||
      incoming.foundationalClearedAt ||
      incoming.foundationalExcelUploadedAt ||
      '',
  );
  if (incTs && (!baseTs || incTs >= baseTs)) {
    return { ...base, ...incoming };
  }
  return base;
}

function generateSecureCode(
  role: 'manager' | 'collector' | 'accountant',
  existingCodes: Record<string, AccessCodeRecord>,
): string {
  const prefix = role === 'manager' ? 'MGR' : role === 'accountant' ? 'ACC' : 'COL';
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const block = () => {
    const bytes = new Uint8Array(4);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => chars[b % chars.length]).join('');
  };
  let candidate = `${prefix}-${block()}-${block()}`;
  while (existingCodes[candidate]) {
    candidate = `${prefix}-${block()}-${block()}`;
  }
  return candidate;
}

function enrichStationCounts(
  station: StationConfig,
  bucket?: CloudStationBucket,
): StationConfig {
  return {
    ...station,
    subscriberCount: Object.keys(bucket?.subscribers ?? {}).length,
    readingCount: Object.keys(bucket?.readings ?? {}).length,
    receiptCount: Object.keys(bucket?.receipts ?? {}).length,
  };
}

export async function cloudAdminOverview(forceServer = false): Promise<{
  stations: StationConfig[];
  codes: AccessCodeRecord[];
}> {
  const vault = await loadCloudVault(forceServer);
  const stations = Object.values(vault.stations).map((st) =>
    enrichStationCounts(st, vault.stationData[st.stationId]),
  );
  const codes = Object.values(vault.codes).sort((a, b) =>
    String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')),
  );
  return { stations, codes };
}

export async function cloudAdminLookupAccessCode(codeInput: string): Promise<{
  access: AccessCodeRecord;
  station: StationConfig;
  collectors: AccessCodeRecord[];
  bucket: CloudStationBucket;
} | null> {
  const code = normalizeCode(codeInput);
  if (code.length < 4) return null;
  const cached = await idbGet<CloudAdminVault>(CLOUD_VAULT_CACHE_KEY);
  if (!cached) return null;
  const vault = normalizeVault(cached);
  const access = vault.codes[code];
  if (!access) return null;
  const station = vault.stations[access.stationId];
  if (!station) return null;
  const collectors = Object.values(vault.codes).filter(
    (c) => c.stationId === station.stationId && c.role === 'collector',
  );
  const bucket = vault.stationData[station.stationId] ?? emptyBucket();
  return { access, station, collectors, bucket };
}

export async function cloudAdminCreateStation(params: {
  stationName: string;
  kwhPriceYer?: number;
  maxCollectors?: number;
  maxSubscribers?: number;
}): Promise<{ station: StationConfig }> {
  const vault = await loadCloudVault();
  const now = new Date().toISOString();
  const stationId = `st_${Date.now().toString(36)}_${Math.floor(Math.random() * 900 + 100)}`;
  const parsedKwh = Number(params.kwhPriceYer);
  const kwhPriceYer =
    params.kwhPriceYer !== undefined && Number.isFinite(parsedKwh) && parsedKwh >= 0
      ? parsedKwh
      : 0;
  const station: StationConfig = {
    stationId,
    stationName: params.stationName.trim(),
    kwhPriceYer,
    minimumFeeYer: 0,
    mainGeneratorKwh: 0,
    licenseCode: '',
    licenseStatus: 'active',
    maxCollectors: Number(params.maxCollectors ?? 25) || 25,
    maxSubscribers: Number(params.maxSubscribers ?? 10000) || 10000,
    ownerUid: 'developer_admin',
    aiPhotoVerificationEnabled: true,
    updatedAt: now,
  };
  vault.stations[stationId] = station;
  vault.stationData[stationId] = emptyBucket();
  await saveCloudVault(vault);
  return { station: enrichStationCounts(station, vault.stationData[stationId]) };
}

export async function cloudAdminToggleStationStatus(
  stationId: string,
  licenseStatus: 'active' | 'suspended',
): Promise<{ station: StationConfig }> {
  const vault = await loadCloudVault();
  const st = vault.stations[stationId];
  if (!st) throw new Error('المحطة غير موجودة.');
  const updated: StationConfig = {
    ...st,
    licenseStatus,
    updatedAt: new Date().toISOString(),
  };
  vault.stations[stationId] = updated;
  await saveCloudVault(vault);
  return { station: enrichStationCounts(updated, vault.stationData[stationId]) };
}

export async function cloudAdminToggleAiVerification(
  stationId: string,
  enabled: boolean,
): Promise<{ station: StationConfig }> {
  const vault = await loadCloudVault();
  const st = vault.stations[stationId];
  if (!st) throw new Error('المحطة غير موجودة.');
  const now = new Date().toISOString();
  const updated: StationConfig = {
    ...st,
    aiPhotoVerificationEnabled: enabled,
    aiPhotoVerificationSealed: enabled ? `CLOUD-ADMIN-SEAL:${stationId}` : undefined,
    aiPhotoVerificationSealedAt: enabled ? now : undefined,
    updatedAt: now,
  };
  vault.stations[stationId] = updated;
  await saveCloudVault(vault);
  return { station: enrichStationCounts(updated, vault.stationData[stationId]) };
}

export async function cloudAdminGenerateAccessCode(params: {
  name: string;
  role: 'manager' | 'collector' | 'accountant';
  stationId?: string;
  newStationName?: string;
  phone?: string;
  assignedZones?: string[];
  permissions?: CollectorPermissions;
  customCode?: string;
}): Promise<{ codeRecord: AccessCodeRecord; station: StationConfig }> {
  return runWithAdminMutationLock(async () => {
    const vault = await loadCloudVault();
    const now = new Date().toISOString();

    let stationId = params.stationId?.trim() || '';
    let station = stationId ? vault.stations[stationId] : undefined;

    if (!station) {
      const newName = (params.newStationName || '').trim();
      if (newName.length < 2) {
        throw new Error('يرجى اختيار محطة قائمة أو كتابة اسم محطة جديدة.');
      }
      stationId = `st_${Date.now().toString(36)}_${Math.floor(Math.random() * 900 + 100)}`;
      station = {
        stationId,
        stationName: newName,
        kwhPriceYer: 0,
        minimumFeeYer: 0,
        mainGeneratorKwh: 0,
        licenseCode: '',
        licenseStatus: 'active',
        maxCollectors: 25,
        maxSubscribers: 10000,
        ownerUid: 'developer_admin',
        aiPhotoVerificationEnabled: true,
        updatedAt: now,
      };
      vault.stations[stationId] = station;
      vault.stationData[stationId] = emptyBucket();
    }

    const code = params.customCode?.trim()
      ? normalizeCode(params.customCode)
      : generateSecureCode(params.role, vault.codes);

    if (code.length < 4) {
      throw new Error('الكود المخصص يجب أن لا يقل عن 4 أحرف/أرقام.');
    }
    if (vault.codes[code]) {
      throw new Error(`الكود (${code}) مستخدم بالفعل، اختر كوداً آخر.`);
    }

    if (params.role === 'manager' && !station.licenseCode) {
      station.licenseCode = code;
      vault.stations[stationId] = { ...station, updatedAt: now };
    }

    const accId =
      params.role === 'accountant'
        ? `acc_code_${code}`
        : undefined;

    const codeRecord: AccessCodeRecord = {
      code,
      role: params.role,
      name: params.name.trim(),
      phone: (params.phone || '').trim() || '770000000',
      stationId,
      stationName: station.stationName,
      assignedZones: params.assignedZones ?? [],
      permissions:
        params.role === 'manager'
          ? {
              canRecordReadings: true,
              canCollectCash: true,
              canSendInvoices: true,
              canViewDebts: true,
            }
          : params.role === 'accountant'
          ? {
              canRecordReadings: false,
              canCollectCash: true,
              canSendInvoices: true,
              canViewDebts: true,
            }
          : params.permissions ?? {
              canRecordReadings: true,
              canCollectCash: true,
              canSendInvoices: true,
              canViewDebts: true,
            },
      active: true,
      createdBy: 'developer_admin',
      ...(accId ? { accountantId: accId } : {}),
      pinResetAt: null,
      createdAt: now,
      updatedAt: now,
    };

    vault.codes[code] = codeRecord;
    await clearDeletedCodeTombstone(code);

    if (params.role === 'accountant' && accId) {
      const accPayload = {
        id: accId,
        stationId,
        stationName: station.stationName,
        name: params.name.trim(),
        phone: (params.phone || '').trim() || '770000000',
        active: true,
        activationCode: code,
        createdBy: 'developer_admin',
        createdAt: now,
        updatedAt: now,
      };
      await setDoc(doc(db, 'stations', stationId, 'accountants', accId), accPayload, { merge: true }).catch(() => {});
    }

    await saveAccessCodeToFirestore(codeRecord).catch(() => false);
    await saveCloudVault(vault);
    return {
      codeRecord,
      station: enrichStationCounts(vault.stations[stationId], vault.stationData[stationId]),
    };
  });
}

export async function cloudAdminToggleAccessCode(
  codeInput: string,
  updates: {
    active?: boolean;
    permissions?: CollectorPermissions;
    assignedZones?: string[];
  },
): Promise<{ codeRecord: AccessCodeRecord }> {
  return runWithAdminMutationLock(async () => {
    const vault = await loadCloudVault();
    const code = normalizeCode(codeInput);
    const existing = vault.codes[code];
    if (!existing) throw new Error('كود التفعيل غير موجود.');

    const updated: AccessCodeRecord = {
      ...existing,
      ...(typeof updates.active === 'boolean' ? { active: updates.active } : {}),
      ...(updates.permissions ? { permissions: updates.permissions } : {}),
      ...(Array.isArray(updates.assignedZones)
        ? { assignedZones: updates.assignedZones }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    vault.codes[code] = updated;
    await saveAccessCodeToFirestore(updated).catch(() => false);
    if (updated.role === 'accountant' && updated.accountantId) {
      await setDoc(
        doc(db, 'stations', updated.stationId, 'accountants', updated.accountantId),
        { active: updated.active, updatedAt: updated.updatedAt },
        { merge: true },
      ).catch(() => {});
    }
    await saveCloudVault(vault);
    return { codeRecord: updated };
  });
}

export async function cloudAdminResetCodePin(
  codeInput: string,
): Promise<{ codeRecord: AccessCodeRecord }> {
  return runWithAdminMutationLock(async () => {
    const vault = await loadCloudVault();
    const code = normalizeCode(codeInput);
    const existing = vault.codes[code];
    if (!existing) throw new Error('كود التفعيل غير موجود.');

    const now = new Date().toISOString();
    const updated: AccessCodeRecord = {
      ...existing,
      pinResetAt: now,
      updatedAt: now,
    };
    vault.codes[code] = updated;
    await saveAccessCodeToFirestore(updated).catch(() => false);
    await saveCloudVault(vault);
    return { codeRecord: updated };
  });
}

export async function cloudAdminDeleteAccessCode(
  codeInput: string,
): Promise<{ deleted: boolean; code: string }> {
  return runWithAdminMutationLock(async () => {
    const vault = await loadCloudVault();
    const code = normalizeCode(codeInput);
    const existing = vault.codes[code];
    if (!existing) throw new Error('كود التفعيل غير موجود.');

    await recordDeletedCodeTombstone(code);
    delete vault.codes[code];

    await Promise.all([
      deleteAccessCodeFromFirestore(code, existing).catch(() => {}),
      saveCloudVault(vault, { allowEmptyOverwrite: true }),
    ]);
    return { deleted: true, code };
  });
}

function parseValidRealSubNum(raw: unknown): string {
  const digits = String(raw ?? '')
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/\.0+$/, '')
    .trim();
  if (!digits) {
    throw new Error('رقم المشترك مطلوب ولا يمكن أن يكون فارغاً.');
  }
  if (!/^\d+$/.test(digits)) {
    throw new Error(`رقم المشترك غير صالح (${digits}). يجب أن يكون رقماً صحيحاً من 1 إلى 8999.`);
  }
  const n = Number(digits);
  if (n >= 9001 && n <= 9020) {
    throw new Error(`الرقم ${n} مخصص لوضع التجربة فقط (9001–9020).`);
  }
  if (!Number.isInteger(n) || n < 1 || n > 8999) {
    throw new Error(`رقم المشترك (${n}) خارج النطاق المسموح (1 إلى 8999).`);
  }
  return String(n);
}

export async function cloudAdminUploadSubscribersChunked(params: {
  stationId: string;
  subscribers: Subscriber[];
  replaceAll?: boolean;
  onProgress?: (uploaded: number, total: number) => void;
}): Promise<{ totalSubscribers: number }> {
  const vault = await loadCloudVault();
  if (!vault.stations[params.stationId]) {
    throw new Error('المحطة غير موجودة.');
  }
  const bucket = vault.stationData[params.stationId] ?? emptyBucket();
  if (params.replaceAll) {
    bucket.subscribers = {};
  }

  const total = params.subscribers.length;
  const now = new Date().toISOString();
  const seenInBatch = new Set<string>();
  for (let i = 0; i < total; i++) {
    const sub = params.subscribers[i];
    const subNum = parseValidRealSubNum(
      sub.subscriberNumber || sub.id?.replace(/^sub_/, ''),
    );
    if (seenInBatch.has(subNum)) {
      throw new Error(`رقم المشترك (${subNum}) مكرر في الملف.`);
    }
    seenInBatch.add(subNum);
    const id = normalizeId(`sub_${subNum}`);
    bucket.subscribers[id] = {
      ...sub,
      id,
      subscriberNumber: subNum,
      meterNumber: (sub.meterNumber || '').trim(),
      syncStatus: 'synced',
      updatedAt: sub.updatedAt || now,
    };
  }

  vault.stationData[params.stationId] = bucket;
  const stationRec = vault.stations[params.stationId];
  const mgrCode = Object.values(vault.codes).find(
    (c) => c.stationId === params.stationId && c.role === 'manager' && c.active,
  )?.code;
  const uploadedSubs = Object.values(bucket.subscribers);
  if (stationRec && uploadedSubs.length > 0) {
    vault.stations[params.stationId] = {
      ...stationRec,
      officialModeStarted: true,
      testModeCleared: true,
      foundationalExcelUploaded: true,
      foundationalExcelUploadedAt: now,
      foundationalClearedAt: undefined,
      updatedAt: now,
    };
  }
  await syncStationSubscribersBatchToFirestore({
    stationId: params.stationId,
    subscribers: uploadedSubs,
    replaceAll: Boolean(params.replaceAll),
    managerCode: mgrCode,
  }).catch(() => false);
  await saveCloudVault(vault);
  params.onProgress?.(total, total);
  return { totalSubscribers: Object.keys(bucket.subscribers).length };
}

export async function cloudAdminFetchStationSubscribers(
  stationId: string,
): Promise<Subscriber[]> {
  const vault = await loadCloudVault(true);
  const bucket = vault.stationData[stationId] ?? emptyBucket();
  let liveSubs: Subscriber[] = [];
  let liveActivity: Awaited<ReturnType<typeof loadStationCloudActivityFromFirestore>> | null = null;
  let fsStation: StationConfig | null = null;
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    [liveSubs, liveActivity, fsStation] = await Promise.all([
      loadStationSubscribersFromFirestore(stationId).catch(() => []),
      loadStationCloudActivityFromFirestore(stationId).catch(() => null),
      loadStationDocFromFirestore(stationId).catch(() => null),
    ]);
  }
  const effectiveStation = pickNewerStationConfig(vault.stations[stationId], fsStation);
  const clearCutoff = getClearCutoff(effectiveStation);

  const mergedMap: Record<string, Subscriber> = {};
  for (const [id, s] of Object.entries(bucket.subscribers)) {
    if (s && isAfterClear(s.updatedAt, clearCutoff)) {
      mergedMap[id] = s;
    }
  }
  for (const s of liveSubs) {
    if (isAfterClear(s.updatedAt, clearCutoff)) {
      mergedMap[s.id] = mergeSubscriberRecords(mergedMap[s.id], s);
    }
  }
  const readingsMap: Record<string, MeterReading> = {};
  for (const [id, r] of Object.entries(bucket.readings)) {
    if (r && isAfterClear(r.recordedAt, clearCutoff)) readingsMap[id] = r;
  }
  for (const r of liveActivity?.readings ?? []) {
    if (isAfterClear(r.recordedAt, clearCutoff)) readingsMap[r.id] = r;
  }
  const receiptsMap: Record<string, PaymentReceipt> = {};
  for (const [id, rc] of Object.entries(bucket.receipts)) {
    if (rc && isAfterClear(rc.paidAt, clearCutoff)) receiptsMap[id] = rc;
  }
  for (const rc of liveActivity?.receipts ?? []) {
    if (isAfterClear(rc.paidAt, clearCutoff)) receiptsMap[rc.id] = rc;
  }
  const paymentsMap: Record<string, StationPaymentRecord> = {};
  for (const [id, p] of Object.entries(bucket.payments)) {
    if (p && !p.isTest && isAfterClear(p.paidAt, clearCutoff)) paymentsMap[id] = p;
  }
  for (const p of liveActivity?.payments ?? []) {
    if (!p.isTest && isAfterClear(p.paidAt, clearCutoff)) paymentsMap[p.id] = p;
  }
  const ledgerMap: Record<string, LedgerEntry> = {};
  for (const [id, l] of Object.entries(bucket.ledger)) {
    if (l && !l.isTest && isAfterClear(l.createdAt || l.date, clearCutoff)) ledgerMap[id] = l;
  }
  for (const l of liveActivity?.ledger ?? []) {
    if (!l.isTest && isAfterClear(l.createdAt || l.date, clearCutoff)) ledgerMap[l.id] = l;
  }

  return reconcileSubscribersWithFullLedger({
    subscribers: Object.values(mergedMap).map((s) => ({
      ...s,
      syncStatus: 'synced' as const,
    })),
    readings: Object.values(readingsMap),
    receipts: Object.values(receiptsMap),
    payments: Object.values(paymentsMap),
    ledgerEntries: Object.values(ledgerMap),
  });
}

export async function cloudAdminCreateManualSubscriber(params: {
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
}): Promise<{ subscriber: Subscriber; totalSubscribers: number }> {
  const vault = await loadCloudVault();
  if (!vault.stations[params.stationId]) {
    throw new Error('المحطة غير موجودة.');
  }
  const bucket = vault.stationData[params.stationId] ?? emptyBucket();
  const subNum = parseValidRealSubNum(params.subscriberNumber);
  const id = normalizeId(`sub_${subNum}`);
  const dup = Object.values(bucket.subscribers).some(
    (s) =>
      s.id === id ||
      String(s.subscriberNumber || s.id.replace(/^sub_/, '')).trim() === subNum,
  );
  if (dup) {
    throw new Error(`رقم المشترك (${subNum}) مسجل مسبقاً في هذه المحطة.`);
  }

  const now = new Date().toISOString();
  const meterClean = (params.meterNumber ?? '').trim();
  const seq =
    params.sequenceOrder ?? Object.keys(bucket.subscribers).length + 1;

  const subscriber: Subscriber = {
    id,
    subscriberNumber: subNum,
    meterNumber: meterClean,
    needsMeterNumberCompletion: !meterClean,
    needsMeterReview: false,
    subscriberName: params.subscriberName.trim(),
    phone: params.phone.trim() || '770000000',
    previousReading: Math.max(0, Number(params.previousReading) || 0),
    currentReading: Math.max(0, Number(params.previousReading) || 0),
    previousDebtYer: Math.max(0, Number(params.previousDebtYer) || 0),
    ...(typeof params.last3MonthsAvgKwh === 'number'
      ? { last3MonthsAvgKwh: params.last3MonthsAvgKwh }
      : {}),
    zoneStreet: params.zoneStreet.trim() || 'شارع عام',
    sequenceOrder: Math.max(1, Math.round(seq)),
    syncStatus: 'synced',
    updatedAt: now,
  };
  bucket.subscribers[id] = subscriber;
  vault.stationData[params.stationId] = bucket;
  const mgrCode = Object.values(vault.codes).find(
    (c) => c.stationId === params.stationId && c.role === 'manager' && c.active,
  )?.code;
  await saveStationSubscriberToFirestore({
    stationId: params.stationId,
    subscriber,
    managerCode: mgrCode,
  }).catch(() => false);
  await saveCloudVault(vault);
  return {
    subscriber,
    totalSubscribers: Object.keys(bucket.subscribers).length,
  };
}

export async function cloudAdminDeleteSubscriber(
  stationId: string,
  subscriberId: string,
): Promise<{ deleted: boolean; totalSubscribers: number }> {
  const vault = await loadCloudVault(true);
  const bucket = vault.stationData[stationId];
  if (!bucket || !bucket.subscribers[subscriberId]) {
    throw new Error('المشترك غير موجود.');
  }
  delete bucket.subscribers[subscriberId];
  const remaining = Object.keys(bucket.subscribers).length;
  if (remaining === 0 && vault.stations[stationId]) {
    const nowIso = new Date().toISOString();
    vault.stations[stationId] = {
      ...vault.stations[stationId],
      foundationalExcelUploaded: false,
      foundationalExcelUploadedAt: undefined,
      foundationalClearedAt: nowIso,
      updatedAt: nowIso,
    };
  }
  await deleteStationSubscriberFromFirestore({
    stationId,
    subscriberId,
    totalRemaining: remaining,
  }).catch(() => false);
  await saveCloudVault(vault);
  return {
    deleted: true,
    totalSubscribers: remaining,
  };
}

export async function cloudAdminDeleteStation(
  stationId: string,
): Promise<{ deleted: boolean; stationId: string }> {
  return runWithAdminMutationLock(async () => {
    const vault = await loadCloudVault();
    if (!vault.stations[stationId]) {
      throw new Error('المحطة غير موجودة.');
    }
    const codesToDelete: AccessCodeRecord[] = [];
    delete vault.stations[stationId];
    delete vault.stationData[stationId];
    for (const [code, rec] of Object.entries(vault.codes)) {
      if (rec.stationId === stationId) {
        codesToDelete.push(rec);
        delete vault.codes[code];
      }
    }
    await Promise.all([
      ...codesToDelete.map((rec) =>
        deleteAccessCodeFromFirestore(rec.code, rec).catch(() => false),
      ),
      deleteDoc(doc(db, 'stations', normalizeId(stationId))).catch(() => {}),
    ]);
    await saveCloudVault(vault, { allowEmptyOverwrite: true });
    return { deleted: true, stationId };
  });
}

export async function cloudAdminFetchStationDetails(stationId: string): Promise<{
  station: StationConfig;
  readings: MeterReading[];
  receipts: PaymentReceipt[];
  expenses: DieselExpenseEntry[];
  alerts: ManagerAlert[];
}> {
  const vault = await loadCloudVault(true);
  const st = vault.stations[stationId];
  if (!st) throw new Error('المحطة غير موجودة.');
  const bucket = vault.stationData[stationId] ?? emptyBucket();
  let fsStation: StationConfig | null = null;
  let liveActivity: Awaited<ReturnType<typeof loadStationCloudActivityFromFirestore>> | null = null;
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    [fsStation, liveActivity] = await Promise.all([
      loadStationDocFromFirestore(stationId).catch(() => null),
      loadStationCloudActivityFromFirestore(stationId).catch(() => null),
    ]);
  }
  const effectiveStation = pickNewerStationConfig(st, fsStation) ?? st;
  const clearCutoff = getClearCutoff(effectiveStation);

  const readingsMap: Record<string, MeterReading> = {};
  for (const [id, r] of Object.entries(bucket.readings)) {
    if (r && isAfterClear(r.recordedAt, clearCutoff)) readingsMap[id] = r;
  }
  for (const r of liveActivity?.readings ?? []) {
    if (isAfterClear(r.recordedAt, clearCutoff)) readingsMap[r.id] = r;
  }

  const receiptsMap: Record<string, PaymentReceipt> = {};
  for (const [id, rc] of Object.entries(bucket.receipts)) {
    if (rc && isAfterClear(rc.paidAt, clearCutoff)) receiptsMap[id] = rc;
  }
  for (const rc of liveActivity?.receipts ?? []) {
    if (isAfterClear(rc.paidAt, clearCutoff)) receiptsMap[rc.id] = rc;
  }

  const expensesMap: Record<string, DieselExpenseEntry> = {};
  for (const [id, ex] of Object.entries(bucket.expenses)) {
    if (ex && isAfterClear(ex.createdAt || ex.date, clearCutoff)) expensesMap[id] = ex;
  }

  const alertsMap: Record<string, ManagerAlert> = {};
  for (const [id, al] of Object.entries(bucket.alerts)) {
    if (al && isAfterClear(al.createdAt, clearCutoff)) alertsMap[id] = al;
  }
  for (const al of liveActivity?.alerts ?? []) {
    if (isAfterClear(al.createdAt, clearCutoff)) alertsMap[al.id] = al;
  }

  const subsCount = clearCutoff
    ? Object.values(bucket.subscribers).filter((s) => isAfterClear(s.updatedAt, clearCutoff)).length
    : Object.keys(bucket.subscribers).length;

  return {
    station: {
      ...effectiveStation,
      subscriberCount: subsCount,
      readingCount: Object.keys(readingsMap).length,
      receiptCount: Object.keys(receiptsMap).length,
    },
    readings: Object.values(readingsMap).sort((a, b) =>
      String(a.recordedAt ?? '').localeCompare(String(b.recordedAt ?? '')),
    ),
    receipts: Object.values(receiptsMap).sort((a, b) =>
      String(a.paidAt ?? '').localeCompare(String(b.paidAt ?? '')),
    ),
    expenses: Object.values(expensesMap).sort((a, b) =>
      String(a.date || a.createdAt || '').localeCompare(
        String(b.date || b.createdAt || ''),
      ),
    ),
    alerts: Object.values(alertsMap).sort((a, b) =>
      String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')),
    ),
  };
}

export async function cloudAdminDeleteRecord(
  stationId: string,
  kind: 'readings' | 'receipts' | 'expenses',
  recordId: string,
): Promise<{ deleted: boolean; id: string }> {
  const vault = await loadCloudVault();
  const bucket = vault.stationData[stationId];
  if (!bucket || !bucket[kind]?.[recordId]) {
    throw new Error('السجل غير موجود.');
  }
  delete bucket[kind][recordId];
  await saveCloudVault(vault);
  return { deleted: true, id: recordId };
}

export async function cloudAdminFetchBackup(): Promise<
  AdminStoreBackupPayload & { exportedAt: string }
> {
  const vault = await loadCloudVault();
  return {
    stations: vault.stations,
    codes: vault.codes,
    stationData: vault.stationData,
    exportedAt: new Date().toISOString(),
  };
}

export async function cloudAdminRestoreBackup(
  backup: AdminStoreBackupPayload,
  mode: 'merge' | 'replace' = 'merge',
): Promise<{
  ok: boolean;
  stationCount: number;
  codeCount: number;
  subscriberCount: number;
}> {
  const current = mode === 'replace' ? normalizeVault(null) : await loadCloudVault();
  const incoming = normalizeVault(backup);
  const tombstones = await loadDeletedCodeTombstones();

  const mergedStations: Record<string, StationConfig> = { ...current.stations };
  for (const [sid, incSt] of Object.entries(incoming.stations)) {
    const curSt = mergedStations[sid];
    if (!curSt) {
      mergedStations[sid] = incSt;
      continue;
    }
    const picked = pickNewerStationConfig(curSt, incSt) ?? incSt;
    const latestUp = [
      String(curSt.foundationalExcelUploadedAt ?? ''),
      String(incSt.foundationalExcelUploadedAt ?? ''),
    ]
      .sort()
      .pop() ?? '';
    const latestClr = [
      String(curSt.foundationalClearedAt ?? ''),
      String(incSt.foundationalClearedAt ?? ''),
    ]
      .sort()
      .pop() ?? '';
    if (latestClr && latestClr >= latestUp) {
      mergedStations[sid] = {
        ...picked,
        foundationalExcelUploaded: false,
        foundationalClearedAt: latestClr,
        foundationalExcelUploadedAt: undefined,
      };
    } else if (latestUp) {
      mergedStations[sid] = {
        ...picked,
        foundationalExcelUploaded: true,
        foundationalExcelUploadedAt: latestUp,
        foundationalClearedAt: undefined,
      };
    } else {
      mergedStations[sid] = picked;
    }
  }

  const merged: CloudAdminVault = {
    stations: mergedStations,
    codes: filterCodesByTombstones(
      { ...current.codes, ...incoming.codes },
      tombstones,
    ),
    stationData: { ...current.stationData },
  };
  const allStationIds = new Set([
    ...Object.keys(merged.stationData),
    ...Object.keys(incoming.stationData),
  ]);
  for (const sid of allStationIds) {
    const curSt = current.stations[sid];
    const incSt = incoming.stations[sid];
    const effSt = merged.stations[sid];
    const clearCutoff = getClearCutoff(effSt);
    const curUp = String(curSt?.foundationalExcelUploadedAt ?? '');
    const incUp = String(incSt?.foundationalExcelUploadedAt ?? '');
    const incomingUploadedNewer = Boolean(
      !clearCutoff && incSt?.foundationalExcelUploaded && incUp && incUp > curUp,
    );

    const cur = merged.stationData[sid] ?? emptyBucket();
    const b = incoming.stationData[sid] ?? emptyBucket();

    const baseSubs = incomingUploadedNewer ? {} : cur.subscribers;
    const mergedSubs: Record<string, Subscriber> = {};
    for (const [subId, sub] of Object.entries(baseSubs)) {
      if (sub && isAfterClear(sub.updatedAt, clearCutoff)) {
        mergedSubs[subId] = sub;
      }
    }
    for (const [subId, sub] of Object.entries(b.subscribers)) {
      if (sub && isAfterClear(sub.updatedAt, clearCutoff)) {
        mergedSubs[subId] = mergeSubscriberRecords(mergedSubs[subId], sub);
      }
    }
    const mergedReadings: Record<string, MeterReading> = {};
    for (const [k, r] of Object.entries({ ...cur.readings, ...b.readings })) {
      if (r && isAfterClear(r.recordedAt, clearCutoff)) mergedReadings[k] = r;
    }
    const mergedReceipts: Record<string, PaymentReceipt> = {};
    for (const [k, rc] of Object.entries({ ...cur.receipts, ...b.receipts })) {
      if (rc && isAfterClear(rc.paidAt, clearCutoff)) mergedReceipts[k] = rc;
    }
    const mergedAlertsArr = mergeAlertLists(
      Object.values(cur.alerts).filter((al) => isAfterClear(al.createdAt, clearCutoff)),
      Object.values(b.alerts).filter((al) => isAfterClear(al.createdAt, clearCutoff)),
    );
    const mergedAlerts: Record<string, ManagerAlert> = {};
    for (const al of mergedAlertsArr) mergedAlerts[al.id] = al;

    const mergedPayments: Record<string, StationPaymentRecord> = {};
    for (const [k, p] of Object.entries({ ...cur.payments, ...b.payments })) {
      if (p && isAfterClear(p.paidAt, clearCutoff)) mergedPayments[k] = p;
    }
    const mergedLedger: Record<string, LedgerEntry> = {};
    for (const [k, l] of Object.entries({ ...cur.ledger, ...b.ledger })) {
      if (l && isAfterClear(l.createdAt || l.date, clearCutoff)) mergedLedger[k] = l;
    }
    const mergedExpenses: Record<string, DieselExpenseEntry> = {};
    for (const [k, ex] of Object.entries({ ...cur.expenses, ...b.expenses })) {
      if (ex && isAfterClear(ex.createdAt || ex.date, clearCutoff)) mergedExpenses[k] = ex;
    }

    const reconciledSubsList = reconcileSubscribersWithFullLedger({
      subscribers: Object.values(mergedSubs),
      readings: Object.values(mergedReadings),
      receipts: Object.values(mergedReceipts),
      payments: Object.values(mergedPayments),
      ledgerEntries: Object.values(mergedLedger),
    });
    const finalSubs: Record<string, Subscriber> = {};
    for (const s of reconciledSubsList) finalSubs[s.id] = s;

    merged.stationData[sid] = {
      subscribers: finalSubs,
      readings: mergedReadings,
      receipts: mergedReceipts,
      alerts: mergedAlerts,
      expenses: mergedExpenses,
      collectorLocations: { ...cur.collectorLocations, ...b.collectorLocations },
      payments: mergedPayments,
      ledger: mergedLedger,
    };
  }

  await saveCloudVault(merged);
  const subscriberCount = Object.values(merged.stationData).reduce(
    (sum, b) => sum + Object.keys(b.subscribers).length,
    0,
  );
  return {
    ok: true,
    stationCount: Object.keys(merged.stations).length,
    codeCount: Object.keys(merged.codes).length,
    subscriberCount,
  };
}

export async function cloudAdminSyncStationState(params: {
  station: StationConfig;
  subscribers?: Subscriber[];
  clearAllActivity?: boolean;
}): Promise<void> {
  const cached = await idbGet<CloudAdminVault>(CLOUD_VAULT_CACHE_KEY).catch(() => null);
  const vault = isVaultNonEmpty(cached) ? normalizeVault(cached) : normalizeVault(null);
  const sid = params.station.stationId;
  vault.stations[sid] = params.station;
  const bucket = vault.stationData[sid] ?? emptyBucket();
  if (params.subscribers) {
    const subMap: Record<string, Subscriber> = {};
    for (const s of params.subscribers) {
      subMap[s.id || `sub_${s.subscriberNumber}`] = s;
    }
    bucket.subscribers = subMap;
  }
  if (params.clearAllActivity) {
    bucket.readings = {};
    bucket.receipts = {};
    bucket.alerts = {};
    bucket.expenses = {};
    bucket.payments = {};
    bucket.ledger = {};
  }
  vault.stationData[sid] = bucket;
  await idbSet(CLOUD_VAULT_CACHE_KEY, vault).catch(() => {});

  if (isAuthorizedAdminUser(auth.currentUser)) {
    void saveAdminStoreToFirestore(vault).catch(() => false);
  }
}

export async function cloudAdminRegisterIssuedCode(codeRec: AccessCodeRecord): Promise<void> {
  const cached = await idbGet<CloudAdminVault>(CLOUD_VAULT_CACHE_KEY).catch(() => null);
  const vault = isVaultNonEmpty(cached) ? normalizeVault(cached) : normalizeVault(null);
  const codeKey = normalizeCode(codeRec.code);
  if (codeKey) {
    vault.codes[codeKey] = codeRec;
    await idbSet(CLOUD_VAULT_CACHE_KEY, vault).catch(() => {});
    if (isAuthorizedAdminUser(auth.currentUser)) {
      void saveAdminStoreToFirestore(vault).catch(() => false);
    }
  }
}

export async function cloudAdminHasStationInLocalVault(stationId: string): Promise<boolean> {
  const cached = await idbGet<CloudAdminVault>(CLOUD_VAULT_CACHE_KEY).catch(() => null);
  if (cached?.stations?.[stationId]) return true;
  const vault = await loadCloudVault();
  return Boolean(vault.stations[stationId]);
}

