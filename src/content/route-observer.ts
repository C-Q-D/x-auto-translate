export const SKIPPED_PATH_PREFIXES = ['/messages', '/i/chat', '/compose'] as const;

export function extractPathnameFromRouteKey(routeKey: string): string {
  return routeKey.split(/[?#]/, 1)[0] || '/';
}

export function isSkippedPathname(pathname: string): boolean {
  const normalized = extractPathnameFromRouteKey(pathname).toLowerCase();
  return SKIPPED_PATH_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

export interface RouteEventTarget {
  addEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => void;
  removeEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => void;
}

export interface NavigationApiLike {
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface RouteWindowLike extends RouteEventTarget {
  navigation?: NavigationApiLike;
}

export interface RouteObserverDeps {
  getRouteKey: () => string;
  onRouteChange: (nextRouteKey: string, prevRouteKey: string) => void;
  win?: RouteWindowLike;
  doc?: RouteEventTarget;
  scheduleMicrotask?: (callback: () => void) => void;
}

export interface RouteObserver {
  getCurrentRouteKey: () => string;
  checkNow: () => boolean;
  disconnect: () => void;
}

export function getDefaultRouteWindow(): RouteWindowLike | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }

  const navigation: unknown = 'navigation' in window ? window.navigation : undefined;
  let navigationEvents: NavigationApiLike | undefined;
  if (
    typeof navigation === 'object' &&
    navigation !== null &&
    'addEventListener' in navigation &&
    typeof navigation.addEventListener === 'function' &&
    'removeEventListener' in navigation &&
    typeof navigation.removeEventListener === 'function'
  ) {
    navigationEvents = {
      addEventListener: navigation.addEventListener.bind(navigation),
      removeEventListener: navigation.removeEventListener.bind(navigation),
    };
  }

  return {
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
    navigation: navigationEvents,
  };
}

export function createRouteObserver(deps: RouteObserverDeps): RouteObserver {
  const { win, doc, getRouteKey, onRouteChange, scheduleMicrotask = queueMicrotask } = deps;
  const navigation = win?.navigation;
  let currentRouteKey = getRouteKey();
  let active = true;
  let microtaskQueued = false;

  function checkNow(): boolean {
    if (!active) {
      return false;
    }
    const next = getRouteKey();
    if (next === currentRouteKey) {
      return false;
    }
    const prev = currentRouteKey;
    currentRouteKey = next;
    onRouteChange(next, prev);
    return true;
  }

  function onPopOrHash(): void {
    checkNow();
  }

  function onNavChange(): void {
    checkNow();
  }

  function onDocumentClick(): void {
    if (!active || microtaskQueued) {
      return;
    }
    microtaskQueued = true;
    scheduleMicrotask(() => {
      microtaskQueued = false;
      if (active) {
        checkNow();
      }
    });
  }

  win?.addEventListener('popstate', onPopOrHash);
  win?.addEventListener('hashchange', onPopOrHash);
  navigation?.addEventListener?.('currententrychange', onNavChange);
  doc?.addEventListener('click', onDocumentClick, true);

  return {
    getCurrentRouteKey: () => currentRouteKey,
    checkNow,
    disconnect: () => {
      if (!active) {
        return;
      }
      active = false;
      win?.removeEventListener('popstate', onPopOrHash);
      win?.removeEventListener('hashchange', onPopOrHash);
      navigation?.removeEventListener?.('currententrychange', onNavChange);
      doc?.removeEventListener('click', onDocumentClick, true);
    },
  };
}
