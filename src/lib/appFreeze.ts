import { doc, onSnapshot, setDoc, type Unsubscribe } from 'firebase/firestore';
import { db, getFirebaseAdminIdToken, testFirestoreConnection } from './firebase';
import { idbGet, idbSet } from './indexedDbCache';
import type { GlobalAppFreezeState } from '../types/station';

export const GLOBAL_APP_FREEZE_MESSAGE =
  'التطبيق مجمد مؤقتاً من قبل الأدمن المطور، تواصل مع المطور';

export const SUSPENDED_STAFF_MESSAGE =
  'تم إيقاف حسابك من قبل المدير، راجع مدير المحطة';

const FREEZE_CACHE_KEY = 'elec_global_app_freeze_v1';

const DEFAULT_STATE: GlobalAppFreezeState = {
  appFrozen: false,
  message: GLOBAL_APP_FREEZE_MESSAGE,
  updatedAt: '',
};

export async function loadCachedGlobalAppFreeze(): Promise<GlobalAppFreezeState> {
  const cached = await idbGet<GlobalAppFreezeState>(FREEZE_CACHE_KEY);
  return cached ?? DEFAULT_STATE;
}

export async function fetchGlobalAppFreezeStatus(): Promise<GlobalAppFreezeState> {
  try {
    const resp = await fetch('/api/app-status', { cache: 'no-store' });
    if (resp.ok) {
      const data = (await resp.json()) as Partial<GlobalAppFreezeState>;
      const next: GlobalAppFreezeState = {
        appFrozen: Boolean(data.appFrozen),
        message: data.message || GLOBAL_APP_FREEZE_MESSAGE,
        updatedAt: data.updatedAt || new Date().toISOString(),
        updatedBy: data.updatedBy,
      };
      await idbSet(FREEZE_CACHE_KEY, next);
      return next;
    }
  } catch {
    // Fallback to cached/Firestore state
  }
  return loadCachedGlobalAppFreeze();
}

export function subscribeGlobalAppFreeze(
  onChange: (state: GlobalAppFreezeState) => void,
): Unsubscribe {
  let disposed = false;
  let unsubSnapshot: Unsubscribe | null = null;

  void loadCachedGlobalAppFreeze().then((cached) => {
    if (!disposed) onChange(cached);
  });

  void fetchGlobalAppFreezeStatus().then((serverState) => {
    if (!disposed) onChange(serverState);
  });

  const attachSnapshot = () => {
    if (disposed || unsubSnapshot) return;
    unsubSnapshot = onSnapshot(
      doc(db, 'appConfig', 'global'),
      (snap) => {
        if (disposed) return;
        if (!snap.exists()) {
          const next: GlobalAppFreezeState = { ...DEFAULT_STATE };
          void idbSet(FREEZE_CACHE_KEY, next);
          onChange(next);
          return;
        }
        const d = snap.data() as Record<string, unknown>;
        const next: GlobalAppFreezeState = {
          appFrozen: Boolean(d.appFrozen),
          message:
            typeof d.message === 'string' && d.message.trim()
              ? d.message
              : GLOBAL_APP_FREEZE_MESSAGE,
          updatedAt: String(d.updatedAt ?? ''),
          updatedBy: typeof d.updatedBy === 'string' ? d.updatedBy : undefined,
        };
        void idbSet(FREEZE_CACHE_KEY, next);
        onChange(next);
      },
      () => {
        // Ignore transient listener error when offline
      },
    );
  };

  const tryAttachIfReachable = () => {
    if (disposed || unsubSnapshot) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    void testFirestoreConnection().then((reachable) => {
      if (reachable && !disposed) {
        attachSnapshot();
      }
    });
  };

  tryAttachIfReachable();

  const onOnline = () => {
    void fetchGlobalAppFreezeStatus().then((serverState) => {
      if (!disposed) onChange(serverState);
    });
    tryAttachIfReachable();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('online', onOnline);
  }

  return () => {
    disposed = true;
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline);
    }
    if (unsubSnapshot) {
      unsubSnapshot();
      unsubSnapshot = null;
    }
  };
}

export async function setGlobalAppFreezeAdmin(params: {
  appFrozen: boolean;
  updatedByEmail: string;
  adminSessionToken?: string | null;
}): Promise<GlobalAppFreezeState> {
  const nowIso = new Date().toISOString();
  const nextState: GlobalAppFreezeState = {
    appFrozen: params.appFrozen,
    message: GLOBAL_APP_FREEZE_MESSAGE,
    updatedAt: nowIso,
    updatedBy: params.updatedByEmail,
  };

  let fsOk = false;
  try {
    await setDoc(
      doc(db, 'appConfig', 'global'),
      {
        appFrozen: nextState.appFrozen,
        message: nextState.message,
        updatedBy: nextState.updatedBy || 'developer_admin',
        updatedAt: nowIso,
      },
      { merge: true },
    );
    fsOk = true;
  } catch {
    // Backend route also enforces Developer Admin authorization
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (
    params.adminSessionToken &&
    params.adminSessionToken !== 'firebase_admin_cloud'
  ) {
    headers.Authorization = `Bearer ${params.adminSessionToken}`;
  }
  const fbToken = await getFirebaseAdminIdToken().catch(() => null);
  if (fbToken) {
    headers['x-firebase-id-token'] = fbToken;
  }

  let backendOk = false;
  try {
    const resp = await fetch('/api/admin/app-freeze', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        appFrozen: params.appFrozen,
        message: GLOBAL_APP_FREEZE_MESSAGE,
      }),
    });
    if (resp.ok) {
      backendOk = true;
    } else if (!fsOk) {
      const errData = (await resp.json().catch(() => ({}))) as { error?: string };
      throw new Error(errData.error || 'تعذر تحديث حالة تجميد التطبيق.');
    }
  } catch (err) {
    if (!fsOk) {
      throw err instanceof Error ? err : new Error('تعذر تحديث حالة تجميد التطبيق.');
    }
  }

  if (fsOk || backendOk) {
    await idbSet(FREEZE_CACHE_KEY, nextState);
  }
  return nextState;
}
