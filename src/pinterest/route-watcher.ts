type UrlChangeListener = (urlObject: { readonly url: string }) => void;

type UrlChangeCapableWindow = Window & {
  readonly onurlchange: null;
  addEventListener(type: 'urlchange', listener: UrlChangeListener): void;
  removeEventListener(type: 'urlchange', listener: UrlChangeListener): void;
};

type PatchedMethodRecord =
  | { installed: false }
  | {
      installed: true;
      original: History['pushState'];
      patched: History['pushState'];
      hadOwn: boolean;
      ownDescriptor: PropertyDescriptor | undefined;
    };

interface HistoryPatchState {
  history: History;
  push: PatchedMethodRecord;
  replace: PatchedMethodRecord;
  listeners: Set<() => void>;
}

const historyPatchRegistry = new WeakMap<Window, HistoryPatchState>();

function isUrlChangeCapableWindow(win: Window): win is UrlChangeCapableWindow {
  const holder: { readonly onurlchange?: unknown } = win;
  let onUrlChangeVal: unknown;
  try {
    onUrlChangeVal = holder.onurlchange;
  } catch {
    return false;
  }
  return (
    onUrlChangeVal === null &&
    typeof win.addEventListener === 'function' &&
    typeof win.removeEventListener === 'function'
  );
}

function getLocationHref(win: Window): string {
  try {
    return win.location?.href ?? '';
  } catch {
    return '';
  }
}

function resolveCandidateUrl(win: Window, eventUrl?: string): string {
  const currentHref = getLocationHref(win);
  if (typeof eventUrl === 'string' && eventUrl.length > 0) {
    try {
      return currentHref ? new URL(eventUrl, currentHref).href : new URL(eventUrl).href;
    } catch {
      return '';
    }
  }
  return currentHref;
}

function wrapHistoryMethod(
  original: History['pushState'],
  notify: () => void,
): History['pushState'] {
  return function wrappedHistoryMethod(
    this: History,
    ...args: Parameters<History['pushState']>
  ): ReturnType<History['pushState']> {
    const result = original.apply(this, args);
    notify();
    return result;
  };
}

function installHistoryMethod(
  history: History,
  key: 'pushState' | 'replaceState',
  notify: () => void,
): PatchedMethodRecord {
  let original: unknown;
  try {
    original = history[key];
  } catch {
    return { installed: false };
  }
  if (typeof original !== 'function') {
    return { installed: false };
  }

  const originalFn = original as History['pushState'];
  let hadOwn = false;
  let ownDescriptor: PropertyDescriptor | undefined;
  try {
    hadOwn = Object.prototype.hasOwnProperty.call(history, key);
    ownDescriptor = hadOwn ? Object.getOwnPropertyDescriptor(history, key) : undefined;
  } catch {
    hadOwn = false;
    ownDescriptor = undefined;
  }

  const patched = wrapHistoryMethod(originalFn, notify);
  let installed = false;

  try {
    history[key] = patched;
    installed = history[key] === patched;
  } catch {
    installed = false;
  }

  if (!installed) {
    return { installed: false };
  }

  return { installed: true, original: originalFn, patched, hadOwn, ownDescriptor };
}

function restoreHistoryMethod(
  history: History,
  key: 'pushState' | 'replaceState',
  record: PatchedMethodRecord,
): void {
  if (!record.installed) {
    return;
  }
  let current: unknown;
  try {
    current = history[key];
  } catch {
    return;
  }
  if (current !== record.patched) {
    return;
  }

  try {
    if (record.hadOwn && record.ownDescriptor) {
      Object.defineProperty(history, key, record.ownDescriptor);
      return;
    }
    const proto = Object.getPrototypeOf(history) as Partial<History> | null;
    if (proto !== null && proto[key] === record.original) {
      Reflect.deleteProperty(history, key);
      return;
    }
    history[key] = record.original;
  } catch {
    try {
      history[key] = record.original;
    } catch {
      // Leave method as-is if history became frozen/read-only.
    }
  }
}

function attachHistoryWatcher(win: Window, listener: () => void): void {
  let history: History | undefined;
  try {
    history = win.history;
  } catch {
    return;
  }
  if (!history) {
    return;
  }

  let state = historyPatchRegistry.get(win);
  if (!state) {
    const listeners = new Set<() => void>();
    const notify = (): void => {
      for (const cb of Array.from(listeners)) {
        try {
          cb();
        } catch {
          // Isolate listener errors so navigation and sibling watchers succeed.
        }
      }
    };
    const push = installHistoryMethod(history, 'pushState', notify);
    const replace = installHistoryMethod(history, 'replaceState', notify);
    state = { history, push, replace, listeners };
    historyPatchRegistry.set(win, state);
  }

  state.listeners.add(listener);
}

function detachHistoryWatcher(win: Window, listener: () => void): void {
  const state = historyPatchRegistry.get(win);
  if (!state) {
    return;
  }
  state.listeners.delete(listener);
  if (state.listeners.size > 0) {
    return;
  }

  historyPatchRegistry.delete(win);
  restoreHistoryMethod(state.history, 'pushState', state.push);
  restoreHistoryMethod(state.history, 'replaceState', state.replace);
}

export function watchRouteChanges(
  win: Window,
  onChange: (newUrl: string, oldUrl: string) => void,
): () => void {
  let lastUrl = getLocationHref(win);
  let unsubscribed = false;

  const emit = (eventUrl?: string): void => {
    if (unsubscribed) {
      return;
    }
    const nextUrl = resolveCandidateUrl(win, eventUrl);
    if (!nextUrl || nextUrl === lastUrl) {
      return;
    }
    const oldUrl = lastUrl;
    lastUrl = nextUrl;
    try {
      onChange(nextUrl, oldUrl);
    } catch {
      // Isolate callback throws.
    }
  };

  const onPopState = (): void => {
    emit();
  };
  const onHashChange = (): void => {
    emit();
  };
  const onHistoryChange = (): void => {
    emit();
  };
  const onUrlChange: UrlChangeListener = (info) => {
    const url =
      typeof info === 'object' && info !== null && typeof info.url === 'string'
        ? info.url
        : undefined;
    emit(url);
  };

  let urlChangeTarget: UrlChangeCapableWindow | null = null;
  if (isUrlChangeCapableWindow(win)) {
    urlChangeTarget = win;
    urlChangeTarget.addEventListener('urlchange', onUrlChange);
  }

  win.addEventListener('popstate', onPopState);
  win.addEventListener('hashchange', onHashChange);
  attachHistoryWatcher(win, onHistoryChange);

  return (): void => {
    if (unsubscribed) {
      return;
    }
    unsubscribed = true;

    if (urlChangeTarget) {
      urlChangeTarget.removeEventListener('urlchange', onUrlChange);
      urlChangeTarget = null;
    }
    win.removeEventListener('popstate', onPopState);
    win.removeEventListener('hashchange', onHashChange);
    detachHistoryWatcher(win, onHistoryChange);
  };
}
