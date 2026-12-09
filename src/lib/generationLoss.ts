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

export function createEmptyCycleEntry(nowIso = new Date().toISOString()): GeneratorCycleEntry {
  return {
    startReading: null,
    endReading: null,
    generationKwh: 0,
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
    name: params.name.trim() || 'مولد رئيسي',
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
    const parseCycle = (cKey: GeneratorCycleKey): GeneratorCycleEntry => {
      const cRaw =
        rawCycles[cKey] && typeof rawCycles[cKey] === 'object'
          ? (rawCycles[cKey] as Record<string, unknown>)
          : {};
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
      return {
        startReading: start,
        endReading: end,
        generationKwh: computed,
        updatedAt: typeof cRaw.updatedAt === 'string' ? cRaw.updatedAt : '',
        ...(typeof cRaw.updatedBy === 'string' && cRaw.updatedBy
          ? { updatedBy: cRaw.updatedBy }
          : {}),
      };
    };

    const assignedZones = Array.isArray(g.assignedZones)
      ? g.assignedZones.map((z) => String(z).trim()).filter(Boolean)
      : [];
    const assignedSubscriberIds = Array.isArray(g.assignedSubscriberIds)
      ? g.assignedSubscriberIds.map((s) => String(s).trim()).filter(Boolean)
      : undefined;

    out.push({
      id,
      name: name.slice(0, 120),
      meterNumber: String(g.meterNumber ?? '').trim().slice(0, 40),
      assignedZones: assignedZones.slice(0, 100),
      ...(assignedSubscriberIds && assignedSubscriberIds.length > 0
        ? { assignedSubscriberIds: assignedSubscriberIds.slice(0, 5000) }
        : {}),
      cycles: {
        '1-15': parseCycle('1-15'),
        '16-30': parseCycle('16-30'),
      },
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
 * Total monthly generation across all configured generators.
 * Monthly generation of each generator is strictly Cycle 1 (1-15) + Cycle 2 (16-30).
 */
export function computeTotalMonthlyGenerationFromGenerators(
  generators?: StationGenerator[] | null,
): number {
  if (!generators || generators.length === 0) return 0;
  let total = 0;
  for (const gen of generators) {
    const c1 = computeCycleGeneration(gen.cycles['1-15']);
    const c2 = computeCycleGeneration(gen.cycles['16-30']);
    total += c1.generationKwh + c2.generationKwh;
  }
  return roundKwh(total);
}

/**
 * Classifies a meter reading into one of the 3 official cycles:
 * - Monthly subscriber -> '1-30' (closing days 30..2 belong to prior month's 1-30)
 * - Semi-monthly subscriber:
 *   - Reading taken on days 15, 16, 17 (full 3-day Cycle 1 reading window) -> '1-15'
 *   - Reading taken on days 28..31 or 1..2 (full 3-day Cycle 2 reading window) -> '16-30'
 *   - Explicit readingCycle on reading takes precedence if provided.
 */
export function resolveReadingBillingCycle(
  reading: Pick<MeterReading, 'recordedAt' | 'readingCycle'>,
  subscriber?: Pick<Subscriber, 'subscriberType' | 'billingCycle'> | null,
): OfficialBillingCycle {
  if (
    reading.readingCycle === '1-15' ||
    reading.readingCycle === '16-30' ||
    reading.readingCycle === '1-30'
  ) {
    return reading.readingCycle;
  }
  const subType = subscriber?.subscriberType;
  if (subType === 'monthly') {
    return '1-30';
  }
  const dt = reading.recordedAt ? new Date(reading.recordedAt) : null;
  if (dt && !Number.isNaN(dt.getTime())) {
    const day = dt.getDate();
    if (subType === 'semi_monthly') {
      // Days 15, 16, 17 belong strictly to Cycle 1 (1-15)
      if (day >= 15 && day <= 17) return '1-15';
      // Days 28..31 and 1..2 belong strictly to Cycle 2 (16-30)
      if (day >= 28 || day <= 2) return '16-30';
      if (subscriber?.billingCycle === '16-30') return '16-30';
      if (subscriber?.billingCycle === '1-15') return '1-15';
      return day >= 18 ? '16-30' : '1-15';
    }
    // Legacy/unspecified subscriberType: honor explicit billingCycle if set
    if (
      subscriber?.billingCycle === '1-15' ||
      subscriber?.billingCycle === '16-30' ||
      subscriber?.billingCycle === '1-30'
    ) {
      return subscriber.billingCycle;
    }
    return '1-30';
  }
  if (
    subscriber?.billingCycle === '1-15' ||
    subscriber?.billingCycle === '16-30' ||
    subscriber?.billingCycle === '1-30'
  ) {
    return subscriber.billingCycle;
  }
  return subType === 'semi_monthly' ? '1-15' : '1-30';
}

export interface GeneratorCycleLossSummary {
  generatorId: string;
  generatorName: string;
  meterNumber: string;
  assignedZones: string[];
  subscribersCount: number;
  cycle1: {
    hasGeneration: boolean;
    generationKwh: number;
    soldKwh: number;
    lossKwh: number;
    lossPercent: number | null;
  };
  cycle2: {
    hasGeneration: boolean;
    generationKwh: number;
    soldKwh: number;
    lossKwh: number;
    lossPercent: number | null;
  };
  monthly: {
    hasGeneration: boolean;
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
  // If single generator covers all unassigned zones when assignedZones is empty
  if (generators.length === 1 && generators[0].assignedZones.length === 0) {
    return generators[0].id;
  }
  return null;
}

export function computeGeneratorLossSummaries(params: {
  generators: StationGenerator[];
  subscribers: Subscriber[];
  readings: MeterReading[];
}): GeneratorCycleLossSummary[] {
  const { generators, subscribers, readings } = params;
  const subById = new Map(subscribers.map((s) => [s.id, s]));
  const subGenMap = new Map<string, string>();
  const subCountByGen = new Map<string, number>();

  for (const sub of subscribers) {
    if (sub.id.startsWith('test_')) continue;
    const gId = resolveSubscriberGeneratorId(sub, generators);
    if (gId) {
      subGenMap.set(sub.id, gId);
      subCountByGen.set(gId, (subCountByGen.get(gId) ?? 0) + 1);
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
    const gId = subGenMap.get(rd.subscriberId);
    if (!gId) continue;
    const bucket = soldMap.get(gId);
    if (!bucket) continue;
    const sub = subById.get(rd.subscriberId) ?? null;
    const cycle = resolveReadingBillingCycle(rd, sub);
    const kwh = Number(rd.consumptionKwh) || 0;
    if (cycle === '1-15') bucket.c1 += kwh;
    else if (cycle === '16-30') bucket.c2 += kwh;
    else bucket.monthlyOnly += kwh;
  }

  return generators.map((g) => {
    const sold = soldMap.get(g.id) ?? { c1: 0, c2: 0, monthlyOnly: 0 };
    const c1Gen = computeCycleGeneration(g.cycles['1-15']);
    const c2Gen = computeCycleGeneration(g.cycles['16-30']);

    const sold1 = roundKwh(sold.c1);
    const sold2 = roundKwh(sold.c2);
    const soldMonthlyCombined = roundKwh(sold.c1 + sold.c2 + sold.monthlyOnly);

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
    // Monthly loss strictly sums Cycle 1 loss + Cycle 2 loss when both/either are computed
    // (or reflects remaining against monthly-only sold if monthly-only exists alongside).
    const monthlyLoss = monthlyHasGen
      ? Math.max(
          0,
          roundKwh(
            sold.monthlyOnly > 0
              ? monthlyGen - soldMonthlyCombined
              : loss1 + loss2,
          ),
        )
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
      cycle1: {
        hasGeneration: c1Gen.recorded,
        generationKwh: c1Gen.generationKwh,
        soldKwh: sold1,
        lossKwh: loss1,
        lossPercent: pct1,
      },
      cycle2: {
        hasGeneration: c2Gen.recorded,
        generationKwh: c2Gen.generationKwh,
        soldKwh: sold2,
        lossKwh: loss2,
        lossPercent: pct2,
      },
      monthly: {
        hasGeneration: monthlyHasGen,
        generationKwh: monthlyGen,
        soldKwh: soldMonthlyCombined,
        lossKwh: monthlyLoss,
        lossPercent: monthlyPct,
      },
    };
  });
}

export interface ManagerGenerationNotification {
  id: string;
  cycle: GeneratorCycleKey;
  level: 'info' | 'warning' | 'critical';
  title: string;
  message: string;
  missingGenerators: string[];
}

/**
 * Evaluates date-based flexible Manager-only generation entry windows:
 * - Cycle 1 (1-15): Manager entry days 18 & 19 (closes end of day 19)
 * - Cycle 2 (16-30) & Monthly (1-30): Manager entry days 3 & 4 of next month (closes end of day 4)
 */
export function evaluateManagerGenerationNotifications(
  generators: StationGenerator[],
  now = new Date(),
): ManagerGenerationNotification[] {
  if (generators.length === 0) return [];
  const day = now.getDate();
  const alerts: ManagerGenerationNotification[] = [];

  const missingC1 = generators
    .filter((g) => !computeCycleGeneration(g.cycles['1-15']).recorded)
    .map((g) => g.name);
  const missingC2 = generators
    .filter((g) => !computeCycleGeneration(g.cycles['16-30']).recorded)
    .map((g) => g.name);

  if (missingC1.length > 0) {
    if (day === 18) {
      alerts.push({
        id: 'gen_c1_start',
        cycle: '1-15',
        level: 'info',
        title: 'بدأت فترة إدخال توليد الدورة الأولى، لديك يومين',
        message: `فترة إدخال توليد الدورة الأولى (1-15) متاحة يومي 18 و19 للمولدات: ${missingC1.join('، ')}`,
        missingGenerators: missingC1,
      });
    } else if (day === 19) {
      alerts.push({
        id: 'gen_c1_last',
        cycle: '1-15',
        level: 'warning',
        title: 'اليوم آخر يوم لإدخال التوليد',
        message: `الدورة الأولى (1-15) تنتهي بنهاية اليوم 19 — بانتظار: ${missingC1.join('، ')}`,
        missingGenerators: missingC1,
      });
    } else if (day >= 20) {
      alerts.push({
        id: 'gen_c1_overdue',
        cycle: '1-15',
        level: 'critical',
        title: 'توليد متأخر',
        message: `انقضت فترة إدخال توليد الدورة الأولى (18–19) ولم يُسجل توليد: ${missingC1.join('، ')}`,
        missingGenerators: missingC1,
      });
    }
  }

  if (missingC2.length > 0) {
    if (day === 3) {
      alerts.push({
        id: 'gen_c2_start',
        cycle: '16-30',
        level: 'info',
        title: 'بدأت فترة إدخال توليد الدورة الثانية، لديك يومين',
        message: `فترة إدخال توليد الدورة الثانية (16-30) والشهرية (1-30) متاحة يومي 3 و4 للمولدات: ${missingC2.join('، ')}`,
        missingGenerators: missingC2,
      });
    } else if (day === 4) {
      alerts.push({
        id: 'gen_c2_last',
        cycle: '16-30',
        level: 'warning',
        title: 'اليوم آخر يوم لإدخال التوليد',
        message: `الدورة الثانية (16-30) والشهرية تنتهي بنهاية اليوم 4 — بانتظار: ${missingC2.join('، ')}`,
        missingGenerators: missingC2,
      });
    } else if (day >= 5 && day <= 14) {
      alerts.push({
        id: 'gen_c2_overdue',
        cycle: '16-30',
        level: 'critical',
        title: 'توليد متأخر',
        message: `انقضت فترة إدخال توليد الدورة الثانية (3–4) ولم يُسجل توليد: ${missingC2.join('، ')}`,
        missingGenerators: missingC2,
      });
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
  const inSubC1 = day >= 15 && day <= 17;
  const inSubC2 = day >= 28 || day <= 2;
  const inMgrC1 = day === 18 || day === 19;
  const inMgrC2 = day === 3 || day === 4;

  return {
    subscriberWindowLabel: inSubC1
      ? 'مفتوحة الآن: قراءة الدورة الأولى (15 – 17)'
      : inSubC2
        ? 'مفتوحة الآن: قراءة الدورة الثانية والشهرية (30 – 2)'
        : 'الدورة الأولى: أيام 15–17 · الثانية والشهرية: أيام 30–2',
    managerWindowLabel: inMgrC1
      ? 'مفتوحة الآن: إدخال توليد الدورة الأولى (18 – 19)'
      : inMgrC2
        ? 'مفتوحة الآن: إدخال توليد الدورة الثانية (3 – 4)'
        : 'الدورة الأولى: أيام 18–19 · الثانية والشهرية: أيام 3–4',
    isSubWindowOpen: inSubC1 || inSubC2,
    isMgrWindowOpen: inMgrC1 || inMgrC2,
  };
}
