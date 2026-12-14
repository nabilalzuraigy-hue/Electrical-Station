import {
  collection,
  doc,
  onSnapshot,
  setDoc,
  type Unsubscribe,
} from 'firebase/firestore';
import { db } from './firebase';
import { idbGet, idbSet } from './indexedDbCache';
import { isRealSubscriberNumber, isTestSubscriberNumber } from './testMode';
import type { MeterMatchRecord, PendingMatchQueueItem } from '../types/station';

const PENDING_MATCH_KEY_PREFIX = 'elec_pending_match_v1_';
const QUOTA_EXHAUSTED_DATE_PREFIX = 'elec_gemini_429_date_v1_';
const METER_MATCHES_CACHE_PREFIX = 'elec_meter_matches_cache_v1_';

const activeProcessors = new Map<string, Promise<void>>();

function safeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120) || 'station';
}

export function getLocalDateKey(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getTomorrowDateKey(): string {
  const dt = new Date();
  dt.setDate(dt.getDate() + 1);
  return getLocalDateKey(dt);
}

export function isOfficialSubscriberForMatch(
  subscriberNumber?: string,
  subscriberId?: string,
): boolean {
  if (subscriberId && subscriberId.startsWith('test_')) return false;
  if (subscriberNumber && isTestSubscriberNumber(subscriberNumber)) return false;
  if (subscriberNumber && subscriberNumber.trim()) {
    const digits = subscriberNumber.replace(/\D/g, '');
    if (digits) return isRealSubscriberNumber(digits);
  }
  return Boolean(subscriberId && !subscriberId.startsWith('test_'));
}

export async function loadPendingMatchQueue(
  stationId: string,
): Promise<PendingMatchQueueItem[]> {
  const sid = safeId(stationId);
  const items = await idbGet<PendingMatchQueueItem[]>(
    `${PENDING_MATCH_KEY_PREFIX}${sid}`,
  );
  return Array.isArray(items) ? items : [];
}

async function savePendingMatchQueue(
  stationId: string,
  items: PendingMatchQueueItem[],
): Promise<void> {
  const sid = safeId(stationId);
  await idbSet(`${PENDING_MATCH_KEY_PREFIX}${sid}`, items);
}

export async function getQuotaExhaustedDate(
  stationId: string,
): Promise<string | null> {
  const sid = safeId(stationId);
  return idbGet<string>(`${QUOTA_EXHAUSTED_DATE_PREFIX}${sid}`);
}

async function setQuotaExhaustedDate(
  stationId: string,
  dateKey: string,
): Promise<void> {
  const sid = safeId(stationId);
  await idbSet(`${QUOTA_EXHAUSTED_DATE_PREFIX}${sid}`, dateKey);
}

export async function enqueueSilentMeterMatch(params: {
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
  capturedAt?: string;
}): Promise<boolean> {
  if (!params.photoDataUrl || !params.photoDataUrl.startsWith('data:image/')) {
    return false;
  }
  if (
    !isOfficialSubscriberForMatch(params.subscriberNumber, params.subscriberId)
  ) {
    return false;
  }

  const sid = safeId(params.stationId);
  const nowIso = params.capturedAt || new Date().toISOString();
  const capturedDate = nowIso.slice(0, 10) || getLocalDateKey();
  const itemId = `match_${safeId(params.readingId)}`;

  const existing = await loadPendingMatchQueue(sid);
  const deduped = existing.filter(
    (entry) => entry.id !== itemId && entry.readingId !== params.readingId,
  );

  const nextItem: PendingMatchQueueItem = {
    id: itemId,
    stationId: sid,
    readingId: safeId(params.readingId),
    subscriberId: safeId(params.subscriberId),
    subscriberNumber: String(
      params.subscriberNumber || params.subscriberId.replace(/^sub_/, ''),
    ).slice(0, 40),
    meterNumber: String(params.meterNumber || '').slice(0, 40),
    subscriberName: String(params.subscriberName || 'مشترك').slice(0, 120),
    collectorCode: String(params.collectorCode || 'COLLECTOR').slice(0, 60),
    collectorName: String(params.collectorName || 'محصل').slice(0, 120),
    claimedReading: Number(params.claimedReading) || 0,
    photoDataUrl: params.photoDataUrl,
    capturedAt: nowIso,
    capturedDate,
    attempts: 0,
    createdAt: nowIso,
  };

  deduped.push(nextItem);
  await savePendingMatchQueue(sid, deduped);
  return true;
}

async function persistMeterMatchSilently(
  match: MeterMatchRecord,
): Promise<void> {
  const sid = safeId(match.stationId);
  try {
    const cached =
      (await idbGet<MeterMatchRecord[]>(`${METER_MATCHES_CACHE_PREFIX}${sid}`)) ||
      [];
    const merged = [
      match,
      ...cached.filter((m) => m.id !== match.id),
    ].slice(0, 500);
    await idbSet(`${METER_MATCHES_CACHE_PREFIX}${sid}`, merged);
  } catch {
    // Silent local cache update
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return;
  }

  try {
    const fsDoc: Record<string, unknown> = {
      id: match.id,
      stationId: sid,
      readingId: match.readingId,
      subscriberId: match.subscriberId,
      subscriberNumber: match.subscriberNumber,
      meterNumber: match.meterNumber,
      subscriberName: match.subscriberName,
      collectorCode: match.collectorCode,
      collectorName: match.collectorName,
      claimedReading: match.claimedReading,
      detectedReading: match.detectedReading,
      matched: match.matched,
      unreadable: Boolean(match.unreadable),
      confidence: match.confidence,
      reason: String(match.reason || '').slice(0, 300),
      delayedFromQueue: Boolean(match.delayedFromQueue),
      capturedAt: match.capturedAt,
      matchedAt: match.matchedAt,
      reviewed: Boolean(match.reviewed),
    };
    await setDoc(doc(db, 'stations', sid, 'meterMatches', match.id), fsDoc, {
      merge: true,
    });
  } catch {
    // Keep strictly silent on collector/background execution
  }
}

export async function processPendingMatchQueue(params: {
  stationId: string;
  staffToken?: string;
}): Promise<void> {
  const sid = safeId(params.stationId);
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return;
  }

  const running = activeProcessors.get(sid);
  if (running) {
    return running;
  }

  const task = (async () => {
    try {
      const todayKey = getLocalDateKey();
      const quotaDate = await getQuotaExhaustedDate(sid);
      if (quotaDate === todayKey) {
        return;
      }

      let queue = await loadPendingMatchQueue(sid);
      if (queue.length === 0) {
        return;
      }

      const ordered = [...queue].sort((a, b) =>
        (a.capturedAt || a.createdAt).localeCompare(b.capturedAt || b.createdAt),
      );

      for (const item of ordered) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          break;
        }
        if (item.retryAfterDate && item.retryAfterDate > todayKey) {
          continue;
        }
        if (
          !isOfficialSubscriberForMatch(item.subscriberNumber, item.subscriberId)
        ) {
          queue = queue.filter((q) => q.id !== item.id);
          await savePendingMatchQueue(sid, queue);
          continue;
        }

        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        };
        if (params.staffToken && !params.staffToken.startsWith('cloud_')) {
          headers.Authorization = `Bearer ${params.staffToken}`;
        }

        let resp: Response;
        try {
          resp = await fetch(
            `/api/stations/${encodeURIComponent(sid)}/silent-meter-match`,
            {
              method: 'POST',
              headers,
              body: JSON.stringify({
                id: item.id,
                readingId: item.readingId,
                subscriberId: item.subscriberId,
                subscriberNumber: item.subscriberNumber,
                meterNumber: item.meterNumber,
                subscriberName: item.subscriberName,
                collectorCode: item.collectorCode,
                collectorName: item.collectorName,
                claimedReading: item.claimedReading,
                photoDataUrl: item.photoDataUrl,
                capturedAt: item.capturedAt,
                delayedFromQueue: item.capturedDate < todayKey,
              }),
            },
          );
        } catch {
          // Offline or transient network error — keep in pending_match silently
          break;
        }

        if (resp.status === 429) {
          const tomorrow = getTomorrowDateKey();
          await setQuotaExhaustedDate(sid, todayKey);
          queue = queue.map((q) => ({
            ...q,
            retryAfterDate: tomorrow,
            lastError: 'daily_quota_429',
          }));
          await savePendingMatchQueue(sid, queue);
          break;
        }

        const contentType = resp.headers.get('content-type') || '';
        if (resp.ok && contentType.includes('application/json')) {
          const data = (await resp.json().catch(() => null)) as {
            match?: MeterMatchRecord;
          } | null;
          if (data?.match) {
            await persistMeterMatchSilently(data.match);
            queue = queue.filter((q) => q.id !== item.id);
            await savePendingMatchQueue(sid, queue);
            continue;
          }
        }

        if (resp.status === 400) {
          // Non-retryable payload issue (e.g. test subscriber 9001-9020 or malformed photo)
          queue = queue.filter((q) => q.id !== item.id);
          await savePendingMatchQueue(sid, queue);
          continue;
        }

        if (resp.ok || resp.status === 404 || resp.status === 401 || resp.status === 403 || resp.status === 503) {
          // Backend route unavailable or Gemini key not yet active — keep silently queued in pending_match
          break;
        }

        // Server 5xx — increment attempts and stop until next silent trigger
        queue = queue.map((q) =>
          q.id === item.id
            ? {
                ...q,
                attempts: (q.attempts || 0) + 1,
                lastError: `http_${resp.status}`,
              }
            : q,
        );
        await savePendingMatchQueue(sid, queue);
        break;
      }
    } finally {
      activeProcessors.delete(sid);
    }
  })();

  activeProcessors.set(sid, task);
  return task;
}

export async function loadCachedMeterMatches(
  stationId: string,
): Promise<MeterMatchRecord[]> {
  const sid = safeId(stationId);
  const items = await idbGet<MeterMatchRecord[]>(
    `${METER_MATCHES_CACHE_PREFIX}${sid}`,
  );
  return Array.isArray(items)
    ? items.filter((m) =>
        isOfficialSubscriberForMatch(m.subscriberNumber, m.subscriberId),
      )
    : [];
}

export function subscribeMeterMatchesRealtime(
  stationId: string,
  onUpdate: (matches: MeterMatchRecord[]) => void,
): Unsubscribe {
  const sid = safeId(stationId);

  void loadCachedMeterMatches(sid).then((cached) => {
    if (cached.length > 0) onUpdate(cached);
  });

  return onSnapshot(
    collection(db, 'stations', sid, 'meterMatches'),
    (snap) => {
      const items: MeterMatchRecord[] = [];
      snap.forEach((docSnap) => {
        const d = docSnap.data() as Record<string, unknown>;
        const subNum = String(d.subscriberNumber ?? '');
        const subId = String(d.subscriberId ?? '');
        if (!isOfficialSubscriberForMatch(subNum, subId)) return;
        items.push({
          id: String(d.id ?? docSnap.id),
          stationId: sid,
          readingId: String(d.readingId ?? ''),
          subscriberId: subId,
          subscriberNumber: subNum,
          meterNumber: String(d.meterNumber ?? ''),
          subscriberName: String(d.subscriberName ?? ''),
          collectorCode: String(d.collectorCode ?? ''),
          collectorName: String(d.collectorName ?? ''),
          claimedReading: Number(d.claimedReading ?? 0),
          detectedReading:
            typeof d.detectedReading === 'number' ? d.detectedReading : null,
          matched: Boolean(d.matched),
          unreadable: Boolean(d.unreadable),
          confidence: Number(d.confidence ?? 0),
          reason: typeof d.reason === 'string' ? d.reason : undefined,
          delayedFromQueue: Boolean(d.delayedFromQueue),
          capturedAt: String(d.capturedAt ?? ''),
          matchedAt: String(d.matchedAt ?? ''),
          reviewed: Boolean(d.reviewed),
          reviewedAt:
            typeof d.reviewedAt === 'string' ? d.reviewedAt : undefined,
          reviewedBy:
            typeof d.reviewedBy === 'string' ? d.reviewedBy : undefined,
        });
      });

      items.sort((a, b) =>
        (b.matchedAt || b.capturedAt).localeCompare(a.matchedAt || a.capturedAt),
      );

      void idbSet(`${METER_MATCHES_CACHE_PREFIX}${sid}`, items.slice(0, 500));
      onUpdate(items);
    },
    () => {
      // Keep cached items if offline
    },
  );
}

export async function markMeterMatchReviewed(params: {
  stationId: string;
  match: MeterMatchRecord;
  reviewedBy: string;
  managerCode?: string;
  staffToken?: string;
}): Promise<void> {
  const sid = safeId(params.stationId);
  const nowIso = new Date().toISOString();

  try {
    await setDoc(
      doc(db, 'stations', sid, 'meterMatches', params.match.id),
      {
        id: params.match.id,
        stationId: sid,
        readingId: params.match.readingId,
        subscriberId: params.match.subscriberId,
        subscriberNumber: params.match.subscriberNumber,
        meterNumber: params.match.meterNumber || '',
        subscriberName: params.match.subscriberName,
        collectorCode: params.match.collectorCode,
        collectorName: params.match.collectorName,
        claimedReading: params.match.claimedReading,
        detectedReading: params.match.detectedReading,
        matched: params.match.matched,
        unreadable: Boolean(params.match.unreadable),
        confidence: params.match.confidence,
        reason: params.match.reason || '',
        delayedFromQueue: Boolean(params.match.delayedFromQueue),
        capturedAt: params.match.capturedAt,
        matchedAt: params.match.matchedAt,
        reviewed: true,
        reviewedAt: nowIso,
        reviewedBy: params.reviewedBy.slice(0, 120),
        ...(params.managerCode
          ? { managerCode: params.managerCode.trim().toUpperCase() }
          : {}),
      },
      { merge: true },
    );
  } catch {
    // Also notify backend below
  }

  if (params.staffToken && !params.staffToken.startsWith('cloud_')) {
    await fetch(
      `/api/stations/${encodeURIComponent(sid)}/meter-matches/${encodeURIComponent(params.match.id)}/review`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.staffToken}`,
        },
        body: JSON.stringify({ reviewedBy: params.reviewedBy }),
      },
    ).catch(() => {});
  }
}

export async function clearStationMatchCaches(stationId: string): Promise<void> {
  if (!stationId) return;
  const sid = safeId(stationId);
  await Promise.all([
    idbSet(`${PENDING_MATCH_KEY_PREFIX}${sid}`, []).catch(() => {}),
    idbSet(`${METER_MATCHES_CACHE_PREFIX}${sid}`, []).catch(() => {}),
  ]);
}
