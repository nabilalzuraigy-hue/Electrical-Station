import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI, Type } from '@google/genai';
import express, { type NextFunction, type Request, type Response } from 'express';
import { reconcileSubscribersWithFullLedger } from './src/lib/reconcileStation.ts';
import type {
  LedgerEntry,
  MeterReading,
  PaymentReceipt,
  StationPaymentRecord,
  Subscriber,
} from './src/types/station.ts';

interface CollectorPermissions {
  canRecordReadings: boolean;
  canCollectCash: boolean;
  canSendInvoices: boolean;
  canViewDebts: boolean;
}

export type CollectorPermissionMode =
  | 'full'
  | 'read_only'
  | 'record_no_send'
  | 'suspended';

interface AccessCodeRecord {
  code: string;
  role: 'manager' | 'collector' | 'accountant';
  name: string;
  phone: string;
  stationId: string;
  stationName: string;
  assignedZones: string[];
  permissions: CollectorPermissions;
  permissionMode?: CollectorPermissionMode;
  active: boolean;
  accountantId?: string;
  managerCode?: string;
  createdBy?: string;
  pinResetAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

interface StationRecord {
  stationId: string;
  stationName: string;
  kwhPriceYer: number;
  minimumFeeYer: number;
  mainGeneratorKwh: number;
  licenseCode?: string;
  licenseStatus: 'active' | 'suspended';
  maxCollectors: number;
  maxSubscribers: number;
  zoneGeneratorKwh?: Record<string, number>;
  zoneCycleGeneratorKwh?: Record<string, Record<string, number>>;
  zoneQuotaPercents?: Record<string, number>;
  zoneQuotaPercentsLocked?: boolean;
  zoneCycleTotalGenKwh?: Record<string, number>;
  generators?: unknown[];
  tariffVersion?: number;
  tariffUpdatedBy?: string;
  aiPhotoVerificationEnabled?: boolean;
  aiPhotoVerificationSealed?: string;
  aiPhotoVerificationSealedAt?: string;
  officialModeStarted?: boolean;
  officialModeStartedAt?: string;
  foundationalExcelUploaded?: boolean;
  foundationalExcelUploadedAt?: string;
  foundationalClearedAt?: string;
  testModeCleared?: boolean;
  createdAt: string;
  updatedAt: string;
}

interface SubscriberRecord {
  id: string;
  subscriberNumber?: string;
  meterNumber: string;
  needsMeterNumberCompletion?: boolean;
  needsMeterReview?: boolean;
  previousReadingDate?: string;
  creditBalanceYer?: number;
  subscriberName: string;
  phone: string;
  previousReading: number;
  currentReading: number;
  previousDebtYer: number;
  last3MonthsAvgKwh?: number;
  zoneStreet: string;
  sequenceOrder: number;
  assignedCollectorId?: string;
  collectorCode?: string;
  subscriberType?: 'monthly' | 'semi_monthly';
  billingCycle?: '1-30' | '1-15' | '16-30';
  appliedReadingIds?: string[];
  appliedReceiptIds?: string[];
  updatedAt: string;
}

interface MeterReadingRecord {
  id: string;
  subscriberId: string;
  meterNumber: string;
  subscriberName: string;
  previousReading: number;
  currentReading: number;
  consumptionKwh: number;
  kwhPriceYer: number;
  currentBillYer: number;
  previousDebtYer: number;
  totalDueYer: number;
  photoUrl: string;
  photoSizeKb: number;
  hasLocalPhoto?: boolean;
  manualNoPhoto?: boolean;
  noPhotoReason?: string;
  readingNote?: string;
  readingSource?: 'camera_ocr' | 'manual_override';
  ocrConfidence?: number;
  ocrOriginalReading?: number;
  wasManuallyEdited?: boolean;
  editedAt?: string;
  approvalStatus?: 'approved' | 'pending_manager' | 'rejected';
  lowerReadingReason?: 'meter_replaced' | 'meter_reset' | 'previous_error';
  newMeterNumber?: string;
  openingReading?: number;
  isClosedHouseZero?: boolean;
  zeroConsumptionNote?: string;
  highConsumptionWarning?: boolean;
  aiVerificationStatus?: 'matched' | 'mismatch' | 'pending_offline' | 'skipped';
  aiDetectedReading?: number;
  aiConfidence?: number;
  aiVerificationReason?: string;
  gpsLat?: number;
  gpsLng?: number;
  gpsAccuracy?: number;
  collectorCode: string;
  collectorName: string;
  recordedAt: string;
}

interface ManagerAlertRecord {
  id: string;
  stationId: string;
  alertType:
    | 'photo_mismatch'
    | 'manual_edit'
    | 'high_consumption'
    | 'lower_reading'
    | 'manual_no_photo';
  severity: 'critical' | 'warning';
  status: 'pending' | 'approved' | 'rejected';
  readingId: string;
  subscriberId: string;
  subscriberName: string;
  meterNumber: string;
  collectorName: string;
  collectorCode?: string;
  ocrOriginalReading?: number;
  editedReading: number;
  previousReading: number;
  difference?: number;
  consumptionKwh?: number;
  avg3MonthsKwh?: number;
  lowerReadingReason?: 'meter_replaced' | 'meter_reset' | 'previous_error';
  newMeterNumber?: string;
  openingReading?: number;
  aiDetectedReading?: number;
  aiConfidence?: number;
  aiVerificationReason?: string;
  noPhotoReason?: string;
  photoUrl: string;
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  managerNote?: string;
}

interface PaymentReceiptRecord {
  id: string;
  receiptSeq?: number;
  receiptNumber?: string;
  receiptProvisional?: boolean;
  subscriberId: string;
  meterNumber: string;
  subscriberName: string;
  readingId: string;
  amountPaidYer: number;
  remainingBalanceYer: number;
  collectorCode: string;
  collectorName: string;
  paidAt: string;
}

interface DieselExpenseRecord {
  id: string;
  stationId: string;
  date: string;
  category: 'diesel' | 'oil_maintenance' | 'salaries' | 'other';
  liters?: number;
  pricePerLiterYer?: number;
  amountYer: number;
  note: string;
  createdBy?: string;
  createdAt: string;
}

interface CollectorLocationRecord {
  collectorCode: string;
  collectorName: string;
  lat: number;
  lng: number;
  accuracy?: number;
  lastSubscriberName?: string;
  lastMeterNumber?: string;
  zoneStreet?: string;
  updatedAt: string;
}

interface AccountantServerRecord {
  id: string;
  stationId: string;
  stationName?: string;
  name: string;
  phone: string;
  passwordHash: string;
  active: boolean;
  activationCode?: string;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
}

interface MeterMatchServerRecord {
  id: string;
  stationId: string;
  readingId: string;
  subscriberId: string;
  subscriberNumber: string;
  meterNumber: string;
  subscriberName: string;
  collectorCode: string;
  collectorName: string;
  claimedReading: number;
  detectedReading: number | null;
  matched: boolean;
  unreadable?: boolean;
  confidence: number;
  reason?: string;
  delayedFromQueue?: boolean;
  capturedAt: string;
  matchedAt: string;
  reviewed?: boolean;
  reviewedAt?: string;
  reviewedBy?: string;
}

interface StationPaymentServerRecord {
  id: string;
  receiptSeq?: number;
  receiptNumber?: string;
  receiptProvisional?: boolean;
  stationId: string;
  subscriberId: string;
  subscriberNumber: string;
  meterNumber: string;
  subscriberName: string;
  amountPaidYer: number;
  method: 'cash' | 'jeeb' | 'floosak' | 'jawali' | 'one_cash' | 'hawala';
  transactionRef: string;
  notes?: string;
  collectorCode?: string;
  accountantCode?: string;
  recordedByRole: 'accountant' | 'collector' | 'manager';
  recordedByName: string;
  paidAt: string;
  balanceBeforeYer: number;
  balanceAfterYer: number;
  creditAddedYer?: number;
  isReversal?: boolean;
  reversedPaymentId?: string;
  isTest?: boolean;
}

interface LedgerEntryServerRecord {
  id: string;
  stationId: string;
  subscriberId: string;
  subscriberNumber: string;
  meterNumber: string;
  subscriberName: string;
  entryType: 'invoice' | 'payment' | 'reversal' | 'opening_balance';
  date: string;
  description: string;
  debitYer: number;
  creditYer: number;
  balanceAfterYer: number;
  creditBalanceAfterYer?: number;
  refId?: string;
  method?: 'cash' | 'jeeb' | 'floosak' | 'jawali' | 'one_cash' | 'hawala';
  transactionRef?: string;
  createdBy: string;
  createdAt: string;
  isTest?: boolean;
}

interface StationDataBucket {
  subscribers: Record<string, SubscriberRecord>;
  readings: Record<string, MeterReadingRecord>;
  receipts: Record<string, PaymentReceiptRecord>;
  alerts: Record<string, ManagerAlertRecord>;
  expenses?: Record<string, DieselExpenseRecord>;
  collectorLocations?: Record<string, CollectorLocationRecord>;
  accountants?: Record<string, AccountantServerRecord>;
  payments?: Record<string, StationPaymentServerRecord>;
  ledger?: Record<string, LedgerEntryServerRecord>;
  testSubscribers?: Record<string, SubscriberRecord>;
  meterMatches?: Record<string, MeterMatchServerRecord>;
  receiptCounter?: number;
}

interface PersistentStore {
  adminPasscodeHash: string | null;
  sessionSecret?: string;
  appFrozen?: boolean;
  appFrozenMessage?: string;
  appFrozenUpdatedAt?: string;
  appFrozenUpdatedBy?: string;
  geminiDailyUsage?: { date: string; count: number };
  stations: Record<string, StationRecord>;
  codes: Record<string, AccessCodeRecord>;
  deletedCodes?: Record<string, string>;
  stationData: Record<string, StationDataBucket>;
}

interface SessionPayload {
  role: 'admin' | 'manager' | 'collector' | 'accountant';
  name: string;
  code?: string;
  accountantId?: string;
  stationId?: string;
  exp: number;
}

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.cwd(), 'data');
const STORE_FILE = path.join(DATA_DIR, 'station_store.json');
const BACKUP_STORE_FILE = path.join(DATA_DIR, 'station_store.backup.json');
const SECRET_FILE = path.join(DATA_DIR, '.session_secret');
const GLOBAL_APP_FREEZE_MSG =
  'التطبيق مجمد مؤقتاً من قبل الأدمن المطور، تواصل مع المطور';
const SUSPENDED_STAFF_MSG =
  'تم إيقاف حسابك من قبل المدير، راجع مدير المحطة';
const GEMINI_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash', 'gemini-2.5-flash'];
let _currentGeminiModelIdx = 0;

function getActiveGeminiModel(): string {
  return GEMINI_MODELS[_currentGeminiModelIdx] ?? GEMINI_MODELS[0];
}

function rotateGeminiModel(): string {
  _currentGeminiModelIdx = (_currentGeminiModelIdx + 1) % GEMINI_MODELS.length;
  return getActiveGeminiModel();
}

async function callGeminiWithRotation(
  ai: GoogleGenAI,
  requestParams: {
    contents: any;
    config?: any;
  },
): Promise<any> {
  const maxTries = GEMINI_MODELS.length;
  let lastErr: any = null;
  for (let attempt = 0; attempt < maxTries; attempt++) {
    const currentModel = getActiveGeminiModel();
    try {
      const response = await ai.models.generateContent({
        model: currentModel,
        contents: requestParams.contents,
        config: requestParams.config,
      });
      return response;
    } catch (err: any) {
      lastErr = err;
      const errStr = String(err?.message || err).toLowerCase();
      if (
        errStr.includes('429') ||
        errStr.includes('quota') ||
        errStr.includes('resource_exhausted') ||
        errStr.includes('limit') ||
        errStr.includes('not found') ||
        errStr.includes('deprecated') ||
        errStr.includes('unavailable')
      ) {
        rotateGeminiModel();
        continue;
      }
      rotateGeminiModel();
    }
  }
  throw lastErr || new Error('All Gemini models failed.');
}

const FREE_DAILY_GEMINI_LIMIT = 500;
const GEMINI_PAID_PLAN_ACTIVE =
  String(process.env.GEMINI_PAID_PLAN_ACTIVE ?? '').trim().toLowerCase() === 'true';

const GEMINI_STATION_KEY = process.env.GEMINI_STATION_KEY?.trim();
const geminiAi = GEMINI_STATION_KEY
  ? new GoogleGenAI({
      apiKey: GEMINI_STATION_KEY,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    })
  : null;
const geminiMatchAi = geminiAi;

function getGeminiUsageDateKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function getTodayGeminiUsageCount(): number {
  const today = getGeminiUsageDateKey();
  if (!store.geminiDailyUsage || store.geminiDailyUsage.date !== today) {
    return 0;
  }
  return Math.max(0, Number(store.geminiDailyUsage.count) || 0);
}

function canConsumeGeminiDailyQuota(requestedCalls = 1): boolean {
  if (GEMINI_PAID_PLAN_ACTIVE) return true;
  return getTodayGeminiUsageCount() + requestedCalls <= FREE_DAILY_GEMINI_LIMIT;
}

function recordGeminiUsage(calls = 1): void {
  const today = getGeminiUsageDateKey();
  const prevCount =
    store.geminiDailyUsage && store.geminiDailyUsage.date === today
      ? Math.max(0, Number(store.geminiDailyUsage.count) || 0)
      : 0;
  store.geminiDailyUsage = {
    date: today,
    count: prevCount + Math.max(1, calls),
  };
  saveStore(store);
}

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function tryReadStoreFile(filePath: string): PersistentStore | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistentStore>;
    return {
      adminPasscodeHash: parsed.adminPasscodeHash ?? null,
      ...(typeof parsed.sessionSecret === 'string' && parsed.sessionSecret
        ? { sessionSecret: parsed.sessionSecret }
        : {}),
      ...(typeof parsed.appFrozen === 'boolean'
        ? { appFrozen: parsed.appFrozen }
        : {}),
      ...(typeof parsed.appFrozenMessage === 'string'
        ? { appFrozenMessage: parsed.appFrozenMessage }
        : {}),
      ...(typeof parsed.appFrozenUpdatedAt === 'string'
        ? { appFrozenUpdatedAt: parsed.appFrozenUpdatedAt }
        : {}),
      ...(typeof parsed.appFrozenUpdatedBy === 'string'
        ? { appFrozenUpdatedBy: parsed.appFrozenUpdatedBy }
        : {}),
      ...(parsed.geminiDailyUsage &&
      typeof parsed.geminiDailyUsage.date === 'string' &&
      typeof parsed.geminiDailyUsage.count === 'number'
        ? {
            geminiDailyUsage: {
              date: parsed.geminiDailyUsage.date,
              count: parsed.geminiDailyUsage.count,
            },
          }
        : {}),
      stations: parsed.stations ?? {},
      codes: parsed.codes ?? {},
      deletedCodes: parsed.deletedCodes ?? {},
      stationData: parsed.stationData ?? {},
    };
  } catch {
    return null;
  }
}

function loadStore(): PersistentStore {
  ensureDataDir();
  const primary = tryReadStoreFile(STORE_FILE);
  if (primary) return primary;
  const backup = tryReadStoreFile(BACKUP_STORE_FILE);
  if (backup) return backup;
  return {
    adminPasscodeHash: null,
    stations: {},
    codes: {},
    deletedCodes: {},
    stationData: {},
  };
}

function writeAtomicJson(targetPath: string, data: unknown): void {
  const tmpPath = `${targetPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

function saveStore(nextStore: PersistentStore): void {
  ensureDataDir();
  writeAtomicJson(STORE_FILE, nextStore);
  const hasRealData =
    Object.keys(nextStore.stations).length > 0 ||
    Object.keys(nextStore.codes).length > 0 ||
    Boolean(nextStore.adminPasscodeHash);
  if (hasRealData) {
    writeAtomicJson(BACKUP_STORE_FILE, nextStore);
  }
}

let store: PersistentStore = loadStore();

function resolvePersistentSessionSecret(): string {
  const fromEnv = process.env.SESSION_SECRET?.trim();
  if (fromEnv) return fromEnv;
  if (store.sessionSecret && store.sessionSecret.length >= 32) {
    return store.sessionSecret;
  }
  ensureDataDir();
  if (fs.existsSync(SECRET_FILE)) {
    try {
      const existing = fs.readFileSync(SECRET_FILE, 'utf8').trim();
      if (existing.length >= 32) {
        store.sessionSecret = existing;
        return existing;
      }
    } catch {
      // fall through to generate once
    }
  }
  const generated = crypto.randomBytes(32).toString('hex');
  store.sessionSecret = generated;
  try {
    fs.writeFileSync(SECRET_FILE, generated, { mode: 0o600 });
  } catch {
    // ignore fs permission edge cases
  }
  return generated;
}

const SESSION_SECRET = resolvePersistentSessionSecret();

function getBucket(stationId: string): StationDataBucket {
  if (!store.stationData[stationId]) {
    store.stationData[stationId] = {
      subscribers: {},
      readings: {},
      receipts: {},
      alerts: {},
      expenses: {},
      collectorLocations: {},
    };
  } else {
    if (!store.stationData[stationId].alerts) {
      store.stationData[stationId].alerts = {};
    }
    if (!store.stationData[stationId].expenses) {
      store.stationData[stationId].expenses = {};
    }
    if (!store.stationData[stationId].collectorLocations) {
      store.stationData[stationId].collectorLocations = {};
    }
    if (!store.stationData[stationId].meterMatches) {
      store.stationData[stationId].meterMatches = {};
    }
  }
  return store.stationData[stationId];
}

function hashPasscode(passcode: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(passcode, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyScryptHash(passcode: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, hexHash] = parts;
  const derived = crypto.scryptSync(passcode, salt, 64);
  const expected = Buffer.from(hexHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

const DEVELOPER_PASSCODE_SHA256 =
  'f70bac98e825ee6f6e13931b4306ce8f4f33d99fd96851e1649d8bf03f5c9c36';

function verifyEnvPasscode(passcode: string, envPasscode: string): boolean {
  const a = crypto.createHash('sha256').update(passcode).digest();
  const b = crypto.createHash('sha256').update(envPasscode).digest();
  return crypto.timingSafeEqual(a, b);
}

function verifyDeveloperPasscode(passcode: string): boolean {
  const envPasscode = process.env.ADMIN_PASSCODE?.trim();
  if (envPasscode && verifyEnvPasscode(passcode, envPasscode)) {
    return true;
  }
  if (store.adminPasscodeHash && verifyScryptHash(passcode, store.adminPasscodeHash)) {
    return true;
  }
  const actual = crypto.createHash('sha256').update(passcode, 'utf8').digest();
  const expected = Buffer.from(DEVELOPER_PASSCODE_SHA256, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function signSessionToken(payload: SessionPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(body)
    .digest('base64url');
  return `${body}.${sig}`;
}

function verifySessionToken(token: string): SessionPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(body)
    .digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8'),
    ) as SessionPayload;
    if (!parsed || typeof parsed.exp !== 'number' || Date.now() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function sealAiPhotoVerification(
  stationId: string,
  enabled: boolean,
  sealedAt: string,
): string {
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(`ai_verify:${stationId}:${enabled ? '1' : '0'}:${sealedAt}`)
    .digest('hex');
  return `AES-HMAC-v1:${sig.slice(0, 32)}`;
}

// Default photo-reading match feature to enabled on existing stations unless explicitly disabled
{
  let migratedAiFlag = false;
  const nowSeal = new Date().toISOString();
  for (const st of Object.values(store.stations)) {
    if (typeof st.aiPhotoVerificationEnabled !== 'boolean') {
      st.aiPhotoVerificationEnabled = true;
      st.aiPhotoVerificationSealedAt = nowSeal;
      st.aiPhotoVerificationSealed = sealAiPhotoVerification(
        st.stationId,
        true,
        nowSeal,
      );
      migratedAiFlag = true;
    }
  }
  if (migratedAiFlag) {
    saveStore(store);
  }
}

function verifyAiPhotoSeal(station: StationRecord): boolean {
  if (!station.aiPhotoVerificationEnabled) return false;
  if (!station.aiPhotoVerificationSealed || !station.aiPhotoVerificationSealedAt) {
    return false;
  }
  const expected = sealAiPhotoVerification(
    station.stationId,
    true,
    station.aiPhotoVerificationSealedAt,
  );
  const a = Buffer.from(station.aiPhotoVerificationSealed);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function stripPhotosFromBucket(bucket: StationDataBucket): StationDataBucket {
  const cleanReadings: Record<string, MeterReadingRecord> = {};
  for (const [k, rd] of Object.entries(bucket.readings ?? {})) {
    cleanReadings[k] = {
      ...rd,
      photoUrl: '',
      hasLocalPhoto: Boolean(rd.hasLocalPhoto || rd.photoUrl),
    };
  }
  const cleanAlerts: Record<string, ManagerAlertRecord> = {};
  for (const [k, al] of Object.entries(bucket.alerts ?? {})) {
    cleanAlerts[k] = {
      ...al,
      photoUrl: '',
    };
  }
  return {
    ...bucket,
    readings: cleanReadings,
    alerts: cleanAlerts,
  };
}

const FIREBASE_APPLET_CFG = (() => {
  try {
    const raw = fs.readFileSync(
      path.join(process.cwd(), 'firebase-applet-config.json'),
      'utf8',
    );
    return JSON.parse(raw) as {
      projectId?: string;
      firestoreDatabaseId?: string;
    };
  } catch {
    return {};
  }
})();
const FIREBASE_PROJECT_ID =
  FIREBASE_APPLET_CFG.projectId || 'arcane-chimera-xc70r';
const FIREBASE_DATABASE_ID =
  FIREBASE_APPLET_CFG.firestoreDatabaseId || '(default)';
const ADMIN_GOOGLE_EMAIL = 'nabilalzuraigy@gmail.com';
const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

let cachedFirebaseCerts: { certs: Record<string, string>; expiresAt: number } | null = null;

async function fetchWithAbortTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 2500,
): Promise<globalThis.Response> {
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  return fetch(url, {
    ...init,
    ...(signal && !init.signal ? { signal } : {}),
  });
}

async function getFirebasePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (cachedFirebaseCerts && now < cachedFirebaseCerts.expiresAt) {
    return cachedFirebaseCerts.certs;
  }
  const resp = await fetchWithAbortTimeout(FIREBASE_CERTS_URL, {}, 3000);
  if (!resp.ok) {
    throw new Error('Failed to fetch Firebase public certificates');
  }
  const certs = (await resp.json()) as Record<string, string>;
  const cacheControl = resp.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const ttlMs = maxAgeMatch ? Math.max(60, Number(maxAgeMatch[1])) * 1000 : 3600 * 1000;
  cachedFirebaseCerts = { certs, expiresAt: now + ttlMs };
  return certs;
}

async function verifyFirebaseAdminToken(
  idToken: string,
): Promise<{ uid: string; email: string } | null> {
  try {
    const parts = idToken.split('.');
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    const header = JSON.parse(
      Buffer.from(headerB64, 'base64url').toString('utf8'),
    ) as { alg?: string; kid?: string };
    const payload = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8'),
    ) as {
      aud?: string;
      iss?: string;
      sub?: string;
      exp?: number;
      iat?: number;
      auth_time?: number;
      email?: string;
      email_verified?: boolean;
    };

    if (header.alg !== 'RS256' || !header.kid) return null;
    const certs = await getFirebasePublicCerts();
    const cert = certs[header.kid];
    if (!cert) return null;

    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    const sigValid = verifier.verify(cert, Buffer.from(sigB64, 'base64url'));
    if (!sigValid) return null;

    const nowSec = Math.floor(Date.now() / 1000);
    if (
      payload.aud !== FIREBASE_PROJECT_ID ||
      payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}` ||
      typeof payload.sub !== 'string' ||
      !payload.sub ||
      typeof payload.exp !== 'number' ||
      payload.exp <= nowSec ||
      typeof payload.iat !== 'number' ||
      payload.iat > nowSec + 300
    ) {
      return null;
    }

    if (
      !payload.email ||
      payload.email.trim().toLowerCase() !== ADMIN_GOOGLE_EMAIL.toLowerCase() ||
      payload.email_verified !== true
    ) {
      return null;
    }

    return { uid: payload.sub, email: payload.email };
  } catch {
    return null;
  }
}

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function extractBearer(req: Request): SessionPayload | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  return verifySessionToken(authHeader.slice(7).trim());
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const session = extractBearer(req);
  if (!session) {
    res.status(401).json({ error: 'جلسة الأدمن المطور مطلوبة.' });
    return;
  }
  if (session.role !== 'admin') {
    res.status(403).json({
      error: 'صلاحية المسح والإدارة العليا مقتصرة على الأدمن المطور فقط.',
    });
    return;
  }
  (req as Request & { session: SessionPayload }).session = session;
  next();
}

async function requireAdminOrFirebaseAdmin(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const session = extractBearer(req);
  if (session?.role === 'admin') {
    (req as Request & { session: SessionPayload }).session = session;
    next();
    return;
  }

  const fbHeader = req.headers['x-firebase-id-token'];
  const idToken = typeof fbHeader === 'string' ? fbHeader.trim() : '';
  if (idToken) {
    const verified = await verifyFirebaseAdminToken(idToken);
    if (verified) {
      (req as Request & { session: SessionPayload }).session = {
        role: 'admin',
        name: 'الأدمن المطور',
        exp: Date.now() + 60 * 60 * 1000,
      };
      next();
      return;
    }
  }

  res.status(401).json({ error: 'جلسة الأدمن المطور مطلوبة.' });
}

async function requireStaff(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const session = extractBearer(req);
    if (!session) {
      res.status(401).json({ error: 'جلسة الدخول منتهية أو غير صالحة.' });
      return;
    }
    const stationId = req.params.stationId;
    if (
      session.role !== 'admin' &&
      (!session.stationId || session.stationId !== stationId)
    ) {
      res.status(403).json({ error: 'غير مصرح بالوصول إلى بيانات محطة أخرى.' });
      return;
    }
    if (session.role !== 'admin' && store.appFrozen) {
      res.status(423).json({
        error: store.appFrozenMessage || GLOBAL_APP_FREEZE_MSG,
        appFrozen: true,
      });
      return;
    }
    if (session.role !== 'admin') {
      const missingStation = !store.stations[stationId];
      const missingCode = Boolean(session.code && !store.codes[session.code]);
      if ((missingStation || missingCode) && session.code) {
        await tryHydrateStaffCodeFromFirestore(session.code);
      }
      if (session.role === 'accountant' && session.accountantId) {
        const bucket = getBucket(stationId);
        const accRec = bucket.accountants?.[session.accountantId];
        if (!accRec || !accRec.active) {
          res.status(403).json({ error: SUSPENDED_STAFF_MSG });
          return;
        }
      } else if (session.code) {
        const codeRec = store.codes[session.code];
        if (!codeRec || !codeRec.active) {
          res.status(403).json({
            error:
              session.role === 'collector' || session.role === 'accountant'
                ? SUSPENDED_STAFF_MSG
                : 'تم إيقاف هذا الكود من قِبل الإدارة.',
          });
          return;
        }
      }
    }
    (req as Request & { session: SessionPayload }).session = session;
    next();
  } catch (err) {
    next(err);
  }
}

function normalizeCode(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '');
}

function normalizeId(raw: unknown): string {
  const clean = String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 120);
  return clean || `id_${Date.now()}`;
}

function generateAccessCode(
  role: 'manager' | 'collector' | 'accountant',
): string {
  const prefix =
    role === 'manager' ? 'MGR' : role === 'accountant' ? 'ACC' : 'COL';
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const block = () =>
    Array.from({ length: 4 }, () => chars[crypto.randomInt(chars.length)]).join(
      '',
    );
  let candidate = `${prefix}-${block()}-${block()}`;
  while (store.codes[candidate]) {
    candidate = `${prefix}-${block()}-${block()}`;
  }
  return candidate;
}

function normalizeArabicName(name: string): string {
  return name
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .toLowerCase();
}

function normalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.startsWith('00967')) return digits.slice(5);
  if (digits.startsWith('967') && digits.length >= 11) return digits.slice(3);
  if (digits.startsWith('0') && digits.length === 10) return digits.slice(1);
  return digits;
}

function normalizeArabicZone(value: string): string {
  return String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .toLowerCase();
}

const WILDCARD_ZONES = new Set([
  'جميع الحارات',
  'جميع المناطق',
  'كل الحارات',
  'كل المناطق',
  'الكل',
  'عام',
  'all',
  '*',
]);

function subscriberBelongsToCollectorServer(
  sub: Pick<SubscriberRecord, 'zoneStreet' | 'assignedCollectorId' | 'collectorCode'>,
  collector?: AccessCodeRecord | null,
): boolean {
  if (!collector) return false;
  const colCode = normalizeCode(collector.code);
  const explicit = normalizeCode(sub.assignedCollectorId || sub.collectorCode || '');
  if (explicit && explicit !== 'UNASSIGNED') {
    return Boolean(colCode && explicit === colCode);
  }
  const effectiveZones = (collector.assignedZones ?? [])
    .map(normalizeArabicZone)
    .filter((z) => z.length > 0 && !WILDCARD_ZONES.has(z));
  if (effectiveZones.length === 0) return false;
  const subZone = normalizeArabicZone(sub.zoneStreet);
  if (!subZone) return false;
  return effectiveZones.some((z) => subZone === z);
}

function formatServerReceiptNumber(seq: number): string {
  const clean = Math.max(1, Math.round(Number(seq) || 1));
  return String(clean).padStart(5, '0');
}

function parseServerReceiptSeq(seq?: unknown, num?: unknown): number {
  if (typeof seq === 'number' && Number.isInteger(seq) && seq >= 1) {
    return seq;
  }
  const raw = String(num ?? '').trim();
  const m = raw.match(/(\d{1,10})$/);
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 1 ? n : 0;
}

function collectUsedServerReceiptSeqs(
  bucket: StationDataBucket,
  excludeId?: string,
): Set<number> {
  const used = new Set<number>();
  for (const rc of Object.values(bucket.receipts ?? {})) {
    if (!rc || rc.id === excludeId) continue;
    const s = parseServerReceiptSeq(rc.receiptSeq, rc.receiptNumber);
    if (s >= 1) used.add(s);
  }
  for (const p of Object.values(bucket.payments ?? {})) {
    if (!p || p.id === excludeId || p.isReversal || p.isTest) continue;
    const s = parseServerReceiptSeq(p.receiptSeq, p.receiptNumber);
    if (s >= 1) used.add(s);
  }
  return used;
}

function allocateNextServerReceiptSeq(
  bucket: StationDataBucket,
  minFloor = 0,
): number {
  const used = collectUsedServerReceiptSeqs(bucket);
  const maxUsed = used.size > 0 ? Math.max(...used) : 0;
  const base = Math.max(
    Number(bucket.receiptCounter ?? 0) || 0,
    maxUsed,
    Math.floor(Number(minFloor) || 0),
  );
  const nextSeq = base + 1;
  bucket.receiptCounter = nextSeq;
  return nextSeq;
}

function compareServerChronoAsc(
  aDate?: string,
  bDate?: string,
  aSeq?: number,
  bSeq?: number,
  aId?: string,
  bId?: string,
): number {
  const aMs = aDate ? Date.parse(aDate) : NaN;
  const bMs = bDate ? Date.parse(bDate) : NaN;
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return aMs - bMs;
  }
  const strCmp = String(aDate ?? '').localeCompare(String(bDate ?? ''));
  if (strCmp !== 0) return strCmp;
  const sa = typeof aSeq === 'number' && aSeq >= 1 ? aSeq : Number.MAX_SAFE_INTEGER;
  const sb = typeof bSeq === 'number' && bSeq >= 1 ? bSeq : Number.MAX_SAFE_INTEGER;
  if (sa !== sb) return sa - sb;
  return String(aId ?? '').localeCompare(String(bId ?? ''));
}

function buildStationStatePayload(
  stationId: string,
  role: 'admin' | 'manager' | 'collector' | 'accountant',
  collectorCode?: string,
) {
  const station = store.stations[stationId];
  const bucket = getBucket(stationId);
  reconcileBucketSubscribersServer(bucket);
  const allSubscribers = Object.values(bucket.subscribers);
  const allReadings = Object.values(bucket.readings).sort((a, b) =>
    compareServerChronoAsc(a.recordedAt, b.recordedAt, undefined, undefined, a.id, b.id),
  );
  const allReceipts = Object.values(bucket.receipts).sort((a, b) =>
    compareServerChronoAsc(
      a.paidAt,
      b.paidAt,
      parseServerReceiptSeq(a.receiptSeq, a.receiptNumber),
      parseServerReceiptSeq(b.receiptSeq, b.receiptNumber),
      a.id,
      b.id,
    ),
  );
  const allAlerts = Object.values(bucket.alerts ?? {}).sort((a, b) =>
    compareServerChronoAsc(a.createdAt, b.createdAt, undefined, undefined, a.id, b.id),
  );

  const stationCodes = Object.values(store.codes).filter(
    (c) => c.stationId === stationId,
  );
  const allPayments = Object.values(bucket.payments ?? {}).sort((a, b) =>
    compareServerChronoAsc(
      a.paidAt,
      b.paidAt,
      parseServerReceiptSeq(a.receiptSeq, a.receiptNumber),
      parseServerReceiptSeq(b.receiptSeq, b.receiptNumber),
      a.id,
      b.id,
    ),
  );
  const allLedger = Object.values(bucket.ledger ?? {}).sort((a, b) =>
    compareServerChronoAsc(
      a.date || a.createdAt,
      b.date || b.createdAt,
      undefined,
      undefined,
      a.id,
      b.id,
    ),
  );

  if (role === 'collector' && collectorCode) {
    const colRecord = store.codes[collectorCode];
    const normColCode = normalizeCode(collectorCode);
    const filteredSubscribers = allSubscribers.filter((s) =>
      subscriberBelongsToCollectorServer(s, colRecord),
    );
    const subIds = new Set(filteredSubscribers.map((s) => s.id));
    return {
      station,
      collectors: colRecord ? [colRecord] : [],
      subscribers: filteredSubscribers,
      readings: allReadings.filter((r) => subIds.has(r.subscriberId)),
      receipts: allReceipts.filter(
        (rc) =>
          subIds.has(rc.subscriberId) &&
          (!rc.collectorCode || normalizeCode(rc.collectorCode) === normColCode),
      ),
      alerts: [],
      expenses: [],
      collectorLocations: [],
      payments: allPayments.filter(
        (p) =>
          !p.isTest &&
          subIds.has(p.subscriberId) &&
          p.recordedByRole === 'collector' &&
          (!p.collectorCode || normalizeCode(p.collectorCode) === normColCode),
      ),
      ledger: allLedger.filter((l) => !l.isTest && subIds.has(l.subscriberId)),
    };
  }

  const allExpenses = Object.values(bucket.expenses ?? {}).sort((a, b) =>
    compareServerChronoAsc(a.date || a.createdAt, b.date || b.createdAt, undefined, undefined, a.id, b.id),
  );
  const allLocations = Object.values(bucket.collectorLocations ?? {}).sort((a, b) =>
    compareServerChronoAsc(a.updatedAt, b.updatedAt, undefined, undefined, a.collectorCode, b.collectorCode),
  );

  return {
    station,
    collectors: stationCodes.filter((c) => c.role === 'collector'),
    managers: stationCodes.filter((c) => c.role === 'manager'),
    subscribers: allSubscribers,
    readings: allReadings,
    receipts: allReceipts,
    alerts: allAlerts,
    expenses: allExpenses,
    collectorLocations: allLocations,
    payments: allPayments,
    ledger: allLedger,
  };
}

interface FirestoreRestValue {
  stringValue?: string;
  integerValue?: string;
  doubleValue?: number;
  booleanValue?: boolean;
  timestampValue?: string;
}

function dedupeStringsServer(items: string[] | undefined): string[] {
  if (!items || items.length === 0) return [];
  return Array.from(new Set(items.filter(Boolean)));
}

function mergeSubscriberRecordsServer(
  existing: SubscriberRecord | undefined,
  incoming: SubscriberRecord,
): SubscriberRecord {
  if (!existing) return incoming;
  const mergedAppliedRd = dedupeStringsServer([
    ...(existing.appliedReadingIds ?? []),
    ...(incoming.appliedReadingIds ?? []),
  ]);
  const mergedAppliedRc = dedupeStringsServer([
    ...(existing.appliedReceiptIds ?? []),
    ...(incoming.appliedReceiptIds ?? []),
  ]);

  const exTs = String(existing.updatedAt ?? '');
  const inTs = String(incoming.updatedAt ?? '');

  const incomingIsNewer =
    inTs > exTs ||
    (inTs === exTs &&
      (incoming.appliedReceiptIds?.length ?? 0) +
        (incoming.appliedReadingIds?.length ?? 0) >=
        (existing.appliedReceiptIds?.length ?? 0) +
          (existing.appliedReadingIds?.length ?? 0));

  const base = incomingIsNewer ? incoming : existing;
  const other = incomingIsNewer ? existing : incoming;

  return {
    ...other,
    ...base,
    ...(mergedAppliedRd.length > 0 ? { appliedReadingIds: mergedAppliedRd } : {}),
    ...(mergedAppliedRc.length > 0 ? { appliedReceiptIds: mergedAppliedRc } : {}),
    updatedAt: inTs >= exTs ? inTs : exTs,
  };
}

function reconcileBucketSubscribersServer(bucket: StationDataBucket): void {
  const entries = Object.entries(bucket.subscribers ?? {});
  if (entries.length === 0) return;

  const subKeyById = new Map<string, string>();
  const subsForReconcile: Subscriber[] = entries.map(([subKey, sub]) => {
    subKeyById.set(sub.id, subKey);
    return {
      ...sub,
      syncStatus: 'synced' as const,
    };
  });

  const readingsForReconcile: MeterReading[] = Object.values(bucket.readings ?? {}).map((r) => ({
    ...r,
    collectorUid: r.collectorCode || '',
    syncStatus: 'synced' as const,
  }));

  const receiptsForReconcile: PaymentReceipt[] = Object.values(bucket.receipts ?? {}).map((rc) => ({
    ...rc,
    collectorUid: rc.collectorCode || '',
    syncStatus: 'synced' as const,
  }));

  const paymentsForReconcile: StationPaymentRecord[] = Object.values(bucket.payments ?? {}).map((p) => ({
    ...p,
    syncStatus: 'synced' as const,
  }));

  const ledgerForReconcile: LedgerEntry[] = Object.values(bucket.ledger ?? {}).map((l) => ({
    ...l,
    syncStatus: 'synced' as const,
  }));

  const reconciled = reconcileSubscribersWithFullLedger({
    subscribers: subsForReconcile,
    readings: readingsForReconcile,
    receipts: receiptsForReconcile,
    payments: paymentsForReconcile,
    ledgerEntries: ledgerForReconcile,
  });

  for (const nextSub of reconciled) {
    const subKey = subKeyById.get(nextSub.id);
    if (!subKey) continue;
    const prevSub = bucket.subscribers[subKey];
    if (!prevSub) continue;
    const { syncStatus: _omitSync, ...withoutSync } = nextSub;
    void _omitSync;
    bucket.subscribers[subKey] = {
      ...prevSub,
      ...withoutSync,
    };
  }
}

function findBucketSubscriber(
  bucket: StationDataBucket,
  subId: string,
  meterNumber?: unknown,
): SubscriberRecord | undefined {
  if (subId && bucket.subscribers[subId]) {
    return bucket.subscribers[subId];
  }
  const meter = String(meterNumber ?? '').trim();
  if (!meter) return undefined;
  return Object.values(bucket.subscribers).find(
    (s) => s.meterNumber.trim() === meter,
  );
}

function getStationClearCutoffServer(st?: StationRecord | null): string {
  if (!st || st.foundationalExcelUploaded !== false || !st.foundationalClearedAt) {
    return '';
  }
  const clr = String(st.foundationalClearedAt);
  const up = String(st.foundationalExcelUploadedAt ?? '');
  if (up && up > clr) return '';
  return clr;
}

function isAfterClearServer(ts: unknown, cutoff: string): boolean {
  if (!cutoff) return true;
  if (typeof ts !== 'string' || !ts) return false;
  return ts > cutoff;
}

function mergeBucketDataIntoStore(
  stationId: string,
  bucketIn: Partial<StationDataBucket>,
): void {
  const cleanBucket = stripPhotosFromBucket({
    subscribers: bucketIn.subscribers ?? {},
    readings: bucketIn.readings ?? {},
    receipts: bucketIn.receipts ?? {},
    alerts: bucketIn.alerts ?? {},
    expenses: bucketIn.expenses ?? {},
    collectorLocations: bucketIn.collectorLocations ?? {},
    payments: bucketIn.payments ?? {},
    ledger: bucketIn.ledger ?? {},
  });
  const target = getBucket(stationId);
  const clearCutoff = getStationClearCutoffServer(store.stations[stationId]);

  for (const [subKey, incomingSub] of Object.entries(cleanBucket.subscribers)) {
    if (!incomingSub) continue;
    if (!isAfterClearServer(incomingSub.updatedAt, clearCutoff)) continue;
    target.subscribers[subKey] = mergeSubscriberRecordsServer(
      target.subscribers[subKey],
      incomingSub,
    );
  }

  for (const [rdKey, incomingRd] of Object.entries(cleanBucket.readings)) {
    if (!incomingRd || !isAfterClearServer(incomingRd.recordedAt, clearCutoff)) continue;
    const existing = target.readings[rdKey];
    if (!existing) {
      target.readings[rdKey] = incomingRd;
    } else {
      const keepStatus =
        existing.approvalStatus === 'approved' || existing.approvalStatus === 'rejected'
          ? existing.approvalStatus
          : incomingRd.approvalStatus;
      target.readings[rdKey] = {
        ...existing,
        ...incomingRd,
        approvalStatus: keepStatus,
        hasLocalPhoto: Boolean(existing.hasLocalPhoto || incomingRd.hasLocalPhoto),
      };
    }
  }

  for (const [rcKey, incomingRc] of Object.entries(cleanBucket.receipts)) {
    if (!incomingRc || !isAfterClearServer(incomingRc.paidAt, clearCutoff)) continue;
    if (!target.receipts[rcKey]) {
      target.receipts[rcKey] = incomingRc;
    }
  }

  for (const [alKey, incomingAl] of Object.entries(cleanBucket.alerts)) {
    if (!incomingAl || !isAfterClearServer(incomingAl.createdAt, clearCutoff)) continue;
    const existing = target.alerts[alKey];
    if (!existing || (existing.status === 'pending' && incomingAl.status !== 'pending')) {
      target.alerts[alKey] = incomingAl;
    }
  }

  if (!target.payments) target.payments = {};
  for (const [payKey, incomingPay] of Object.entries(cleanBucket.payments ?? {})) {
    if (!incomingPay || !isAfterClearServer(incomingPay.paidAt, clearCutoff)) continue;
    if (!target.payments[payKey]) {
      target.payments[payKey] = incomingPay;
    }
  }

  if (!target.ledger) target.ledger = {};
  for (const [ledKey, incomingLed] of Object.entries(cleanBucket.ledger ?? {})) {
    if (!incomingLed || !isAfterClearServer(incomingLed.createdAt || incomingLed.date, clearCutoff)) {
      continue;
    }
    if (!target.ledger[ledKey]) {
      target.ledger[ledKey] = incomingLed;
    }
  }

  for (const [exKey, incomingEx] of Object.entries(cleanBucket.expenses ?? {})) {
    if (!incomingEx || !isAfterClearServer(incomingEx.createdAt || incomingEx.date, clearCutoff)) {
      continue;
    }
    if (!target.expenses) target.expenses = {};
    target.expenses[exKey] = incomingEx;
  }
  for (const [locKey, incomingLoc] of Object.entries(
    cleanBucket.collectorLocations ?? {},
  )) {
    if (!incomingLoc) continue;
    if (!target.collectorLocations) target.collectorLocations = {};
    const existing = target.collectorLocations[locKey];
    if (
      !existing ||
      String(incomingLoc.updatedAt ?? '') >= String(existing.updatedAt ?? '')
    ) {
      target.collectorLocations[locKey] = incomingLoc;
    }
  }

  reconcileBucketSubscribersServer(target);
}

function readRestNum(v?: FirestoreRestValue): number {
  if (!v) return 0;
  if (typeof v.doubleValue === 'number') return v.doubleValue;
  if (typeof v.integerValue === 'string') return Number(v.integerValue) || 0;
  return 0;
}

function readRestStr(v?: FirestoreRestValue): string {
  return typeof v?.stringValue === 'string' ? v.stringValue : '';
}

function readRestTs(v?: FirestoreRestValue): string {
  if (typeof v?.timestampValue === 'string') return v.timestampValue;
  if (typeof v?.stringValue === 'string') return v.stringValue;
  return new Date().toISOString();
}

function readRestTsOrEmpty(v?: FirestoreRestValue): string {
  if (typeof v?.timestampValue === 'string') return v.timestampValue;
  if (typeof v?.stringValue === 'string') return v.stringValue;
  return '';
}

async function fetchFirestoreSubcollectionDocs(
  stationId: string,
  subcollection: 'readings' | 'receipts' | 'alerts' | 'payments' | 'ledger' | 'subscribers' | 'collectors',
): Promise<Array<{ id: string; fields: Record<string, FirestoreRestValue> }>> {
  const results: Array<{ id: string; fields: Record<string, FirestoreRestValue> }> = [];
  let pageToken = '';
  for (let page = 0; page < 4; page++) {
    const url =
      `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/${encodeURIComponent(FIREBASE_DATABASE_ID)}/documents/stations/${encodeURIComponent(stationId)}/${subcollection}?pageSize=500` +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
    const resp = await fetchWithAbortTimeout(url, {}, 2500);
    if (!resp.ok) break;
    const json = (await resp.json()) as {
      documents?: Array<{
        name?: string;
        fields?: Record<string, FirestoreRestValue>;
      }>;
      nextPageToken?: string;
    };
    for (const d of json.documents ?? []) {
      const id = d.name?.split('/').pop();
      if (id && d.fields) {
        results.push({ id, fields: d.fields });
      }
    }
    if (!json.nextPageToken) break;
    pageToken = json.nextPageToken;
  }
  return results;
}

async function hydrateStationActivityFromFirestore(stationId: string): Promise<void> {
  try {
    const [rdDocs, rcDocs, alDocs, payDocs, ledDocs] = await Promise.all([
      fetchFirestoreSubcollectionDocs(stationId, 'readings'),
      fetchFirestoreSubcollectionDocs(stationId, 'receipts'),
      fetchFirestoreSubcollectionDocs(stationId, 'alerts'),
      fetchFirestoreSubcollectionDocs(stationId, 'payments'),
      fetchFirestoreSubcollectionDocs(stationId, 'ledger'),
    ]);

    if (
      rdDocs.length === 0 &&
      rcDocs.length === 0 &&
      alDocs.length === 0 &&
      payDocs.length === 0 &&
      ledDocs.length === 0
    ) {
      return;
    }

    const readings: Record<string, MeterReadingRecord> = {};
    for (const d of rdDocs) {
      const f = d.fields;
      const aiStatus = readRestStr(f.aiVerificationStatus);
      readings[d.id] = {
        id: d.id,
        subscriberId: readRestStr(f.subscriberId),
        meterNumber: readRestStr(f.meterNumber),
        subscriberName: readRestStr(f.subscriberName),
        previousReading: readRestNum(f.previousReading),
        currentReading: readRestNum(f.currentReading),
        consumptionKwh: readRestNum(f.consumptionKwh),
        kwhPriceYer: readRestNum(f.kwhPriceYer),
        currentBillYer: readRestNum(f.currentBillYer),
        previousDebtYer: readRestNum(f.previousDebtYer),
        totalDueYer: readRestNum(f.totalDueYer),
        photoUrl: '',
        photoSizeKb: 0,
        hasLocalPhoto: Boolean(f.hasLocalPhoto?.booleanValue),
        ...(aiStatus === 'matched' ||
        aiStatus === 'mismatch' ||
        aiStatus === 'pending_offline'
          ? { aiVerificationStatus: aiStatus }
          : {}),
        collectorCode: readRestStr(f.collectorUid),
        collectorName: readRestStr(f.collectorName) || 'المحصّل',
        recordedAt: readRestTsOrEmpty(f.recordedAt ?? f.createdAt),
      };
    }

    const receipts: Record<string, PaymentReceiptRecord> = {};
    for (const d of rcDocs) {
      const f = d.fields;
      const paid = readRestNum(f.amountPaidYer);
      if (!(paid > 0)) continue;
      const rcSeq = readRestNum(f.receiptSeq);
      const rcNum = readRestStr(f.receiptNumber);
      receipts[d.id] = {
        id: d.id,
        ...(rcSeq >= 1 ? { receiptSeq: Math.round(rcSeq) } : {}),
        ...(rcNum ? { receiptNumber: rcNum } : {}),
        ...(typeof f.receiptProvisional?.booleanValue === 'boolean'
          ? { receiptProvisional: f.receiptProvisional.booleanValue }
          : {}),
        subscriberId: readRestStr(f.subscriberId),
        meterNumber: readRestStr(f.meterNumber),
        subscriberName: readRestStr(f.subscriberName),
        readingId: readRestStr(f.readingId),
        amountPaidYer: paid,
        remainingBalanceYer: readRestNum(f.remainingBalanceYer),
        collectorCode: readRestStr(f.collectorUid),
        collectorName: readRestStr(f.collectorName) || 'المحصّل',
        paidAt: readRestTsOrEmpty(f.paidAt ?? f.createdAt),
      };
    }

    const alerts: Record<string, ManagerAlertRecord> = {};
    for (const d of alDocs) {
      const f = d.fields;
      const alertTypeRaw = readRestStr(f.alertType);
      alerts[d.id] = {
        id: d.id,
        stationId: readRestStr(f.stationId) || stationId,
        alertType:
          alertTypeRaw === 'photo_mismatch' ||
          alertTypeRaw === 'high_consumption' ||
          alertTypeRaw === 'lower_reading'
            ? alertTypeRaw
            : 'lower_reading',
        severity: readRestStr(f.severity) === 'critical' ? 'critical' : 'warning',
        status: f.resolved?.booleanValue === true ? 'approved' : 'pending',
        readingId: readRestStr(f.readingId) || d.id,
        subscriberId: readRestStr(f.subscriberId),
        subscriberName: readRestStr(f.subscriberName),
        meterNumber: readRestStr(f.meterNumber),
        collectorName: readRestStr(f.collectorName) || 'المحصّل',
        ...(readRestStr(f.collectorCode)
          ? { collectorCode: readRestStr(f.collectorCode) }
          : {}),
        editedReading: readRestNum(f.editedReading),
        previousReading: readRestNum(f.previousReading),
        photoUrl: '',
        createdAt: readRestTsOrEmpty(f.createdAt),
      };
    }

    const payments: Record<string, StationPaymentServerRecord> = {};
    for (const d of payDocs) {
      const f = d.fields;
      const methodRaw = readRestStr(f.method);
      const roleRaw = readRestStr(f.recordedByRole);
      const paySeq = readRestNum(f.receiptSeq);
      const payNum = readRestStr(f.receiptNumber);
      payments[d.id] = {
        id: d.id,
        ...(paySeq >= 1 ? { receiptSeq: Math.round(paySeq) } : {}),
        ...(payNum ? { receiptNumber: payNum } : {}),
        ...(typeof f.receiptProvisional?.booleanValue === 'boolean'
          ? { receiptProvisional: f.receiptProvisional.booleanValue }
          : {}),
        stationId: readRestStr(f.stationId) || stationId,
        subscriberId: readRestStr(f.subscriberId),
        subscriberNumber: readRestStr(f.subscriberNumber),
        meterNumber: readRestStr(f.meterNumber),
        subscriberName: readRestStr(f.subscriberName),
        amountPaidYer: readRestNum(f.amountPaidYer),
        method:
          methodRaw === 'jeeb' ||
          methodRaw === 'floosak' ||
          methodRaw === 'jawali' ||
          methodRaw === 'one_cash' ||
          methodRaw === 'hawala'
            ? methodRaw
            : 'cash',
        transactionRef: readRestStr(f.transactionRef),
        ...(readRestStr(f.notes) ? { notes: readRestStr(f.notes) } : {}),
        ...(readRestStr(f.collectorCode)
          ? { collectorCode: readRestStr(f.collectorCode) }
          : {}),
        ...(readRestStr(f.accountantCode)
          ? { accountantCode: readRestStr(f.accountantCode) }
          : {}),
        recordedByRole:
          roleRaw === 'collector' || roleRaw === 'manager' ? roleRaw : 'accountant',
        recordedByName: readRestStr(f.recordedByName) || 'المحاسب',
        paidAt: readRestTsOrEmpty(f.paidAt ?? f.createdAt),
        balanceBeforeYer: readRestNum(f.balanceBeforeYer),
        balanceAfterYer: readRestNum(f.balanceAfterYer),
        ...(f.creditAddedYer ? { creditAddedYer: readRestNum(f.creditAddedYer) } : {}),
        ...(f.isReversal?.booleanValue === true ? { isReversal: true } : {}),
        ...(readRestStr(f.reversedPaymentId)
          ? { reversedPaymentId: readRestStr(f.reversedPaymentId) }
          : {}),
        ...(f.isTest?.booleanValue === true ? { isTest: true } : {}),
      };
    }

    const ledger: Record<string, LedgerEntryServerRecord> = {};
    for (const d of ledDocs) {
      const f = d.fields;
      const entryTypeRaw = readRestStr(f.entryType);
      const methodRaw = readRestStr(f.method);
      ledger[d.id] = {
        id: d.id,
        stationId: readRestStr(f.stationId) || stationId,
        subscriberId: readRestStr(f.subscriberId),
        subscriberNumber: readRestStr(f.subscriberNumber),
        meterNumber: readRestStr(f.meterNumber),
        subscriberName: readRestStr(f.subscriberName),
        entryType:
          entryTypeRaw === 'invoice' ||
          entryTypeRaw === 'reversal' ||
          entryTypeRaw === 'opening_balance'
            ? entryTypeRaw
            : 'payment',
        date: readRestTsOrEmpty(f.date ?? f.createdAt),
        description: readRestStr(f.description),
        debitYer: readRestNum(f.debitYer),
        creditYer: readRestNum(f.creditYer),
        balanceAfterYer: readRestNum(f.balanceAfterYer),
        ...(f.creditBalanceAfterYer
          ? { creditBalanceAfterYer: readRestNum(f.creditBalanceAfterYer) }
          : {}),
        ...(readRestStr(f.refId) ? { refId: readRestStr(f.refId) } : {}),
        ...(methodRaw === 'cash' ||
        methodRaw === 'jeeb' ||
        methodRaw === 'floosak' ||
        methodRaw === 'jawali' ||
        methodRaw === 'one_cash' ||
        methodRaw === 'hawala'
          ? { method: methodRaw }
          : {}),
        ...(readRestStr(f.transactionRef)
          ? { transactionRef: readRestStr(f.transactionRef) }
          : {}),
        createdBy: readRestStr(f.createdBy) || 'المحاسب',
        createdAt: readRestTsOrEmpty(f.createdAt),
        ...(f.isTest?.booleanValue === true ? { isTest: true } : {}),
      };
    }

    mergeBucketDataIntoStore(stationId, {
      readings,
      receipts,
      alerts,
      payments,
      ledger,
    });
  } catch {
    // Non-blocking Firestore subcollection hydration
  }
}

async function tryHydrateStaffCodeFromFirestore(
  rawCode: string,
): Promise<boolean> {
  const normalized = normalizeCode(rawCode);
  if (normalized.length < 4) return false;
  try {
    const accessHash = sha256Hex(`staff:${normalized}`);
    const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/${encodeURIComponent(FIREBASE_DATABASE_ID)}/documents/staffVault/${accessHash}`;
    const resp = await fetchWithAbortTimeout(url, {}, 2500);
    if (!resp.ok) return false;
    const docData = (await resp.json()) as {
      fields?: Record<string, FirestoreRestValue>;
    };
    const fields = docData.fields;
    if (!fields?.accessJson?.stringValue || !fields?.stationJson?.stringValue) {
      return false;
    }

    const access = JSON.parse(
      fields.accessJson.stringValue,
    ) as AccessCodeRecord;
    const station = JSON.parse(
      fields.stationJson.stringValue,
    ) as StationRecord;
    if (
      !access?.code ||
      normalizeCode(access.code) !== normalized ||
      !station?.stationId ||
      access.stationId !== station.stationId
    ) {
      return false;
    }

    if (!store.stations[station.stationId]) {
      store.stations[station.stationId] = station;
    }
    if (typeof store.stations[station.stationId].aiPhotoVerificationEnabled !== 'boolean') {
      const sealAt = new Date().toISOString();
      store.stations[station.stationId].aiPhotoVerificationEnabled = true;
      store.stations[station.stationId].aiPhotoVerificationSealedAt = sealAt;
      store.stations[station.stationId].aiPhotoVerificationSealed = sealAiPhotoVerification(
        station.stationId,
        true,
        sealAt,
      );
    }
    try {
      const tariffUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/${encodeURIComponent(FIREBASE_DATABASE_ID)}/documents/stations/${encodeURIComponent(station.stationId)}/settings/tariff`;
      const tariffResp = await fetchWithAbortTimeout(tariffUrl, {}, 2200);
      if (tariffResp.ok) {
        const tariffDoc = (await tariffResp.json()) as {
          fields?: Record<string, FirestoreRestValue>;
        };
        const tf = tariffDoc.fields;
        if (tf) {
          const incomingVer = Number(tf.version?.integerValue ?? tf.version?.doubleValue ?? 1);
          const localVer = Number(store.stations[station.stationId].tariffVersion ?? 0);
          if (incomingVer >= localVer) {
            store.stations[station.stationId].kwhPriceYer = Math.max(
              0,
              Number(tf.pricePerKwh?.doubleValue ?? tf.pricePerKwh?.integerValue ?? store.stations[station.stationId].kwhPriceYer),
            );
            store.stations[station.stationId].minimumFeeYer = Math.max(
              0,
              Number(tf.minCharge?.doubleValue ?? tf.minCharge?.integerValue ?? store.stations[station.stationId].minimumFeeYer),
            );
            store.stations[station.stationId].mainGeneratorKwh = Math.max(
              0,
              Number(tf.mainGeneratorKwh?.doubleValue ?? tf.mainGeneratorKwh?.integerValue ?? store.stations[station.stationId].mainGeneratorKwh),
            );
            if (tf.stationName?.stringValue) {
              store.stations[station.stationId].stationName = tf.stationName.stringValue;
            }
            store.stations[station.stationId].tariffVersion = incomingVer;
          }
        }
      }
    } catch {
      // Non-blocking tariff hydration
    }

    // Check top-level `codes/{normalized}` document for freshest `active` and `pinResetAt`
    try {
      const codeUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/${encodeURIComponent(FIREBASE_DATABASE_ID)}/documents/codes/${encodeURIComponent(normalized)}`;
      const codeResp = await fetchWithAbortTimeout(codeUrl, {}, 2200);
      if (codeResp.ok) {
        const codeDoc = (await codeResp.json()) as {
          fields?: Record<string, FirestoreRestValue>;
        };
        if (codeDoc.fields) {
          if (typeof codeDoc.fields.active?.booleanValue === 'boolean') {
            access.active = codeDoc.fields.active.booleanValue;
          }
          if (typeof codeDoc.fields.pinResetAt?.stringValue === 'string') {
            access.pinResetAt = codeDoc.fields.pinResetAt.stringValue;
          }
        }
      }
    } catch {
      // Keep staffVault access record if top-level code doc unavailable
    }

    store.codes[normalized] = access;

    if (fields.collectorsJson?.stringValue) {
      const collectors = JSON.parse(
        fields.collectorsJson.stringValue,
      ) as AccessCodeRecord[];
      if (Array.isArray(collectors)) {
        for (const col of collectors) {
          if (col?.code && col.stationId === station.stationId) {
            const cKey = normalizeCode(col.code);
            if (!store.codes[cKey]) {
              store.codes[cKey] = col;
            }
          }
        }
      }
    }

    if (fields.stationDataJson?.stringValue) {
      const bucketIn = JSON.parse(
        fields.stationDataJson.stringValue,
      ) as Partial<StationDataBucket>;
      mergeBucketDataIntoStore(station.stationId, bucketIn);
    } else {
      getBucket(station.stationId);
    }

    await hydrateStationActivityFromFirestore(station.stationId);
    saveStore(store);
    return true;
  } catch {
    // Fallback: hydrate directly from public `codes/{code}` + `stations/{stationId}` REST documents
  }

  try {
    const codeUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/${encodeURIComponent(FIREBASE_DATABASE_ID)}/documents/codes/${encodeURIComponent(normalized)}`;
    const codeResp = await fetchWithAbortTimeout(codeUrl, {}, 2500);
    if (!codeResp.ok) return false;
    const codeDoc = (await codeResp.json()) as {
      fields?: Record<string, FirestoreRestValue>;
    };
    const cf = codeDoc.fields;
    const stationId = cf?.stationId?.stringValue;
    const roleRaw = cf?.role?.stringValue;
    if (
      !stationId ||
      (roleRaw !== 'manager' &&
        roleRaw !== 'collector' &&
        roleRaw !== 'accountant')
    ) {
      return false;
    }

    if (!store.stations[stationId]) {
      const stUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/${encodeURIComponent(FIREBASE_DATABASE_ID)}/documents/stations/${encodeURIComponent(stationId)}`;
      const tariffUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/${encodeURIComponent(FIREBASE_DATABASE_ID)}/documents/stations/${encodeURIComponent(stationId)}/settings/tariff`;
      const [stResp, tariffResp] = await Promise.all([
        fetchWithAbortTimeout(stUrl, {}, 2500),
        fetchWithAbortTimeout(tariffUrl, {}, 2200).catch(() => null),
      ]);
      if (stResp.ok) {
        const stDoc = (await stResp.json()) as {
          fields?: Record<string, FirestoreRestValue>;
        };
        const sf = stDoc.fields;
        const tariffJson =
          tariffResp && tariffResp.ok
            ? ((await tariffResp.json().catch(() => null)) as {
                fields?: Record<string, FirestoreRestValue>;
              } | null)
            : null;
        const tf = tariffJson?.fields;
        const sealAt = new Date().toISOString();
        const aiEnabled =
          typeof sf?.aiPhotoVerificationEnabled?.booleanValue === 'boolean'
            ? sf.aiPhotoVerificationEnabled.booleanValue
            : true;
        if (sf) {
          store.stations[stationId] = {
            stationId,
            stationName:
              tf?.stationName?.stringValue ||
              sf.stationName?.stringValue ||
              cf?.stationName?.stringValue ||
              'محطة كهرباء',
            kwhPriceYer: Math.max(
              0,
              Number(
                tf?.pricePerKwh?.doubleValue ??
                  tf?.pricePerKwh?.integerValue ??
                  sf.kwhPriceYer?.doubleValue ??
                  sf.kwhPriceYer?.integerValue ??
                  0,
              ),
            ),
            minimumFeeYer: Math.max(
              0,
              Number(
                tf?.minCharge?.doubleValue ??
                  tf?.minCharge?.integerValue ??
                  sf.minimumFeeYer?.doubleValue ??
                  sf.minimumFeeYer?.integerValue ??
                  0,
              ),
            ),
            mainGeneratorKwh: Math.max(
              0,
              Number(
                tf?.mainGeneratorKwh?.doubleValue ??
                  tf?.mainGeneratorKwh?.integerValue ??
                  sf.mainGeneratorKwh?.doubleValue ??
                  sf.mainGeneratorKwh?.integerValue ??
                  0,
              ),
            ),
            ...(tf?.version
              ? {
                  tariffVersion: Number(
                    tf.version.integerValue ?? tf.version.doubleValue ?? 1,
                  ),
                }
              : {}),
            ...(sf.licenseCode?.stringValue
              ? { licenseCode: sf.licenseCode.stringValue }
              : {}),
            licenseStatus: sf.licenseStatus?.stringValue === 'suspended' ? 'suspended' : 'active',
            maxCollectors: Number(sf.maxCollectors?.integerValue ?? sf.maxCollectors?.doubleValue ?? 25),
            maxSubscribers: Number(sf.maxSubscribers?.integerValue ?? sf.maxSubscribers?.doubleValue ?? 10000),
            aiPhotoVerificationEnabled: aiEnabled,
            ...(aiEnabled
              ? {
                  aiPhotoVerificationSealedAt: sealAt,
                  aiPhotoVerificationSealed: sealAiPhotoVerification(
                    stationId,
                    true,
                    sealAt,
                  ),
                }
              : {}),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
        }
      }
    }

    const nowIso = new Date().toISOString();
    const record: AccessCodeRecord = {
      code: normalized,
      role: roleRaw,
      name: cf?.name?.stringValue || 'موظف',
      phone: cf?.phone?.stringValue || '',
      stationId,
      stationName:
        cf?.stationName?.stringValue ||
        store.stations[stationId]?.stationName ||
        'محطة كهرباء',
      assignedZones: [],
      permissions: {
        canRecordReadings: roleRaw !== 'accountant',
        canCollectCash: true,
        canSendInvoices: true,
        canViewDebts: true,
      },
      active: cf?.active?.booleanValue !== false,
      ...(cf?.accountantId?.stringValue
        ? { accountantId: cf.accountantId.stringValue }
        : {}),
      ...(cf?.managerCode?.stringValue
        ? { managerCode: cf.managerCode.stringValue }
        : {}),
      createdBy: cf?.createdBy?.stringValue || 'manager',
      createdAt: cf?.createdAt?.stringValue || nowIso,
      updatedAt: cf?.updatedAt?.stringValue || nowIso,
    };
    store.codes[normalized] = record;

    if (roleRaw === 'accountant' && record.accountantId) {
      const bucket = getBucket(stationId);
      if (!bucket.accountants) bucket.accountants = {};
      if (!bucket.accountants[record.accountantId]) {
        bucket.accountants[record.accountantId] = {
          id: record.accountantId,
          stationId,
          stationName: record.stationName,
          name: record.name,
          phone: record.phone,
          passwordHash: '',
          active: record.active,
          activationCode: normalized,
          createdBy: record.createdBy,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
        };
      }
    }

    await Promise.all([
      hydrateStationActivityFromFirestore(stationId),
      (async () => {
        try {
          const [subDocs, colDocs] = await Promise.all([
            fetchFirestoreSubcollectionDocs(stationId, 'subscribers').catch(() => []),
            fetchFirestoreSubcollectionDocs(stationId, 'collectors').catch(() => []),
          ]);
          if (subDocs.length > 0) {
            const subscribers: Record<string, SubscriberRecord> = {};
            for (const d of subDocs) {
              const f = d.fields;
              const name = readRestStr(f.subscriberName);
              if (!name.trim()) continue;
              const num = readRestStr(f.subscriberNumber) || d.id.replace(/^sub_/, '');
              subscribers[d.id] = {
                id: d.id,
                subscriberNumber: num,
                meterNumber: readRestStr(f.meterNumber),
                needsMeterNumberCompletion: Boolean(f.needsMeterNumberCompletion?.booleanValue),
                needsMeterReview: Boolean(f.needsMeterReview?.booleanValue),
                ...(readRestStr(f.previousReadingDate)
                  ? { previousReadingDate: readRestStr(f.previousReadingDate) }
                  : {}),
                subscriberName: name,
                phone: readRestStr(f.phone),
                previousReading: Math.max(0, readRestNum(f.previousReading)),
                currentReading: Math.max(0, readRestNum(f.currentReading)),
                previousDebtYer: Math.max(0, readRestNum(f.previousDebtYer)),
                creditBalanceYer: Math.max(0, readRestNum(f.creditBalanceYer)),
                zoneStreet: readRestStr(f.zoneStreet) || 'شارع عام',
                sequenceOrder: Math.max(1, Math.round(readRestNum(f.sequenceOrder) || 1)),
                ...(readRestStr(f.assignedCollectorId)
                  ? { assignedCollectorId: readRestStr(f.assignedCollectorId) }
                  : {}),
                ...(readRestStr(f.collectorCode)
                  ? { collectorCode: readRestStr(f.collectorCode) }
                  : {}),
                updatedAt: readRestTs(f.updatedAt),
              };
            }
            if (Object.keys(subscribers).length > 0) {
              mergeBucketDataIntoStore(stationId, { subscribers });
            }
          }
          for (const d of colDocs) {
            const f = d.fields;
            const cKey = normalizeCode(readRestStr(f.code) || d.id);
            if (!cKey || store.codes[cKey]) continue;
            store.codes[cKey] = {
              code: cKey,
              role: 'collector',
              name: readRestStr(f.name) || 'المحصّل',
              phone: readRestStr(f.phone),
              stationId,
              stationName: store.stations[stationId]?.stationName || record.stationName,
              assignedZones: [],
              permissions: {
                canRecordReadings: true,
                canCollectCash: true,
                canSendInvoices: true,
                canViewDebts: true,
              },
              active: f.active?.booleanValue !== false,
              createdBy: 'manager',
              createdAt: readRestTs(f.createdAt),
              updatedAt: readRestTs(f.updatedAt ?? f.createdAt),
            };
          }
        } catch {
          // Non-blocking fallback hydration
        }
      })(),
    ]);
    saveStore(store);
    return true;
  } catch {
    return false;
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '15mb' }));

  // ============================================================
  // Admin Passcode Auth (env ADMIN_PASSCODE or one-time claim)
  // ============================================================

  app.get('/api/admin/status', (_req, res) => {
    res.json({ configured: true });
  });

  app.get('/api/app-status', (_req, res) => {
    res.json({
      appFrozen: Boolean(store.appFrozen),
      message: store.appFrozenMessage || GLOBAL_APP_FREEZE_MSG,
      updatedAt: store.appFrozenUpdatedAt || '',
      updatedBy: store.appFrozenUpdatedBy,
    });
  });

  app.post(
    '/api/admin/app-freeze',
    requireAdminOrFirebaseAdmin,
    (req, res) => {
      const session = (req as Request & { session?: SessionPayload }).session;
      const appFrozen = Boolean(req.body?.appFrozen);
      const nowIso = new Date().toISOString();
      store.appFrozen = appFrozen;
      store.appFrozenMessage = GLOBAL_APP_FREEZE_MSG;
      store.appFrozenUpdatedAt = nowIso;
      store.appFrozenUpdatedBy = session?.name || 'الأدمن المطور';
      saveStore(store);
      res.json({
        appFrozen: store.appFrozen,
        message: store.appFrozenMessage,
        updatedAt: store.appFrozenUpdatedAt,
        updatedBy: store.appFrozenUpdatedBy,
      });
    },
  );

  app.get('/api/maps/config', (_req, res) => {
    const apiKey =
      process.env.VITE_GOOGLE_MAPS_API_KEY?.trim() ||
      process.env.GOOGLE_MAPS_API_KEY?.trim() ||
      '';
    res.json({ apiKey });
  });

  app.post('/api/admin/claim', (req, res) => {
    const envPasscode = process.env.ADMIN_PASSCODE?.trim();
    if (envPasscode || store.adminPasscodeHash) {
      res.status(409).json({
        error: 'كلمة مرور الأدمن مضبوطة مسبقاً. استخدم تسجيل الدخول.',
      });
      return;
    }
    const passcode = String(req.body?.passcode ?? '').trim();
    if (!verifyDeveloperPasscode(passcode) && (passcode.length < 6 || passcode.length > 128)) {
      res.status(400).json({
        error: 'يجب أن تكون كلمة مرور الأدمن 6 أحرف على الأقل.',
      });
      return;
    }

    store.adminPasscodeHash = hashPasscode(passcode);
    saveStore(store);

    const token = signSessionToken({
      role: 'admin',
      name: 'الأدمن المطور',
      exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
    });
    res.json({ token, name: 'الأدمن المطور' });
  });

  app.post('/api/admin/login', (req, res) => {
    const passcode = String(req.body?.passcode ?? '').trim();
    if (!passcode) {
      res.status(400).json({ error: 'يرجى إدخال كلمة مرور الأدمن.' });
      return;
    }

    if (!verifyDeveloperPasscode(passcode)) {
      res.status(401).json({ error: 'كلمة مرور الأدمن غير صحيحة.' });
      return;
    }

    const token = signSessionToken({
      role: 'admin',
      name: 'الأدمن المطور',
      exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });
    res.json({ token, name: 'الأدمن المطور' });
  });

  app.post('/api/admin/firebase-google', async (req, res) => {
    const idToken = String(
      req.body?.idToken ?? req.headers['x-firebase-id-token'] ?? '',
    ).trim();
    if (!idToken) {
      res.status(400).json({ error: 'رمز تحقق Google غير مرفق.' });
      return;
    }
    const verified = await verifyFirebaseAdminToken(idToken);
    if (!verified) {
      res.status(403).json({
        error: `الدخول مقتصر على حساب المطور المعتمد (${ADMIN_GOOGLE_EMAIL}).`,
      });
      return;
    }
    const token = signSessionToken({
      role: 'admin',
      name: 'نبيل الزريقي',
      exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });
    res.json({ token, name: 'نبيل الزريقي', email: verified.email });
  });

  // ============================================================
  // Developer Admin Protected Endpoints
  // ============================================================

  app.get('/api/admin/overview', requireAdmin, (_req, res) => {
    const stations = Object.values(store.stations)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((st) => {
        const bucket = getBucket(st.stationId);
        return {
          ...st,
          subscriberCount: Object.keys(bucket.subscribers).length,
          readingCount: Object.keys(bucket.readings).length,
          receiptCount: Object.keys(bucket.receipts).length,
        };
      });

    const codes = Object.values(store.codes).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );

    res.json({ stations, codes });
  });

  app.post('/api/admin/stations', requireAdmin, (req, res) => {
    const stationName = String(req.body?.stationName ?? '').trim();
    if (stationName.length < 2 || stationName.length > 120) {
      res.status(400).json({ error: 'يرجى إدخال اسم محطة صالح.' });
      return;
    }
    const maxCollectors = Math.max(1, Math.min(500, Number(req.body?.maxCollectors) || 10));
    const maxSubscribers = Math.max(
      50,
      Math.min(100000, Number(req.body?.maxSubscribers) || 5000),
    );
    const rawKwhPrice = Number(req.body?.kwhPriceYer);
    const kwhPriceYer =
      req.body?.kwhPriceYer !== undefined && Number.isFinite(rawKwhPrice) && rawKwhPrice >= 0
        ? rawKwhPrice
        : 0;

    const stationId = normalizeId(
      `st_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    );
    const now = new Date().toISOString();
    const record: StationRecord = {
      stationId,
      stationName,
      kwhPriceYer,
      minimumFeeYer: 0,
      mainGeneratorKwh: 0,
      licenseStatus: 'active',
      maxCollectors,
      maxSubscribers,
      aiPhotoVerificationEnabled: true,
      aiPhotoVerificationSealedAt: now,
      aiPhotoVerificationSealed: sealAiPhotoVerification(stationId, true, now),
      createdAt: now,
      updatedAt: now,
    };

    store.stations[stationId] = record;
    getBucket(stationId);
    saveStore(store);

    res.json({ station: record });
  });

  app.post('/api/admin/stations/:stationId/status', requireAdmin, (req, res) => {
    const station = store.stations[req.params.stationId];
    if (!station) {
      res.status(404).json({ error: 'المحطة غير موجودة.' });
      return;
    }
    const nextStatus =
      req.body?.licenseStatus === 'suspended' ? 'suspended' : 'active';
    station.licenseStatus = nextStatus;
    station.updatedAt = new Date().toISOString();
    saveStore(store);
    res.json({ station });
  });

  app.post(
    '/api/admin/stations/:stationId/ai-verification',
    requireAdmin,
    (req, res) => {
      const station = store.stations[req.params.stationId];
      if (!station) {
        res.status(404).json({ error: 'المحطة غير موجودة.' });
        return;
      }
      const enabled =
        typeof req.body?.enabled === 'boolean'
          ? req.body.enabled
          : !Boolean(station.aiPhotoVerificationEnabled);
      const now = new Date().toISOString();
      station.aiPhotoVerificationEnabled = enabled;
      station.aiPhotoVerificationSealedAt = now;
      station.aiPhotoVerificationSealed = sealAiPhotoVerification(
        station.stationId,
        enabled,
        now,
      );
      station.updatedAt = now;
      saveStore(store);
      res.json({ station });
    },
  );

  app.post('/api/admin/codes', requireAdmin, (req, res) => {
    const name = String(req.body?.name ?? '').trim();
    const role = req.body?.role === 'collector' ? 'collector' : req.body?.role === 'accountant' ? 'accountant' : 'manager';
    const phone = String(req.body?.phone ?? '').trim();
    let stationId = String(req.body?.stationId ?? '').trim();
    const newStationName = String(req.body?.newStationName ?? '').trim();

    if (name.length < 2 || name.length > 100) {
      res.status(400).json({ error: 'يرجى إدخال الاسم الكامل (حرفان على الأقل).' });
      return;
    }

    const now = new Date().toISOString();
    if (!stationId && newStationName.length >= 2) {
      stationId = normalizeId(
        `st_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      );
      store.stations[stationId] = {
        stationId,
        stationName: newStationName,
        kwhPriceYer: 0,
        minimumFeeYer: 0,
        mainGeneratorKwh: 0,
        licenseStatus: 'active',
        maxCollectors: 10,
        maxSubscribers: 5000,
        aiPhotoVerificationEnabled: true,
        aiPhotoVerificationSealedAt: now,
        aiPhotoVerificationSealed: sealAiPhotoVerification(stationId, true, now),
        createdAt: now,
        updatedAt: now,
      };
      getBucket(stationId);
    }

    const station = store.stations[stationId];
    if (!station) {
      res.status(400).json({ error: 'يرجى اختيار محطة قائمة أو إنشاء محطة جديدة.' });
      return;
    }

    const assignedZones = Array.isArray(req.body?.assignedZones)
      ? req.body.assignedZones.map((z: unknown) => String(z).trim()).filter(Boolean)
      : [];

    const rawPerms = req.body?.permissions ?? {};
    const permissions: CollectorPermissions =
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
          };

    const customCode = normalizeCode(req.body?.customCode);
    const code =
      customCode && customCode.length >= 4 && !store.codes[customCode]
        ? customCode
        : generateAccessCode(role);

    if (role === 'manager' && !station.licenseCode) {
      station.licenseCode = code;
    }

    const accId = role === 'accountant' ? `acc_code_${code}` : undefined;

    const record: AccessCodeRecord = {
      code,
      role,
      name,
      phone,
      stationId: station.stationId,
      stationName: station.stationName,
      assignedZones,
      permissions,
      active: true,
      createdBy: 'developer_admin',
      ...(accId ? { accountantId: accId } : {}),
      pinResetAt: null,
      createdAt: now,
      updatedAt: now,
    };

    if (role === 'accountant' && accId) {
      const bucket = getBucket(station.stationId);
      if (!bucket.accountants) bucket.accountants = {};
      bucket.accountants[accId] = {
        id: accId,
        stationId: station.stationId,
        stationName: station.stationName,
        name,
        phone,
        passwordHash: '',
        active: true,
        activationCode: code,
        createdBy: 'developer_admin',
        createdAt: now,
        updatedAt: now,
      };
    }

    store.codes[code] = record;
    if (store.deletedCodes && store.deletedCodes[code]) {
      delete store.deletedCodes[code];
    }
    saveStore(store);

    res.json({ codeRecord: record, station });
  });

  app.post('/api/admin/codes/:code/toggle', requireAdmin, (req, res) => {
    const codeKey = normalizeCode(req.params.code);
    const rec = store.codes[codeKey];
    if (!rec) {
      res.status(404).json({ error: 'الكود غير موجود.' });
      return;
    }
    if (typeof req.body?.active === 'boolean') {
      rec.active = req.body.active;
    } else {
      rec.active = !rec.active;
    }
    if (req.body?.permissions && typeof req.body.permissions === 'object') {
      rec.permissions = {
        canRecordReadings: Boolean(req.body.permissions.canRecordReadings),
        canCollectCash: Boolean(req.body.permissions.canCollectCash),
        canSendInvoices: Boolean(req.body.permissions.canSendInvoices),
        canViewDebts: Boolean(req.body.permissions.canViewDebts),
      };
    }
    if (Array.isArray(req.body?.assignedZones)) {
      rec.assignedZones = req.body.assignedZones
        .map((z: unknown) => String(z).trim())
        .filter(Boolean);
    }
    rec.updatedAt = new Date().toISOString();
    saveStore(store);
    res.json({ codeRecord: rec });
  });

  app.post('/api/admin/codes/:code/reset-pin', requireAdmin, (req, res) => {
    const codeKey = normalizeCode(req.params.code);
    const rec = store.codes[codeKey];
    if (!rec) {
      res.status(404).json({ error: 'الكود غير موجود.' });
      return;
    }
    const now = new Date().toISOString();
    rec.pinResetAt = now;
    rec.updatedAt = now;
    saveStore(store);
    res.json({ codeRecord: rec });
  });

  app.delete('/api/admin/codes/:code', requireAdmin, (req, res) => {
    const codeKey = normalizeCode(req.params.code);
    const existing = store.codes[codeKey];
    if (!existing) {
      res.status(404).json({ error: 'الكود غير موجود.' });
      return;
    }
    if (!store.deletedCodes) store.deletedCodes = {};
    store.deletedCodes[codeKey] = new Date().toISOString();
    if (existing.role === 'accountant' && existing.stationId) {
      const bucket = getBucket(existing.stationId);
      const accId = existing.accountantId || `acc_code_${codeKey}`;
      if (bucket.accountants && bucket.accountants[accId]) {
        delete bucket.accountants[accId];
      }
    }
    delete store.codes[codeKey];
    saveStore(store);
    res.json({ deleted: true, code: codeKey });
  });

  function parseServerRealSubscriberNumber(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
    const cleaned = String(raw ?? '')
      .trim()
      .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
    if (!cleaned) {
      return { ok: false, error: 'رقم المشترك مطلوب ولا يمكن أن يكون فارغاً.' };
    }
    if (!/^\d+$/.test(cleaned)) {
      return { ok: false, error: `رقم المشترك غير صالح (${cleaned}). يجب أن يكون رقماً صحيحاً بين 1 و 8999.` };
    }
    const n = Number(cleaned);
    if (n >= 9001 && n <= 9020) {
      return { ok: false, error: `الرقم ${n} مخصص لوضع التجربة فقط (9001–9020).` };
    }
    if (!Number.isInteger(n) || n < 1 || n > 8999) {
      return { ok: false, error: `رقم المشترك (${n}) خارج النطاق المسموح (1 إلى 8999).` };
    }
    return { ok: true, value: String(n) };
  }

  app.post(
    '/api/admin/stations/:stationId/subscribers/upload-chunk',
    requireAdmin,
    (req, res) => {
      const station = store.stations[req.params.stationId];
      if (!station) {
        res.status(404).json({ error: 'المحطة غير موجودة.' });
        return;
      }
      const rows = Array.isArray(req.body?.subscribers) ? req.body.subscribers : [];
      const replaceAll = Boolean(req.body?.replaceAll);
      const bucket = getBucket(station.stationId);
      if (replaceAll) {
        bucket.subscribers = {};
      }

      const now = new Date().toISOString();
      let importedCount = 0;

      for (const row of rows) {
        const subscriberName = String(row?.subscriberName ?? '').trim();
        const subNumRes = parseServerRealSubscriberNumber(
          row?.subscriberNumber || String(row?.id ?? '').replace(/^sub_/, ''),
        );
        if (!subNumRes.ok || !subscriberName) continue;

        const subNum = subNumRes.value;
        const meterNumber = String(row?.meterNumber ?? '').trim().slice(0, 40);
        const id = normalizeId(`sub_${subNum}`);
        const prev = Math.max(0, Number(row?.previousReading) || 0);
        const cur = Math.max(prev, Number(row?.currentReading) || prev);

        bucket.subscribers[id] = {
          id,
          subscriberNumber: subNum,
          meterNumber,
          needsMeterNumberCompletion: !meterNumber,
          needsMeterReview: false,
          subscriberName: subscriberName.slice(0, 120),
          phone: String(row?.phone ?? '').trim(),
          previousReading: prev,
          currentReading: cur,
          previousDebtYer: Math.max(0, Number(row?.previousDebtYer) || 0),
          zoneStreet: String(row?.zoneStreet ?? '').trim() || 'شارع عام',
          sequenceOrder: Math.max(1, Math.round(Number(row?.sequenceOrder) || (Object.keys(bucket.subscribers).length + 1))),
          updatedAt: now,
        };
        importedCount++;
      }

      saveStore(store);
      res.json({
        importedCount,
        totalSubscribers: Object.keys(bucket.subscribers).length,
      });
    },
  );

  app.get(
    '/api/admin/stations/:stationId/subscribers',
    requireAdmin,
    (req, res) => {
      const station = store.stations[req.params.stationId];
      if (!station) {
        res.status(404).json({ error: 'المحطة غير موجودة.' });
        return;
      }
      const bucket = getBucket(station.stationId);
      reconcileBucketSubscribersServer(bucket);
      const subscribers = Object.values(bucket.subscribers);
      res.json({ subscribers });
    },
  );

  app.post(
    '/api/admin/stations/:stationId/subscribers',
    requireAdmin,
    (req, res) => {
      const station = store.stations[req.params.stationId];
      if (!station) {
        res.status(404).json({ error: 'المحطة غير موجودة.' });
        return;
      }

      const subNumRes = parseServerRealSubscriberNumber(req.body?.subscriberNumber);
      if (!subNumRes.ok) {
        res.status(400).json({ error: subNumRes.error });
        return;
      }
      const subNum = subNumRes.value;
      const subscriberName = String(req.body?.subscriberName ?? '').trim();
      const meterNumber = String(req.body?.meterNumber ?? '').trim().slice(0, 40);
      const phone = String(req.body?.phone ?? '').trim();
      const zoneStreet = String(req.body?.zoneStreet ?? '').trim() || 'شارع عام';

      if (subscriberName.length < 2) {
        res
          .status(400)
          .json({ error: 'يرجى إدخال اسم المشترك الكامل (حرفان على الأقل).' });
        return;
      }

      const bucket = getBucket(station.stationId);
      const id = normalizeId(`sub_${subNum}`);
      const duplicateSub = Object.values(bucket.subscribers).some(
        (s) =>
          s.id === id ||
          String(s.subscriberNumber || s.id.replace(/^sub_/, '')).trim() === subNum,
      );
      if (duplicateSub) {
        res
          .status(409)
          .json({ error: `رقم المشترك (${subNum}) مسجل مسبقاً في هذه المحطة.` });
        return;
      }

      const rawPrev = Number(req.body?.previousReading ?? 0);
      const previousReading =
        Number.isFinite(rawPrev) && rawPrev >= 0 ? rawPrev : 0;
      const rawDebt = Number(req.body?.previousDebtYer ?? 0);
      const previousDebtYer =
        Number.isFinite(rawDebt) && rawDebt >= 0 ? rawDebt : 0;

      const rawSeq = Number(req.body?.sequenceOrder ?? 0);
      const sequenceOrder =
        Number.isFinite(rawSeq) && rawSeq >= 1
          ? Math.round(rawSeq)
          : Object.keys(bucket.subscribers).length + 1;

      const rawAvg = req.body?.last3MonthsAvgKwh;
      const avgNum =
        rawAvg !== undefined && rawAvg !== null && String(rawAvg).trim() !== ''
          ? Number(rawAvg)
          : undefined;
      const last3MonthsAvgKwh =
        avgNum !== undefined && Number.isFinite(avgNum) && avgNum >= 0
          ? avgNum
          : undefined;

      const subscriber: SubscriberRecord = {
        id,
        subscriberNumber: subNum,
        meterNumber,
        needsMeterNumberCompletion: !meterNumber,
        needsMeterReview: false,
        subscriberName: subscriberName.slice(0, 120),
        phone,
        previousReading,
        currentReading: previousReading,
        previousDebtYer,
        ...(last3MonthsAvgKwh !== undefined ? { last3MonthsAvgKwh } : {}),
        zoneStreet,
        sequenceOrder,
        updatedAt: new Date().toISOString(),
      };

      bucket.subscribers[id] = subscriber;
      saveStore(store);
      res.status(201).json({
        subscriber,
        totalSubscribers: Object.keys(bucket.subscribers).length,
      });
    },
  );

  app.post(
    '/api/stations/:stationId/subscribers',
    requireStaff,
    (req, res) => {
      const session = (req as Request & { session: SessionPayload }).session;
      if (
        session.role !== 'accountant' &&
        session.role !== 'manager' &&
        session.role !== 'admin'
      ) {
        res.status(403).json({ error: 'إضافة المشتركين متاحة للمحاسب ومدير المحطة فقط.' });
        return;
      }
      const station = store.stations[req.params.stationId];
      if (!station) {
        res.status(404).json({ error: 'المحطة غير موجودة.' });
        return;
      }

      const subNumRes = parseServerRealSubscriberNumber(req.body?.subscriberNumber);
      if (!subNumRes.ok) {
        res.status(400).json({ error: subNumRes.error });
        return;
      }
      const subNum = subNumRes.value;
      const subscriberName = String(req.body?.subscriberName ?? '').trim();
      if (subscriberName.length < 2) {
        res.status(400).json({ error: 'يرجى إدخال اسم المشترك الكامل (حرفان على الأقل).' });
        return;
      }

      const bucket = getBucket(station.stationId);
      const id = normalizeId(`sub_${subNum}`);
      const duplicateSub = Object.values(bucket.subscribers).some(
        (s) =>
          s.id === id ||
          String(s.subscriberNumber || s.id.replace(/^sub_/, '')).trim() === subNum,
      );
      if (duplicateSub) {
        res.status(409).json({ error: `رقم المشترك (${subNum}) مسجل مسبقاً في هذه المحطة.` });
        return;
      }

      const meterNumber = String(req.body?.meterNumber ?? '').trim().slice(0, 40);
      const phone = String(req.body?.phone ?? '').trim();
      const zoneStreet = String(req.body?.zoneStreet ?? '').trim() || 'شارع عام';
      const rawPrev = Number(req.body?.previousReading ?? 0);
      const previousReading = Number.isFinite(rawPrev) && rawPrev >= 0 ? rawPrev : 0;
      const rawDebt = Number(req.body?.previousDebtYer ?? 0);
      const previousDebtYer = Number.isFinite(rawDebt) && rawDebt >= 0 ? rawDebt : 0;

      const subscriber: SubscriberRecord = {
        id,
        subscriberNumber: subNum,
        meterNumber,
        needsMeterNumberCompletion: !meterNumber,
        needsMeterReview: false,
        subscriberName: subscriberName.slice(0, 120),
        phone,
        previousReading,
        currentReading: previousReading,
        previousDebtYer,
        zoneStreet,
        sequenceOrder: Object.keys(bucket.subscribers).length + 1,
        updatedAt: new Date().toISOString(),
      };

      bucket.subscribers[id] = subscriber;
      saveStore(store);
      res.status(201).json({
        subscriber,
        totalSubscribers: Object.keys(bucket.subscribers).length,
      });
    },
  );

  app.delete(
    '/api/admin/stations/:stationId/subscribers/:subscriberId',
    requireAdmin,
    (req, res) => {
      const station = store.stations[req.params.stationId];
      if (!station) {
        res.status(404).json({ error: 'المحطة غير موجودة.' });
        return;
      }
      const bucket = getBucket(station.stationId);
      const subId = String(req.params.subscriberId ?? '').trim();
      if (!bucket.subscribers[subId]) {
        res.status(404).json({ error: 'المشترك غير موجود.' });
        return;
      }
      delete bucket.subscribers[subId];
      if (Object.keys(bucket.subscribers).length === 0) {
        const nowIso = new Date().toISOString();
        station.foundationalExcelUploaded = false;
        delete station.foundationalExcelUploadedAt;
        station.foundationalClearedAt = nowIso;
        station.updatedAt = nowIso;
      }
      saveStore(store);
      res.json({
        deleted: true,
        totalSubscribers: Object.keys(bucket.subscribers).length,
      });
    },
  );

  // ============================================================
  // Developer Admin Exclusive Backup, Restore & Record Deletion
  // ============================================================

  app.get('/api/admin/backup', requireAdmin, (_req, res) => {
    const textOnlyStationData: Record<string, StationDataBucket> = {};
    for (const [stId, bucket] of Object.entries(store.stationData)) {
      reconcileBucketSubscribersServer(bucket);
      textOnlyStationData[stId] = stripPhotosFromBucket(bucket);
    }
    res.json({
      stations: store.stations,
      codes: store.codes,
      deletedCodes: store.deletedCodes ?? {},
      stationData: textOnlyStationData,
      exportedAt: new Date().toISOString(),
    });
  });

  app.get(
    '/api/admin/cloud-auto-backup',
    requireAdminOrFirebaseAdmin,
    (_req, res) => {
      const textOnlyStationData: Record<string, StationDataBucket> = {};
      for (const [stId, bucket] of Object.entries(store.stationData)) {
        reconcileBucketSubscribersServer(bucket);
        textOnlyStationData[stId] = stripPhotosFromBucket(bucket);
      }
      const stationCount = Object.keys(store.stations).length;
      const codeCount = Object.keys(store.codes).length;
      const subscriberCount = Object.values(store.stationData).reduce(
        (sum, b) => sum + Object.keys(b?.subscribers ?? {}).length,
        0,
      );
      res.json({
        stations: store.stations,
        codes: store.codes,
        deletedCodes: store.deletedCodes ?? {},
        stationData: textOnlyStationData,
        counts: { stationCount, codeCount, subscriberCount },
        hasData: stationCount > 0 || codeCount > 0,
        exportedAt: new Date().toISOString(),
      });
    },
  );

  function applyRestorePayload(
    body: Record<string, unknown>,
  ): { ok: true; stationCount: number; codeCount: number; subscriberCount: number } | { error: string; status: number } {
    const incomingStations =
      body?.stations &&
      typeof body.stations === 'object' &&
      !Array.isArray(body.stations)
        ? (body.stations as Record<string, StationRecord>)
        : null;
    const incomingCodes =
      body?.codes &&
      typeof body.codes === 'object' &&
      !Array.isArray(body.codes)
        ? (body.codes as Record<string, AccessCodeRecord>)
        : null;
    const incomingDeletedCodes =
      body?.deletedCodes &&
      typeof body.deletedCodes === 'object' &&
      !Array.isArray(body.deletedCodes)
        ? (body.deletedCodes as Record<string, string>)
        : null;
    const incomingStationData =
      body?.stationData &&
      typeof body.stationData === 'object' &&
      !Array.isArray(body.stationData)
        ? (body.stationData as Record<string, StationDataBucket>)
        : null;

    if (!incomingStations && !incomingCodes && !incomingStationData) {
      return { error: 'ملف أو نسخة الاستعادة غير صالحة.', status: 400 };
    }

    const mode = body?.mode === 'replace' ? 'replace' : 'merge';
    const incomingEmpty =
      Object.keys(incomingStations ?? {}).length === 0 &&
      Object.keys(incomingCodes ?? {}).length === 0;
    const currentNonEmpty =
      Object.keys(store.stations).length > 0 ||
      Object.keys(store.codes).length > 0;

    if (mode === 'replace' && incomingEmpty && currentNonEmpty) {
      return {
        error: 'لا يمكن استبدال بيانات المحطات والأكواد الحالية بنسخة فارغة.',
        status: 400,
      };
    }

    const mergedDeletedCodes: Record<string, string> = {
      ...(store.deletedCodes ?? {}),
    };
    if (incomingDeletedCodes) {
      for (const [rawCode, ts] of Object.entries(incomingDeletedCodes)) {
        const key = normalizeCode(rawCode);
        if (!key || typeof ts !== 'string' || !ts) continue;
        if (!mergedDeletedCodes[key] || ts > mergedDeletedCodes[key]) {
          mergedDeletedCodes[key] = ts;
        }
      }
    }

    if (mode === 'replace') {
      store.stations = incomingStations ?? {};
      store.codes = incomingCodes ?? {};
      store.stationData = {};
      if (incomingStationData) {
        for (const [stId, bucketIn] of Object.entries(incomingStationData)) {
          if (bucketIn && typeof bucketIn === 'object') {
            store.stationData[stId] = stripPhotosFromBucket(bucketIn);
          }
        }
      }
    } else {
      const prevStationSnapshots: Record<string, StationRecord | undefined> = {};
      if (incomingStations) {
        for (const [k, v] of Object.entries(incomingStations)) {
          if (v && typeof v === 'object' && v.stationId) {
            const existingSt = store.stations[k];
            prevStationSnapshots[k] = existingSt;
            if (!existingSt) {
              store.stations[k] = v;
              continue;
            }
            const curUp = String(existingSt.foundationalExcelUploadedAt ?? '');
            const incUp = String(v.foundationalExcelUploadedAt ?? '');
            const latestUp = incUp >= curUp ? incUp : curUp;
            const curClr = String(existingSt.foundationalClearedAt ?? '');
            const incClr = String(v.foundationalClearedAt ?? '');
            const latestClr = incClr >= curClr ? incClr : curClr;
            const existingTs = String(existingSt.updatedAt || curClr || curUp || '');
            const incomingTs = String(v.updatedAt || incClr || incUp || '');
            const basePicked =
              incomingTs && (!existingTs || incomingTs >= existingTs)
                ? { ...existingSt, ...v }
                : { ...v, ...existingSt };
            if (latestClr && latestClr >= latestUp) {
              const cleanedSt: StationRecord = {
                ...basePicked,
                foundationalExcelUploaded: false,
                foundationalClearedAt: latestClr,
              };
              delete cleanedSt.foundationalExcelUploadedAt;
              store.stations[k] = cleanedSt;
              const target = getBucket(k);
              const filterAfter = <T extends object>(
                rec: Record<string, T> | undefined,
                pickTs: (item: T) => unknown,
              ): Record<string, T> => {
                const out: Record<string, T> = {};
                for (const [rk, rv] of Object.entries(rec ?? {})) {
                  if (rv && isAfterClearServer(pickTs(rv), latestClr)) out[rk] = rv;
                }
                return out;
              };
              target.subscribers = filterAfter(target.subscribers, (s) => s.updatedAt);
              target.readings = filterAfter(target.readings, (r) => r.recordedAt);
              target.receipts = filterAfter(target.receipts, (rc) => rc.paidAt);
              target.alerts = filterAfter(target.alerts, (al) => al.createdAt);
              target.payments = filterAfter(target.payments ?? {}, (p) => p.paidAt);
              target.ledger = filterAfter(target.ledger ?? {}, (l) => l.createdAt || l.date);
              target.expenses = filterAfter(target.expenses ?? {}, (ex) => ex.createdAt || ex.date);
              if (
                Object.keys(target.receipts).length === 0 &&
                Object.keys(target.payments ?? {}).length === 0
              ) {
                target.receiptCounter = 0;
              }
            } else if (latestUp) {
              const uploadedSt: StationRecord = {
                ...basePicked,
                foundationalExcelUploaded: true,
                foundationalExcelUploadedAt: latestUp,
              };
              delete uploadedSt.foundationalClearedAt;
              store.stations[k] = uploadedSt;
              if (v.foundationalExcelUploaded && incUp > curUp) {
                const target = getBucket(k);
                target.subscribers = {};
              }
            } else {
              store.stations[k] = basePicked;
            }
          }
        }
      }
      if (incomingCodes) {
        for (const [k, v] of Object.entries(incomingCodes)) {
          if (v && typeof v === 'object' && v.code) {
            const normKey = normalizeCode(k || v.code);
            const deletedAt = mergedDeletedCodes[normKey];
            const codeTs = String(v.updatedAt || v.createdAt || '');
            if (deletedAt && (!codeTs || deletedAt >= codeTs)) {
              continue;
            }
            if (deletedAt && codeTs > deletedAt) {
              delete mergedDeletedCodes[normKey];
            }
            store.codes[normKey] = v;
          }
        }
      }
      if (incomingStationData) {
        for (const [stId, bucketIn] of Object.entries(incomingStationData)) {
          if (!bucketIn || typeof bucketIn !== 'object') continue;
          const prevSt = prevStationSnapshots[stId];
          const incSt = incomingStations?.[stId];
          const prevUp = String(prevSt?.foundationalExcelUploadedAt ?? '');
          const incUp = String(incSt?.foundationalExcelUploadedAt ?? '');
          if (
            incSt?.foundationalExcelUploaded &&
            incUp &&
            incUp > prevUp &&
            !getStationClearCutoffServer(store.stations[stId])
          ) {
            const target = getBucket(stId);
            target.subscribers = {};
          }
          mergeBucketDataIntoStore(stId, bucketIn);
        }
      }
    }

    for (const [delCode, deletedAt] of Object.entries(mergedDeletedCodes)) {
      const cur = store.codes[delCode];
      if (!cur) continue;
      const codeTs = String(cur.updatedAt || cur.createdAt || '');
      if (!codeTs || deletedAt >= codeTs) {
        delete store.codes[delCode];
      } else {
        delete mergedDeletedCodes[delCode];
      }
    }
    store.deletedCodes = mergedDeletedCodes;

    for (const stId of Object.keys(store.stations)) {
      reconcileBucketSubscribersServer(getBucket(stId));
    }
    saveStore(store);

    const subscriberCount = Object.values(store.stationData).reduce(
      (sum, b) => sum + Object.keys(b?.subscribers ?? {}).length,
      0,
    );
    return {
      ok: true,
      stationCount: Object.keys(store.stations).length,
      codeCount: Object.keys(store.codes).length,
      subscriberCount,
    };
  }

  app.post(
    '/api/admin/cloud-auto-restore',
    requireAdminOrFirebaseAdmin,
    (req, res) => {
      const result = applyRestorePayload(
        (req.body ?? {}) as Record<string, unknown>,
      );
      if ('error' in result) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      res.json(result);
    },
  );

  app.post('/api/admin/restore', requireAdmin, (req, res) => {
    const result = applyRestorePayload(
      (req.body ?? {}) as Record<string, unknown>,
    );
    if ('error' in result) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json(result);
  });

  app.get('/api/admin/stations/:stationId/details', requireAdmin, (req, res) => {
    const station = store.stations[req.params.stationId];
    if (!station) {
      res.status(404).json({ error: 'المحطة غير موجودة.' });
      return;
    }
    const bucket = getBucket(station.stationId);
    res.json({
      station,
      readings: Object.values(bucket.readings).sort((a, b) =>
        compareServerChronoAsc(a.recordedAt, b.recordedAt, undefined, undefined, a.id, b.id),
      ),
      receipts: Object.values(bucket.receipts).sort((a, b) =>
        compareServerChronoAsc(
          a.paidAt,
          b.paidAt,
          parseServerReceiptSeq(a.receiptSeq, a.receiptNumber),
          parseServerReceiptSeq(b.receiptSeq, b.receiptNumber),
          a.id,
          b.id,
        ),
      ),
      expenses: Object.values(bucket.expenses ?? {}).sort((a, b) =>
        compareServerChronoAsc(a.date || a.createdAt, b.date || b.createdAt, undefined, undefined, a.id, b.id),
      ),
      alerts: Object.values(bucket.alerts ?? {}).sort((a, b) =>
        compareServerChronoAsc(a.createdAt, b.createdAt, undefined, undefined, a.id, b.id),
      ),
    });
  });

  app.delete('/api/admin/stations/:stationId', requireAdmin, (req, res) => {
    const stationId = req.params.stationId;
    if (!store.stations[stationId]) {
      res.status(404).json({ error: 'المحطة غير موجودة.' });
      return;
    }
    delete store.stations[stationId];
    delete store.stationData[stationId];
    if (!store.deletedCodes) store.deletedCodes = {};
    const deletedAt = new Date().toISOString();
    for (const [codeKey, codeRec] of Object.entries(store.codes)) {
      if (codeRec.stationId === stationId) {
        store.deletedCodes[codeKey] = deletedAt;
        delete store.codes[codeKey];
      }
    }
    saveStore(store);
    res.json({ deleted: true, stationId });
  });

  app.delete(
    '/api/admin/stations/:stationId/readings/:readingId',
    requireAdmin,
    (req, res) => {
      const station = store.stations[req.params.stationId];
      if (!station) {
        res.status(404).json({ error: 'المحطة غير موجودة.' });
        return;
      }
      const bucket = getBucket(station.stationId);
      const readingId = normalizeId(req.params.readingId);
      if (!bucket.readings[readingId]) {
        res.status(404).json({ error: 'القراءة غير موجودة.' });
        return;
      }
      delete bucket.readings[readingId];
      saveStore(store);
      res.json({ deleted: true, id: readingId });
    },
  );

  app.delete(
    '/api/admin/stations/:stationId/receipts/:receiptId',
    requireAdmin,
    (req, res) => {
      const station = store.stations[req.params.stationId];
      if (!station) {
        res.status(404).json({ error: 'المحطة غير موجودة.' });
        return;
      }
      const bucket = getBucket(station.stationId);
      const receiptId = normalizeId(req.params.receiptId);
      if (!bucket.receipts[receiptId]) {
        res.status(404).json({ error: 'سند القبض غير موجود.' });
        return;
      }
      delete bucket.receipts[receiptId];
      saveStore(store);
      res.json({ deleted: true, id: receiptId });
    },
  );

  app.delete(
    '/api/admin/stations/:stationId/expenses/:expenseId',
    requireAdmin,
    (req, res) => {
      const station = store.stations[req.params.stationId];
      if (!station) {
        res.status(404).json({ error: 'المحطة غير موجودة.' });
        return;
      }
      const bucket = getBucket(station.stationId);
      const expenseId = normalizeId(req.params.expenseId);
      if (!bucket.expenses || !bucket.expenses[expenseId]) {
        res.status(404).json({ error: 'المصروف غير موجود.' });
        return;
      }
      delete bucket.expenses[expenseId];
      saveStore(store);
      res.json({ deleted: true, id: expenseId });
    },
  );

  app.delete(
    '/api/admin/stations/:stationId/alerts/:alertId',
    requireAdmin,
    (req, res) => {
      const station = store.stations[req.params.stationId];
      if (!station) {
        res.status(404).json({ error: 'المحطة غير موجودة.' });
        return;
      }
      const bucket = getBucket(station.stationId);
      const alertId = normalizeId(req.params.alertId);
      if (!bucket.alerts[alertId]) {
        res.status(404).json({ error: 'التنبيه غير موجود.' });
        return;
      }
      delete bucket.alerts[alertId];
      saveStore(store);
      res.json({ deleted: true, id: alertId });
    },
  );

  // ============================================================
  // Unified Public Login (Admin Passcode / Manager or Collector Code / Subscriber Name+Phone)
  // ============================================================

  app.post('/api/auth/hydrate-from-cloud', async (req, res) => {
    const code = normalizeCode(req.body?.code);
    if (!code || code.length < 4) {
      res.status(400).json({ error: 'كود التفعيل غير صالح.' });
      return;
    }
    const hydrated = await tryHydrateStaffCodeFromFirestore(code);
    res.json({ ok: true, hydrated });
  });

  app.post('/api/auth/unified', async (req, res) => {
    const rawUsername = String(req.body?.username ?? '').trim();
    const rawPassword = String(req.body?.password ?? '').trim();
    const rawCredential = String(
      req.body?.credential ?? (rawPassword || rawUsername),
    ).trim();

    if (!rawCredential && !rawUsername && !rawPassword) {
      res.status(400).json({ error: 'يرجى إدخال بيانات الدخول.' });
      return;
    }

    const candidates = Array.from(
      new Set([rawPassword, rawCredential, rawUsername].filter(Boolean)),
    );

    // 1. Check Admin Passcode
    const isAdminPass = candidates.some((cand) => verifyDeveloperPasscode(cand));

    if (isAdminPass) {
      const token = signSessionToken({
        role: 'admin',
        name: 'الأدمن المطور',
        exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
      });
      res.json({ kind: 'admin', token, name: 'الأدمن المطور' });
      return;
    }

    // 2. Check Manager / Collector / Accountant Code (with automatic Firestore hydration if missing)
    for (const cand of candidates) {
      const normalizedCode = normalizeCode(cand);
      if (normalizedCode.length >= 4 && !store.codes[normalizedCode]) {
        await tryHydrateStaffCodeFromFirestore(normalizedCode);
      }
      if (normalizedCode.length >= 4 && store.codes[normalizedCode]) {
        if (store.appFrozen) {
          res.status(423).json({
            error: store.appFrozenMessage || GLOBAL_APP_FREEZE_MSG,
            appFrozen: true,
          });
          return;
        }
        const rec = store.codes[normalizedCode];
        if (!rec.active) {
          res.status(403).json({
            error:
              rec.role === 'collector' || rec.role === 'accountant'
                ? SUSPENDED_STAFF_MSG
                : 'هذا الكود موقوف حالياً من الإدارة.',
          });
          return;
        }
        const station = store.stations[rec.stationId];
        if (!station) {
          res.status(404).json({ error: 'بيانات المحطة المرتبطة غير موجودة.' });
          return;
        }
        if (station.licenseStatus !== 'active') {
          res.status(403).json({
            error: 'تم إيقاف ترخيص هذه المحطة من قِبل الإدارة.',
          });
          return;
        }

        if (rec.role === 'accountant') {
          const bucket = getBucket(rec.stationId);
          const accId = rec.accountantId || `acc_code_${normalizedCode}`;
          const acc = bucket.accountants?.[accId] ?? {
            id: accId,
            stationId: station.stationId,
            stationName: station.stationName,
            name: rec.name,
            phone: rec.phone || '',
            passwordHash: '',
            active: rec.active,
            activationCode: rec.code,
            createdBy: rec.createdBy,
            createdAt: rec.createdAt,
            updatedAt: rec.updatedAt,
          };
          if (!acc.active) {
            res.status(403).json({ error: SUSPENDED_STAFF_MSG });
            return;
          }
          const token = signSessionToken({
            role: 'accountant',
            name: acc.name,
            code: rec.code,
            accountantId: acc.id,
            stationId: rec.stationId,
            exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
          });
          res.json({
            kind: 'accountant',
            token,
            access: rec,
            accountant: {
              id: acc.id,
              stationId: station.stationId,
              stationName: station.stationName,
              name: acc.name,
              phone: acc.phone,
              active: acc.active,
              activationCode: rec.code,
              createdBy: acc.createdBy,
              createdAt: acc.createdAt,
              updatedAt: acc.updatedAt,
            },
            state: buildStationStatePayload(rec.stationId, 'accountant', rec.code),
          });
          return;
        }

        const token = signSessionToken({
          role: rec.role,
          name: rec.name,
          code: rec.code,
          stationId: rec.stationId,
          exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
        });

        res.json({
          kind: 'staff',
          token,
          access: rec,
          state: buildStationStatePayload(rec.stationId, rec.role, rec.code),
        });
        return;
      }
    }

    res.status(401).json({ error: 'بيانات الدخول غير صحيحة.' });
  });

  // ============================================================
  // Public Code Login (Manager or Collector Code)
  // ============================================================

  app.post('/api/auth/code', async (req, res) => {
    if (store.appFrozen) {
      res.status(423).json({
        error: store.appFrozenMessage || GLOBAL_APP_FREEZE_MSG,
        appFrozen: true,
      });
      return;
    }
    const code = normalizeCode(req.body?.code);
    if (!code || code.length < 4) {
      res.status(400).json({ error: 'يرجى إدخال كود الدخول الصحيح.' });
      return;
    }

    if (!store.codes[code]) {
      await tryHydrateStaffCodeFromFirestore(code);
    }

    const rec = store.codes[code];
    if (!rec) {
      res.status(404).json({
        error: 'الكود غير موجود. تأكد من الكود الصادر من الإدارة أو مدير المحطة.',
      });
      return;
    }
    if (!rec.active) {
      res.status(403).json({
        error:
          rec.role === 'collector' || rec.role === 'accountant'
            ? SUSPENDED_STAFF_MSG
            : 'هذا الكود موقوف حالياً من الإدارة.',
      });
      return;
    }

    const station = store.stations[rec.stationId];
    if (!station) {
      res.status(404).json({ error: 'بيانات المحطة المرتبطة غير موجودة.' });
      return;
    }
    if (station.licenseStatus !== 'active') {
      res.status(403).json({
        error: 'تم إيقاف ترخيص هذه المحطة من قِبل الأدمن المطور.',
      });
      return;
    }

    if (rec.role === 'accountant') {
      const bucket = getBucket(rec.stationId);
      const accId = rec.accountantId || `acc_code_${code}`;
      const acc = bucket.accountants?.[accId] ?? {
        id: accId,
        stationId: station.stationId,
        stationName: station.stationName,
        name: rec.name,
        phone: rec.phone || '',
        passwordHash: '',
        active: rec.active,
        activationCode: rec.code,
        createdBy: rec.createdBy,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      };
      if (!acc.active) {
        res.status(403).json({ error: SUSPENDED_STAFF_MSG });
        return;
      }
      const token = signSessionToken({
        role: 'accountant',
        name: acc.name,
        code: rec.code,
        accountantId: acc.id,
        stationId: rec.stationId,
        exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
      });
      const state = buildStationStatePayload(rec.stationId, 'accountant', rec.code);
      res.json({
        token,
        access: rec,
        accountant: {
          id: acc.id,
          stationId: station.stationId,
          stationName: station.stationName,
          name: acc.name,
          phone: acc.phone,
          active: acc.active,
          activationCode: rec.code,
          createdBy: acc.createdBy,
          createdAt: acc.createdAt,
          updatedAt: acc.updatedAt,
        },
        state,
      });
      return;
    }

    const token = signSessionToken({
      role: rec.role,
      name: rec.name,
      code: rec.code,
      stationId: rec.stationId,
      exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });

    const state = buildStationStatePayload(rec.stationId, rec.role, rec.code);
    res.json({
      token,
      access: rec,
      state,
    });
  });

  // ============================================================
  // Station Staff Endpoints (Manager & Collector)
  // ============================================================

  app.get('/api/stations/:stationId/state', requireStaff, (req, res) => {
    const session = (req as Request & { session: SessionPayload }).session;
    const station = store.stations[req.params.stationId];
    if (!station) {
      res.status(404).json({ error: 'المحطة غير موجودة.' });
      return;
    }
    res.json(
      buildStationStatePayload(
        station.stationId,
        session.role,
        session.code,
      ),
    );
  });

  app.patch('/api/stations/:stationId/config', requireStaff, (req, res) => {
    const session = (req as Request & { session: SessionPayload }).session;
    if (session.role !== 'manager') {
      res.status(403).json({ error: 'تعديل التعرفة مخصص لمدير المحطة فقط.' });
      return;
    }
    const station = store.stations[req.params.stationId];
    if (!station) {
      res.status(404).json({ error: 'المحطة غير موجودة.' });
      return;
    }
    const nowIso = new Date().toISOString();
    if (typeof req.body?.stationName === 'string' && req.body.stationName.trim().length >= 2) {
      station.stationName = req.body.stationName.trim();
    }
    if (typeof req.body?.kwhPriceYer === 'number' && Number.isFinite(req.body.kwhPriceYer)) {
      station.kwhPriceYer = Math.max(0, req.body.kwhPriceYer);
    }
    if (typeof req.body?.minimumFeeYer === 'number' && Number.isFinite(req.body.minimumFeeYer)) {
      station.minimumFeeYer = Math.max(0, req.body.minimumFeeYer);
    }
    if (typeof req.body?.mainGeneratorKwh === 'number' && Number.isFinite(req.body.mainGeneratorKwh)) {
      station.mainGeneratorKwh = Math.max(0, req.body.mainGeneratorKwh);
    }
    if (typeof req.body?.aiPhotoVerificationEnabled === 'boolean') {
      station.aiPhotoVerificationEnabled = req.body.aiPhotoVerificationEnabled;
      station.aiPhotoVerificationSealedAt = nowIso;
      station.aiPhotoVerificationSealed = sealAiPhotoVerification(
        station.stationId,
        req.body.aiPhotoVerificationEnabled,
        nowIso,
      );
    }
    if (
      req.body?.zoneGeneratorKwh &&
      typeof req.body.zoneGeneratorKwh === 'object' &&
      !Array.isArray(req.body.zoneGeneratorKwh)
    ) {
      const sanitized: Record<string, number> = {};
      for (const [k, v] of Object.entries(req.body.zoneGeneratorKwh)) {
        const zoneName = String(k ?? '').trim().slice(0, 120);
        const val = Number(v);
        if (zoneName && Number.isFinite(val) && val >= 0) {
          sanitized[zoneName] = val;
        }
      }
      station.zoneGeneratorKwh = sanitized;
    }
    if (
      req.body?.zoneCycleGeneratorKwh &&
      typeof req.body.zoneCycleGeneratorKwh === 'object' &&
      !Array.isArray(req.body.zoneCycleGeneratorKwh)
    ) {
      const sanitizedCycle: Record<string, Record<string, number>> = {};
      for (const [zKey, cObj] of Object.entries(req.body.zoneCycleGeneratorKwh)) {
        const zoneName = String(zKey ?? '').trim().slice(0, 120);
        if (!zoneName || !cObj || typeof cObj !== 'object' || Array.isArray(cObj)) continue;
        const inner: Record<string, number> = {};
        for (const [cKey, cVal] of Object.entries(cObj as Record<string, unknown>)) {
          const val = Number(cVal);
          if (['1-15', '16-30', '1-30'].includes(cKey) && Number.isFinite(val) && val >= 0) {
            inner[cKey] = val;
          }
        }
        if (Object.keys(inner).length > 0) {
          sanitizedCycle[zoneName] = inner;
        }
      }
      station.zoneCycleGeneratorKwh = sanitizedCycle;
    }
    if (
      req.body?.zoneQuotaPercents &&
      typeof req.body.zoneQuotaPercents === 'object' &&
      !Array.isArray(req.body.zoneQuotaPercents)
    ) {
      const sanitizedPercents: Record<string, number> = {};
      for (const [k, v] of Object.entries(req.body.zoneQuotaPercents)) {
        const zoneName = String(k ?? '').trim().slice(0, 120);
        const val = Number(v);
        if (zoneName && Number.isFinite(val) && val >= 0 && val <= 100) {
          sanitizedPercents[zoneName] = Math.round(val * 100) / 100;
        }
      }
      station.zoneQuotaPercents = sanitizedPercents;
    }
    if (typeof req.body?.zoneQuotaPercentsLocked === 'boolean') {
      station.zoneQuotaPercentsLocked = req.body.zoneQuotaPercentsLocked;
    }
    if (
      req.body?.zoneCycleTotalGenKwh &&
      typeof req.body.zoneCycleTotalGenKwh === 'object' &&
      !Array.isArray(req.body.zoneCycleTotalGenKwh)
    ) {
      const sanitizedTotals: Record<string, number> = {};
      for (const [k, v] of Object.entries(req.body.zoneCycleTotalGenKwh)) {
        const key = String(k ?? '').trim().slice(0, 60);
        const val = Number(v);
        if (key && Number.isFinite(val) && val >= 0) {
          sanitizedTotals[key] = Math.round(val * 100) / 100;
        }
      }
      station.zoneCycleTotalGenKwh = sanitizedTotals;
    }
    if (Array.isArray(req.body?.generators)) {
      station.generators = req.body.generators.slice(0, 50);
    }
    if (!station.licenseCode && session.code) {
      station.licenseCode = session.code;
    }
    station.tariffVersion = Math.max(
      (station.tariffVersion ?? 0) + 1,
      Number(req.body?.tariffVersion ?? 0) || 1,
    );
    station.tariffUpdatedBy = session.name || session.code || 'manager';
    station.updatedAt = nowIso;
    saveStore(store);
    res.json({ station });
  });

  // Diesel & Operating Expenses (Profit & Loss Ledger)
  app.post('/api/stations/:stationId/expenses', requireStaff, (req, res) => {
    const session = (req as Request & { session: SessionPayload }).session;
    if (session.role === 'collector') {
      res.status(403).json({
        error: 'تسجيل مصاريف الديزل والربح والخسارة مخصص لمدير المحطة فقط.',
      });
      return;
    }
    const station = store.stations[req.params.stationId];
    if (!station) {
      res.status(404).json({ error: 'المحطة غير موجودة.' });
      return;
    }
    const bucket = getBucket(station.stationId);
    const categoryRaw = String(req.body?.category ?? 'diesel');
    const category: DieselExpenseRecord['category'] =
      categoryRaw === 'oil_maintenance' ||
      categoryRaw === 'salaries' ||
      categoryRaw === 'other'
        ? categoryRaw
        : 'diesel';

    const liters =
      typeof req.body?.liters === 'number' && Number.isFinite(req.body.liters)
        ? Math.max(0, req.body.liters)
        : undefined;
    const pricePerLiterYer =
      typeof req.body?.pricePerLiterYer === 'number' &&
      Number.isFinite(req.body.pricePerLiterYer)
        ? Math.max(0, req.body.pricePerLiterYer)
        : undefined;
    const amountYer = Math.max(0, Number(req.body?.amountYer) || 0);
    if (amountYer <= 0) {
      res.status(400).json({ error: 'يرجى إدخال مبلغ صحيح أكبر من الصفر.' });
      return;
    }

    const id = normalizeId(req.body?.id || `exp_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`);
    const now = new Date().toISOString();
    const date =
      typeof req.body?.date === 'string' && req.body.date.trim()
        ? req.body.date.trim().slice(0, 20)
        : now.slice(0, 10);

    const record: DieselExpenseRecord = {
      id,
      stationId: station.stationId,
      date,
      category,
      ...(typeof liters === 'number' && liters > 0 ? { liters } : {}),
      ...(typeof pricePerLiterYer === 'number' && pricePerLiterYer > 0
        ? { pricePerLiterYer }
        : {}),
      amountYer,
      note: String(req.body?.note ?? '').trim().slice(0, 240),
      createdBy: session.name,
      createdAt: now,
    };

    if (!bucket.expenses) bucket.expenses = {};
    bucket.expenses[id] = record;
    saveStore(store);
    res.json({ expense: record });
  });

  // Deletion of expenses is strictly restricted to Developer Admin only
  app.delete(
    '/api/stations/:stationId/expenses/:expenseId',
    requireAdmin,
    (req, res) => {
      const station = store.stations[req.params.stationId];
      if (!station) {
        res.status(404).json({ error: 'المحطة غير موجودة.' });
        return;
      }
      const bucket = getBucket(station.stationId);
      const expenseId = normalizeId(req.params.expenseId);
      if (bucket.expenses && bucket.expenses[expenseId]) {
        delete bucket.expenses[expenseId];
        saveStore(store);
      }
      res.json({ deleted: true, id: expenseId });
    },
  );

  // Live Collector GPS Tracking Heartbeat
  app.post(
    '/api/stations/:stationId/collector-location',
    requireStaff,
    (req, res) => {
      const session = (req as Request & { session: SessionPayload }).session;
      const station = store.stations[req.params.stationId];
      if (!station) {
        res.status(404).json({ error: 'المحطة غير موجودة.' });
        return;
      }
      const lat = Number(req.body?.lat);
      const lng = Number(req.body?.lng);
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < -90 ||
        lat > 90 ||
        lng < -180 ||
        lng > 180
      ) {
        res.status(400).json({ error: 'إحداثيات الموقع غير صالحة.' });
        return;
      }
      const bucket = getBucket(station.stationId);
      if (!bucket.collectorLocations) bucket.collectorLocations = {};
      const collectorCode = normalizeCode(
        String(req.body?.collectorCode ?? session.code ?? session.name),
      );
      const loc: CollectorLocationRecord = {
        collectorCode,
        collectorName: String(req.body?.collectorName ?? session.name).slice(0, 100),
        lat,
        lng,
        ...(typeof req.body?.accuracy === 'number' &&
        Number.isFinite(req.body.accuracy)
          ? { accuracy: Math.round(req.body.accuracy) }
          : {}),
        ...(req.body?.lastSubscriberName
          ? { lastSubscriberName: String(req.body.lastSubscriberName).slice(0, 120) }
          : {}),
        ...(req.body?.lastMeterNumber
          ? { lastMeterNumber: String(req.body.lastMeterNumber).slice(0, 60) }
          : {}),
        ...(req.body?.zoneStreet
          ? { zoneStreet: String(req.body.zoneStreet).slice(0, 120) }
          : {}),
        updatedAt: new Date().toISOString(),
      };
      bucket.collectorLocations[collectorCode] = loc;
      saveStore(store);
      res.json({ ok: true, location: loc });
    },
  );

  app.patch(
    '/api/stations/:stationId/collectors/:code',
    requireStaff,
    (req, res) => {
      const session = (req as Request & { session: SessionPayload }).session;
      if (session.role === 'collector') {
        res.status(403).json({ error: 'إدارة صلاحيات المحصلين مخصصة للمدير أو الأدمن.' });
        return;
      }
      const codeKey = normalizeCode(req.params.code);
      const rec = store.codes[codeKey];
      if (!rec || rec.stationId !== req.params.stationId || rec.role !== 'collector') {
        res.status(404).json({ error: 'المحصّل غير موجود في هذه المحطة.' });
        return;
      }
      const modeRaw = req.body?.permissionMode;
      if (
        modeRaw === 'full' ||
        modeRaw === 'read_only' ||
        modeRaw === 'record_no_send' ||
        modeRaw === 'suspended'
      ) {
        rec.permissionMode = modeRaw;
        if (modeRaw === 'full') {
          rec.active = true;
          rec.permissions = {
            canRecordReadings: true,
            canCollectCash: true,
            canSendInvoices: true,
            canViewDebts: true,
          };
        } else if (modeRaw === 'read_only') {
          rec.active = true;
          rec.permissions = {
            canRecordReadings: false,
            canCollectCash: false,
            canSendInvoices: false,
            canViewDebts: true,
          };
        } else if (modeRaw === 'record_no_send') {
          rec.active = true;
          rec.permissions = {
            canRecordReadings: true,
            canCollectCash: true,
            canSendInvoices: false,
            canViewDebts: true,
          };
        } else {
          rec.active = false;
          rec.permissions = {
            canRecordReadings: false,
            canCollectCash: false,
            canSendInvoices: false,
            canViewDebts: false,
          };
        }
      } else {
        if (typeof req.body?.active === 'boolean') {
          rec.active = req.body.active;
        }
        if (req.body?.permissions && typeof req.body.permissions === 'object') {
          rec.permissions = {
            canRecordReadings: Boolean(req.body.permissions.canRecordReadings),
            canCollectCash: Boolean(req.body.permissions.canCollectCash),
            canSendInvoices: Boolean(req.body.permissions.canSendInvoices),
            canViewDebts: Boolean(req.body.permissions.canViewDebts),
          };
        }
      }
      rec.updatedAt = new Date().toISOString();
      saveStore(store);
      res.json({ collector: rec });
    },
  );

  app.post(
    '/api/stations/:stationId/ocr-meter',
    requireStaff,
    async (req, res) => {
      const session = (req as Request & { session: SessionPayload }).session;
      const codeRec = session.code ? store.codes[session.code] : undefined;
      if (
        session.role === 'collector' &&
        codeRec &&
        !codeRec.permissions.canRecordReadings
      ) {
        res.status(403).json({ error: 'ليست لديك صلاحية قراءة العدادات.' });
        return;
      }

      if (!geminiAi) {
        res.status(503).json({
          error: 'محرك القراءة السحابي غير مفعّل؛ استخدم القراءة المحلية من الجهاز.',
        });
        return;
      }

      const rawImage = String(req.body?.imageBase64 ?? '').trim();
      const rawZoomedBw = String(req.body?.zoomedBwBase64 ?? '').trim();
      const previousReading = Number(req.body?.previousReading) || 0;
      if (!rawImage || rawImage.length > 450000 || rawZoomedBw.length > 450000) {
        res.status(400).json({ error: 'صورة العداد غير صالحة أو حجمها كبير.' });
        return;
      }

      if (!canConsumeGeminiDailyQuota(rawZoomedBw ? 2 : 1)) {
        res.status(429).json({
          quotaExhausted: true,
          error: 'daily_free_limit_reached',
          limit: FREE_DAILY_GEMINI_LIMIT,
        });
        return;
      }

      const parseDataUrl = (input: string) => {
        const m = input.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
        return {
          mimeType: m?.[1] || String(req.body?.mimeType || 'image/jpeg'),
          data: m?.[2] || input,
        };
      };

      const runVisionPass = async (
        imageInput: string,
        engineLabel: string,
        focusHint: string,
      ) => {
        const { mimeType, data } = parseDataUrl(imageInput);
        const response = await callGeminiWithRotation(geminiAi, {
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType,
                  data,
                },
              },
              {
                text: `You are reading Yemeni electric kilowatt-hour (kWh) meters under field conditions.
Types of meters in Yemen to recognize:
1. MECHANICAL: Black roller drums in the center, read from left to right. If a roller is between two digits, take the smaller digit. Ignore red digits.
2. LCD_SINGLE: Gray single-phase LCD screen, read ONLY the number next to "kWh". Ignore decimals.
3. LCD_THREE: Three-phase LCD screen (two lines), read ONLY the "kWh" line. Ignore voltage/ampere (U/I) line.
4. LED: Red glowing 7-segment display (e.g. 8 vs 9). Read ONLY kWh digits.
5. SMART: Smart meter with switching screens. Wait for or read ONLY the "kWh" screen page. Ignore "kW" (instantaneous power, NOT consumption), "V", "A", date, and time.

Golden Rules:
- Read ONLY the numeric integer digits associated with "kWh" (consumption).
- Ignore decimals, red digits, leading zeros, U/I lines, P/kW lines, date/time, sticker specs (220V 10(40)A 50Hz), serial numbers, glare, dust, and background walls.
${focusHint}
Previous recorded reading for context: ${previousReading}.
Be conservative with confidence: only report confidence >= 85 when every single digit is crisp and unambiguous.
If no clear electric meter kWh reading is visible, set isClearMeter to false, detectedReading to -1, and confidence to 0.`,
              },
            ],
          },
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                isClearMeter: {
                  type: Type.BOOLEAN,
                  description:
                    'True only if an electric meter kWh register is clearly visible and readable.',
                },
                detectedReading: {
                  type: Type.NUMBER,
                  description:
                    'The exact integer kWh numeric reading shown on the meter display, or -1 if unreadable.',
                },
                rawDigits: {
                  type: Type.STRING,
                  description:
                    'The exact characters/digits read from the main kWh display.',
                },
                confidence: {
                  type: Type.NUMBER,
                  description: 'Confidence score between 0 and 100.',
                },
              },
              required: [
                'isClearMeter',
                'detectedReading',
                'rawDigits',
                'confidence',
              ],
            },
          },
        });

        const rawJson = (response.text ?? '{}').trim();
        const parsed = JSON.parse(rawJson) as {
          isClearMeter?: boolean;
          detectedReading?: number;
          rawDigits?: string;
          confidence?: number;
        };
        const reading =
          typeof parsed.detectedReading === 'number' &&
          Number.isFinite(parsed.detectedReading) &&
          parsed.detectedReading >= 0
            ? Math.round(parsed.detectedReading * 100) / 100
            : null;
        return {
          engine: engineLabel,
          isClearMeter: Boolean(parsed.isClearMeter) && reading !== null,
          reading,
          rawDigits: String(parsed.rawDigits ?? ''),
          confidence: Math.max(0, Math.min(100, Math.round(Number(parsed.confidence) || 0))),
        };
      };

      try {
        const tasks = [
          runVisionPass(
            rawImage,
            'gemini-enhanced-full',
            'Image 1 is contrast-enhanced with shadow removal.',
          ),
        ];
        if (rawZoomedBw) {
          tasks.push(
            runVisionPass(
              rawZoomedBw,
              'gemini-zoomed-bw',
              'Image 2 is a zoomed, despeckled black-and-white crop focused tightly on the digit window.',
            ),
          );
        }
        const passes = await Promise.all(tasks);
        recordGeminiUsage(tasks.length);
        const primary = passes[0];
        res.json({
          passes,
          isClearMeter: passes.some((p) => p.isClearMeter),
          reading: primary.reading,
          rawDigits: primary.rawDigits,
          confidence: primary.confidence,
        });
      } catch (err) {
        res.status(502).json({
          error:
            err instanceof Error
              ? err.message
              : 'تعذر تحليل صورة العداد عبر الخادم.',
        });
      }
    },
  );

  // Gemini Vision-AI Meter Photo vs Claimed Reading Verification (Admin-Sealed Feature)
  // Photo stays transient in server RAM for Gemini verification and is NEVER saved to Firestore/cloud
  app.post(
    '/api/stations/:stationId/verify-meter-photo',
    requireStaff,
    async (req, res) => {
      const session = (req as Request & { session: SessionPayload }).session;
      const station = store.stations[req.params.stationId];
      if (!station) {
        res.status(404).json({ error: 'المحطة غير موجودة.' });
        return;
      }

      if (!verifyAiPhotoSeal(station)) {
        res.status(403).json({
          error:
            'ميزة "مطابقة صورة العداد مع رقم القراءة المحصل" معطلة أو غير مفعّلة من الأدمن المطور.',
        });
        return;
      }

      if (!geminiAi) {
        res.status(503).json({
          error: 'محرك Gemini Vision-AI غير مفعّل على الخادم حالياً.',
        });
        return;
      }

      const rawImage = String(req.body?.imageBase64 ?? '').trim();
      const claimedReading = Number(req.body?.claimedReading);
      const previousReading = Math.max(0, Number(req.body?.previousReading) || 0);
      const subscriberId = normalizeId(req.body?.subscriberId);
      const readingId = normalizeId(req.body?.readingId || `rd_${Date.now()}`);

      if (!rawImage || rawImage.length > 450000) {
        res.status(400).json({ error: 'صورة العداد غير صالحة أو حجمها كبير.' });
        return;
      }
      if (!Number.isFinite(claimedReading) || claimedReading < 0) {
        res.status(400).json({ error: 'رقم القراءة المحصل غير صالح للمطابقة.' });
        return;
      }

      if (!canConsumeGeminiDailyQuota(1)) {
        res.status(429).json({
          quotaExhausted: true,
          error: 'daily_free_limit_reached',
          limit: FREE_DAILY_GEMINI_LIMIT,
        });
        return;
      }

      const m = rawImage.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      const mimeType = m?.[1] || 'image/jpeg';
      const data = m?.[2] || rawImage;

      try {
        const response = await callGeminiWithRotation(geminiAi, {
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType,
                  data,
                },
              },
              {
                text: `You are an anti-fraud utility meter auditor using Gemini Vision-AI.
A field collector submitted the reading: ${claimedReading} kWh (previous recorded reading: ${previousReading} kWh).
Inspect the attached electric meter photo carefully (Mechanical, LCD Single/Three Phase, LED 7-Segment, or Smart Meter). Read ONLY the kWh cumulative consumption, ignoring kW, V/A, decimals, and red digits.
1. Determine whether an electric meter kWh register is clearly visible in the photo (meterVisible: true/false).
2. Read the exact numeric kWh value printed on the main register (detectedReading: number, or -1 if unreadable).
3. Compare detectedReading against the collector's claimedReading (${claimedReading}). Set matched=true ONLY if meterVisible is true AND detectedReading matches claimedReading within 0.1 kWh.
4. Provide a concise Arabic discrepancyReason if matched is false (for example: "الرقم الظاهر في الصورة (X) يختلف عن القراءة المدخلة (Y)"). If matched is true, set discrepancyReason to "".`,
              },
            ],
          },
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                meterVisible: { type: Type.BOOLEAN },
                detectedReading: { type: Type.NUMBER },
                rawDigits: { type: Type.STRING },
                confidence: { type: Type.NUMBER },
                matched: { type: Type.BOOLEAN },
                discrepancyReason: { type: Type.STRING },
              },
              required: [
                'meterVisible',
                'detectedReading',
                'rawDigits',
                'confidence',
                'matched',
                'discrepancyReason',
              ],
            },
          },
        });
        recordGeminiUsage(1);

        const parsed = JSON.parse((response.text ?? '{}').trim()) as {
          meterVisible?: boolean;
          detectedReading?: number;
          rawDigits?: string;
          confidence?: number;
          matched?: boolean;
          discrepancyReason?: string;
        };

        const detectedReading =
          typeof parsed.detectedReading === 'number' &&
          Number.isFinite(parsed.detectedReading) &&
          parsed.detectedReading >= 0
            ? Math.round(parsed.detectedReading * 100) / 100
            : -1;
        const confidence = Math.max(
          0,
          Math.min(100, Math.round(Number(parsed.confidence) || 0)),
        );
        const numericMatch =
          Boolean(parsed.meterVisible) &&
          detectedReading >= 0 &&
          Math.abs(detectedReading - claimedReading) <= 0.1;
        const matched = Boolean(parsed.matched) && numericMatch;

        const bucket = getBucket(station.stationId);
        const sub = bucket.subscribers[subscriberId];
        const existingRd = bucket.readings[readingId];
        const now = new Date().toISOString();

        if (!matched) {
          const discrepancyReason =
            String(parsed.discrepancyReason ?? '').trim() ||
            (detectedReading >= 0
              ? `عدم تطابق صورة العداد (${detectedReading}) مع القراءة المدخلة (${claimedReading}).`
              : `الصورة المرفقة لا تُظهر عداداً واضحاً يطابق القراءة المدخلة (${claimedReading}).`);

          const alertId = normalizeId(`al_ai_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`);
          const alertRecord: ManagerAlertRecord = {
            id: alertId,
            stationId: station.stationId,
            alertType: 'photo_mismatch',
            severity: 'critical',
            status: 'pending',
            readingId,
            subscriberId,
            subscriberName: String(
              req.body?.subscriberName ?? sub?.subscriberName ?? 'مشترك',
            ).slice(0, 120),
            meterNumber: String(
              req.body?.meterNumber ?? sub?.meterNumber ?? '',
            ).slice(0, 60),
            collectorName: String(req.body?.collectorName ?? session.name).slice(
              0,
              100,
            ),
            collectorCode: session.code || session.role,
            ...(detectedReading >= 0
              ? { ocrOriginalReading: detectedReading, aiDetectedReading: detectedReading }
              : {}),
            editedReading: claimedReading,
            previousReading,
            difference:
              detectedReading >= 0
                ? Math.round((claimedReading - detectedReading) * 100) / 100
                : Math.round((claimedReading - previousReading) * 100) / 100,
            aiConfidence: confidence,
            aiVerificationReason: discrepancyReason,
            photoUrl: '',
            createdAt: now,
          };

          bucket.alerts[alertId] = alertRecord;
          if (existingRd) {
            existingRd.approvalStatus = 'pending_manager';
            existingRd.aiVerificationStatus = 'mismatch';
            if (detectedReading >= 0) existingRd.aiDetectedReading = detectedReading;
            existingRd.aiConfidence = confidence;
            existingRd.aiVerificationReason = discrepancyReason;
            existingRd.photoUrl = '';
            existingRd.hasLocalPhoto = true;
          }
          saveStore(store);

          res.json({
            enabled: true,
            matched: false,
            detectedReading: detectedReading >= 0 ? detectedReading : null,
            rawDigits: String(parsed.rawDigits ?? ''),
            confidence,
            discrepancyReason,
            alert: alertRecord,
          });
          return;
        }

        if (existingRd) {
          existingRd.aiVerificationStatus = 'matched';
          existingRd.aiDetectedReading = detectedReading;
          existingRd.aiConfidence = confidence;
          existingRd.aiVerificationReason = '';
          existingRd.photoUrl = '';
          existingRd.hasLocalPhoto = true;
          saveStore(store);
        }

        res.json({
          enabled: true,
          matched: true,
          detectedReading,
          rawDigits: String(parsed.rawDigits ?? ''),
          confidence,
          discrepancyReason: '',
        });
      } catch (err) {
        res.status(502).json({
          error:
            err instanceof Error
              ? err.message
              : 'تعذر إتمام مطابقة صورة العداد عبر Gemini Vision-AI.',
        });
      }
    },
  );

  // ============================================================
  // Secret Daily Gemini Meter Match (Manager Report ONLY)
  // ============================================================
  app.post(
    '/api/stations/:stationId/silent-meter-match',
    async (req, res) => {
      if (store.appFrozen) {
        res.status(423).json({
          error: store.appFrozenMessage || GLOBAL_APP_FREEZE_MSG,
          appFrozen: true,
        });
        return;
      }

      const stationId = normalizeId(req.params.stationId);
      const session = extractBearer(req);
      const fallbackCollectorCode = normalizeCode(req.body?.collectorCode);

      if (session) {
        if (session.role !== 'admin' && session.stationId !== stationId) {
          res.status(403).json({ error: 'غير مصرح.' });
          return;
        }
      } else if (fallbackCollectorCode) {
        if (!store.codes[fallbackCollectorCode]) {
          await tryHydrateStaffCodeFromFirestore(fallbackCollectorCode);
        }
        const codeRec = store.codes[fallbackCollectorCode];
        if (!codeRec || !codeRec.active || codeRec.stationId !== stationId) {
          res.status(401).json({ error: 'جلسة الدخول غير صالحة.' });
          return;
        }
      } else {
        res.status(401).json({ error: 'مطلوب تفويض المحطة.' });
        return;
      }

      const subscriberNumber = String(req.body?.subscriberNumber ?? '').replace(/\D/g, '');
      const subscriberId = normalizeId(req.body?.subscriberId);
      const subNumInt = Number(subscriberNumber);
      if (
        subscriberId.startsWith('test_') ||
        (Number.isInteger(subNumInt) && subNumInt >= 9001 && subNumInt <= 9020)
      ) {
        res.status(400).json({ error: 'مشتركو التجربة مستبعدون من المطابقة الرسمية.' });
        return;
      }

      if (!geminiMatchAi) {
        res.status(503).json({ error: 'GEMINI_STATION_KEY not configured' });
        return;
      }

      const rawImage = String(req.body?.photoDataUrl ?? req.body?.imageBase64 ?? '').trim();
      const claimedReading = Number(req.body?.claimedReading);
      if (!rawImage || rawImage.length > 600000 || !Number.isFinite(claimedReading) || claimedReading < 0) {
        res.status(400).json({ error: 'بيانات الصورة أو القراءة غير صالحة.' });
        return;
      }

      if (!canConsumeGeminiDailyQuota(1)) {
        res.status(429).json({
          quotaExhausted: true,
          error: 'daily_free_limit_reached',
          limit: FREE_DAILY_GEMINI_LIMIT,
        });
        return;
      }

      const m = rawImage.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      const mimeType = m?.[1] || 'image/jpeg';
      const data = m?.[2] || rawImage;

      try {
        const response = await callGeminiWithRotation(geminiMatchAi, {
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType,
                  data,
                },
              },
              {
                text: `Extract ONLY the numeric kilowatt-hour (kWh) meter register reading shown in this electric meter photo (Mechanical, LCD Single/Three Phase, LED 7-Segment, or Smart Meter). Ignore kW, V/A, decimals, and red digits.
Collector manually entered: ${claimedReading}.
Return JSON with:
- meterVisible: boolean (true only if electric meter kWh digits are legible)
- detectedReading: number (exact integer kWh reading on display, or -1 if unreadable)
- confidence: number (0 to 100)`,
              },
            ],
          },
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                meterVisible: { type: Type.BOOLEAN },
                detectedReading: { type: Type.NUMBER },
                confidence: { type: Type.NUMBER },
              },
              required: ['meterVisible', 'detectedReading', 'confidence'],
            },
          },
        });
        recordGeminiUsage(1);

        const parsed = JSON.parse((response.text ?? '{}').trim()) as {
          meterVisible?: boolean;
          detectedReading?: number;
          confidence?: number;
        };

        const detectedReading =
          Boolean(parsed.meterVisible) &&
          typeof parsed.detectedReading === 'number' &&
          Number.isFinite(parsed.detectedReading) &&
          parsed.detectedReading >= 0
            ? Math.round(parsed.detectedReading * 100) / 100
            : null;
        const rawConf = Math.max(0, Math.min(100, Number(parsed.confidence) || 0));
        const confidence = Math.round((rawConf / 100) * 100) / 100;
        const unreadable = detectedReading === null;
        const matched =
          detectedReading !== null && Math.abs(detectedReading - claimedReading) <= 0.1;

        const nowIso = new Date().toISOString();
        const matchId = normalizeId(
          req.body?.id || `match_${req.body?.readingId || Date.now()}`,
        );
        const displayNum = subscriberNumber || subscriberId.replace(/^sub_/, '');
        const matchRecord: MeterMatchServerRecord = {
          id: matchId,
          stationId,
          readingId: normalizeId(req.body?.readingId || `rd_${Date.now()}`),
          subscriberId,
          subscriberNumber: displayNum.slice(0, 40),
          meterNumber: String(req.body?.meterNumber ?? '').slice(0, 40),
          subscriberName: String(req.body?.subscriberName ?? 'مشترك').slice(0, 120),
          collectorCode: String(
            session?.code || fallbackCollectorCode || 'COLLECTOR',
          ).slice(0, 60),
          collectorName: String(
            req.body?.collectorName ?? session?.name ?? 'محصل',
          ).slice(0, 120),
          claimedReading,
          detectedReading,
          matched,
          unreadable,
          confidence,
          reason: matched
            ? 'مطابقة صحيحة'
            : unreadable
              ? `تعذر قراءة أرقام العداد بوضوح (المدخل: ${claimedReading})`
              : `المشترك رقم ${displayNum}، الرقم المدخل يختلف عن الصورة، راجعها`,
          delayedFromQueue: Boolean(req.body?.delayedFromQueue),
          capturedAt: String(req.body?.capturedAt || nowIso).slice(0, 60),
          matchedAt: nowIso,
          reviewed: false,
        };

        const bucket = getBucket(stationId);
        if (!bucket.meterMatches) bucket.meterMatches = {};
        bucket.meterMatches[matchId] = matchRecord;
        saveStore(store);

        res.json({ ok: true, match: matchRecord });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err ?? '');
        const lower = msg.toLowerCase();
        const statusCode =
          typeof err === 'object' && err !== null && 'status' in err
            ? Number((err as { status?: unknown }).status)
            : 0;
        if (
          statusCode === 429 ||
          lower.includes('429') ||
          lower.includes('resource_exhausted') ||
          lower.includes('quota')
        ) {
          res.status(429).json({
            quotaExhausted: true,
            error: 'quota_exhausted',
          });
          return;
        }
        res.status(502).json({ error: msg || 'gemini_match_error' });
      }
    },
  );

  app.get(
    '/api/stations/:stationId/meter-matches',
    requireStaff,
    (req, res) => {
      const session = (req as Request & { session: SessionPayload }).session;
      if (session.role !== 'manager' && session.role !== 'admin') {
        res.status(403).json({ error: 'تقرير مطابقة القراءات متاح للمدير فقط.' });
        return;
      }
      const bucket = getBucket(req.params.stationId);
      const matches = Object.values(bucket.meterMatches ?? {})
        .filter((m) => {
          const num = Number(String(m.subscriberNumber || '').replace(/\D/g, ''));
          return !(Number.isInteger(num) && num >= 9001 && num <= 9020) &&
            !String(m.subscriberId || '').startsWith('test_');
        })
        .sort((a, b) =>
          compareServerChronoAsc(a.matchedAt || a.capturedAt, b.matchedAt || b.capturedAt, undefined, undefined, a.id, b.id),
        );
      res.json({ matches });
    },
  );

  app.post(
    '/api/stations/:stationId/meter-matches/:matchId/review',
    requireStaff,
    (req, res) => {
      const session = (req as Request & { session: SessionPayload }).session;
      if (session.role !== 'manager' && session.role !== 'admin') {
        res.status(403).json({ error: 'متاح للمدير فقط.' });
        return;
      }
      const bucket = getBucket(req.params.stationId);
      const rec = bucket.meterMatches?.[req.params.matchId];
      if (!rec) {
        res.status(404).json({ error: 'السجل غير موجود.' });
        return;
      }
      rec.reviewed = true;
      rec.reviewedAt = new Date().toISOString();
      rec.reviewedBy = String(req.body?.reviewedBy || session.name).slice(0, 120);
      saveStore(store);
      res.json({ ok: true, match: rec });
    },
  );

  // Instant Manager Alert Endpoint (Gemini Vision-AI Mismatch / High Consumption >3x / Lower Reading)
  // Collector manual_edit alerts are explicitly disabled per policy; photos remain local on collector device.
  app.post('/api/stations/:stationId/alerts', requireStaff, (req, res) => {
    const session = (req as Request & { session: SessionPayload }).session;
    const station = store.stations[req.params.stationId];
    if (!station) {
      res.status(404).json({ error: 'المحطة غير موجودة.' });
      return;
    }

    const codeRec = session.code ? store.codes[session.code] : undefined;
    if (
      session.role === 'collector' &&
      codeRec &&
      !codeRec.permissions.canRecordReadings
    ) {
      res.status(403).json({ error: 'ليست لديك صلاحية إرسال تنبيهات القراءات.' });
      return;
    }

    const bucket = getBucket(station.stationId);
    const alertInput = req.body?.alert ?? req.body;
    if (alertInput?.alertType === 'manual_edit') {
      res.status(400).json({
        error:
          'تم إلغاء تنبيه التعديل اليدوي من المحصّل؛ يتم الاعتماد على مطابقة Gemini Vision-AI أو نقص القراءة.',
      });
      return;
    }

    const alertId = normalizeId(alertInput?.id || `al_${Date.now()}`);
    const subscriberId = normalizeId(alertInput?.subscriberId);
    const sub = bucket.subscribers[subscriberId];

    const alertType: ManagerAlertRecord['alertType'] =
      alertInput?.alertType === 'high_consumption'
        ? 'high_consumption'
        : alertInput?.alertType === 'photo_mismatch'
          ? 'photo_mismatch'
          : alertInput?.alertType === 'manual_no_photo'
            ? 'manual_no_photo'
            : 'lower_reading';

    const severity: ManagerAlertRecord['severity'] =
      alertInput?.severity === 'warning' ? 'warning' : 'critical';

    const lowerReason =
      alertInput?.lowerReadingReason === 'meter_replaced' ||
      alertInput?.lowerReadingReason === 'meter_reset' ||
      alertInput?.lowerReadingReason === 'previous_error'
        ? alertInput.lowerReadingReason
        : undefined;

    const record: ManagerAlertRecord = {
      id: alertId,
      stationId: station.stationId,
      alertType,
      severity,
      status: 'pending',
      readingId: normalizeId(alertInput?.readingId),
      subscriberId,
      subscriberName: String(
        alertInput?.subscriberName ?? sub?.subscriberName ?? 'مشترك',
      ).slice(0, 120),
      meterNumber: String(
        alertInput?.meterNumber ?? sub?.meterNumber ?? '',
      ).slice(0, 60),
      collectorName: String(alertInput?.collectorName ?? session.name).slice(0, 100),
      collectorCode: session.code || session.role,
      ...(typeof alertInput?.ocrOriginalReading === 'number'
        ? { ocrOriginalReading: Number(alertInput.ocrOriginalReading) }
        : {}),
      editedReading: Math.max(0, Number(alertInput?.editedReading) || 0),
      previousReading: Math.max(0, Number(alertInput?.previousReading) || 0),
      ...(typeof alertInput?.difference === 'number'
        ? { difference: Number(alertInput.difference) }
        : {}),
      ...(typeof alertInput?.consumptionKwh === 'number'
        ? { consumptionKwh: Math.max(0, Number(alertInput.consumptionKwh)) }
        : {}),
      ...(typeof alertInput?.avg3MonthsKwh === 'number'
        ? { avg3MonthsKwh: Math.max(0, Number(alertInput.avg3MonthsKwh)) }
        : {}),
      ...(lowerReason ? { lowerReadingReason: lowerReason } : {}),
      ...(alertInput?.newMeterNumber
        ? { newMeterNumber: String(alertInput.newMeterNumber).trim().slice(0, 60) }
        : {}),
      ...(typeof alertInput?.openingReading === 'number'
        ? { openingReading: Math.max(0, Number(alertInput.openingReading)) }
        : {}),
      ...(typeof alertInput?.aiDetectedReading === 'number'
        ? { aiDetectedReading: Number(alertInput.aiDetectedReading) }
        : {}),
      ...(typeof alertInput?.aiConfidence === 'number'
        ? { aiConfidence: Number(alertInput.aiConfidence) }
        : {}),
      ...(alertInput?.aiVerificationReason
        ? { aiVerificationReason: String(alertInput.aiVerificationReason).slice(0, 300) }
        : {}),
      ...(alertInput?.noPhotoReason
        ? { noPhotoReason: String(alertInput.noPhotoReason).trim().slice(0, 300) }
        : {}),
      // Meter photos stay strictly on the collector's phone local memory, never stored in cloud/Firestore
      photoUrl: '',
      createdAt: String(alertInput?.createdAt ?? new Date().toISOString()),
    };

    bucket.alerts[alertId] = record;

    // Optionally store the linked pending reading (text/numbers only) so the manager can approve/reject right away
    const linkedReading = req.body?.reading;
    if (linkedReading && sub) {
      const rdId = normalizeId(linkedReading.id || record.readingId);
      const prev = Math.max(0, Number(linkedReading.previousReading) || 0);
      const cur = Math.max(0, Number(linkedReading.currentReading) || 0);
      bucket.readings[rdId] = {
        id: rdId,
        subscriberId,
        meterNumber: String(linkedReading.meterNumber ?? sub.meterNumber),
        subscriberName: String(linkedReading.subscriberName ?? sub.subscriberName),
        previousReading: prev,
        currentReading: cur,
        consumptionKwh: Math.max(0, Number(linkedReading.consumptionKwh) || 0),
        kwhPriceYer: Math.max(0, Number(linkedReading.kwhPriceYer) || station.kwhPriceYer),
        currentBillYer: Math.max(0, Number(linkedReading.currentBillYer) || 0),
        previousDebtYer: Math.max(0, Number(linkedReading.previousDebtYer) || 0),
        totalDueYer: Math.max(0, Number(linkedReading.totalDueYer) || 0),
        photoUrl: '',
        photoSizeKb: Math.min(250, Math.max(0, Number(linkedReading.photoSizeKb) || 0)),
        hasLocalPhoto: Boolean(
          !linkedReading.manualNoPhoto &&
            (linkedReading.hasLocalPhoto || linkedReading.photoUrl),
        ),
        ...(linkedReading.manualNoPhoto ? { manualNoPhoto: true } : {}),
        ...(linkedReading.noPhotoReason
          ? { noPhotoReason: String(linkedReading.noPhotoReason).trim().slice(0, 300) }
          : {}),
        ...(linkedReading.readingNote
          ? { readingNote: String(linkedReading.readingNote).trim().slice(0, 400) }
          : {}),
        readingSource: linkedReading.wasManuallyEdited ? 'manual_override' : 'camera_ocr',
        ocrConfidence: Math.max(0, Math.min(100, Number(linkedReading.ocrConfidence) || 0)),
        ...(typeof linkedReading.ocrOriginalReading === 'number'
          ? { ocrOriginalReading: Number(linkedReading.ocrOriginalReading) }
          : {}),
        wasManuallyEdited: Boolean(linkedReading.wasManuallyEdited),
        ...(linkedReading.editedAt ? { editedAt: String(linkedReading.editedAt) } : {}),
        approvalStatus:
          !lowerReason &&
          (alertType === 'high_consumption' || alertType === 'manual_no_photo')
            ? 'approved'
            : 'pending_manager',
        ...(lowerReason ? { lowerReadingReason: lowerReason } : {}),
        ...(record.newMeterNumber ? { newMeterNumber: record.newMeterNumber } : {}),
        ...(typeof record.openingReading === 'number'
          ? { openingReading: record.openingReading }
          : {}),
        isClosedHouseZero: Boolean(linkedReading.isClosedHouseZero),
        ...(linkedReading.zeroConsumptionNote
          ? { zeroConsumptionNote: String(linkedReading.zeroConsumptionNote) }
          : {}),
        highConsumptionWarning: alertType === 'high_consumption',
        ...(linkedReading.aiVerificationStatus
          ? { aiVerificationStatus: linkedReading.aiVerificationStatus }
          : {}),
        ...(typeof linkedReading.aiDetectedReading === 'number'
          ? { aiDetectedReading: Number(linkedReading.aiDetectedReading) }
          : {}),
        ...(typeof linkedReading.aiConfidence === 'number'
          ? { aiConfidence: Number(linkedReading.aiConfidence) }
          : {}),
        ...(linkedReading.aiVerificationReason
          ? { aiVerificationReason: String(linkedReading.aiVerificationReason).slice(0, 300) }
          : {}),
        collectorCode: session.code || session.role,
        collectorName: String(linkedReading.collectorName ?? session.name),
        recordedAt: String(linkedReading.recordedAt ?? record.createdAt),
      };
    }

    saveStore(store);
    res.json({ ok: true, alert: record });
  });

  // Manager Decision: Approve or Reject Suspicious / Edited / Lower Reading
  app.post(
    '/api/stations/:stationId/alerts/:alertId/resolve',
    requireStaff,
    (req, res) => {
      const session = (req as Request & { session: SessionPayload }).session;
      if (session.role === 'collector') {
        res.status(403).json({
          error: 'اعتماد أو رفض التعديلات مخصص لمدير المحطة أو الأدمن فقط.',
        });
        return;
      }

      const station = store.stations[req.params.stationId];
      if (!station) {
        res.status(404).json({ error: 'المحطة غير موجودة.' });
        return;
      }

      const bucket = getBucket(station.stationId);
      const alertId = normalizeId(req.params.alertId);
      const alert = bucket.alerts[alertId];
      if (!alert) {
        res.status(404).json({ error: 'الإشعار غير موجود.' });
        return;
      }

      const decision: 'approved' | 'rejected' =
        req.body?.decision === 'rejected' ? 'rejected' : 'approved';
      const now = new Date().toISOString();

      alert.status = decision;
      alert.resolvedAt = now;
      alert.resolvedBy = session.name;
      if (typeof req.body?.managerNote === 'string' && req.body.managerNote.trim()) {
        alert.managerNote = req.body.managerNote.trim().slice(0, 300);
      }

      const reading = bucket.readings[alert.readingId];
      if (reading) {
        reading.approvalStatus = decision;
      }

      const sub = bucket.subscribers[alert.subscriberId];
      if (
        sub &&
        alert.alertType !== 'high_consumption' &&
        alert.alertType !== 'manual_no_photo' &&
        decision === 'approved'
      ) {
        if (alert.lowerReadingReason === 'meter_replaced' && alert.newMeterNumber) {
          sub.meterNumber = alert.newMeterNumber;
          const openVal = alert.openingReading ?? alert.editedReading;
          sub.previousReading = openVal <= alert.editedReading ? openVal : alert.editedReading;
          sub.currentReading = alert.editedReading;
        } else {
          const prevCandidate = reading?.previousReading ?? alert.editedReading;
          sub.previousReading =
            prevCandidate <= alert.editedReading ? prevCandidate : alert.editedReading;
          sub.currentReading = alert.editedReading;
        }
        if (reading) {
          const paidForReading = Object.values(bucket.receipts)
            .filter((rc) => rc.readingId === reading.id)
            .reduce((sum, rc) => sum + rc.amountPaidYer, 0);
          sub.previousDebtYer = Math.max(0, reading.totalDueYer - paidForReading);
          sub.appliedReadingIds = dedupeStringsServer([
            ...(sub.appliedReadingIds ?? []),
            reading.id,
          ]);
        }
        sub.updatedAt = now;
      }

      reconcileBucketSubscribersServer(bucket);
      saveStore(store);
      res.json({ ok: true, alert, reading: reading ?? null, subscriber: sub ?? null });
    },
  );

  // Chunked Offline Sync Batch (recommended 20-25 readings+photos per request)
  app.post('/api/stations/:stationId/sync-batch', requireStaff, (req, res) => {
    const session = (req as Request & { session: SessionPayload }).session;
    const station = store.stations[req.params.stationId];
    if (!station) {
      res.status(404).json({ error: 'المحطة غير موجودة.' });
      return;
    }
    if (station.licenseStatus !== 'active') {
      res.status(403).json({ error: 'ترخيص هذه المحطة موقوف من الإدارة.' });
      return;
    }

    const codeRec = session.code ? store.codes[session.code] : undefined;
    const perms: CollectorPermissions =
      session.role === 'collector' && codeRec
        ? codeRec.permissions
        : {
            canRecordReadings: true,
            canCollectCash: true,
            canSendInvoices: true,
            canViewDebts: true,
          };

    const bucket = getBucket(station.stationId);
    const subscribers = Array.isArray(req.body?.subscribers)
      ? req.body.subscribers
      : [];
    const readings = Array.isArray(req.body?.readings) ? req.body.readings : [];
    const receipts = Array.isArray(req.body?.receipts) ? req.body.receipts : [];
    const alerts = Array.isArray(req.body?.alerts) ? req.body.alerts : [];

    if (readings.length > 50 || receipts.length > 50 || alerts.length > 50) {
      res.status(400).json({
        error: 'حجم الدفعة كبير جداً؛ الحد الأقصى 50 سجلاً في الدفعة الواحدة.',
      });
      return;
    }

    const clearCutoff =
      station.foundationalExcelUploaded === false && station.foundationalClearedAt
        ? String(station.foundationalClearedAt)
        : '';
    const isAfterStationClear = (ts: unknown) => {
      if (!clearCutoff) return true;
      const v = typeof ts === 'string' ? ts.trim() : '';
      return Boolean(v) && v > clearCutoff;
    };

    let syncedCount = 0;

    for (const sub of subscribers) {
      if (!isAfterStationClear(sub?.updatedAt)) continue;
      const subId = normalizeId(sub?.id);
      const existing = findBucketSubscriber(bucket, subId, sub?.meterNumber);
      if (existing) {
        const incUpdatedAt =
          typeof sub?.updatedAt === 'string' && sub.updatedAt
            ? sub.updatedAt
            : new Date().toISOString();
        const incIsNewer =
          !existing.updatedAt || incUpdatedAt >= String(existing.updatedAt);
        const incomingMerged: SubscriberRecord = {
          ...existing,
          ...(incIsNewer && typeof sub?.meterNumber === 'string'
            ? { meterNumber: sub.meterNumber.trim().slice(0, 40) }
            : {}),
          ...(incIsNewer && typeof sub?.needsMeterNumberCompletion === 'boolean'
            ? { needsMeterNumberCompletion: sub.needsMeterNumberCompletion }
            : {}),
          ...(incIsNewer && typeof sub?.needsMeterReview === 'boolean'
            ? { needsMeterReview: sub.needsMeterReview }
            : {}),
          previousReading:
            typeof sub?.previousReading === 'number' && Number.isFinite(sub.previousReading)
              ? Math.max(0, sub.previousReading)
              : existing.previousReading,
          currentReading:
            typeof sub?.currentReading === 'number' && Number.isFinite(sub.currentReading)
              ? Math.max(0, sub.currentReading)
              : existing.currentReading,
          previousDebtYer:
            typeof sub?.previousDebtYer === 'number' && Number.isFinite(sub.previousDebtYer)
              ? Math.max(0, sub.previousDebtYer)
              : existing.previousDebtYer,
          ...(typeof sub?.creditBalanceYer === 'number' && Number.isFinite(sub.creditBalanceYer)
            ? { creditBalanceYer: Math.max(0, sub.creditBalanceYer) }
            : {}),
          ...(Array.isArray(sub?.appliedReadingIds)
            ? { appliedReadingIds: sub.appliedReadingIds.map(String) }
            : {}),
          ...(Array.isArray(sub?.appliedReceiptIds)
            ? { appliedReceiptIds: sub.appliedReceiptIds.map(String) }
            : {}),
          updatedAt: incUpdatedAt,
        };
        bucket.subscribers[existing.id] = mergeSubscriberRecordsServer(
          existing,
          incomingMerged,
        );
        syncedCount++;
      } else if (subId) {
        const subNumRes = parseServerRealSubscriberNumber(
          sub?.subscriberNumber ?? subId.replace(/^sub_/, ''),
        );
        const cleanName = String(sub?.subscriberName ?? '').replace(/\s+/g, ' ').trim();
        if (subNumRes.ok && cleanName.length >= 2) {
          const canonicalId = `sub_${subNumRes.value}`;
          const cleanMeter = String(sub?.meterNumber ?? '').trim().slice(0, 40);
          const prevRd = Math.max(0, Number(sub?.previousReading) || 0);
          const curRd = Math.max(prevRd, Number(sub?.currentReading) || prevRd);
          const createdSub: SubscriberRecord = {
            id: canonicalId,
            subscriberNumber: subNumRes.value,
            meterNumber: cleanMeter,
            needsMeterNumberCompletion: !cleanMeter,
            needsMeterReview: false,
            subscriberName: cleanName.slice(0, 120),
            phone: String(sub?.phone ?? '').trim().slice(0, 25),
            previousReading: prevRd,
            currentReading: curRd,
            previousDebtYer: Math.max(0, Number(sub?.previousDebtYer) || 0),
            creditBalanceYer: Math.max(0, Number(sub?.creditBalanceYer) || 0),
            zoneStreet: String(sub?.zoneStreet ?? '').trim().slice(0, 120) || 'شارع عام',
            sequenceOrder: Math.max(
              1,
              Math.min(100000, Math.round(Number(sub?.sequenceOrder) || Object.keys(bucket.subscribers).length + 1)),
            ),
            ...(Array.isArray(sub?.appliedReadingIds)
              ? { appliedReadingIds: sub.appliedReadingIds.map(String) }
              : {}),
            ...(Array.isArray(sub?.appliedReceiptIds)
              ? { appliedReceiptIds: sub.appliedReceiptIds.map(String) }
              : {}),
            updatedAt:
              typeof sub?.updatedAt === 'string' && sub.updatedAt
                ? sub.updatedAt
                : new Date().toISOString(),
          };
          bucket.subscribers[canonicalId] = mergeSubscriberRecordsServer(
            bucket.subscribers[canonicalId],
            createdSub,
          );
          syncedCount++;
        }
      }
    }

    if (subscribers.length > 0) {
      const meterCounts = new Map<string, number>();
      Object.values(bucket.subscribers).forEach((s) => {
        const m = (s.meterNumber || '').trim();
        if (m) meterCounts.set(m, (meterCounts.get(m) ?? 0) + 1);
      });
      Object.values(bucket.subscribers).forEach((s) => {
        const m = (s.meterNumber || '').trim();
        s.needsMeterNumberCompletion = !m;
        s.needsMeterReview = Boolean(m && (meterCounts.get(m) ?? 0) > 1);
      });
    }

    const colRecord =
      session.role === 'collector' && session.code
        ? store.codes[session.code]
        : null;

    if (readings.length > 0) {
      if (!perms.canRecordReadings) {
        res.status(403).json({ error: 'ليست لديك صلاحية رفع القراءات.' });
        return;
      }
      for (const rd of readings) {
        if (!isAfterStationClear(rd?.recordedAt)) continue;
        const rdId = normalizeId(rd?.id);
        const subId = normalizeId(rd?.subscriberId);
        const sub = findBucketSubscriber(bucket, subId, rd?.meterNumber);
        if (!sub) continue;
        if (colRecord && !subscriberBelongsToCollectorServer(sub, colRecord)) {
          res.status(403).json({
            error: 'غير مسموح: لا يمكنك تسجيل قراءة لمشترك تابع لمحصّل آخر.',
          });
          return;
        }

        const prev = Math.max(0, Number(rd?.previousReading) || 0);
        const lowerReason =
          rd?.lowerReadingReason === 'meter_replaced' ||
          rd?.lowerReadingReason === 'meter_reset' ||
          rd?.lowerReadingReason === 'previous_error'
            ? rd.lowerReadingReason
            : undefined;
        const rawCur = Math.max(0, Number(rd?.currentReading) || 0);
        const cur = lowerReason ? rawCur : Math.max(prev, rawCur);
        const wasManuallyEdited = Boolean(rd?.wasManuallyEdited);
        const aiMismatch = rd?.aiVerificationStatus === 'mismatch';
        const requiresManagerApproval = Boolean(lowerReason) || aiMismatch;
        const existingRd = bucket.readings[rdId];
        const approvalStatus: MeterReadingRecord['approvalStatus'] =
          existingRd?.approvalStatus === 'approved' ||
          existingRd?.approvalStatus === 'rejected'
            ? existingRd.approvalStatus
            : requiresManagerApproval
              ? 'pending_manager'
              : 'approved';

        bucket.readings[rdId] = {
          id: rdId,
          subscriberId: sub.id,
          meterNumber: String(rd?.meterNumber ?? sub.meterNumber),
          subscriberName: String(rd?.subscriberName ?? sub.subscriberName),
          previousReading: prev,
          currentReading: cur,
          consumptionKwh: Math.max(0, Number(rd?.consumptionKwh) || Math.max(0, cur - prev)),
          kwhPriceYer: Math.max(0, Number(rd?.kwhPriceYer) || station.kwhPriceYer),
          currentBillYer: Math.max(0, Number(rd?.currentBillYer) || 0),
          previousDebtYer: Math.max(0, Number(rd?.previousDebtYer) || 0),
          totalDueYer: Math.max(0, Number(rd?.totalDueYer) || 0),
          // Never store meter photos on cloud/Firestore — phone-local storage only
          photoUrl: '',
          photoSizeKb: Math.min(200, Math.max(0, Number(rd?.photoSizeKb) || 0)),
          hasLocalPhoto: Boolean(!rd?.manualNoPhoto && (rd?.hasLocalPhoto || rd?.photoUrl)),
          ...(rd?.manualNoPhoto ? { manualNoPhoto: true } : {}),
          ...(rd?.noPhotoReason
            ? { noPhotoReason: String(rd.noPhotoReason).trim().slice(0, 300) }
            : {}),
          ...(rd?.readingNote
            ? { readingNote: String(rd.readingNote).trim().slice(0, 400) }
            : {}),
          readingSource: wasManuallyEdited ? 'manual_override' : 'camera_ocr',
          ocrConfidence: Math.max(0, Math.min(100, Number(rd?.ocrConfidence) || 0)),
          ...(typeof rd?.ocrOriginalReading === 'number'
            ? { ocrOriginalReading: Number(rd.ocrOriginalReading) }
            : {}),
          wasManuallyEdited,
          ...(rd?.editedAt ? { editedAt: String(rd.editedAt) } : {}),
          approvalStatus,
          ...(lowerReason ? { lowerReadingReason: lowerReason } : {}),
          ...(rd?.newMeterNumber ? { newMeterNumber: String(rd.newMeterNumber).slice(0, 60) } : {}),
          ...(typeof rd?.openingReading === 'number'
            ? { openingReading: Math.max(0, Number(rd.openingReading)) }
            : {}),
          isClosedHouseZero: Boolean(rd?.isClosedHouseZero),
          ...(rd?.zeroConsumptionNote
            ? { zeroConsumptionNote: String(rd.zeroConsumptionNote).slice(0, 120) }
            : {}),
          highConsumptionWarning: Boolean(rd?.highConsumptionWarning),
          ...(rd?.aiVerificationStatus
            ? { aiVerificationStatus: rd.aiVerificationStatus }
            : {}),
          ...(typeof rd?.aiDetectedReading === 'number'
            ? { aiDetectedReading: Number(rd.aiDetectedReading) }
            : {}),
          ...(typeof rd?.aiConfidence === 'number'
            ? { aiConfidence: Number(rd.aiConfidence) }
            : {}),
          ...(rd?.aiVerificationReason
            ? { aiVerificationReason: String(rd.aiVerificationReason).slice(0, 300) }
            : {}),
          ...(typeof rd?.gpsLat === 'number' && Number.isFinite(rd.gpsLat)
            ? { gpsLat: rd.gpsLat }
            : {}),
          ...(typeof rd?.gpsLng === 'number' && Number.isFinite(rd.gpsLng)
            ? { gpsLng: rd.gpsLng }
            : {}),
          ...(typeof rd?.gpsAccuracy === 'number' && Number.isFinite(rd.gpsAccuracy)
            ? { gpsAccuracy: Math.round(rd.gpsAccuracy) }
            : {}),
          collectorCode: session.code || session.role,
          collectorName: String(rd?.collectorName ?? session.name),
          recordedAt: String(rd?.recordedAt ?? new Date().toISOString()),
        };

        if (
          typeof rd?.gpsLat === 'number' &&
          Number.isFinite(rd.gpsLat) &&
          typeof rd?.gpsLng === 'number' &&
          Number.isFinite(rd.gpsLng)
        ) {
          if (!bucket.collectorLocations) bucket.collectorLocations = {};
          const colKey = normalizeCode(session.code || session.name);
          bucket.collectorLocations[colKey] = {
            collectorCode: colKey,
            collectorName: String(rd?.collectorName ?? session.name),
            lat: rd.gpsLat,
            lng: rd.gpsLng,
            ...(typeof rd?.gpsAccuracy === 'number'
              ? { accuracy: Math.round(rd.gpsAccuracy) }
              : {}),
            lastSubscriberName: sub.subscriberName,
            lastMeterNumber: sub.meterNumber,
            zoneStreet: sub.zoneStreet,
            updatedAt: String(rd?.recordedAt ?? new Date().toISOString()),
          };
        }
        syncedCount++;
      }
    }

    if (alerts.length > 0) {
      if (!perms.canRecordReadings) {
        res.status(403).json({ error: 'ليست لديك صلاحية رفع التنبيهات.' });
        return;
      }
      for (const al of alerts) {
        if (al?.alertType === 'manual_edit') continue;
        if (!isAfterStationClear(al?.createdAt)) continue;
        const alId = normalizeId(al?.id);
        const subId = normalizeId(al?.subscriberId);
        const existingAl = bucket.alerts[alId];
        if (existingAl && existingAl.status !== 'pending') continue;
        bucket.alerts[alId] = {
          id: alId,
          stationId: station.stationId,
          alertType:
            al?.alertType === 'high_consumption'
              ? 'high_consumption'
              : al?.alertType === 'photo_mismatch'
                ? 'photo_mismatch'
                : al?.alertType === 'manual_no_photo'
                  ? 'manual_no_photo'
                  : 'lower_reading',
          severity: al?.severity === 'warning' ? 'warning' : 'critical',
          status: 'pending',
          readingId: normalizeId(al?.readingId),
          subscriberId: subId,
          subscriberName: String(al?.subscriberName ?? ''),
          meterNumber: String(al?.meterNumber ?? ''),
          collectorName: String(al?.collectorName ?? session.name),
          collectorCode: session.code || session.role,
          ...(typeof al?.ocrOriginalReading === 'number'
            ? { ocrOriginalReading: Number(al.ocrOriginalReading) }
            : {}),
          editedReading: Math.max(0, Number(al?.editedReading) || 0),
          previousReading: Math.max(0, Number(al?.previousReading) || 0),
          ...(typeof al?.difference === 'number'
            ? { difference: Number(al.difference) }
            : {}),
          ...(typeof al?.consumptionKwh === 'number'
            ? { consumptionKwh: Math.max(0, Number(al.consumptionKwh)) }
            : {}),
          ...(typeof al?.avg3MonthsKwh === 'number'
            ? { avg3MonthsKwh: Math.max(0, Number(al.avg3MonthsKwh)) }
            : {}),
          ...(al?.lowerReadingReason ? { lowerReadingReason: al.lowerReadingReason } : {}),
          ...(al?.newMeterNumber ? { newMeterNumber: String(al.newMeterNumber).slice(0, 60) } : {}),
          ...(typeof al?.openingReading === 'number'
            ? { openingReading: Math.max(0, Number(al.openingReading)) }
            : {}),
          ...(typeof al?.aiDetectedReading === 'number'
            ? { aiDetectedReading: Number(al.aiDetectedReading) }
            : {}),
          ...(typeof al?.aiConfidence === 'number'
            ? { aiConfidence: Number(al.aiConfidence) }
            : {}),
          ...(al?.aiVerificationReason
            ? { aiVerificationReason: String(al.aiVerificationReason).slice(0, 300) }
            : {}),
          ...(al?.noPhotoReason
            ? { noPhotoReason: String(al.noPhotoReason).trim().slice(0, 300) }
            : {}),
          photoUrl: '',
          createdAt: String(al?.createdAt ?? new Date().toISOString()),
        };
        syncedCount++;
      }
    }

    const reassignedReceipts: Array<{
      id: string;
      receiptSeq: number;
      receiptNumber: string;
    }> = [];

    if (receipts.length > 0) {
      if (!perms.canCollectCash) {
        res.status(403).json({ error: 'ليست لديك صلاحية تحصيل النقد.' });
        return;
      }
      for (const rc of receipts) {
        if (!isAfterStationClear(rc?.paidAt)) continue;
        const rcId = normalizeId(rc?.id);
        // Ignore duplicate receipt IDs to prevent double deduction
        const existingRc = bucket.receipts[rcId];
        if (existingRc) {
          const exSeq = parseServerReceiptSeq(existingRc.receiptSeq, existingRc.receiptNumber);
          if (exSeq >= 1) {
            reassignedReceipts.push({
              id: rcId,
              receiptSeq: exSeq,
              receiptNumber: existingRc.receiptNumber || formatServerReceiptNumber(exSeq),
            });
          }
          continue;
        }
        const subId = normalizeId(rc?.subscriberId);
        const targetSub = findBucketSubscriber(bucket, subId, rc?.meterNumber);
        if (
          colRecord &&
          targetSub &&
          !subscriberBelongsToCollectorServer(targetSub, colRecord)
        ) {
          res.status(403).json({
            error: 'غير مسموح: لا يمكنك تسجيل سند سداد لمشترك تابع لمحصّل آخر.',
          });
          return;
        }
        const amountPaidYer = Math.max(1, Number(rc?.amountPaidYer) || 0);
        const remainingBalanceYer = Math.max(
          0,
          Number(rc?.remainingBalanceYer) || 0,
        );
        const paidAt = String(rc?.paidAt ?? new Date().toISOString());
        const readingId = normalizeId(rc?.readingId);

        const usedSeqs = collectUsedServerReceiptSeqs(bucket, rcId);
        const incomingSeq = parseServerReceiptSeq(rc?.receiptSeq, rc?.receiptNumber);
        let finalSeq: number;
        if (incomingSeq >= 1 && !usedSeqs.has(incomingSeq)) {
          finalSeq = incomingSeq;
          bucket.receiptCounter = Math.max(bucket.receiptCounter ?? 0, finalSeq);
        } else {
          finalSeq = allocateNextServerReceiptSeq(bucket);
        }
        const finalNumber = formatServerReceiptNumber(finalSeq);
        if (finalSeq !== incomingSeq || rc?.receiptProvisional) {
          reassignedReceipts.push({
            id: rcId,
            receiptSeq: finalSeq,
            receiptNumber: finalNumber,
          });
        }

        bucket.receipts[rcId] = {
          id: rcId,
          receiptSeq: finalSeq,
          receiptNumber: finalNumber,
          receiptProvisional: false,
          subscriberId: targetSub ? targetSub.id : subId,
          meterNumber: String(rc?.meterNumber ?? targetSub?.meterNumber ?? ''),
          subscriberName: String(rc?.subscriberName ?? targetSub?.subscriberName ?? ''),
          readingId,
          amountPaidYer,
          remainingBalanceYer,
          collectorCode: session.code || session.role,
          collectorName: String(rc?.collectorName ?? session.name),
          paidAt,
        };
        syncedCount++;
      }
    }

    reconcileBucketSubscribersServer(bucket);
    saveStore(store);
    res.json({
      ok: true,
      syncedCount,
      ...(reassignedReceipts.length > 0 ? { reassignedReceipts } : {}),
    });
  });

  app.post('/api/stations/:stationId/receipt-counter/next', requireStaff, (req, res) => {
    const station = store.stations[req.params.stationId];
    if (!station) {
      res.status(404).json({ error: 'المحطة غير موجودة.' });
      return;
    }
    const bucket = getBucket(station.stationId);
    const minFloor = Math.max(0, Math.floor(Number(req.body?.minFloor) || 0));
    const receiptSeq = allocateNextServerReceiptSeq(bucket, minFloor);
    const receiptNumber = formatServerReceiptNumber(receiptSeq);
    saveStore(store);
    res.json({ ok: true, receiptSeq, receiptNumber });
  });

  // ============================================================
  // Add-Only Extension: Accountant Role, Rule 0, Test Mode & Foundational Excel
  // ============================================================

  app.post('/api/auth/accountant', (req, res) => {
    if (store.appFrozen) {
      res.status(423).json({
        error: store.appFrozenMessage || GLOBAL_APP_FREEZE_MSG,
        appFrozen: true,
      });
      return;
    }
    const cleanPhone = normalizePhone(String(req.body?.phone ?? ''));
    const password = String(req.body?.password ?? '');
    if (cleanPhone.length !== 9 || !password) {
      res.status(400).json({ error: 'يرجى إدخال رقم هاتف يمني من 9 أرقام وكلمة المرور.' });
      return;
    }

    for (const station of Object.values(store.stations)) {
      const bucket = getBucket(station.stationId);
      const found = Object.values(bucket.accountants ?? {}).find(
        (a) => normalizePhone(a.phone) === cleanPhone,
      );
      if (found) {
        if (!found.passwordHash || !verifyScryptHash(password, found.passwordHash)) {
          res.status(401).json({ error: 'كلمة المرور غير صحيحة.' });
          return;
        }
        if (!found.active) {
          res.status(403).json({ error: SUSPENDED_STAFF_MSG });
          return;
        }
        if (station.licenseStatus !== 'active') {
          res.status(403).json({ error: 'تم إيقاف ترخيص هذه المحطة.' });
          return;
        }
        const token = signSessionToken({
          role: 'accountant',
          name: found.name,
          accountantId: found.id,
          ...(found.activationCode ? { code: found.activationCode } : {}),
          stationId: station.stationId,
          exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
        });
        res.json({
          token,
          accountant: {
            id: found.id,
            stationId: station.stationId,
            stationName: station.stationName,
            name: found.name,
            phone: found.phone,
            active: found.active,
            ...(found.activationCode ? { activationCode: found.activationCode } : {}),
            createdBy: found.createdBy,
            createdAt: found.createdAt,
            updatedAt: found.updatedAt,
          },
        });
        return;
      }
    }

    res.status(404).json({ error: 'رقم الهاتف غير مسجل كمحاسب لدى أي محطة.' });
  });

  app.get('/api/stations/:stationId/accountants', requireStaff, (req, res) => {
    const bucket = getBucket(req.params.stationId);
    const list = Object.values(bucket.accountants ?? {}).map((a) => ({
      id: a.id,
      stationId: a.stationId,
      stationName: a.stationName,
      name: a.name,
      phone: a.phone,
      active: a.active,
      ...(a.activationCode ? { activationCode: a.activationCode } : {}),
      createdBy: a.createdBy,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
    }));
    res.json({ accountants: list });
  });

  app.post('/api/stations/:stationId/accountants', requireStaff, (req, res) => {
    const session = (req as Request & { session: SessionPayload }).session;
    if (session.role !== 'manager' && session.role !== 'admin') {
      res.status(403).json({ error: 'إنشاء حساب المحاسب متاح لمدير المحطة فقط.' });
      return;
    }
    const station = store.stations[req.params.stationId];
    if (!station) {
      res.status(404).json({ error: 'المحطة غير موجودة.' });
      return;
    }
    const cleanPhone = normalizePhone(String(req.body?.phone ?? ''));
    const cleanName = String(req.body?.name ?? '').trim();
    const password = String(req.body?.password ?? '');
    if (cleanName.length < 2 || cleanPhone.length !== 9 || password.length < 4) {
      res.status(400).json({ error: 'بيانات المحاسب غير مكتملة أو رقم الهاتف ليس 9 أرقام.' });
      return;
    }

    // Ensure 1 phone is locked to 1 station only
    for (const [stId, stBucket] of Object.entries(store.stationData)) {
      if (stId === station.stationId) continue;
      const conflict = Object.values(stBucket.accountants ?? {}).find(
        (a) => normalizePhone(a.phone) === cleanPhone,
      );
      if (conflict) {
        res.status(409).json({ error: 'رقم الهاتف مرتبط بمحطة أخرى بالفعل.' });
        return;
      }
    }

    const bucket = getBucket(station.stationId);
    if (!bucket.accountants) bucket.accountants = {};
    const existingByPhone = Object.values(bucket.accountants).find(
      (a) => normalizePhone(a.phone) === cleanPhone,
    );
    const id = existingByPhone?.id || `acc_${cleanPhone}`;
    const nowIso = new Date().toISOString();
    const record: AccountantServerRecord = {
      id,
      stationId: station.stationId,
      stationName: station.stationName,
      name: cleanName.slice(0, 120),
      phone: cleanPhone,
      passwordHash: hashPasscode(password),
      active: req.body?.active !== false,
      ...(existingByPhone?.activationCode
        ? { activationCode: existingByPhone.activationCode }
        : {}),
      createdBy: session.name,
      createdAt: bucket.accountants[id]?.createdAt || nowIso,
      updatedAt: nowIso,
    };
    bucket.accountants[id] = record;
    saveStore(store);

    res.json({
      accountant: {
        id: record.id,
        stationId: record.stationId,
        stationName: record.stationName,
        name: record.name,
        phone: record.phone,
        active: record.active,
        ...(record.activationCode ? { activationCode: record.activationCode } : {}),
        createdBy: record.createdBy,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      },
    });
  });

  app.post('/api/stations/:stationId/accountants/issue-code', requireStaff, (req, res) => {
    const session = (req as Request & { session: SessionPayload }).session;
    if (session.role !== 'manager' && session.role !== 'admin') {
      res.status(403).json({ error: 'توليد كود المحاسب متاح لمدير المحطة فقط.' });
      return;
    }
    const station = store.stations[req.params.stationId];
    if (!station) {
      res.status(404).json({ error: 'المحطة غير موجودة.' });
      return;
    }
    const cleanName = String(req.body?.name ?? '').trim();
    const cleanPhone = normalizePhone(String(req.body?.phone ?? ''));
    const requestedPassword = String(req.body?.password ?? '').trim();
    if (cleanName.length < 2) {
      res.status(400).json({ error: 'يرجى إدخال اسم المحاسب.' });
      return;
    }
    if (cleanPhone) {
      for (const [stId, stBucket] of Object.entries(store.stationData)) {
        if (stId === station.stationId) continue;
        const conflict = Object.values(stBucket.accountants ?? {}).find(
          (a) => normalizePhone(a.phone) === cleanPhone,
        );
        if (conflict) {
          res.status(409).json({ error: 'رقم الهاتف مرتبط بمحطة أخرى بالفعل.' });
          return;
        }
      }
    }

    const bucket = getBucket(station.stationId);
    if (!bucket.accountants) bucket.accountants = {};
    const existingById =
      req.body?.accountantId && bucket.accountants[String(req.body.accountantId)]
        ? bucket.accountants[String(req.body.accountantId)]
        : cleanPhone
          ? Object.values(bucket.accountants).find(
              (a) => normalizePhone(a.phone) === cleanPhone,
            )
          : undefined;

    const nowIso = new Date().toISOString();
    const code =
      existingById?.activationCode && store.codes[existingById.activationCode]
        ? existingById.activationCode
        : generateAccessCode('accountant');
    const id = existingById?.id || (cleanPhone ? `acc_${cleanPhone}` : `acc_${Date.now().toString(36)}`);

    const accRecord: AccountantServerRecord = {
      id,
      stationId: station.stationId,
      stationName: station.stationName,
      name: cleanName.slice(0, 120),
      phone: cleanPhone || existingById?.phone || '',
      passwordHash:
        requestedPassword.length >= 4
          ? hashPasscode(requestedPassword)
          : existingById?.passwordHash || '',
      active: existingById ? existingById.active : true,
      activationCode: code,
      createdBy: session.code || session.name,
      createdAt: existingById?.createdAt || nowIso,
      updatedAt: nowIso,
    };
    bucket.accountants[id] = accRecord;

    const codeRecord: AccessCodeRecord = {
      code,
      role: 'accountant',
      name: accRecord.name,
      phone: accRecord.phone,
      stationId: station.stationId,
      stationName: station.stationName,
      assignedZones: [],
      permissions: {
        canRecordReadings: false,
        canCollectCash: true,
        canSendInvoices: true,
        canViewDebts: true,
      },
      active: accRecord.active,
      accountantId: id,
      managerCode: session.code,
      createdBy: session.code || session.name,
      pinResetAt: null,
      createdAt: store.codes[code]?.createdAt || nowIso,
      updatedAt: nowIso,
    };
    store.codes[code] = codeRecord;
    saveStore(store);

    res.json({
      accountant: {
        id: accRecord.id,
        stationId: accRecord.stationId,
        stationName: accRecord.stationName,
        name: accRecord.name,
        phone: accRecord.phone,
        active: accRecord.active,
        activationCode: accRecord.activationCode,
        createdBy: accRecord.createdBy,
        createdAt: accRecord.createdAt,
        updatedAt: accRecord.updatedAt,
      },
      codeRecord,
    });
  });

  app.post('/api/stations/:stationId/accountants/:accountantId/password', requireStaff, (req, res) => {
    const session = (req as Request & { session: SessionPayload }).session;
    const targetId = req.params.accountantId;
    if (
      session.role !== 'manager' &&
      session.role !== 'admin' &&
      !(session.role === 'accountant' && session.accountantId === targetId)
    ) {
      res.status(403).json({ error: 'غير مصرح بتغيير كلمة المرور لهذا الحساب.' });
      return;
    }

    const bucket = getBucket(req.params.stationId);
    const target = bucket.accountants?.[targetId];
    if (!target) {
      res.status(404).json({ error: 'حساب المحاسب غير موجود.' });
      return;
    }
    const cleanPhone = normalizePhone(String(req.body?.phone ?? target.phone ?? ''));
    const password = String(req.body?.password ?? '');
    if (cleanPhone.length !== 9) {
      res.status(400).json({ error: 'يرجى إدخال رقم هاتف يمني صحيح من 9 أرقام.' });
      return;
    }
    if (password.length < 4) {
      res.status(400).json({ error: 'كلمة المرور يجب أن تكون 4 أحرف/أرقام على الأقل.' });
      return;
    }

    for (const [stId, stBucket] of Object.entries(store.stationData)) {
      if (stId === req.params.stationId) continue;
      const conflict = Object.values(stBucket.accountants ?? {}).find(
        (a) => normalizePhone(a.phone) === cleanPhone,
      );
      if (conflict) {
        res.status(409).json({ error: 'رقم الهاتف مرتبط بمحطة أخرى بالفعل.' });
        return;
      }
    }

    const nowIso = new Date().toISOString();
    target.phone = cleanPhone;
    target.passwordHash = hashPasscode(password);
    target.updatedAt = nowIso;
    if (target.activationCode && store.codes[target.activationCode]) {
      store.codes[target.activationCode].phone = cleanPhone;
      store.codes[target.activationCode].updatedAt = nowIso;
    }
    saveStore(store);

    res.json({
      ok: true,
      accountant: {
        id: target.id,
        stationId: target.stationId,
        stationName: target.stationName,
        name: target.name,
        phone: target.phone,
        active: target.active,
        ...(target.activationCode ? { activationCode: target.activationCode } : {}),
        createdBy: target.createdBy,
        createdAt: target.createdAt,
        updatedAt: target.updatedAt,
      },
    });
  });

  app.patch('/api/stations/:stationId/accountants/:accountantId', requireStaff, (req, res) => {
    const session = (req as Request & { session: SessionPayload }).session;
    if (session.role !== 'manager' && session.role !== 'admin') {
      res.status(403).json({ error: 'تعديل المحاسب متاح لمدير المحطة فقط.' });
      return;
    }
    const bucket = getBucket(req.params.stationId);
    const target = bucket.accountants?.[req.params.accountantId];
    if (!target) {
      res.status(404).json({ error: 'المحاسب غير موجود.' });
      return;
    }
    const nextActive = req.body?.active !== false;
    const nowIso = new Date().toISOString();
    target.active = nextActive;
    target.updatedAt = nowIso;
    if (target.activationCode && store.codes[target.activationCode]) {
      store.codes[target.activationCode].active = nextActive;
      store.codes[target.activationCode].updatedAt = nowIso;
    }
    saveStore(store);
    res.json({ ok: true, active: target.active });
  });

  app.post('/api/stations/:stationId/collectors/issue', requireStaff, (req, res) => {
    const session = (req as Request & { session: SessionPayload }).session;
    if (session.role !== 'manager' && session.role !== 'admin') {
      res.status(403).json({ error: 'إصدار كود المحصّل متاح لمدير المحطة فقط.' });
      return;
    }
    const station = store.stations[req.params.stationId];
    if (!station) {
      res.status(404).json({ error: 'المحطة غير موجودة.' });
      return;
    }
    const cleanName = String(req.body?.name ?? '').trim();
    if (cleanName.length < 2) {
      res.status(400).json({ error: 'يرجى إدخال اسم المحصّل.' });
      return;
    }
    const zones = Array.isArray(req.body?.assignedZones)
      ? req.body.assignedZones.map((z: unknown) => String(z ?? '').trim()).filter(Boolean)
      : [];
    const code = generateAccessCode('collector');
    const nowIso = new Date().toISOString();
    const codeRecord: AccessCodeRecord = {
      code,
      role: 'collector',
      name: cleanName.slice(0, 120),
      phone: normalizePhone(String(req.body?.phone ?? '')),
      stationId: station.stationId,
      stationName: station.stationName,
      assignedZones: zones,
      permissions: {
        canRecordReadings: true,
        canCollectCash: true,
        canSendInvoices: true,
        canViewDebts: true,
      },
      permissionMode: 'full',
      active: true,
      createdBy: session.code || session.name,
      pinResetAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    store.codes[code] = codeRecord;
    saveStore(store);
    res.json({ codeRecord });
  });

  app.get('/api/stations/:stationId/payments', requireStaff, (req, res) => {
    const bucket = getBucket(req.params.stationId);
    res.json({
      payments: Object.values(bucket.payments ?? {}),
      ledger: Object.values(bucket.ledger ?? {}),
      testSubscribers: Object.values(bucket.testSubscribers ?? {}),
    });
  });

  app.post('/api/stations/:stationId/payments', requireStaff, (req, res) => {
    const session = (req as Request & { session: SessionPayload }).session;
    if (session.role !== 'accountant' && session.role !== 'manager' && session.role !== 'admin') {
      res.status(403).json({ error: 'تسجيل المدفوعات متاح للمحاسب ومدير المحطة.' });
      return;
    }
    const station = store.stations[req.params.stationId];
    const bucket = getBucket(req.params.stationId);
    if (!bucket.payments) bucket.payments = {};
    if (!bucket.ledger) bucket.ledger = {};

    const p = req.body?.payment as StationPaymentServerRecord | undefined;
    const led = req.body?.ledgerEntry as LedgerEntryServerRecord | undefined;
    if (!p?.id || !p.subscriberId) {
      res.status(400).json({ error: 'بيانات الدفع غير صالحة.' });
      return;
    }
    const clearCutoff =
      station?.foundationalExcelUploaded === false && station?.foundationalClearedAt
        ? String(station.foundationalClearedAt)
        : '';
    if (clearCutoff && !p.isTest && (!p.paidAt || String(p.paidAt) <= clearCutoff)) {
      res.json({ ok: true, ignoredPreClear: true });
      return;
    }

    const ref = String(p.transactionRef ?? '').trim().toLowerCase();
    if (ref && !p.isReversal) {
      const dup = Object.values(bucket.payments).some(
        (x) =>
          x.id !== p.id &&
          !x.isReversal &&
          String(x.transactionRef ?? '').trim().toLowerCase() === ref &&
          String(x.subscriberNumber ?? '').trim().toLowerCase() === String(p.subscriberNumber ?? '').trim().toLowerCase() &&
          String(x.meterNumber ?? '').trim().toLowerCase() === String(p.meterNumber ?? '').trim().toLowerCase() &&
          Math.abs((Number(x.amountPaidYer) || 0) - (Number(p.amountPaidYer) || 0)) < 0.5,
      );
      if (dup) {
        res.status(409).json({ error: 'هذا السند مستخدم من قبل' });
        return;
      }
    }

    const existingPay = bucket.payments[p.id];
    let savedPayment: StationPaymentServerRecord = existingPay ?? { ...p };
    if (!existingPay && !p.isReversal && !p.isTest) {
      const usedSeqs = collectUsedServerReceiptSeqs(bucket, p.id);
      const reqSeq = parseServerReceiptSeq(p.receiptSeq, p.receiptNumber);
      let finalSeq: number;
      if (reqSeq >= 1 && !usedSeqs.has(reqSeq)) {
        finalSeq = reqSeq;
        bucket.receiptCounter = Math.max(bucket.receiptCounter ?? 0, finalSeq);
      } else {
        finalSeq = allocateNextServerReceiptSeq(bucket);
      }
      savedPayment = {
        ...p,
        receiptSeq: finalSeq,
        receiptNumber: formatServerReceiptNumber(finalSeq),
        receiptProvisional: false,
      };
    }

    bucket.payments[p.id] = savedPayment;
    if (led?.id) {
      bucket.ledger[led.id] = led;
    }
    if (savedPayment.isTest) {
      const targetTestSub = bucket.testSubscribers?.[savedPayment.subscriberId];
      if (targetTestSub) {
        if (typeof req.body?.updatedDebtYer === 'number') {
          targetTestSub.previousDebtYer = Math.max(0, Math.round(req.body.updatedDebtYer));
        }
        if (typeof req.body?.updatedCreditBalanceYer === 'number') {
          targetTestSub.creditBalanceYer = Math.max(0, Math.round(req.body.updatedCreditBalanceYer));
        }
        targetTestSub.updatedAt = new Date().toISOString();
      }
    } else {
      reconcileBucketSubscribersServer(bucket);
    }
    saveStore(store);
    res.json({ ok: true, payment: savedPayment });
  });

  app.post('/api/stations/:stationId/ledger/reverse', requireStaff, (req, res) => {
    const session = (req as Request & { session: SessionPayload }).session;
    if (session.role !== 'accountant' && session.role !== 'manager' && session.role !== 'admin') {
      res.status(403).json({ error: 'القيد العكسي متاح للمحاسب ومدير المحطة فقط.' });
      return;
    }
    const station = store.stations[req.params.stationId];
    const bucket = getBucket(req.params.stationId);
    if (!bucket.payments) bucket.payments = {};
    if (!bucket.ledger) bucket.ledger = {};

    const revPay = req.body?.reversalPayment as StationPaymentServerRecord | undefined;
    const led = req.body?.ledgerEntry as LedgerEntryServerRecord | undefined;
    if (!revPay?.id || !led?.id) {
      res.status(400).json({ error: 'بيانات القيد العكسي غير مكتملة.' });
      return;
    }
    const clearCutoff =
      station?.foundationalExcelUploaded === false && station?.foundationalClearedAt
        ? String(station.foundationalClearedAt)
        : '';
    if (clearCutoff && !revPay.isTest && (!revPay.paidAt || String(revPay.paidAt) <= clearCutoff)) {
      res.json({ ok: true, ignoredPreClear: true });
      return;
    }
    bucket.payments[revPay.id] = revPay;
    bucket.ledger[led.id] = led;
    if (revPay.isTest) {
      const targetTestSub = bucket.testSubscribers?.[revPay.subscriberId];
      if (targetTestSub) {
        if (typeof req.body?.updatedDebtYer === 'number') {
          targetTestSub.previousDebtYer = Math.max(0, Math.round(req.body.updatedDebtYer));
        }
        if (typeof req.body?.updatedCreditBalanceYer === 'number') {
          targetTestSub.creditBalanceYer = Math.max(0, Math.round(req.body.updatedCreditBalanceYer));
        }
        targetTestSub.updatedAt = new Date().toISOString();
      }
    } else {
      reconcileBucketSubscribersServer(bucket);
    }
    saveStore(store);
    res.json({ ok: true });
  });

  app.patch('/api/stations/:stationId/subscribers/:subscriberId/meter', requireStaff, (req, res) => {
    const session = (req as Request & { session: SessionPayload }).session;
    if (session.role !== 'accountant' && session.role !== 'manager' && session.role !== 'admin') {
      res.status(403).json({ error: 'تغيير رقم العداد متاح للمحاسب ومدير المحطة فقط.' });
      return;
    }
    const bucket = getBucket(req.params.stationId);
    const sub = bucket.subscribers[req.params.subscriberId];
    if (!sub) {
      res.status(404).json({ error: 'المشترك غير موجود.' });
      return;
    }
    sub.meterNumber = String(req.body?.meterNumber ?? '').trim().slice(0, 40);
    sub.updatedAt = new Date().toISOString();
    const counts = new Map<string, number>();
    Object.values(bucket.subscribers).forEach((s) => {
      const m = (s.meterNumber || '').trim();
      if (m) counts.set(m, (counts.get(m) ?? 0) + 1);
    });
    Object.values(bucket.subscribers).forEach((s) => {
      const m = (s.meterNumber || '').trim();
      s.needsMeterNumberCompletion = !m;
      s.needsMeterReview = Boolean(m && (counts.get(m) ?? 0) > 1);
    });
    saveStore(store);
    res.json({ ok: true, subscriber: sub });
  });

  app.post('/api/stations/:stationId/test-subscribers', requireStaff, (req, res) => {
    const bucket = getBucket(req.params.stationId);
    if (!bucket.testSubscribers) bucket.testSubscribers = {};
    const rec = req.body as SubscriberRecord | undefined;
    if (!rec?.id || !rec.subscriberNumber) {
      res.status(400).json({ error: 'بيانات مشترك التجربة غير صالحة.' });
      return;
    }
    bucket.testSubscribers[rec.id] = rec;
    saveStore(store);
    res.json({ ok: true });
  });

  app.post('/api/stations/:stationId/test-subscribers/reading', requireStaff, (req, res) => {
    const bucket = getBucket(req.params.stationId);
    if (!bucket.testSubscribers) bucket.testSubscribers = {};
    if (!bucket.ledger) bucket.ledger = {};
    const sub = req.body?.subscriber as SubscriberRecord | undefined;
    const ledgerEntry = req.body?.ledgerEntry as LedgerEntryServerRecord | undefined;
    if (sub?.id) bucket.testSubscribers[sub.id] = sub;
    if (ledgerEntry?.id) bucket.ledger[ledgerEntry.id] = ledgerEntry;
    saveStore(store);
    res.json({ ok: true });
  });

  app.post('/api/stations/:stationId/test-mode/clear', requireStaff, (req, res) => {
    const bucket = getBucket(req.params.stationId);
    bucket.testSubscribers = {};
    for (const [id, p] of Object.entries(bucket.payments ?? {})) {
      if (p.isTest) delete bucket.payments![id];
    }
    for (const [id, l] of Object.entries(bucket.ledger ?? {})) {
      if (l.isTest) delete bucket.ledger![id];
    }
    if (store.stations[req.params.stationId]) {
      store.stations[req.params.stationId].testModeCleared = true;
      store.stations[req.params.stationId].updatedAt = new Date().toISOString();
    }
    saveStore(store);
    res.json({ ok: true });
  });

  app.post('/api/stations/:stationId/official-mode/start', requireStaff, (req, res) => {
    const bucket = getBucket(req.params.stationId);
    if (Object.keys(bucket.testSubscribers ?? {}).length > 0) {
      res.status(400).json({ error: 'يجب مسح جميع بيانات التجربة أولاً قبل بدء التشغيل الرسمي.' });
      return;
    }
    const station = store.stations[req.params.stationId];
    if (station) {
      station.testModeCleared = true;
      station.officialModeStarted = true;
      station.officialModeStartedAt =
        String(req.body?.officialModeStartedAt || '') || new Date().toISOString();
      station.updatedAt = new Date().toISOString();
      saveStore(store);
    }
    res.json({ ok: true });
  });

  app.post('/api/stations/:stationId/foundational-upload', requireStaff, (req, res) => {
    const session = (req as Request & { session: SessionPayload }).session;
    if (session.role !== 'manager' && session.role !== 'admin') {
      res.status(403).json({ error: 'رفع كشف التأسيس متاح لمدير المحطة فقط.' });
      return;
    }
    const station = store.stations[req.params.stationId];
    if (!station) {
      res.status(404).json({ error: 'المحطة غير موجودة.' });
      return;
    }
    const bucket = getBucket(req.params.stationId);
    if (req.body?.replaceExisting === true) {
      bucket.subscribers = {};
    }
    const list = Array.isArray(req.body?.subscribers)
      ? (req.body.subscribers as SubscriberRecord[])
      : [];
    for (const sub of list) {
      if (!sub?.id) continue;
      bucket.subscribers[sub.id] = sub;
    }
    if (req.body?.finalize === true) {
      const nowIso = new Date().toISOString();
      station.officialModeStarted = true;
      station.officialModeStartedAt = station.officialModeStartedAt || nowIso;
      station.testModeCleared = true;
      station.foundationalExcelUploaded = true;
      station.foundationalExcelUploadedAt =
        String(req.body?.foundationalExcelUploadedAt || '') || nowIso;
      delete station.foundationalClearedAt;
      station.updatedAt = nowIso;
    }
    saveStore(store);
    res.json({ ok: true, count: list.length, station });
  });

  app.delete('/api/stations/:stationId/foundational-subscribers', requireStaff, (req, res) => {
    const session = (req as Request & { session: SessionPayload }).session;
    if (session.role !== 'manager' && session.role !== 'admin') {
      res.status(403).json({ error: 'حذف كشف المشتركين التأسيسي متاح لمدير المحطة فقط.' });
      return;
    }
    const station = store.stations[req.params.stationId];
    if (!station) {
      res.status(404).json({ error: 'المحطة غير موجودة.' });
      return;
    }
    const bucket = getBucket(req.params.stationId);
    const nowIso = new Date().toISOString();
    bucket.subscribers = {};
    bucket.readings = {};
    bucket.receipts = {};
    bucket.payments = {};
    bucket.ledger = {};
    bucket.alerts = {};
    bucket.expenses = {};
    bucket.receiptCounter = 0;
    station.foundationalExcelUploaded = false;
    delete station.foundationalExcelUploadedAt;
    station.foundationalClearedAt = nowIso;
    station.updatedAt = nowIso;
    saveStore(store);
    res.json({ ok: true, station });
  });

  app.post(
    '/api/stations/:stationId/subscribers/assign-collector',
    requireStaff,
    (req, res) => {
      const session = (req as Request & { session: SessionPayload }).session;
      if (session.role !== 'manager' && session.role !== 'admin') {
        res.status(403).json({
          error: 'تعيين المحصّل للمشتركين متاح لمدير المحطة فقط.',
        });
        return;
      }
      const station = store.stations[req.params.stationId];
      if (!station) {
        res.status(404).json({ error: 'المحطة غير موجودة.' });
        return;
      }
      const bucket = getBucket(req.params.stationId);
      const subscriberIds = Array.isArray(req.body?.subscriberIds)
        ? (req.body.subscriberIds as unknown[]).map((id) => normalizeId(id)).filter(Boolean)
        : [];
      const colCode = normalizeCode(String(req.body?.collectorCode ?? ''));
      const nowIso = new Date().toISOString();
      let updatedCount = 0;

      for (const subId of subscriberIds) {
        const existing = bucket.subscribers[subId];
        if (!existing) continue;
        bucket.subscribers[subId] = {
          ...existing,
          assignedCollectorId: colCode || undefined,
          collectorCode: colCode.length >= 4 ? colCode : undefined,
          updatedAt: nowIso,
        };
        updatedCount++;
      }

      saveStore(store);
      res.json({ ok: true, updatedCount, collectorCode: colCode });
    },
  );

  app.post(
    '/api/stations/:stationId/subscribers/reading-type',
    requireStaff,
    (req, res) => {
      const session = (req as Request & { session: SessionPayload }).session;
      if (session.role !== 'manager' && session.role !== 'admin') {
        res.status(403).json({
          error: 'تعديل نظام قراءة المشتركين متاح لمدير المحطة فقط.',
        });
        return;
      }
      const station = store.stations[req.params.stationId];
      if (!station) {
        res.status(404).json({ error: 'المحطة غير موجودة.' });
        return;
      }
      const bucket = getBucket(req.params.stationId);
      const subscriberIds = Array.isArray(req.body?.subscriberIds)
        ? (req.body.subscriberIds as unknown[]).map((id) => normalizeId(id)).filter(Boolean)
        : [];
      const rawType = String(req.body?.subscriberType ?? '').trim();
      const subscriberType: 'monthly' | 'semi_monthly' =
        rawType === 'monthly' ? 'monthly' : 'semi_monthly';
      const billingCycle: '1-30' | '1-15' =
        subscriberType === 'monthly' ? '1-30' : '1-15';
      const nowIso = new Date().toISOString();
      let updatedCount = 0;

      for (const subId of subscriberIds) {
        const existing = bucket.subscribers[subId];
        if (!existing) continue;
        bucket.subscribers[subId] = {
          ...existing,
          subscriberType,
          billingCycle,
          updatedAt: nowIso,
        };
        updatedCount++;
      }

      saveStore(store);
      res.json({ ok: true, updatedCount, subscriberType, billingCycle });
    },
  );

  // ============================================================
  // Vite Middleware (Dev) or Static Assets (Production)
  // ============================================================

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
      plugins: [
        {
          name: 'ai-studio-disable-hmr-ws',
          enforce: 'post',
          transform(code, id) {
            if (id.includes('vite/dist/client/client.mjs')) {
              return code
                .replace(
                  'transport.connect(createHMRHandler(handleMessage));',
                  '/* HMR disabled */',
                )
                .replace(
                  'else throw new SendBeforeConnectError("send was called before connect");',
                  'else return;',
                );
            }
          },
        },
      ],
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
