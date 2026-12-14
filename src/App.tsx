import { useCallback, useEffect, useRef, useState } from 'react';
import { BookOpen, LogOut, ShieldAlert, Zap } from 'lucide-react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { AdminLicensingPanel } from './components/AdminLicensingPanel';
import { ActivationGate } from './components/ActivationGate';
import { ManagerDashboard } from './components/ManagerDashboard';
import { CollectorApp } from './components/CollectorApp';
import { AccountantPanel } from './components/AccountantPanel';
import { FlutterCodeExplorer } from './components/FlutterCodeExplorer';
import { PWAInstallPrompt } from './components/PWAInstallPrompt';
import { OfflineIndicator } from './components/OfflineIndicator';
import { UserGuideExperience } from './components/UserGuideExperience';
import {
  signOutUser,
  testFirestoreConnection,
} from './lib/firebase';
import { cloudAdminFetchBackup, isCloudAdminToken } from './lib/cloudAdminStore';
import {
  clearActiveTabStaffSession,
  clearDeveloperSession,
  clearDeviceBinding,
  loadActiveTabStaffSession,
  loadDeveloperSession,
  saveActiveTabStaffSession,
} from './lib/devicePinAuth';
import {
  invokeRegisteredBackHandler,
  pushBackGuardSentinel,
} from './lib/backNavigation';
import {
  deleteAccessCodeFromFirestore,
  filterCodesByTombstones,
  isAdminMutationPaused,
  loadAdminStoreFromFirestore,
  loadDeletedCodeTombstones,
  mergeCloudActivityIntoAdminBackup,
  mergeDeletedCodeTombstones,
  saveAdminStoreToFirestore,
  subscribeRoleRealtimeSync,
} from './lib/firestoreBackup';
import {
  GLOBAL_APP_FREEZE_MESSAGE,
  SUSPENDED_STAFF_MESSAGE,
  subscribeGlobalAppFreeze,
} from './lib/appFreeze';
import {
  countPendingAccountingLocal,
  saveStationAccountingLocal,
} from './lib/accountant';
import { clearStationAlertsHistory } from './lib/alertsHistory';
import { clearLocalMeterPhotos } from './lib/localMeterPhotos';
import { clearStationMatchCaches, processPendingMatchQueue } from './lib/silentMatchQueue';
import {
  applyTariffSettingsToState,
  clearSilentSyncRetryTimer,
  countPendingQueueItems,
  fetchCloudAutoBackup,
  hasLiveExpressBackend,
  loadStationLocalState,
  mergeRealtimeActivityIntoState,
  refreshStationState,
  restoreCloudAutoBackup,
  runSilentQueueSync,
  saveStationLocalState,
  syncTariffIfAvailable,
  type StationLocalState,
  type UnifiedLoginResult,
} from './lib/offlineDb';
import type {
  AccessCodeRecord,
  AccountantProfile,
  AppRoleTab,
  GlobalAppFreezeState,
} from './types/station';

function StationWorkspace() {
  const [activeTab, setActiveTab] = useState<AppRoleTab>('activation');
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [staffToken, setStaffToken] = useState<string | null>(null);
  const [accessRecord, setAccessRecord] = useState<AccessCodeRecord | null>(
    null,
  );
  const [accountantProfile, setAccountantProfile] =
    useState<AccountantProfile | null>(null);
  const [stationState, setStationState] = useState<StationLocalState | null>(
    null,
  );
  const [authInitialized, setAuthInitialized] = useState(false);
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [cloudSyncTick, setCloudSyncTick] = useState(0);
  const [suspensionNotice, setSuspensionNotice] = useState<string | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [globalFreeze, setGlobalFreeze] = useState<GlobalAppFreezeState>({
    appFrozen: false,
    message: GLOBAL_APP_FREEZE_MESSAGE,
    updatedAt: '',
  });

  const autoSyncLockRef = useRef(false);
  const mutationEpochRef = useRef(0);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const staffTokenRef = useRef(staffToken);
  staffTokenRef.current = staffToken;
  const accessRecordRef = useRef(accessRecord);
  accessRecordRef.current = accessRecord;
  const stationStateRef = useRef(stationState);
  stationStateRef.current = stationState;

  const schedulePersistStationState = useCallback(() => {
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = null;
      const latest = stationStateRef.current;
      if (latest) {
        void saveStationLocalState(latest);
      }
    }, 280);
  }, []);

  useEffect(() => {
    return () => {
      if (persistTimerRef.current) {
        clearTimeout(persistTimerRef.current);
        persistTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    return subscribeGlobalAppFreeze(setGlobalFreeze);
  }, []);

  const runSilentGlobalCloudSync = useCallback(async () => {
    if (autoSyncLockRef.current) return;
    if (!adminToken || isAdminMutationPaused()) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

    autoSyncLockRef.current = true;
    try {
      const tombstones = await loadDeletedCodeTombstones();

      if (isCloudAdminToken(adminToken)) {
        const backup = await cloudAdminFetchBackup();
        const enriched = await mergeCloudActivityIntoAdminBackup(backup).catch(
          () => backup,
        );
        enriched.codes = filterCodesByTombstones(enriched.codes ?? {}, tombstones);
        if (
          !isAdminMutationPaused() &&
          (Object.keys(enriched.stations ?? {}).length > 0 ||
            Object.keys(enriched.codes ?? {}).length > 0)
        ) {
          await saveAdminStoreToFirestore(enriched).catch(() => null);
        }
        setCloudSyncTick((t) => t + 1);
        return;
      }

      const [serverSnapshot, cloudSnap] = await Promise.all([
        fetchCloudAutoBackup({ adminToken }),
        loadAdminStoreFromFirestore(true).catch(() => null),
      ]);

      if (isAdminMutationPaused()) return;

      const combinedTombstones = mergeDeletedCodeTombstones(
        tombstones,
        serverSnapshot.deletedCodes,
      );

      if (cloudSnap && (cloudSnap.stationCount > 0 || cloudSnap.codeCount > 0)) {
        for (const [cKey, cRec] of Object.entries(cloudSnap.backup.codes ?? {})) {
          const delAt = combinedTombstones[cKey];
          const cTs = String(cRec?.updatedAt || cRec?.createdAt || '');
          if (delAt && (!cTs || delAt >= cTs)) {
            void deleteAccessCodeFromFirestore(cKey, cRec).catch(() => {});
          }
        }
        const cleanedCloudBackup = {
          ...cloudSnap.backup,
          codes: filterCodesByTombstones(cloudSnap.backup.codes ?? {}, combinedTombstones),
          deletedCodes: combinedTombstones,
        };
        const enrichedCloud = await mergeCloudActivityIntoAdminBackup(
          cleanedCloudBackup,
        );
        await restoreCloudAutoBackup({
          adminToken,
          backup: {
            ...enrichedCloud,
            codes: filterCodesByTombstones(enrichedCloud.codes ?? {}, combinedTombstones),
            deletedCodes: combinedTombstones,
          },
          mode: 'merge',
        });
      }

      const mergedServer = serverSnapshot.hasData
        ? await fetchCloudAutoBackup({ adminToken })
        : serverSnapshot;

      if (mergedServer.hasData && !isAdminMutationPaused()) {
        const latestTombstones = mergeDeletedCodeTombstones(
          combinedTombstones,
          mergedServer.deletedCodes,
        );
        const enrichedMerged = await mergeCloudActivityIntoAdminBackup({
          ...mergedServer,
          codes: filterCodesByTombstones(mergedServer.codes ?? {}, latestTombstones),
          deletedCodes: latestTombstones,
        });
        await restoreCloudAutoBackup({
          adminToken,
          backup: {
            ...enrichedMerged,
            deletedCodes: latestTombstones,
          },
          mode: 'merge',
        }).catch(() => null);
        await saveAdminStoreToFirestore(enrichedMerged).catch(() => null);
      }
      setCloudSyncTick((t) => t + 1);
    } catch {
      // Non-blocking silent sync
    } finally {
      autoSyncLockRef.current = false;
    }
  }, [adminToken]);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const savedDev = await loadDeveloperSession();
        if (!active) return;
        if (savedDev?.token) {
          if (isCloudAdminToken(savedDev.token) && (await hasLiveExpressBackend())) {
            await clearDeveloperSession();
          } else {
            setAdminToken(savedDev.token);
            setActiveTab((prev) => (prev === 'activation' ? 'admin' : prev));
            return;
          }
        }

        const tabStaff = loadActiveTabStaffSession();
        if (tabStaff) {
          const cachedLocal = await loadStationLocalState(tabStaff.access.stationId).catch(
            () => null,
          );
          if (!active) return;
          if (cachedLocal) {
            setStaffToken(tabStaff.token);
            setAccessRecord(tabStaff.access);
            setAccountantProfile(tabStaff.accountant ?? null);
            stationStateRef.current = cachedLocal;
            setStationState(cachedLocal);
            setActiveTab(
              tabStaff.access.role === 'collector'
                ? 'collector'
                : tabStaff.access.role === 'accountant'
                  ? 'accountant'
                  : 'manager',
            );
          } else {
            clearActiveTabStaffSession();
          }
        }
      } catch {
        // Non-blocking on startup
      } finally {
        if (active) setAuthInitialized(true);
      }
    })();

    return () => {
      active = false;
    };
  }, []);

  const triggerSilentQueueSync = useCallback(() => {
    const token = staffTokenRef.current;
    const access = accessRecordRef.current;
    const st = stationStateRef.current;
    if (!token || !access || !st?.station?.stationId) return;
    const resolvedAccountantId =
      accountantProfile?.id ||
      access.accountantId ||
      (access.role === 'accountant'
        ? access.code.startsWith('ACC-')
          ? `acc_code_${access.code}`
          : access.code
        : undefined);
    const resolvedAccountantCode =
      accountantProfile?.activationCode ||
      (access.role === 'accountant' && access.code.startsWith('ACC-')
        ? access.code
        : undefined);

    const syncEpoch = mutationEpochRef.current;
    void runSilentQueueSync({
      stationId: st.station.stationId,
      staffToken: token,
      role: access.role,
      updatedBy: access.name || access.code,
      accountantId: resolvedAccountantId,
      accountantCode: resolvedAccountantCode,
      managerCode: st.station.licenseCode,
      onStateSynced: (updated) => {
        setCloudSyncTick((t) => t + 1);
        if (mutationEpochRef.current !== syncEpoch) return;
        stationStateRef.current = updated;
        setStationState(updated);
      },
    });
    if (!globalFreeze.appFrozen) {
      void processPendingMatchQueue({
        stationId: st.station.stationId,
        staffToken: token,
      });
    }
  }, [globalFreeze.appFrozen, accountantProfile?.id, accountantProfile?.activationCode]);

  // Re-run silent queue sync automatically when connection returns, app regains focus/visibility, or pending items exist
  useEffect(() => {
    const activeStationId = stationState?.station?.stationId;
    if (!isOnline || !staffToken || !accessRecord || !activeStationId) {
      return;
    }
    triggerSilentQueueSync();
    const onFocus = () => triggerSilentQueueSync();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        triggerSilentQueueSync();
      }
    };
    const pendingInterval = setInterval(() => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (countPendingQueueItems(stationStateRef.current) > 0) {
        triggerSilentQueueSync();
        return;
      }
      if (accessRecord.role === 'accountant' || accessRecord.role === 'manager') {
        void countPendingAccountingLocal(activeStationId).then((cnt) => {
          if (cnt > 0) {
            triggerSilentQueueSync();
          }
        });
      }
    }, 12000);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(pendingInterval);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [isOnline, staffToken, accessRecord?.code, accessRecord?.role, stationState?.station?.stationId, triggerSilentQueueSync]);

  // Single unified onSnapshot listener per active role
  useEffect(() => {
    if (!isOnline) {
      return;
    }
    if (adminToken) {
      void runSilentGlobalCloudSync();
      const unsubAdmin = subscribeRoleRealtimeSync({
        role: 'admin',
        onAdminCloudChanged: () => {
          void runSilentGlobalCloudSync();
          setCloudSyncTick((t) => t + 1);
        },
      });
      return () => {
        unsubAdmin();
      };
    }

    const stationId = stationState?.station?.stationId;
    if (!staffToken || !accessRecord || !stationId) {
      return;
    }

    let cancelled = false;
    const initialEpoch = mutationEpochRef.current;
    void syncTariffIfAvailable(stationId, stationStateRef.current ?? stationState).then(
      (withTariff) => {
        if (
          !cancelled &&
          mutationEpochRef.current === initialEpoch &&
          withTariff !== stationStateRef.current
        ) {
          stationStateRef.current = withTariff;
          setStationState(withTariff);
          schedulePersistStationState();
        }
      },
    ).catch(() => {});

    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      void refreshStationState(stationId, staffToken)
        .then((latest) => {
          if (!cancelled && mutationEpochRef.current === initialEpoch) {
            stationStateRef.current = latest;
            setStationState(latest);
          }
        })
        .catch(() => {});
    }

    const unsubStaff = subscribeRoleRealtimeSync({
      role: accessRecord.role,
      stationId,
      collectorCode: accessRecord.code,
      accountantId:
        accountantProfile?.id ||
        accessRecord.accountantId ||
        (accessRecord.role === 'accountant'
          ? accessRecord.code.startsWith('ACC-')
            ? `acc_code_${accessRecord.code}`
            : accessRecord.code
          : undefined),
      onTariffUpdate: (tariff) => {
        setStationState((prev) => {
          if (!prev) return prev;
          const next = applyTariffSettingsToState(prev, tariff);
          if (next !== prev) {
            stationStateRef.current = next;
          }
          return next;
        });
        schedulePersistStationState();
      },
      onActivityUpdate: (activity) => {
        const prevCleared = stationStateRef.current?.station?.foundationalClearedAt ?? '';
        let clearedChanged = false;
        let clearedStationId = '';
        let clearedPayments: NonNullable<StationLocalState['payments']> = [];
        let clearedLedger: NonNullable<StationLocalState['ledger']> = [];
        setStationState((prev) => {
          if (!prev) return prev;
          const next = mergeRealtimeActivityIntoState(prev, activity);
          stationStateRef.current = next;
          if (
            next.station.foundationalExcelUploaded === false &&
            next.station.foundationalClearedAt &&
            next.station.foundationalClearedAt !== prevCleared
          ) {
            clearedChanged = true;
            clearedStationId = next.station.stationId;
            clearedPayments = next.payments ?? [];
            clearedLedger = next.ledger ?? [];
          }
          return next;
        });
        schedulePersistStationState();
        if (clearedChanged && clearedStationId) {
          void saveStationAccountingLocal(clearedStationId, {
            payments: clearedPayments,
            ledger: clearedLedger,
          });
          void Promise.all([
            clearStationAlertsHistory(clearedStationId).catch(() => {}),
            clearLocalMeterPhotos(clearedStationId).catch(() => {}),
            clearStationMatchCaches(clearedStationId).catch(() => {}),
          ]);
          setCloudSyncTick((t) => t + 1);
        }
      },
      onCollectorAccessUpdate: (update) => {
        if (accessRecordRef.current?.role !== 'collector') return;
        setAccessRecord((prev) =>
          prev
            ? {
                ...prev,
                active: update.active,
                permissionMode: update.permissionMode,
                permissions: update.permissions,
              }
            : prev,
        );
        setStationState((prev) => {
          if (!prev) return prev;
          const codeKey = accessRecordRef.current?.code;
          const nextCollectors = prev.collectors.map((c) =>
            c.code === codeKey || c.id === codeKey
              ? {
                  ...c,
                  active: update.active,
                  permissionMode: update.permissionMode,
                  permissions: update.permissions,
                  ...(update.updatedAt ? { updatedAt: update.updatedAt } : {}),
                }
              : c,
          );
          const next = { ...prev, collectors: nextCollectors };
          stationStateRef.current = next;
          return next;
        });
        schedulePersistStationState();
      },
      onCollectorSuspended: (reason) => {
        clearSilentSyncRetryTimer();
        void clearDeviceBinding();
        setStaffToken(null);
        setAccessRecord(null);
        setAccountantProfile(null);
        setStationState(null);
        setSuspensionNotice(reason || SUSPENDED_STAFF_MESSAGE);
        setActiveTab('activation');
      },
      onAccountantSuspended: (reason) => {
        clearSilentSyncRetryTimer();
        void clearDeviceBinding();
        setStaffToken(null);
        setAccessRecord(null);
        setAccountantProfile(null);
        setStationState(null);
        setSuspensionNotice(reason || SUSPENDED_STAFF_MESSAGE);
        setActiveTab('activation');
      },
    });

    return () => {
      cancelled = true;
      unsubStaff();
    };
  }, [
    isOnline,
    adminToken,
    staffToken,
    accessRecord?.role,
    accessRecord?.code,
    accountantProfile?.id,
    stationState?.station?.stationId,
    runSilentGlobalCloudSync,
  ]);

  const isLoggedIn = Boolean(
    adminToken || (staffToken && accessRecord),
  );

  const guideOpenRef = useRef(guideOpen);
  guideOpenRef.current = guideOpen;
  const isLoggedInRef = useRef(isLoggedIn);
  isLoggedInRef.current = isLoggedIn;

  // Guard hardware/browser Back button so users return to previous/home view inside the app and never accidentally exit to re-login
  useEffect(() => {
    if (!isLoggedIn && !guideOpen) return;
    pushBackGuardSentinel(false);

    const ensureSentinelOnInteraction = () => {
      if (isLoggedInRef.current || guideOpenRef.current) {
        pushBackGuardSentinel(false);
      }
    };

    const handlePopState = () => {
      if (!isLoggedInRef.current && !guideOpenRef.current) return;
      // Immediately keep an internal guard entry so repeated Back presses stay inside the app
      pushBackGuardSentinel(true);

      if (guideOpenRef.current) {
        setGuideOpen(false);
        return;
      }

      invokeRegisteredBackHandler();
    };

    window.addEventListener('popstate', handlePopState);
    window.addEventListener('pointerdown', ensureSentinelOnInteraction, {
      passive: true,
    });
    window.addEventListener('keydown', ensureSentinelOnInteraction, {
      passive: true,
    });
    return () => {
      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener('pointerdown', ensureSentinelOnInteraction);
      window.removeEventListener('keydown', ensureSentinelOnInteraction);
    };
  }, [isLoggedIn, guideOpen]);

  const handleUpdateState = useCallback((next: StationLocalState) => {
    mutationEpochRef.current += 1;
    stationStateRef.current = next;
    setStationState(next);
    schedulePersistStationState();
  }, [schedulePersistStationState]);

  const handleUnifiedAuth = (result: UnifiedLoginResult) => {
    setSuspensionNotice(null);
    if (result.kind === 'admin') {
      clearActiveTabStaffSession();
      setAdminToken(result.token);
      setActiveTab('admin');
      return;
    }
    if (result.kind === 'accountant') {
      saveActiveTabStaffSession({
        token: result.token,
        access: result.access,
        accountant: result.accountant,
      });
      setStaffToken(result.token);
      setAccessRecord(result.access);
      setAccountantProfile(result.accountant);
      stationStateRef.current = result.state;
      setStationState(result.state);
      setActiveTab('accountant');
      return;
    }
    if (result.kind === 'staff') {
      saveActiveTabStaffSession({
        token: result.token,
        access: result.access,
      });
      setStaffToken(result.token);
      setAccessRecord(result.access);
      setAccountantProfile(null);
      stationStateRef.current = result.state;
      setStationState(result.state);
      setActiveTab(
        result.access.role === 'collector'
          ? 'collector'
          : result.access.role === 'accountant'
            ? 'accountant'
            : 'manager',
      );
      return;
    }
  };

  const handleLogout = async () => {
    clearSilentSyncRetryTimer();
    clearActiveTabStaffSession();
    if (adminToken) {
      await clearDeveloperSession();
      void signOutUser().catch(() => {});
    }
    if (staffToken || accessRecord) {
      await clearDeviceBinding();
    }
    setAdminToken(null);
    setStaffToken(null);
    setAccessRecord(null);
    setAccountantProfile(null);
    setStationState(null);
    setActiveTab('activation');
  };

  const navItems: Array<{ id: AppRoleTab; label: string }> = isLoggedIn
    ? [
        ...(adminToken ? [{ id: 'admin' as const, label: 'لوحة الإدارة' }] : []),
        ...(accessRecord?.role === 'manager' && stationState
          ? [{ id: 'manager' as const, label: 'لوحة المدير' }]
          : []),
        ...(accessRecord?.role === 'collector' && stationState
          ? [{ id: 'collector' as const, label: 'تطبيق المحصّل' }]
          : []),
        ...(accessRecord?.role === 'accountant' && stationState
          ? [{ id: 'accountant' as const, label: 'لوحة المحاسب' }]
          : []),
        ...(adminToken
          ? [{ id: 'flutter' as const, label: 'الكود والتحميل' }]
          : []),
      ]
    : [];

  const activeCollector =
    accessRecord?.role === 'collector' && stationState
      ? stationState.collectors.find(
          (c) => c.id === accessRecord.code || c.code === accessRecord.code,
        )
      : undefined;

  const activeAccountant: AccountantProfile | undefined =
    accessRecord?.role === 'accountant' && stationState
      ? accountantProfile ?? {
          id:
            accessRecord.accountantId ||
            (accessRecord.code.startsWith('ACC-')
              ? `acc_code_${accessRecord.code}`
              : accessRecord.code),
          stationId: accessRecord.stationId,
          stationName: accessRecord.stationName || stationState.station.stationName,
          name: accessRecord.name,
          phone: accessRecord.phone,
          active: accessRecord.active,
          ...(accessRecord.code.startsWith('ACC-')
            ? { activationCode: accessRecord.code }
            : {}),
          createdBy: accessRecord.createdBy,
          createdAt: accessRecord.createdAt,
          updatedAt: accessRecord.updatedAt,
        }
      : undefined;

  if (!isLoggedIn && !authInitialized) {
    return (
      <div
        dir="rtl"
        className="min-h-[100dvh] w-full bg-gradient-to-br from-[#041224] via-[#062738] to-[#053328] flex flex-col items-center justify-center px-4 text-white"
      >
        <div className="bg-white/10 backdrop-blur-md border border-emerald-400/25 rounded-2xl px-6 py-5 text-center space-y-2 shadow-xl">
          <div className="w-10 h-10 mx-auto rounded-xl bg-emerald-400/20 text-emerald-300 inline-flex items-center justify-center">
            <Zap className="w-5 h-5 animate-pulse" />
          </div>
          <p className="text-sm font-bold text-white">
            جاري استعادة جلسة الدخول...
          </p>
        </div>
      </div>
    );
  }

  if (!isLoggedIn) {
    return (
      <>
        <ActivationGate
          onAuthenticated={handleUnifiedAuth}
          forcedNotice={suspensionNotice}
          globalFreeze={globalFreeze}
        />
        <OfflineIndicator />
      </>
    );
  }

  if (globalFreeze.appFrozen && !adminToken) {
    return (
      <div
        dir="rtl"
        className="min-h-[100dvh] w-full bg-gradient-to-br from-[#041224] via-[#062738] to-[#053328] flex flex-col items-center justify-center px-4 py-8 text-white"
      >
        <div className="w-full max-w-md bg-white text-slate-900 rounded-3xl shadow-2xl p-6 sm:p-8 text-center space-y-5">
          <div className="w-14 h-14 mx-auto rounded-2xl bg-rose-100 text-rose-700 inline-flex items-center justify-center">
            <ShieldAlert className="w-7 h-7" />
          </div>
          <h2 className="text-lg sm:text-xl font-extrabold text-rose-900">
            تم تجميد التطبيق كلياً
          </h2>
          <p className="text-sm font-bold text-slate-800 bg-rose-50 border border-rose-200 rounded-xl p-4 leading-relaxed">
            {globalFreeze.message || GLOBAL_APP_FREEZE_MESSAGE}
          </p>
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="w-full min-h-[48px] py-2.5 px-5 bg-slate-900 hover:bg-slate-800 text-white text-sm font-bold rounded-xl inline-flex items-center justify-center gap-2 cursor-pointer"
          >
            <LogOut className="w-4 h-4" />
            العودة لشاشة الدخول
          </button>
        </div>
      </div>
    );
  }

  const isAccountantDesktopShell = Boolean(
    !adminToken &&
      activeTab === 'accountant' &&
      accessRecord?.role === 'accountant' &&
      activeAccountant &&
      stationState &&
      staffToken,
  );

  if (isAccountantDesktopShell && activeAccountant && stationState && staffToken) {
    return (
      <>
        <AccountantPanel
          state={stationState}
          staffToken={staffToken}
          accountant={activeAccountant}
          onUpdateState={handleUpdateState}
          onTriggerSilentSync={triggerSilentQueueSync}
          cloudSyncTick={cloudSyncTick}
          isOnline={isOnline}
          onOpenGuide={() => setGuideOpen(true)}
          onLogout={() => void handleLogout()}
        />
        <OfflineIndicator />
        {guideOpen && (
          <UserGuideExperience
            mode="modal"
            initialRole="accountant"
            onEnterApp={() => setGuideOpen(false)}
            onClose={() => setGuideOpen(false)}
          />
        )}
      </>
    );
  }

  return (
    <div className="min-h-[100dvh] flex flex-col bg-slate-50 text-slate-900">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 safe-top bg-white border-b border-slate-200">
        <div className="max-w-7xl mx-auto px-3 sm:px-6 min-h-14 py-2 flex flex-wrap items-center justify-between gap-2 sm:gap-6">
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              if (adminToken) setActiveTab('admin');
              else if (accessRecord?.role === 'manager') setActiveTab('manager');
              else if (accessRecord?.role === 'collector')
                setActiveTab('collector');
              else if (accessRecord?.role === 'accountant')
                setActiveTab('accountant');
              else setActiveTab('activation');
            }}
            className="inline-flex items-center gap-2 sm:gap-2.5 text-xs sm:text-xl font-extrabold tracking-tight text-slate-900 leading-snug"
          >
            <span className="w-7 h-7 sm:w-8 sm:h-8 rounded-lg bg-teal-700 text-white inline-flex items-center justify-center shrink-0">
              <Zap className="w-4 h-4" />
            </span>
            <span>نظام إدارة الكهرباء التجارية</span>
          </a>

          {isLoggedIn && (
            <>
              <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600">
                {navItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setActiveTab(item.id)}
                    className={`py-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                      activeTab === item.id
                        ? 'text-teal-700 font-semibold border-b-2 border-teal-700'
                        : 'hover:text-slate-900'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </nav>

              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setGuideOpen(true)}
                  className="px-2.5 sm:px-3 py-1.5 sm:py-2 text-xs font-bold text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-lg transition-colors inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <BookOpen className="w-3.5 h-3.5 shrink-0" />
                  <span className="hidden sm:inline">دليل المستخدم</span>
                  <span className="sm:hidden">الدليل</span>
                </button>
                <PWAInstallPrompt variant="header" />
                <button
                  type="button"
                  onClick={() => void handleLogout()}
                  className="px-2.5 sm:px-4 py-1.5 sm:py-2 text-xs font-bold text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <LogOut className="w-3.5 h-3.5 shrink-0" />
                  <span>خروج</span>
                </button>
              </div>
            </>
          )}
        </div>

        {/* Mobile Role Bar (only shown after login) */}
        {isLoggedIn && navItems.length > 1 && (
          <div className="md:hidden border-t border-slate-100 px-3 py-2 flex items-center gap-1 overflow-x-auto">
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`px-3 py-2 text-xs font-medium rounded-md whitespace-nowrap shrink-0 cursor-pointer ${
                  activeTab === item.id
                    ? 'bg-teal-700 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        )}
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-3 sm:px-6 py-5 sm:py-8 space-y-5">
        <PWAInstallPrompt variant="banner" />

        {activeTab === 'flutter' && adminToken ? (
          <FlutterCodeExplorer />
        ) : activeTab === 'manager' &&
          accessRecord?.role === 'manager' &&
          stationState &&
          staffToken ? (
          <ManagerDashboard
            state={stationState}
            staffToken={staffToken}
            onUpdateState={handleUpdateState}
            isOnline={isOnline}
            managerName={accessRecord.name}
            managerCode={accessRecord.code}
            onOpenGuide={() => setGuideOpen(true)}
            onLogout={() => void handleLogout()}
          />
        ) : activeTab === 'collector' &&
          accessRecord?.role === 'collector' &&
          stationState &&
          staffToken ? (
          <CollectorApp
            state={stationState}
            staffToken={staffToken}
            onUpdateState={handleUpdateState}
            onTriggerSilentSync={triggerSilentQueueSync}
            activeCollector={activeCollector}
            collectorAccess={accessRecord}
          />
        ) : activeTab === 'accountant' &&
          accessRecord?.role === 'accountant' &&
          activeAccountant &&
          stationState &&
          staffToken ? (
          <AccountantPanel
            state={stationState}
            staffToken={staffToken}
            accountant={activeAccountant}
            onUpdateState={handleUpdateState}
            onTriggerSilentSync={triggerSilentQueueSync}
            cloudSyncTick={cloudSyncTick}
            isOnline={isOnline}
            onOpenGuide={() => setGuideOpen(true)}
            onLogout={() => void handleLogout()}
          />
        ) : adminToken ? (
          <AdminLicensingPanel
            adminToken={adminToken}
            cloudSyncTick={cloudSyncTick}
            isOnline={isOnline}
            onAdminAuthenticated={(tok) => {
              setAdminToken(tok);
              setActiveTab('admin');
            }}
            onLogoutAdmin={() => void handleLogout()}
          />
        ) : (
          <ActivationGate
            onAuthenticated={handleUnifiedAuth}
            forcedNotice={suspensionNotice}
            globalFreeze={globalFreeze}
          />
        )}
      </main>

      <footer className="border-t border-slate-200 bg-white safe-bottom">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 text-center text-xs font-medium text-slate-600">
          نظام اتمتة موحدة للكهرباء
        </div>
      </footer>
      <OfflineIndicator />
      {guideOpen && (
        <UserGuideExperience
          mode="modal"
          initialRole={
            accessRecord?.role === 'accountant'
              ? 'accountant'
              : accessRecord?.role === 'manager'
                ? 'manager'
                : 'collector'
          }
          onEnterApp={() => setGuideOpen(false)}
          onClose={() => setGuideOpen(false)}
        />
      )}
    </div>
  );
}

export default function App() {
  const [mapsQuotaExceeded, setMapsQuotaExceeded] = useState(false);

  useEffect(() => {
    void testFirestoreConnection();
    const onQuota = () => setMapsQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', onQuota);
    return () => window.removeEventListener('gmp-quota-exceeded', onQuota);
  }, []);

  return (
    <ErrorBoundary>
      {mapsQuotaExceeded && (
        <div
          dir="ltr"
          className="bg-amber-50 border-b border-amber-200 text-amber-900 px-4 py-2.5 text-xs md:text-sm text-center sticky top-0 z-50 shadow-sm"
        >
          <span>
            Google Maps Platform quota reached. If you are the app owner, visit{' '}
            <a
              href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-semibold text-amber-950 hover:text-amber-800"
            >
              maps developer site
            </a>{' '}
            for instructions to update your account.
          </span>
        </div>
      )}
      <StationWorkspace />
    </ErrorBoundary>
  );
}
