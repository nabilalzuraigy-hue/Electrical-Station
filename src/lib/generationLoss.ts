import type {
  GeneratorCycleEntry,
  GeneratorCycleKey,
  MeterReading,
  OfficialBillingCycle,
  StationGenerator,
  Subscriber,
} from '../types/station';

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
 *   around day 15 (1-15) and around day 30 (16-30).
 * - A subset of subscribers prefer once-a-month reading (`monthly` / 1-30).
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
    end >= start &&
    (end > 0 || start > 0)
  ) {
    return {
      recorded: true,
      generationKwh: roundKwh(end - start),
    };
  }
  if (
    typeof entry.generationKwh === 'number' &&
    Number.isFinite(entry.generationKwh) &&
    entry.generationKwh > 0
  ) {
    return {
      recorded: true,
      generationKwh: roundKwh(entry.generationKwh),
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
    start !== null && end !== null && end >= start
      ? roundKwh(end - start)
      : typeof cRaw.generationKwh === 'number' &&
          Number.isFinite(cRaw.generationKwh) &&
          cRaw.generationKwh >= 0
        ? roundKwh(cRaw.generationKwh)
        : 0;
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

    out.push({
      id,
      name: name.slice(0, 120),
      meterNumber: String(g.meterNumber ?? '').trim().slice(0, 40),
      assignedZones: assignedZones.slice(0, 100),
      ...(assignedSubscriberIds && assignedSubscriberIds.length > 0
        ? { assignedSubscriberIds: assignedSubscriberIds.slice(0, 5000) }
        : {}),
      cycles: {
        '1-15': sanitizeCycleEntryRaw(rawCycles['1-15']),
        '16-30': sanitizeCycleEntryRaw(rawCycles['16-30']),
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
 * Days 1..4 for Cycle 2 (16-30) or Monthly (1-30) belong to the previous calendar month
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
 * - Monthly subscriber ('monthly') -> '1-30' (even if read slightly before day 30 or on 1..4)
 * - Semi-monthly subscriber (default for station subscribers):
 *   - Days 5..19 -> '1-15' (covers early mid-month uploads before day 15, days 15-17, and late syncs 18-19)
 *   - Days 20..31 and 1..4 -> '16-30' (covers early end-of-month uploads before day 30, days 30-31, and days 1-4 closing)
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
  const subById = new Map(subscribers.map((s) => [s.id, s]));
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

  const soldMap = new Map<
    string,
    { c1: number; c2: number; monthlyOnly: number }
  >();
  for (const g of generators) {
    soldMap.set(g.id, { c1: 0, c2: 0, monthlyOnly: 0 });
  }

  for (const rd of readings) {
    if (rd.approvalStatus === 'rejected') continue;
    if (rd.subscriberId.startsWith('test_')) continue;
    const sub = subById.get(rd.subscriberId) ?? null;
    if (getReadingBillingMonthKey(rd, sub) !== targetMonthKey) continue;
    const gId = subGenMap.get(rd.subscriberId);
    if (!gId) continue;
    const bucket = soldMap.get(gId);
    if (!bucket) continue;
    const cycle = resolveReadingBillingCycle(rd, sub);
    const kwh = Number(rd.consumptionKwh) || 0;
    if (cycle === '1-15') bucket.c1 += kwh;
    else if (cycle === '16-30') bucket.c2 += kwh;
    else bucket.monthlyOnly += kwh;
  }

  return generators.map((g) => {
    const sold = soldMap.get(g.id) ?? { c1: 0, c2: 0, monthlyOnly: 0 };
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
    const soldMonthlyOnly = roundKwh(sold.monthlyOnly);
    const soldMonthlyCombined = roundKwh(sold1 + sold2 + soldMonthlyOnly);

    const loss1 = c1Gen.recorded
      ? Math.max(0, roundKwh(c1Gen.generationKwh - sold1))
      : 0;
    const pct1 =
      c1Gen.recorded && c1Gen.generationKwh > 0
        ? Math.round((loss1 / c1Gen.generationKwh) * 1000) / 10
        : null;

    const loss2 = c2Gen.recorded
      ? Math.max(0, roundKwh(c2Gen.generationKwh - sold2))
      : 0;
    const pct2 =
      c2Gen.recorded && c2Gen.generationKwh > 0
        ? Math.round((loss2 / c2Gen.generationKwh) * 1000) / 10
        : null;

    const monthlyHasGen = c1Gen.recorded || c2Gen.recorded;
    const monthlyGen = roundKwh(c1Gen.generationKwh + c2Gen.generationKwh);
    const bothRecorded = c1Gen.recorded && c2Gen.recorded;
    const singleEndOfMonthFullMode =
      !c1Gen.recorded && c2Gen.recorded && sold1 === 0;
    const isMonthlyComplete = bothRecorded || singleEndOfMonthFullMode;

    // Never subtract Cycle 2 / Monthly sold kWh when only Cycle 1 generation is entered,
    // and never subtract Cycle 1 sold kWh when only Cycle 2 generation is entered.
    const effectiveMonthlySoldForLoss = isMonthlyComplete
      ? soldMonthlyCombined
      : c1Gen.recorded
        ? sold1
        : sold2;

    const monthlyLoss = monthlyHasGen
      ? Math.max(0, roundKwh(monthlyGen - effectiveMonthlySoldForLoss))
      : 0;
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
        isComplete: isMonthlyComplete,
        generationKwh: monthlyGen,
        soldKwh: isMonthlyComplete ? soldMonthlyCombined : effectiveMonthlySoldForLoss,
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
 * Evaluates date + reading-aware Manager-only generation entry reminders:
 * - Non-blocking: collectors & accountants always work smoothly without waiting for generator entry.
 * - Mid-month (1-15): reminds once early readings arrive (days 12-14) or on days 15-17, warns on 18-19, marks overdue from 20+.
 * - End-of-month (16-30 & Monthly 1-30): reminds once early readings arrive (25+) or on month closing days (29-31 / Feb 28 / 1-2),
 *   warns on days 3-4 of next month, marks overdue on days 5-14 if readings exist.
 * - Also evaluates even when no generator entity was created yet (uses "المولد الرئيسي"), unless station has no subscribers & no readings.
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

  // Never show generation alerts on an empty/cleared station
  if (generators.length === 0 && subscribers.length === 0 && readings.length === 0) {
    return [];
  }

  const day = now.getDate();
  const lastDayOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const currentMonthKey = formatMonthKey(now);
  const previousMonthKey = getPreviousMonthKey(currentMonthKey);
  const subById = new Map(subscribers.map((s) => [s.id, s]));
  const alerts: ManagerGenerationNotification[] = [];

  const countReadingsFor = (monthKey: string, cycles: OfficialBillingCycle[]) =>
    readings.filter((r) => {
      const sub = subById.get(r.subscriberId) ?? null;
      const mKey = getReadingBillingMonthKey(r, sub);
      const cyc = resolveReadingBillingCycle(r, sub);
      return mKey === monthKey && cycles.includes(cyc);
    }).length;

  const hasSemiSubscribers =
    subscribers.length === 0 ||
    subscribers.some((s) => getEffectiveSubscriberType(s) === 'semi_monthly');

  const curC1ReadingsCount = countReadingsFor(currentMonthKey, ['1-15']);
  const curC2OrMonthlyReadingsCount = countReadingsFor(currentMonthKey, ['16-30', '1-30']);
  const prevC2OrMonthlyReadingsCount = countReadingsFor(previousMonthKey, ['16-30', '1-30']);

  const manualMainFallback = (opts.mainGeneratorKwh ?? 0) > 0;

  const missingC1Current =
    generators.length > 0
      ? generators
          .filter(
            (g) =>
              !computeCycleGeneration(
                getGeneratorCycleEntryForMonth(g, '1-15', currentMonthKey, now),
              ).recorded,
          )
          .map((g) => g.name)
      : manualMainFallback
        ? []
        : ['المولد الرئيسي'];

  // 1. Mid-month (1-15) Generator Reading Notification (for stations with semi-monthly readings)
  if (missingC1Current.length > 0 && (hasSemiSubscribers || curC1ReadingsCount > 0)) {
    if (day >= 11 && day <= 14 && curC1ReadingsCount > 0) {
      alerts.push({
        id: `gen_c1_early_${currentMonthKey}`,
        cycle: '1-15',
        targetMonthKey: currentMonthKey,
        level: 'info',
        title: 'بدأت قراءات منتصف الشهر (1-15) بالوصول',
        message: `تم رفع ${curC1ReadingsCount} قراءة قبل يوم 15. يمكنك تسجيل قراءة عداد المولد الرئيسي لاحتساب الفاقد فور الانتهاء (القراءات والتحصيل مستمرة بشكل طبيعي).`,
        missingGenerators: missingC1Current,
      });
    } else if (day >= 15 && day <= 17) {
      alerts.push({
        id: `gen_c1_window_${currentMonthKey}`,
        cycle: '1-15',
        targetMonthKey: currentMonthKey,
        level: 'info',
        title: 'موعد إدخال قراءة عداد المولد (منتصف الشهر 1-15)',
        message: `يرجى تسجيل القراءة الابتدائية والنهائية لعداد المولد لدورة (1-15) لحساب الفاقد: ${missingC1Current.join('، ')}`,
        missingGenerators: missingC1Current,
      });
    } else if (day === 18 || day === 19) {
      alerts.push({
        id: `gen_c1_warn_${currentMonthKey}`,
        cycle: '1-15',
        targetMonthKey: currentMonthKey,
        level: 'warning',
        title: 'تذكير: لم تُسجل قراءة عداد المولد لدورة (1-15) بعد',
        message: `الدورة الأولى (1-15) بانتظار إدخال قراءة عداد المولد خلال يومي 18–19 للمولدات: ${missingC1Current.join('، ')}`,
        missingGenerators: missingC1Current,
      });
    } else if (day >= 20 && (curC1ReadingsCount > 0 || generators.length > 0)) {
      alerts.push({
        id: `gen_c1_overdue_${currentMonthKey}`,
        cycle: '1-15',
        targetMonthKey: currentMonthKey,
        level: 'critical',
        title: 'قراءة عداد المولد لدورة (1-15) متأخرة',
        message: `انقضت فترة منتصف الشهر ولم تُسجل قراءة المولد لاحتساب الفاقد (القراءات والسداد تعمل بسلاسة دون توقف): ${missingC1Current.join('، ')}`,
        missingGenerators: missingC1Current,
      });
    }
  }

  // 2. End-of-Month (16-30 & Monthly 1-30) Generator Reading Notification
  // Check current month on closing days (>= 25), OR previous month on days 1..14
  const checkingPrevMonth = day <= 14;
  const c2TargetMonth = checkingPrevMonth ? previousMonthKey : currentMonthKey;
  const c2ReadingsCount = checkingPrevMonth
    ? prevC2OrMonthlyReadingsCount
    : curC2OrMonthlyReadingsCount;

  const missingC2Target =
    generators.length > 0
      ? generators
          .filter(
            (g) =>
              !computeCycleGeneration(
                getGeneratorCycleEntryForMonth(g, '16-30', c2TargetMonth, now),
              ).recorded,
          )
          .map((g) => g.name)
      : manualMainFallback
        ? []
        : ['المولد الرئيسي'];

  if (missingC2Target.length > 0) {
    const endWindowStart = Math.min(29, lastDayOfMonth);
    if (!checkingPrevMonth) {
      if (day >= 25 && day < endWindowStart && c2ReadingsCount > 0) {
        alerts.push({
          id: `gen_c2_early_${c2TargetMonth}`,
          cycle: '16-30',
          targetMonthKey: c2TargetMonth,
          level: 'info',
          title: 'بدأت قراءات نهاية الشهر (16-30 والشهري) بالوصول مبكراً',
          message: `تم رفع ${c2ReadingsCount} قراءة قبل يوم 30. يمكنك تسجيل قراءة عداد المولد لنهاية الشهر عند اكتمال القراءات.`,
          missingGenerators: missingC2Target,
        });
      } else if (day >= endWindowStart) {
        alerts.push({
          id: `gen_c2_window_${c2TargetMonth}`,
          cycle: '16-30',
          targetMonthKey: c2TargetMonth,
          level: 'info',
          title: 'موعد إدخال قراءة عداد المولد لنهاية الشهر (16-30 و 1-30)',
          message: `سجّل قراءة عداد المولد لنهاية الشهر لاحتساب الفاقد الشهري الشامل (لا يعيق عمل المحصلين): ${missingC2Target.join('، ')}`,
          missingGenerators: missingC2Target,
        });
      }
    } else {
      if ((day === 1 || day === 2) && (c2ReadingsCount > 0 || generators.length > 0)) {
        alerts.push({
          id: `gen_c2_close_${c2TargetMonth}`,
          cycle: '16-30',
          targetMonthKey: c2TargetMonth,
          level: 'info',
          title: 'إغلاق الشهر: أدخل قراءة عداد المولد لنهاية الشهر الماضي',
          message: `سجّل قراءة عداد المولد لنهاية الشهر (${formatBillingMonthLabelAr(c2TargetMonth)}) لحساب فاقد (16-30) والشهرية (1-30): ${missingC2Target.join('، ')}`,
          missingGenerators: missingC2Target,
        });
      } else if ((day === 3 || day === 4) && (c2ReadingsCount > 0 || generators.length > 0)) {
        alerts.push({
          id: `gen_c2_warn_${c2TargetMonth}`,
          cycle: '16-30',
          targetMonthKey: c2TargetMonth,
          level: 'warning',
          title: 'تذكير: أدخل قراءة عداد المولد لنهاية الشهر الماضي',
          message: `يُفضّل تسجيل قراءة المولد لشهر ${formatBillingMonthLabelAr(c2TargetMonth)} قبل انتهاء يوم 4 لحساب الفاقد الشهري: ${missingC2Target.join('، ')}`,
          missingGenerators: missingC2Target,
        });
      } else if (day >= 5 && day <= 14 && c2ReadingsCount > 0) {
        alerts.push({
          id: `gen_c2_overdue_${c2TargetMonth}`,
          cycle: '16-30',
          targetMonthKey: c2TargetMonth,
          level: 'critical',
          title: 'توليد متأخر: قراءة عداد المولد لنهاية الشهر الماضي غير مسجلة',
          message: `توجد ${c2ReadingsCount} قراءة مشتركين لشهر ${formatBillingMonthLabelAr(c2TargetMonth)} بانتظار تسجيل قراءة عداد المولد لحساب الفاقد بأثر رجعي.`,
          missingGenerators: missingC2Target,
        });
      }
    }
  }

  return alerts;
}

export function getWindowStatusSummary(now = new Date()): {
  subscriberWindowLabel: string;
  managerWindowLabel: string;
  isSubWindowOpen: boolean;
  isMgrWindowOpen: boolean;
} {
  const day = now.getDate();
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const inSubC1 = day >= 12 && day <= 17;
  const inSubC2 = day >= Math.min(26, lastDay) || day <= 2;
  const inMgrC1 = day >= 15 && day <= 19;
  const inMgrC2 = day >= Math.min(29, lastDay) || (day >= 1 && day <= 4);

  return {
    subscriberWindowLabel: inSubC1
      ? 'فترة قراءة منتصف الشهر (1-15 — يُسمح بالرفع قبلها وأثناءها بسلاسة)'
      : inSubC2
        ? 'فترة قراءة نهاية الشهر والشهري (16-30 و 1-30 — يُسمح بالرفع قبلها بسلاسة)'
        : 'مرتين شهرياً (~15 و ~30) + قسم شهري (1-30) — الرفع مفتوح بسلاسة في أي وقت',
    managerWindowLabel: inMgrC1
      ? 'مفتوحة الآن: إدخال قراءة عداد المولد لمنتصف الشهر (15 – 19)'
      : inMgrC2
        ? 'مفتوحة الآن: إدخال قراءة عداد المولد لنهاية الشهر (29 – 4)'
        : 'إدخال قراءة المولد متاح في أي وقت (التنبيه منتصف الشهر 15–19 ونهاية الشهر 29–4)',
    isSubWindowOpen: inSubC1 || inSubC2,
    isMgrWindowOpen: inMgrC1 || inMgrC2,
  };
}
