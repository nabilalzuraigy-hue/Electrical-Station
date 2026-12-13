type BackHandler = () => boolean | void;

const GUARD_KEY = '__esBackGuard';
let registeredHandler: BackHandler | null = null;

export function registerAppBackHandler(handler: BackHandler | null): void {
  registeredHandler = handler;
}

export function invokeRegisteredBackHandler(): boolean | void {
  return registeredHandler ? registeredHandler() : false;
}

export function isBackGuardState(state: unknown): boolean {
  return Boolean(
    state &&
      typeof state === 'object' &&
      (state as Record<string, unknown>)[GUARD_KEY] === true,
  );
}

export function pushBackGuardSentinel(force = false): void {
  if (typeof window === 'undefined' || !window.history?.pushState) return;
  try {
    if (!force && isBackGuardState(window.history.state)) {
      return;
    }
    window.history.pushState({ [GUARD_KEY]: true, ts: Date.now() }, '');
  } catch {
    // Ignore history API restrictions in embedded frames
  }
}
