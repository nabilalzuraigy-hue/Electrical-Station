import type {
  GeneratorCycleEntry,
  GeneratorCycleKey,
  MeterReading,
  OfficialBillingCycle,
  StationGenerator,
  Subscriber,
} from '../types/station';

export const CYCLE_LABEL_MID = 'دورة منتصف الشهر';
export const CYCLE_LABEL_END = 'دورة نهاية الشهر';
export const CYCLE_LABEL_MONTHLY = 'الدورة الشهرية';

export function getCycleDisplayLabel(cycle: OfficialBillingCycle): string {
  if (cycle === '1-15') return CYCLE_LABEL_MID;
  if (cycle === '16-30') return CYCLE_LABEL_END;
  return CYCLE_LABEL_MONTHLY;
}

export function roundKwh(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 100) / 100;
}

export function formatMonthKey(dt: Date): string {
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function getPreviousMonthKey(monthKey: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!match) return monthKey;
  let y = Number(match[1]);
  let m = Number(match[2]) - 1;
  if (m < 1) {
    m = 12;
    y -= 1;
  }
  return `${y}-${String(m).padStart(2, '0')}`;
}

export function getNextMonthKey(monthKey: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!match) return monthKey;
  let y = Number(match[1]);
  let m = Number(match[2]) + 1;
  if (m > 12) {
    m = 1;
    y += 1;
  }
  return `${y}-${String(m).padStart(2, '0')}`;
}

const ARABIC_MONTH_NAMES = [
  'يناير',
  'فبراير',
  'مارس',
  'أبريل',
  'مايو',
  'يونيو',
  'يوليو',
  'أغسطس',
  'سبتمبر',
  'أكتوبر',
  'نوفمبر',
  'ديسمبر',
];

export function formatBillingMonthLabelAr(monthKey: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!match) return monthKey;
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const name = ARABIC_MONTH_NAMES[monthIdx] ?? match[2];
  return `${name} ${year}`;
}

/**
 * Station rule:
 * - By default, every subscriber is read TWICE a month (`semi_monthly`):
 *   around day 15 (mid-month) and around day 30 (end-of-month).
 * - A subset of subscribers prefer once-a-month reading (`monthly`).
 */
export function getEffectiveSubscriberType(
  subscriber?: Pick<Subscriber, 'subscriberType' | 'billingCycle'> | null,
): 'monthly' | 'semi_monthly' {
  if (subscriber?.subscriberType === 'monthly') return 'monthly';
  if (subscriber?.subscriberType === 'semi_monthly') return 'semi_monthly';
  if (subscriber?.billingCycle === '1-30') return 'monthly';
  return 'semi_monthly';
}

export function createEmptyCycleEntry(
  nowIso = new Date().toISOString(),
  cycleMonth?: string,
): GeneratorCycleEntry {
  return {
    startReading: null,
    endReading: null,
    generationKwh: 0,
    ...(cycleMonth ? { cycleMonth } : {}),
    updatedAt: nowIso,
  };
}

export function createEmptyGenerator(params: {
  id?: string;
  name: string;
  meterNumber?: string;
  assignedZones?: string[];
  assignedSubscriberIds?: string[];
}): StationGenerator {
  const nowIso = new Date().toISOString();
  const cleanId =
    params.id ||
    `gen_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  return {
    id: cleanId,
    name: params.name.trim() || 'المولد الرئيسي',
    meterNumber: (params.meterNumber || '').trim(),
    assignedZones: (params.assignedZones ?? []).map((z) => z.trim()).filter(Boolean),
    ...(params.assignedSubscriberIds && params.assignedSubscriberIds.length > 0
      ? { assignedSubscriberIds: params.assignedSubscriberIds }
      : {}),
    initialStartLocked: false,
    cycles: {
      '1-15': createEmptyCycleEntry(nowIso),
      '16-30': createEmptyCycleEntry(nowIso),
    },
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export function computeCycleGeneration(entry?: GeneratorCycleEntry | null): {
  recorded: boolean;
  generationKwh: number;
} {
  if (!entry) return { recorded: false, generationKwh: 0 };
  const start = entry.startReading;
  const end = entry.endReading;
  if (
    typeof start === 'number' &&
    typeof end === 'number' &&
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    start >= 0 &&
    end >= start
  ) {
    return {
      recorded: true,
      generationKwh: roundKwh(end - start),
    };
  }
  return { recorded: false, generationKwh: 0 };
}

function sanitizeCycleEntryRaw(raw: unknown): GeneratorCycleEntry {
  const cRaw = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const start =
    typeof cRaw.startReading === 'number' && Number.isFinite(cRaw.startReading)
      ? Math.max(0, cRaw.startReading)
      : null;
  const end =
    typeof cRaw.endReading === 'number' && Number.isFinite(cRaw.endReading)
      ? Math.max(0, cRaw.endReading)
      : null;
  const computed =
    start !== null && end !== null && end >= start ? roundKwh(end - start) : 0;
  const cycleMonth =
    typeof cRaw.cycleMonth === 'string' && /^\d{4}-\d{2}$/.test(cRaw.cycleMonth)
      ? cRaw.cycleMonth
      : undefined;
  return {
    startReading: start,
    endReading: end,
    generationKwh: computed,
    ...(cycleMonth ? { cycleMonth } : {}),
    updatedAt: typeof cRaw.updatedAt === 'string' ? cRaw.updatedAt : '',
    ...(typeof cRaw.updatedBy === 'string' && cRaw.updatedBy
      ? { updatedBy: cRaw.updatedBy }
      : {}),
    ...(cRaw.closed === true ? { closed: true } : {}),
    ...(typeof cRaw.closedAt === 'string' && cRaw.closedAt
      ? { closedAt: cRaw.closedAt }
      : {}),
    ...(typeof cRaw.closedBy === 'string' && cRaw.closedBy
      ? { closedBy: cRaw.closedBy }
      : {}),
  };
}

export function sanitizeGeneratorList(raw: unknown): StationGenerator[] {
  if (!Array.isArray(raw)) return [];
  const out: StationGenerator[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const g = item as Record<string, unknown>;
    const id = String(g.id ?? '').trim();
    const name = String(g.name ?? '').trim();
    if (!id || !name) continue;
    const rawCycles = (g.cycles && typeof g.cycles === 'object' ? g.cycles : {}) as Record<
      string,
      unknown
    >;

    const assignedZones = Array.isArray(g.assignedZones)
      ? g.assignedZones.map((z) => String(z).trim()).filter(Boolean)
      : [];
    const assignedSubscriberIds = Array.isArray(g.assignedSubscriberIds)
      ? g.assignedSubscriberIds.map((s) => String(s).trim()).filter(Boolean)
      : undefined;

    let sanitizedHistory:
      | Record<string, Record<GeneratorCycleKey, GeneratorCycleEntry>>
      | undefined;
    if (g.history && typeof g.history === 'object' && !Array.isArray(g.history)) {
      const monthEntries = Object.entries(g.history as Record<string, unknown>)
        .filter(([mKey]) => /^\d{4}-\d{2}$/.test(mKey))
        .sort(([a], [b]) => b.localeCompare(a))
        .slice(0, 12);
      if (monthEntries.length > 0) {
        sanitizedHistory = {};
        for (const [mKey, val] of monthEntries) {
          const obj = val && typeof val === 'object' ? (val as Record<string, unknown>) : {};
          sanitizedHistory[mKey] = {
            '1-15': sanitizeCycleEntryRaw(obj['1-15']),
            '16-30': sanitizeCycleEntryRaw(obj['16-30']),
          };
        }
      }
    }

    const c1 = sanitizeCycleEntryRaw(rawCycles['1-15']);
    const c2 = sanitizeCycleEntryRaw(rawCycles['16-30']);
    const hasRecordedHistory = Object.values(sanitizedHistory ?? {}).some(
      (m) => m['1-15']?.endReading !== null || m['16-30']?.endReading !== null,
    );
    const hasRecordedTop = c1.endReading !== null || c2.endReading !== null;
    const initialStartLocked =
      typeof g.initialStartLocked === 'boolean'
        ? g.initialStartLocked
        : hasRecordedHistory || hasRecordedTop;

    out.push({
      id,
      name: name.slice(0, 120),
      meterNumber: String(g.meterNumber ?? '').trim().slice(0, 40),
      assignedZones: assignedZones.slice(0, 100),
      ...(assignedSubscriberIds && assignedSubscriberIds.length > 0
        ? { assignedSubscriberIds: assignedSubscriberIds.slice(0, 5000) }
        : {}),
      initialStartLocked,
      cycles: {
        '1-15': c1,
        '16-30': c2,
      },
      ...(sanitizedHistory ? { history: sanitizedHistory } : {}),
      createdAt:
        typeof g.createdAt === 'string' && g.createdAt
          ? g.createdAt
          : new Date().toISOString(),
      updatedAt:
        typeof g.updatedAt === 'string' && g.updatedAt
          ? g.updatedAt
          : new Date().toISOString(),
    });
  }
  return out;
}

/**
 * Resolves the billing month (YYYY-MM) for a date + cycle.
 * Days 1..4 for Cycle 2 or Monthly belong to the previous calendar month
 * (stragglers / closing window for day 30 readings).
 */
export function getBillingMonthKeyForDate(
  dateInput: string | Date,
  cycle?: OfficialBillingCycle,
): string {
  const dt = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(dt.getTime())) {
    return formatMonthKey(new Date());
  }
  const calKey = formatMonthKey(dt);
  const day = dt.getDate();
  if ((cycle === '16-30' || cycle === '1-30') && day >= 1 && day <= 4) {
    return getPreviousMonthKey(calKey);
  }
  return calKey;
}

function inferEntryCycleMonth(
  entry: GeneratorCycleEntry | undefined | null,
  cycleKey: GeneratorCycleKey,
  currentMonthKey: string,
): string {
  if (!entry) return '';
  if (entry.cycleMonth && /^\d{4}-\d{2}$/.test(entry.cycleMonth)) {
    return entry.cycleMonth;
  }
  const hasValues =
    entry.startReading !== null ||
    entry.endReading !== null ||
    (typeof entry.generationKwh === 'number' && entry.generationKwh > 0);
  if (!hasValues) return '';
  if (entry.updatedAt) {
    return getBillingMonthKeyForDate(entry.updatedAt, cycleKey);
  }
  return currentMonthKey;
}

export function getGeneratorCycleEntryForMonth(
  gen: StationGenerator,
  cycleKey: GeneratorCycleKey,
  targetMonthKey: string,
  now = new Date(),
): GeneratorCycleEntry {
  const fromHistory = gen.history?.[targetMonthKey]?.[cycleKey];
  if (fromHistory) {
    return fromHistory;
  }
  const currentMonthKey = formatMonthKey(now);
  const baseEntry = gen.cycles[cycleKey];
  const inferred = inferEntryCycleMonth(baseEntry, cycleKey, currentMonthKey);
  if (inferred === targetMonthKey) {
    return baseEntry;
  }
  return createEmptyCycleEntry('', targetMonthKey);
}

/**
 * Determines the read-only carried startReading for a generator cycle:
 * - Mid-month ('1-15') startReading = previous month's end-of-month ('16-30') endReading.
 * - End-of-month ('16-30') startReading = current month's mid-month ('1-15') endReading.
 * - Exception: On first-ever run ONLY (!gen.initialStartLocked and no other cycle has an endReading),
 *   allows entering the initial startReading manually once.
 */
export interface GeneratorCycleStartResolution {
  startReading: number | null;
  isFirstRunEditable: boolean;
  isReadOnly: boolean;
  carriedFromLabel: string | null;
  hasCarriedValue: boolean;
}

function hasAnyOtherRecordedEndReading(
  gen: StationGenerator,
  excludeMonthKey: string,
  excludeCycleKey: GeneratorCycleKey,
  now: Date,
): boolean {
  for (const [mKey, mObj] of Object.entries(gen.history ?? {})) {
    for (const cKey of ['1-15', '16-30'] as GeneratorCycleKey[]) {
      if (mKey === excludeMonthKey && cKey === excludeCycleKey) continue;
      if (typeof mObj?.[cKey]?.endReading === 'number') {
        return true;
      }
    }
  }
  const curMonthKey = formatMonthKey(now);
  for (const cKey of ['1-15', '16-30'] as GeneratorCycleKey[]) {
    const inferred = inferEntryCycleMonth(gen.cycles[cKey], cKey, curMonthKey) || curMonthKey;
    if (inferred === excludeMonthKey && cKey === excludeCycleKey) continue;
    if (typeof gen.cycles[cKey]?.endReading === 'number') {
      return true;
    }
  }
  return false;
}

export function resolveGeneratorCycleStartInfo(
  gen: StationGenerator,
  cycleKey: GeneratorCycleKey,
  targetMonthKey: string,
  now = new Date(),
): GeneratorCycleStartResolution {
  const currentEntry = getGeneratorCycleEntryForMonth(gen, cycleKey, targetMonthKey, now);

  if (cycleKey === '16-30') {
    const midEntry = getGeneratorCycleEntryForMonth(gen, '1-15', targetMonthKey, now);
    if (typeof midEntry.endReading === 'number' && Number.isFinite(midEntry.endReading)) {
      return {
        startReading: midEntry.endReading,
        isFirstRunEditable: false,
        isReadOnly: true,
        carriedFromLabel: `منقولة تلقائياً من نهائية ${CYCLE_LABEL_MID}`,
        hasCarriedValue: true,
      };
    }
  } else {
    const prevMonthKey = getPreviousMonthKey(targetMonthKey);
    const prevEndEntry = getGeneratorCycleEntryForMonth(gen, '16-30', prevMonthKey, now);
    if (
      typeof prevEndEntry.endReading === 'number' &&
      Number.isFinite(prevEndEntry.endReading)
    ) {
      return {
        startReading: prevEndEntry.endReading,
        isFirstRunEditable: false,
        isReadOnly: true,
        carriedFromLabel: `منقولة تلقائياً من نهائية ${CYCLE_LABEL_END} (${formatBillingMonthLabelAr(prevMonthKey)})`,
        hasCarriedValue: true,
      };
    }
  }

  const otherRecorded = hasAnyOtherRecordedEndReading(gen, targetMonthKey, cycleKey, now);
  const canFirstRunEdit =
    !gen.initialStartLocked && !otherRecorded && currentEntry.closed !== true;

  if (canFirstRunEdit) {
    return {
      startReading: currentEntry.startReading,
      isFirstRunEditable: true,
      isReadOnly: false,
      carriedFromLabel: 'أول تشغيل للنظام — أدخل القراءة الابتدائية الأولى مرة واحدة فقط',
      hasCarriedValue: currentEntry.startReading !== null,
    };
  }

  return {
    startReading: currentEntry.startReading,
    isFirstRunEditable: false,
    isReadOnly: true,
    carriedFromLabel:
      cycleKey === '16-30'
        ? `بانتظار القراءة النهائية لـ ${CYCLE_LABEL_MID}`
        : `بانتظار القراءة النهائية لـ ${CYCLE_LABEL_END} للشهر السابق`,
    hasCarriedValue: false,
  };
}

export function setGeneratorCycleEntryForMonth(
  gen: StationGenerator,
  cycleKey: GeneratorCycleKey,
  targetMonthKey: string,
  entry: GeneratorCycleEntry,
  now = new Date(),
): StationGenerator {
  const currentMonthKey = formatMonthKey(now);
  const taggedEntry: GeneratorCycleEntry = {
    ...entry,
    cycleMonth: targetMonthKey,
  };
  const existingMonthHistory = gen.history?.[targetMonthKey] ?? {
    '1-15': getGeneratorCycleEntryForMonth(gen, '1-15', targetMonthKey, now),
    '16-30': getGeneratorCycleEntryForMonth(gen, '16-30', targetMonthKey, now),
  };

  const nextHistoryEntries = Object.entries({
    ...(gen.history ?? {}),
    [targetMonthKey]: {
      ...existingMonthHistory,
      [cycleKey]: taggedEntry,
    },
  })
    .sort(([a], [b]) => b.localeCompare(a))
    .slice(0, 12);
  const nextHistory = Object.fromEntries(nextHistoryEntries);

  // Keep top-level cycles synchronized with the latest/active month
  const existingTopMonth = inferEntryCycleMonth(gen.cycles[cycleKey], cycleKey, currentMonthKey);
  const shouldSyncTop =
    targetMonthKey >= currentMonthKey ||
    !existingTopMonth ||
    targetMonthKey >= existingTopMonth;

  return {
    ...gen,
    cycles: shouldSyncTop
      ? {
          ...gen.cycles,
          [cycleKey]: taggedEntry,
        }
      : gen.cycles,
    history: nextHistory,
    updatedAt: entry.updatedAt || new Date().toISOString(),
  };
}

/**
 * Propagates carried-over startReading from:
 * - previous month '16-30' endReading -> targetMonthKey '1-15' startReading
 * - targetMonthKey '1-15' endReading -> targetMonthKey '16-30' startReading
 * - targetMonthKey '16-30' endReading -> next month '1-15' startReading (if next month exists or is active)
 */
export function synchronizeGeneratorCarryover(
  gen: StationGenerator,
  targetMonthKey: string,
  now = new Date(),
): StationGenerator {
  let nextGen = { ...gen };

  const syncTargetCycle = (mKey: string, cKey: GeneratorCycleKey) => {
    const startInfo = resolveGeneratorCycleStartInfo(nextGen, cKey, mKey, now);
    if (!startInfo.hasCarriedValue || startInfo.startReading === null) return;
    const existing = getGeneratorCycleEntryForMonth(nextGen, cKey, mKey, now);
    const updatedGenKwh =
      existing.endReading !== null && existing.endReading >= startInfo.startReading
        ? roundKwh(existing.endReading - startInfo.startReading)
        : 0;
    if (
      existing.startReading !== startInfo.startReading ||
      existing.generationKwh !== updatedGenKwh
    ) {
      nextGen = setGeneratorCycleEntryForMonth(
        nextGen,
        cKey,
        mKey,
        {
          ...existing,
          startReading: startInfo.startReading,
          generationKwh: updatedGenKwh,
        },
        now,
      );
    }
  };

  syncTargetCycle(targetMonthKey, '1-15');
  syncTargetCycle(targetMonthKey, '16-30');

  const nextMonthKey = getNextMonthKey(targetMonthKey);
  if (nextGen.history?.[nextMonthKey] || formatMonthKey(now) >= nextMonthKey) {
    syncTargetCycle(nextMonthKey, '1-15');
  }

  return nextGen;
}

/**
 * Total monthly generation across all configured generators for a billing month.
 */
export function computeTotalMonthlyGenerationFromGenerators(
  generators?: StationGenerator[] | null,
  targetMonthKey?: string,
  now = new Date(),
): number {
  if (!generators || generators.length === 0) return 0;
  const monthKey = targetMonthKey || formatMonthKey(now);
  let total = 0;
  for (const gen of generators) {
    const c1 = computeCycleGeneration(
      getGeneratorCycleEntryForMonth(gen, '1-15', monthKey, now),
    );
    const c2 = computeCycleGeneration(
      getGeneratorCycleEntryForMonth(gen, '16-30', monthKey, now),
    );
    total += c1.generationKwh + c2.generationKwh;
  }
  return roundKwh(total);
}

/**
 * Classifies a meter reading into one of the 3 official cycles:
 * - Monthly subscriber ('monthly') -> '1-30' (single invoice at end of month)
 * - Semi-monthly subscriber (default for station subscribers):
 *   - Days 5..19 -> '1-15' (mid-month)
 *   - Days 20..31 and 1..4 -> '16-30' (end-of-month)
 */
export function resolveReadingBillingCycle(
  reading: Pick<MeterReading, 'recordedAt' | 'readingCycle'>,
  subscriber?: Pick<Subscriber, 'subscriberType' | 'billingCycle'> | null,
): OfficialBillingCycle {
  const subType = getEffectiveSubscriberType(subscriber);
  if (subscriber && subType === 'monthly') {
    return '1-30';
  }
  if (
    reading.readingCycle === '1-15' ||
    reading.readingCycle === '16-30' ||
    reading.readingCycle === '1-30'
  ) {
    return reading.readingCycle;
  }

  const dt = reading.recordedAt ? new Date(reading.recordedAt) : null;
  if (dt && !Number.isNaN(dt.getTime())) {
    const day = dt.getDate();
    if (day >= 5 && day <= 19) return '1-15';
    return '16-30';
  }

  if (
    subscriber?.billingCycle === '1-15' ||
    subscriber?.billingCycle === '16-30' ||
    subscriber?.billingCycle === '1-30'
  ) {
    return subscriber.billingCycle;
  }
  return '1-15';
}

export function getReadingBillingMonthKey(
  reading: Pick<MeterReading, 'recordedAt' | 'readingCycle'>,
  subscriber?: Pick<Subscriber, 'subscriberType' | 'billingCycle'> | null,
): string {
  const cycle = resolveReadingBillingCycle(reading, subscriber);
  if (!reading.recordedAt) return formatMonthKey(new Date());
  return getBillingMonthKeyForDate(reading.recordedAt, cycle);
}

export function getDefaultActiveBillingMonthKey(params: {
  readings: MeterReading[];
  subscribers: Subscriber[];
  generators?: StationGenerator[];
  now?: Date;
}): string {
  const now = params.now ?? new Date();
  const curKey = formatMonthKey(now);
  const day = now.getDate();
  if (day >= 1 && day <= 4) {
    const prevKey = getPreviousMonthKey(curKey);
    const subById = new Map(params.subscribers.map((s) => [s.id, s]));
    const hasCurReadings = params.readings.some(
      (r) =>
        r.approvalStatus !== 'rejected' &&
        !r.subscriberId.startsWith('test_') &&
        getReadingBillingMonthKey(r, subById.get(r.subscriberId)) === curKey,
    );
    if (!hasCurReadings) {
      const hasPrevReadings = params.readings.some(
        (r) =>
          r.approvalStatus !== 'rejected' &&
          !r.subscriberId.startsWith('test_') &&
          getReadingBillingMonthKey(r, subById.get(r.subscriberId)) === prevKey,
      );
      const hasPrevGen = (params.generators ?? []).some(
        (g) =>
          computeCycleGeneration(
            getGeneratorCycleEntryForMonth(g, '1-15', prevKey, now),
          ).recorded ||
          computeCycleGeneration(
            getGeneratorCycleEntryForMonth(g, '16-30', prevKey, now),
          ).recorded,
      );
      if (hasPrevReadings || hasPrevGen) {
        return prevKey;
      }
    }
  }
  return curKey;
}

export function collectAvailableBillingMonths(params: {
  readings: MeterReading[];
  subscribers: Subscriber[];
  generators?: StationGenerator[];
  now?: Date;
}): Array<{ key: string; label: string }> {
  const now = params.now ?? new Date();
  const curKey = formatMonthKey(now);
  const set = new Set<string>([curKey]);
  if (now.getDate() <= 6) {
    set.add(getPreviousMonthKey(curKey));
  }
  const subById = new Map(params.subscribers.map((s) => [s.id, s]));
  for (const r of params.readings) {
    if (r.approvalStatus === 'rejected' || r.subscriberId.startsWith('test_')) continue;
    set.add(getReadingBillingMonthKey(r, subById.get(r.subscriberId)));
  }
  for (const g of params.generators ?? []) {
    Object.keys(g.history ?? {}).forEach((k) => {
      if (/^\d{4}-\d{2}$/.test(k)) set.add(k);
    });
    const m1 = inferEntryCycleMonth(g.cycles['1-15'], '1-15', curKey);
    const m2 = inferEntryCycleMonth(g.cycles['16-30'], '16-30', curKey);
    if (m1) set.add(m1);
    if (m2) set.add(m2);
  }
  return Array.from(set)
    .sort((a, b) => b.localeCompare(a))
    .map((key) => ({ key, label: formatBillingMonthLabelAr(key) }));
}

export interface MonthSoldByCycleResult {
  totalSold1: number;
  totalSold2: number;
  totalMonthlySold: number;
  bySubscriber: Map<string, { c1: number; c2: number }>;
  byZone: Map<string, { c1: number; c2: number }>;
}

/**
 * Computes sold kWh for loss calculations ONLY:
 * - Sold = (currentReading - previousReading) for subscribers read in each cycle.
 * - If a subscriber has ONE reading in the month (monthly subscriber OR single end-of-month reading
 *   without a mid-month reading), their consumption is split 50% into mid-month and 50% into end-of-month.
 * - Subscriber invoices are NOT modified by this split.
 */
export function computeMonthSoldKwhByCycle(params: {
  subscribers: Subscriber[];
  readings: MeterReading[];
  targetMonthKey: string;
}): MonthSoldByCycleResult {
  const subById = new Map(params.subscribers.map((s) => [s.id, s]));
  const groupedBySub = new Map<
    string,
    Array<{ cycle: OfficialBillingCycle; kwh: number; zone: string }>
  >();

  for (const rd of params.readings) {
    if (rd.approvalStatus === 'rejected') continue;
    if (rd.subscriberId.startsWith('test_')) continue;
    const sub = subById.get(rd.subscriberId) ?? null;
    if (getReadingBillingMonthKey(rd, sub) !== params.targetMonthKey) continue;

    const cycle = resolveReadingBillingCycle(rd, sub);
    const diff = Number(rd.currentReading) - Number(rd.previousReading);
    const kwh =
      Number.isFinite(diff) && diff >= 0
        ? roundKwh(diff)
        : Math.max(0, roundKwh(Number(rd.consumptionKwh) || 0));
    const zone = (sub?.zoneStreet || 'عام').trim() || 'عام';

    const list = groupedBySub.get(rd.subscriberId) ?? [];
    list.push({ cycle, kwh, zone });
    groupedBySub.set(rd.subscriberId, list);
  }

  const bySubscriber = new Map<string, { c1: number; c2: number }>();
  const byZone = new Map<string, { c1: number; c2: number }>();
  let totalSold1 = 0;
  let totalSold2 = 0;

  for (const [subId, items] of groupedBySub.entries()) {
    const sub = subById.get(subId) ?? null;
    const isMonthlySub = sub ? getEffectiveSubscriberType(sub) === 'monthly' : false;
    let subC1 = 0;
    let subC2 = 0;

    if (items.length === 1) {
      const only = items[0];
      if (isMonthlySub || only.cycle === '1-30' || only.cycle === '16-30') {
        // Single reading in the month -> split 50% mid-month, 50% end-of-month
        const half1 = roundKwh(only.kwh / 2);
        const half2 = roundKwh(only.kwh - half1);
        subC1 += half1;
        subC2 += half2;
      } else {
        // Mid-month ('1-15') reading only (end-of-month hasn't happened yet)
        subC1 += only.kwh;
      }
    } else {
      for (const item of items) {
        if (item.cycle === '1-15') {
          subC1 += item.kwh;
        } else if (item.cycle === '16-30') {
          subC2 += item.kwh;
        } else {
          const half1 = roundKwh(item.kwh / 2);
          const half2 = roundKwh(item.kwh - half1);
          subC1 += half1;
          subC2 += half2;
        }
      }
    }

    subC1 = roundKwh(subC1);
    subC2 = roundKwh(subC2);
    bySubscriber.set(subId, { c1: subC1, c2: subC2 });

    const zoneName = items[0].zone;
    const zBucket = byZone.get(zoneName) ?? { c1: 0, c2: 0 };
    zBucket.c1 = roundKwh(zBucket.c1 + subC1);
    zBucket.c2 = roundKwh(zBucket.c2 + subC2);
    byZone.set(zoneName, zBucket);

    totalSold1 += subC1;
    totalSold2 += subC2;
  }

  return {
    totalSold1: roundKwh(totalSold1),
    totalSold2: roundKwh(totalSold2),
    totalMonthlySold: roundKwh(totalSold1 + totalSold2),
    bySubscriber,
    byZone,
  };
}

/**
 * Calculates initial zone quota percentages from sold consumption:
 * zonePercent = zoneSold / totalSold * 100, summing exactly to 100.
 */
export function computeAutoZoneQuotaPercents(params: {
  zones: string[];
  soldByZone: Map<string, number>;
}): Record<string, number> {
  const uniqueZones = Array.from(
    new Set(params.zones.map((z) => z.trim()).filter(Boolean)),
  );
  const result: Record<string, number> = {};
  if (uniqueZones.length === 0) return result;

  const totalSold = uniqueZones.reduce(
    (sum, z) => sum + Math.max(0, params.soldByZone.get(z) ?? 0),
    0,
  );

  if (totalSold <= 0) {
    const even = Math.round((100 / uniqueZones.length) * 100) / 100;
    let running = 0;
    uniqueZones.forEach((z, idx) => {
      if (idx === uniqueZones.length - 1) {
        result[z] = roundKwh(Math.max(0, 100 - running));
      } else {
        result[z] = even;
        running = roundKwh(running + even);
      }
    });
    return result;
  }

  let running = 0;
  let maxZone = uniqueZones[0];
  let maxSold = -1;
  uniqueZones.forEach((z) => {
    const s = Math.max(0, params.soldByZone.get(z) ?? 0);
    if (s > maxSold) {
      maxSold = s;
      maxZone = z;
    }
  });

  for (const z of uniqueZones) {
    if (z === maxZone) continue;
    const pct = roundKwh((Math.max(0, params.soldByZone.get(z) ?? 0) / totalSold) * 100);
    result[z] = pct;
    running = roundKwh(running + pct);
  }
  result[maxZone] = roundKwh(Math.max(0, 100 - running));
  return result;
}

export interface GeneratorCycleLossSummary {
  generatorId: string;
  generatorName: string;
  meterNumber: string;
  assignedZones: string[];
  subscribersCount: number;
  semiSubscribersCount: number;
  monthlySubscribersCount: number;
  hasMixedMonthlySubscribers: boolean;
  cycle1: {
    hasGeneration: boolean;
    generationKwh: number;
    soldKwh: number;
    lossKwh: number;
    lossPercent: number | null;
    isProvisional: boolean;
  };
  cycle2: {
    hasGeneration: boolean;
    generationKwh: number;
    soldKwh: number;
    lossKwh: number;
    lossPercent: number | null;
    isProvisional: boolean;
  };
  monthly: {
    hasGeneration: boolean;
    isComplete: boolean;
    generationKwh: number;
    soldKwh: number;
    lossKwh: number;
    lossPercent: number | null;
  };
}

export function resolveSubscriberGeneratorId(
  sub: Subscriber,
  generators: StationGenerator[],
): string | null {
  if (generators.length === 0) return null;
  const subZone = (sub.zoneStreet || 'عام').trim();
  for (const g of generators) {
    if (g.assignedSubscriberIds?.includes(sub.id)) {
      return g.id;
    }
  }
  for (const g of generators) {
    if (g.assignedZones.some((z) => z.trim() === subZone)) {
      return g.id;
    }
  }
  if (generators.length === 1 && generators[0].assignedZones.length === 0) {
    return generators[0].id;
  }
  return null;
}

export function computeGeneratorLossSummaries(params: {
  generators: StationGenerator[];
  subscribers: Subscriber[];
  readings: MeterReading[];
  targetMonthKey?: string;
  now?: Date;
}): GeneratorCycleLossSummary[] {
  const now = params.now ?? new Date();
  const { generators, subscribers, readings } = params;
  const targetMonthKey = params.targetMonthKey || formatMonthKey(now);
  const subGenMap = new Map<string, string>();
  const subCountByGen = new Map<string, number>();
  const semiCountByGen = new Map<string, number>();
  const monthlyCountByGen = new Map<string, number>();

  for (const sub of subscribers) {
    if (sub.id.startsWith('test_')) continue;
    const gId = resolveSubscriberGeneratorId(sub, generators);
    if (gId) {
      subGenMap.set(sub.id, gId);
      subCountByGen.set(gId, (subCountByGen.get(gId) ?? 0) + 1);
      if (getEffectiveSubscriberType(sub) === 'monthly') {
        monthlyCountByGen.set(gId, (monthlyCountByGen.get(gId) ?? 0) + 1);
      } else {
        semiCountByGen.set(gId, (semiCountByGen.get(gId) ?? 0) + 1);
      }
    }
  }

  const monthSold = computeMonthSoldKwhByCycle({
    subscribers,
    readings,
    targetMonthKey,
  });

  const soldMap = new Map<string, { c1: number; c2: number }>();
  for (const g of generators) {
    soldMap.set(g.id, { c1: 0, c2: 0 });
  }

  for (const [subId, vals] of monthSold.bySubscriber.entries()) {
    const gId = subGenMap.get(subId);
    if (!gId) continue;
    const bucket = soldMap.get(gId);
    if (!bucket) continue;
    bucket.c1 = roundKwh(bucket.c1 + vals.c1);
    bucket.c2 = roundKwh(bucket.c2 + vals.c2);
  }

  return generators.map((g) => {
    const sold = soldMap.get(g.id) ?? { c1: 0, c2: 0 };
    const c1Gen = computeCycleGeneration(
      getGeneratorCycleEntryForMonth(g, '1-15', targetMonthKey, now),
    );
    const c2Gen = computeCycleGeneration(
      getGeneratorCycleEntryForMonth(g, '16-30', targetMonthKey, now),
    );
    const semiCount = semiCountByGen.get(g.id) ?? 0;
    const monthlyCount = monthlyCountByGen.get(g.id) ?? 0;
    const hasMixedMonthly = monthlyCount > 0 && semiCount > 0;

    const sold1 = roundKwh(sold.c1);
    const sold2 = roundKwh(sold.c2);
    const soldMonthlyCombined = roundKwh(sold1 + sold2);

    // Cycle loss = Cycle generation - Cycle sold
    const loss1 = c1Gen.recorded ? roundKwh(c1Gen.generationKwh - sold1) : 0;
    const pct1 =
      c1Gen.recorded && c1Gen.generationKwh > 0
        ? Math.round((loss1 / c1Gen.generationKwh) * 1000) / 10
        : null;

    const loss2 = c2Gen.recorded ? roundKwh(c2Gen.generationKwh - sold2) : 0;
    const pct2 =
      c2Gen.recorded && c2Gen.generationKwh > 0
        ? Math.round((loss2 / c2Gen.generationKwh) * 1000) / 10
        : null;

    // Monthly loss ALWAYS equals mid-month loss + end-of-month loss
    const monthlyHasGen = c1Gen.recorded || c2Gen.recorded;
    const monthlyGen = roundKwh(c1Gen.generationKwh + c2Gen.generationKwh);
    const monthlySoldEffective =
      c1Gen.recorded && c2Gen.recorded
        ? soldMonthlyCombined
        : c1Gen.recorded
          ? sold1
          : c2Gen.recorded
            ? sold2
            : 0;
    const monthlyLoss = roundKwh(loss1 + loss2);
    const monthlyPct =
      monthlyHasGen && monthlyGen > 0
        ? Math.round((monthlyLoss / monthlyGen) * 1000) / 10
        : null;

    return {
      generatorId: g.id,
      generatorName: g.name,
      meterNumber: g.meterNumber,
      assignedZones: g.assignedZones,
      subscribersCount: subCountByGen.get(g.id) ?? 0,
      semiSubscribersCount: semiCount,
      monthlySubscribersCount: monthlyCount,
      hasMixedMonthlySubscribers: hasMixedMonthly,
      cycle1: {
        hasGeneration: c1Gen.recorded,
        generationKwh: c1Gen.generationKwh,
        soldKwh: sold1,
        lossKwh: loss1,
        lossPercent: pct1,
        isProvisional: hasMixedMonthly,
      },
      cycle2: {
        hasGeneration: c2Gen.recorded,
        generationKwh: c2Gen.generationKwh,
        soldKwh: sold2,
        lossKwh: loss2,
        lossPercent: pct2,
        isProvisional: hasMixedMonthly,
      },
      monthly: {
        hasGeneration: monthlyHasGen,
        isComplete: c1Gen.recorded && c2Gen.recorded,
        generationKwh: monthlyGen,
        soldKwh: monthlySoldEffective,
        lossKwh: monthlyLoss,
        lossPercent: monthlyPct,
      },
    };
  });
}

export interface ManagerGenerationNotification {
  id: string;
  cycle: GeneratorCycleKey;
  targetMonthKey: string;
  level: 'info' | 'warning' | 'critical';
  title: string;
  message: string;
  missingGenerators: string[];
}

export interface ManagerNotificationInput {
  generators: StationGenerator[];
  subscribers?: Subscriber[];
  readings?: MeterReading[];
  mainGeneratorKwh?: number;
  now?: Date;
}

/**
 * Single alert rule ONLY:
 * - Days 13..16: if mid-month endReading not entered ->
 *   "موعد قراءة المولد: دورة منتصف الشهر، يوم 15 الساعة 11:59 ليلاً، سجل العداد وهو شغال"
 * - Days 28..31: if end-of-month endReading not entered ->
 *   "موعد قراءة المولد: دورة نهاية الشهر، يوم 30 / 31 الساعة 11:59 ليلاً، سجل العداد وهو شغال"
 * - All other days of the month -> NO alert ([]).
 */
export function evaluateManagerGenerationNotifications(
  input: ManagerNotificationInput | StationGenerator[],
  nowArg?: Date,
): ManagerGenerationNotification[] {
  const opts: ManagerNotificationInput = Array.isArray(input)
    ? { generators: input, now: nowArg }
    : input;
  const now = opts.now ?? nowArg ?? new Date();
  const generators = opts.generators ?? [];
  const subscribers = (opts.subscribers ?? []).filter((s) => !s.id.startsWith('test_'));
  const readings = (opts.readings ?? []).filter(
    (r) => r.approvalStatus !== 'rejected' && !r.subscriberId.startsWith('test_'),
  );

  // Never show alerts on an empty/cleared station
  if (generators.length === 0 && subscribers.length === 0 && readings.length === 0) {
    return [];
  }

  const day = now.getDate();
  const currentMonthKey = formatMonthKey(now);

  if (day >= 13 && day <= 16) {
    const missingMid =
      generators.length > 0
        ? generators
            .filter((g) => {
              const entry = getGeneratorCycleEntryForMonth(g, '1-15', currentMonthKey, now);
              return entry.endReading === null;
            })
            .map((g) => g.name)
        : ['المولد الرئيسي'];

    if (missingMid.length > 0) {
      return [
        {
          id: `gen_alert_mid_${currentMonthKey}`,
          cycle: '1-15',
          targetMonthKey: currentMonthKey,
          level: 'warning',
          title: 'موعد قراءة المولد: دورة منتصف الشهر، يوم 15 الساعة 11:59 ليلاً، سجل العداد وهو شغال',
          message: 'لم يسجل توليد بعد',
          missingGenerators: missingMid,
        },
      ];
    }
    return [];
  }

  if (day >= 28 && day <= 31) {
    const missingEnd =
      generators.length > 0
        ? generators
            .filter((g) => {
              const entry = getGeneratorCycleEntryForMonth(g, '16-30', currentMonthKey, now);
              return entry.endReading === null;
            })
            .map((g) => g.name)
        : ['المولد الرئيسي'];

    if (missingEnd.length > 0) {
      return [
        {
          id: `gen_alert_end_${currentMonthKey}`,
          cycle: '16-30',
          targetMonthKey: currentMonthKey,
          level: 'warning',
          title: 'موعد قراءة المولد: دورة نهاية الشهر، يوم 30 / 31 الساعة 11:59 ليلاً، سجل العداد وهو شغال',
          message: 'لم يسجل توليد بعد',
          missingGenerators: missingEnd,
        },
      ];
    }
    return [];
  }

  return [];
}

export function getWindowStatusSummary(now = new Date()): {
  subscriberWindowLabel: string;
  managerWindowLabel: string;
  isSubWindowOpen: boolean;
  isMgrWindowOpen: boolean;
} {
  const day = now.getDate();
  const inMidAlert = day >= 13 && day <= 16;
  const inEndAlert = day >= 28 && day <= 31;

  return {
    subscriberWindowLabel: inMidAlert
      ? 'دورة منتصف الشهر (المشترك له حقل قراءة حالية واحد)'
      : inEndAlert
        ? 'دورة نهاية الشهر والدورة الشهرية (القراءة الحالية تصبح سابقة تلقائياً)'
        : 'القراءات والتحصيل مفتوحة بسلاسة لجميع الدورات',
    managerWindowLabel: inMidAlert
      ? 'موعد قراءة المولد: دورة منتصف الشهر، يوم 15 الساعة 11:59 ليلاً، سجل العداد وهو شغال'
      : inEndAlert
        ? 'موعد قراءة المولد: دورة نهاية الشهر، يوم 30 / 31 الساعة 11:59 ليلاً، سجل العداد وهو شغال'
        : 'توقيت قراءة المولد: دورة منتصف الشهر يوم 15، ودورة نهاية الشهر يوم 30 (و31 إذا الشهر 31، وفبراير يوم 28)، الساعة 11:59 ليلاً، سجل العداد وهو شغال',
    isSubWindowOpen: inMidAlert || inEndAlert,
    isMgrWindowOpen: inMidAlert || inEndAlert,
  };
}
