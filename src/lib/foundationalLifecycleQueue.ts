import { idbGet, idbSet } from './indexedDbCache';

export type PendingFoundationalLifecycleAction =
  | {
      action: 'delete';
      stationId: string;
      clearedAt: string;
      updatedAt: string;
      managerCode?: string;
      expressDone?: boolean;
      firestoreDone?: boolean;
    }
  | {
      action: 'upload';
      stationId: string;
      uploadedAt: string;
      updatedAt: string;
      managerCode?: string;
      subscriberCount: number;
      expressDone?: boolean;
      firestoreDone?: boolean;
    };

export interface PendingLifecycleMirror {
  action: 'delete' | 'upload';
  timestamp: string;
  managerCode?: string;
}

const IDB_LIFECYCLE_PREFIX = 'pending_foundational_lifecycle_v1_';
const LS_LIFECYCLE_PREFIX = 'pending_lifecycle_sync_v1_';

function safeKey(stationId: string): string {
  return String(stationId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120) || 'default';
}

export function getPendingLifecycleMirror(stationId: string): PendingLifecycleMirror | null {
  if (!stationId || typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(`${LS_LIFECYCLE_PREFIX}${safeKey(stationId)}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingLifecycleMirror>;
    if (
      (parsed.action === 'delete' || parsed.action === 'upload') &&
      typeof parsed.timestamp === 'string' &&
      parsed.timestamp
    ) {
      return {
        action: parsed.action,
        timestamp: parsed.timestamp,
        ...(typeof parsed.managerCode === 'string' && parsed.managerCode
          ? { managerCode: parsed.managerCode }
          : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function setPendingLifecycleMirror(
  stationId: string,
  mirror: PendingLifecycleMirror | null,
): void {
  if (!stationId || typeof localStorage === 'undefined') return;
  try {
    const key = `${LS_LIFECYCLE_PREFIX}${safeKey(stationId)}`;
    if (!mirror) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(mirror));
    }
  } catch {
    // ignore storage quota errors
  }
}

export async function savePendingFoundationalLifecycle(
  entry: PendingFoundationalLifecycleAction,
): Promise<void> {
  const key = safeKey(entry.stationId);
  const ts = entry.action === 'delete' ? entry.clearedAt : entry.uploadedAt;
  setPendingLifecycleMirror(entry.stationId, {
    action: entry.action,
    timestamp: ts,
    ...(entry.managerCode ? { managerCode: entry.managerCode } : {}),
  });
  try {
    await idbSet(`${IDB_LIFECYCLE_PREFIX}${key}`, entry);
  } catch {
    // ignore IDB write error
  }
}

export async function loadPendingFoundationalLifecycle(
  stationId: string,
): Promise<PendingFoundationalLifecycleAction | null> {
  if (!stationId) return null;
  const key = safeKey(stationId);
  try {
    const stored = await idbGet<PendingFoundationalLifecycleAction | null>(
      `${IDB_LIFECYCLE_PREFIX}${key}`,
    );
    if (stored && (stored.action === 'delete' || stored.action === 'upload')) {
      return stored;
    }
  } catch {
    // fallback to localStorage mirror
  }
  const mirror = getPendingLifecycleMirror(stationId);
  if (!mirror) return null;
  if (mirror.action === 'delete') {
    return {
      action: 'delete',
      stationId,
      clearedAt: mirror.timestamp,
      updatedAt: mirror.timestamp,
      ...(mirror.managerCode ? { managerCode: mirror.managerCode } : {}),
    };
  }
  return {
    action: 'upload',
    stationId,
    uploadedAt: mirror.timestamp,
    updatedAt: mirror.timestamp,
    subscriberCount: 0,
    ...(mirror.managerCode ? { managerCode: mirror.managerCode } : {}),
  };
}

export async function clearPendingFoundationalLifecycle(
  stationId: string,
): Promise<void> {
  if (!stationId) return;
  const key = safeKey(stationId);
  setPendingLifecycleMirror(stationId, null);
  try {
    await idbSet(`${IDB_LIFECYCLE_PREFIX}${key}`, null);
  } catch {
    // ignore IDB error
  }
}
