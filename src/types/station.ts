export type AppRoleTab =
  | 'activation'
  | 'admin'
  | 'manager'
  | 'collector'
  | 'accountant'
  | 'flutter';

export type SyncStatus = 'synced' | 'pending';

export type LicenseStatus = 'unused' | 'active' | 'suspended' | 'expired';

export type CollectorPermissionMode =
  | 'full'
  | 'read_only'
  | 'record_no_send'
  | 'suspended';

export interface CollectorPermissions {
  canRecordReadings: boolean;
  canCollectCash: boolean;
  canSendInvoices: boolean;
  canViewDebts: boolean;
}

export const COLLECTOR_PERMISSION_PRESETS: Record<
  CollectorPermissionMode,
  { active: boolean; permissions: CollectorPermissions; label: string }
> = {
  full: {
    active: true,
    label: 'كامل',
    permissions: {
      canRecordReadings: true,
      canCollectCash: true,
      canSendInvoices: true,
      canViewDebts: true,
    },
  },
  read_only: {
    active: true,
    label: 'قراءة فقط',
    permissions: {
      canRecordReadings: false,
      canCollectCash: false,
      canSendInvoices: false,
      canViewDebts: true,
    },
  },
  record_no_send: {
    active: true,
    label: 'تسجيل بدون إرسال',
    permissions: {
      canRecordReadings: true,
      canCollectCash: true,
      canSendInvoices: false,
      canViewDebts: true,
    },
  },
  suspended: {
    active: false,
    label: 'موقوف',
    permissions: {
      canRecordReadings: false,
      canCollectCash: false,
      canSendInvoices: false,
      canViewDebts: false,
    },
  },
};

export function resolveCollectorPermissionMode(
  active: boolean,
  permissions?: Partial<CollectorPermissions> | null,
  explicitMode?: CollectorPermissionMode,
): CollectorPermissionMode {
  if (!active || explicitMode === 'suspended') return 'suspended';
  if (
    explicitMode &&
    (explicitMode === 'full' ||
      explicitMode === 'read_only' ||
      explicitMode === 'record_no_send')
  ) {
    return explicitMode;
  }
  const canRecord = Boolean(permissions?.canRecordReadings);
  const canCollect = Boolean(permissions?.canCollectCash);
  const canSend = Boolean(permissions?.canSendInvoices);
  if (!canRecord && !canCollect && !canSend) return 'read_only';
  if (canRecord && !canSend) return 'record_no_send';
  return 'full';
}

export function applyCollectorPermissionMode(mode: CollectorPermissionMode): {
  active: boolean;
  permissionMode: CollectorPermissionMode;
  permissions: CollectorPermissions;
} {
  const preset = COLLECTOR_PERMISSION_PRESETS[mode];
  return {
    active: preset.active,
    permissionMode: mode,
    permissions: { ...preset.permissions },
  };
}

export interface AccessCodeRecord {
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

export type GeneratorCycleKey = '1-15' | '16-30';
export type OfficialBillingCycle = '1-15' | '16-30' | '1-30';

export interface GeneratorCycleEntry {
  startReading: number | null;
  endReading: number | null;
  generationKwh: number;
  cycleMonth?: string; // e.g. '2026-12'
  closed?: boolean;
  closedAt?: string;
  closedBy?: string;
  updatedAt: string;
  updatedBy?: string;
}

export interface StationGenerator {
  id: string;
  name: string;
  meterNumber: string;
  assignedZones: string[];
  assignedSubscriberIds?: string[];
  initialStartLocked?: boolean;
  cycles: Record<GeneratorCycleKey, GeneratorCycleEntry>;
  history?: Record<string, Record<GeneratorCycleKey, GeneratorCycleEntry>>;
  createdAt: string;
  updatedAt: string;
}

export interface StationTariffSettings {
  pricePerKwh: number;
  minCharge: number;
  stationName: string;
  mainGeneratorKwh: number;
  zoneGeneratorKwh?: Record<string, number>;
  zoneCycleGeneratorKwh?: Record<string, Record<string, number>>;
  zoneQuotaPercents?: Record<string, number>;
  zoneQuotaPercentsLocked?: boolean;
  zoneCycleTotalGenKwh?: Record<string, number>;
  generators?: StationGenerator[];
  updatedAt: string;
  updatedBy: string;
  version: number;
}

export interface StationConfig {
  stationId: string;
  stationName: string;
  kwhPriceYer: number;
  minimumFeeYer: number;
  mainGeneratorKwh: number;
  mainGenPrevReading?: number;
  mainGenNewReading?: number;
  mainGenCycleMonth?: string;
  mainGenEnteredManually?: boolean;
  licenseCode: string;
  licenseStatus: 'active' | 'suspended';
  maxCollectors: number;
  maxSubscribers: number;
  ownerUid: string;
  updatedAt: string;
  tariffVersion?: number;
  tariffUpdatedBy?: string;
  zoneGeneratorKwh?: Record<string, number>;
  zoneCycleGeneratorKwh?: Record<string, Record<string, number>>;
  zoneQuotaPercents?: Record<string, number>;
  zoneQuotaPercentsLocked?: boolean;
  zoneCycleTotalGenKwh?: Record<string, number>;
  zoneMeterReadings?: Record<string, { prev: number; new: number }>;
  generators?: StationGenerator[];
  aiPhotoVerificationEnabled?: boolean;
  aiPhotoVerificationSealed?: string;
  aiPhotoVerificationSealedAt?: string;
  officialModeStarted?: boolean;
  officialModeStartedAt?: string;
  foundationalExcelUploaded?: boolean;
  foundationalExcelUploadedAt?: string;
  foundationalClearedAt?: string;
  testModeCleared?: boolean;
  subscriberCount?: number;
  readingCount?: number;
  receiptCount?: number;
}

export type ExpenseCategory = 'diesel' | 'oil_maintenance' | 'salaries' | 'other';

export interface DieselExpenseEntry {
  id: string;
  stationId: string;
  date: string;
  category: ExpenseCategory;
  liters?: number;
  pricePerLiterYer?: number;
  amountYer: number;
  note: string;
  createdBy?: string;
  createdAt: string;
}

export interface CollectorLocationRecord {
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

export interface CollectorProfile {
  id: string;
  code?: string;
  name: string;
  email: string;
  phone: string;
  assignedZones: string[];
  permissions: CollectorPermissions;
  permissionMode?: CollectorPermissionMode;
  active: boolean;
  inviteCode?: string;
  createdAt: string;
  updatedAt?: string;
}

export type LowerReadingReason =
  | 'meter_replaced'
  | 'meter_reset'
  | 'previous_error';

export type ReadingApprovalStatus =
  | 'approved'
  | 'pending_manager'
  | 'rejected';

export type ManagerAlertType =
  | 'photo_mismatch'
  | 'manual_edit'
  | 'high_consumption'
  | 'lower_reading'
  | 'manual_no_photo';

export type ManagerAlertSeverity = 'critical' | 'warning';

export type ManagerAlertStatus = 'pending' | 'approved' | 'rejected';

export interface ManagerAlert {
  id: string;
  stationId: string;
  alertType: ManagerAlertType;
  severity: ManagerAlertSeverity;
  status: ManagerAlertStatus;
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
  lowerReadingReason?: LowerReadingReason;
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
  syncStatus: SyncStatus;
  serverSynced?: boolean;
  firestoreSynced?: boolean;
}

export interface Subscriber {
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
  subscriberType?: 'monthly' | 'semi_monthly';
  billingCycle?: '1-30' | '1-15' | '16-30';
  importedLocally?: boolean;
  appliedReadingIds?: string[];
  appliedReceiptIds?: string[];
  pendingAction?: 'create' | 'meter' | 'balance' | 'reading';
  collectorCode?: string;
  syncStatus: SyncStatus;
  serverSynced?: boolean;
  firestoreSynced?: boolean;
  updatedAt: string;
}

export interface MeterReading {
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
  approvalStatus?: ReadingApprovalStatus;
  lowerReadingReason?: LowerReadingReason;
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
  collectorUid: string;
  collectorName: string;
  recordedAt: string;
  readingCycle?: OfficialBillingCycle;
  syncStatus: SyncStatus;
  serverSynced?: boolean;
  firestoreSynced?: boolean;
}

export interface PaymentReceipt {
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
  collectorUid: string;
  collectorName: string;
  paidAt: string;
  syncStatus: SyncStatus;
  serverSynced?: boolean;
  firestoreSynced?: boolean;
}

export interface SyncProgress {
  completed: number;
  total: number;
  currentBatch: number;
  totalBatches: number;
}

export type PaymentMethod =
  | 'cash'
  | 'jeeb'
  | 'floosak'
  | 'jawali'
  | 'one_cash'
  | 'hawala';

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  cash: 'نقد',
  jeeb: 'محفظة جيب',
  floosak: 'محفظة فلوسك',
  jawali: 'محفظة جوالي',
  one_cash: 'محفظة ون كاش',
  hawala: 'حوالة مصرفية',
};

export interface AccountantProfile {
  id: string;
  stationId: string;
  stationName?: string;
  name: string;
  phone: string;
  active: boolean;
  activationCode?: string;
  createdBy?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface StationPaymentRecord {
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
  method: PaymentMethod;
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
  syncStatus: SyncStatus;
  serverSynced?: boolean;
  firestoreSynced?: boolean;
}

export interface LedgerEntry {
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
  method?: PaymentMethod;
  transactionRef?: string;
  accountantCode?: string;
  createdBy: string;
  createdAt: string;
  isTest?: boolean;
  syncStatus: SyncStatus;
  serverSynced?: boolean;
  firestoreSynced?: boolean;
}

export interface TestSubscriberRecord {
  id: string;
  subscriberNumber: string;
  meterNumber: string;
  subscriberName: string;
  phone: string;
  previousReading: number;
  currentReading: number;
  previousDebtYer: number;
  creditBalanceYer?: number;
  zoneStreet: string;
  sequenceOrder: number;
  needsMeterNumberCompletion?: boolean;
  needsMeterReview?: boolean;
  lastBillYer?: number;
  updatedAt: string;
  syncStatus: SyncStatus;
}

export interface CollectorCollectionSlot {
  slotNumber: number; // 1..5
  collectorCode: string;
  collectorName: string;
  totalYer: number;
  currentCycleYer: number;
  oldArrearsYer: number;
  receiptsCount: number;
}

export interface UnifiedDailyReceiptRow {
  id: string;
  receiptSeq?: number;
  receiptNumber?: string;
  subscriberId: string;
  subscriberNumber: string;
  meterNumber: string;
  subscriberName: string;
  amountPaidYer: number;
  paidAt: string;
  recorderRole: 'collector' | 'accountant' | 'manager';
  collectorCode?: string;
  recorderName: string;
  method: PaymentMethod;
  appliedToCurrentCycleYer: number;
  appliedToOldArrearsYer: number;
  isReversal?: boolean;
}

export interface DailyReconciliationSummary {
  date: string;
  collectorSlots: CollectorCollectionSlot[];
  collectorCashTodayYer: number;
  accountantName: string;
  accountantCashTodayYer: number;
  accountantReceiptsCount: number;
  accountantCurrentCycleYer: number;
  accountantOldArrearsYer: number;
  sevenCardTotalYer: number;
  walletsTodayYer: number;
  totalTodayYer: number;
  currentCycleCollectedYer: number;
  oldArrearsCollectedYer: number;
  byMethod: Record<PaymentMethod, number>;
  entriesCount: number;
  dedupedReceipts: UnifiedDailyReceiptRow[];
}

export interface MeterMatchRecord {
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

export interface PendingMatchQueueItem {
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
  photoDataUrl: string;
  capturedAt: string;
  capturedDate: string;
  retryAfterDate?: string;
  attempts: number;
  lastError?: string;
  createdAt: string;
}

export interface GlobalAppFreezeState {
  appFrozen: boolean;
  message: string;
  updatedAt: string;
  updatedBy?: string;
}
