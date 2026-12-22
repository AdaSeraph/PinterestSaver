// @vitest-environment happy-dom
import { Window as HappyWindow } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchRouteChanges } from '../../src/pinterest/route-watcher';

const createdWindows: HappyWindow[] = [];

function makeWindow(url = 'https://www.pinterest.com/'): Window {
  const win = new HappyWindow({ url });
  createdWindows.push(win);
  return win as unknown as Window;
}

afterEach(() => {
  while (createdWindows.length > 0) {
    createdWindows.pop()?.happyDOM.close();
  }
});

describe('watchRouteChanges', () => {
  it('detects window.onurlchange === null, resolves relative urls, dedups with pushState, and removes listener cleanly', () => {
    const win = makeWindow('https://www.pinterest.com/alice/');
    Object.defineProperty(win, 'onurlchange', {
      value: null,
      configurable: true,
      writable: true,
    });

    const addSpy = vi.spyOn(win, 'addEventListener');
    const removeSpy = vi.spyOn(win, 'removeEventListener');
    const onChange = vi.fn();

    const stop = watchRouteChanges(win, onChange);
    expect(addSpy.mock.calls.some(([type]) => type === 'urlchange')).toBe(true);

    // urlchange with relative url + pushState to same url fires once.
    win.dispatchEvent(Object.assign(new Event('urlchange'), { url: '/pin/12345/' }));
    win.history.pushState({}, '', '/pin/12345/');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(
      'https://www.pinterest.com/pin/12345/',
      'https://www.pinterest.com/alice/',
    );

    stop();
    expect(removeSpy.mock.calls.some(([type]) => type === 'urlchange')).toBe(true);

    win.dispatchEvent(Object.assign(new Event('urlchange'), { url: '/pin/67890/' }));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('skips urlchange listener when window.onurlchange is undefined', () => {
    const win = makeWindow('https://www.pinterest.com/');
    const addSpy = vi.spyOn(win, 'addEventListener');
    const stop = watchRouteChanges(win, vi.fn());

    expect(addSpy.mock.calls.some(([type]) => type === 'urlchange')).toBe(false);
    stop();
  });

  it('handles pushState/replaceState relative URLs, preserves this/args/return value, propagates native throws, and isolates callback throws', () => {
    const win = makeWindow('https://www.pinterest.com/alice/ceramics/');
    const sentinel = { ok: true };
    const calls: Array<{ ctx: History; args: unknown[] }> = [];
    const origPush = win.history.pushState;

    const customPush: History['pushState'] = function customPushImpl(this: History, ...args) {
      calls.push({ ctx: this, args });
      if (args[2] === '/boom/') {
        throw new Error('native-boom');
      }
      origPush.apply(this, args);
      return sentinel as unknown as void;
    };
    win.history.pushState = customPush;

    const events: Array<[string, string]> = [];
    const stopA = watchRouteChanges(win, () => {
      throw new Error('callback-boom');
    });
    const stopB = watchRouteChanges(win, (next, prev) => {
      events.push([next, prev]);
    });

    const ret = win.history.pushState({ id: 1 }, 'title', '/pin/111/') as unknown;
    expect(ret).toBe(sentinel);
    expect(calls[0]?.ctx).toBe(win.history);
    expect(calls[0]?.args).toEqual([{ id: 1 }, 'title', '/pin/111/']);

    win.history.replaceState({}, '', '?q=art');
    win.history.replaceState({}, '', '#sec');
    win.history.pushState({}, '', '../other/');
    // 2-arg pushState with unchanged URL should not emit.
    win.history.pushState({ same: true }, '');

    expect(() => win.history.pushState({}, '', '/boom/')).toThrow('native-boom');

    expect(events).toEqual([
      ['https://www.pinterest.com/pin/111/', 'https://www.pinterest.com/alice/ceramics/'],
      ['https://www.pinterest.com/pin/111/?q=art', 'https://www.pinterest.com/pin/111/'],
      ['https://www.pinterest.com/pin/111/?q=art#sec', 'https://www.pinterest.com/pin/111/?q=art'],
      ['https://www.pinterest.com/pin/other/', 'https://www.pinterest.com/pin/111/?q=art#sec'],
    ]);

    stopA();
    stopB();
    expect(win.history.pushState).toBe(customPush);
  });

  it('ref-counts multiple watchers and restores prototype inheritance cleanly on final unsubscribe', () => {
    const win = makeWindow('https://www.pinterest.com/');
    const protoPush = Object.getPrototypeOf(win.history).pushState as History['pushState'];
    const protoReplace = Object.getPrototypeOf(win.history).replaceState as History['replaceState'];
    expect(Object.prototype.hasOwnProperty.call(win.history, 'pushState')).toBe(false);

    const a = vi.fn();
    const b = vi.fn();
    const stopA = watchRouteChanges(win, a);
    const stopB = watchRouteChanges(win, b);

    win.history.pushState({}, '', '/a/');
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);

    stopA();
    win.history.pushState({}, '', '/b/');
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);

    stopB();
    stopB(); // idempotent double unsubscribe
    expect(Object.prototype.hasOwnProperty.call(win.history, 'pushState')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(win.history, 'replaceState')).toBe(false);
    expect(win.history.pushState).toBe(protoPush);
    expect(win.history.replaceState).toBe(protoReplace);

    // Re-subscribing after full restore works cleanly.
    const c = vi.fn();
    const stopC = watchRouteChanges(win, c);
    win.history.pushState({}, '', '/c/');
    expect(c).toHaveBeenCalledTimes(1);
    stopC();
    expect(Object.prototype.hasOwnProperty.call(win.history, 'pushState')).toBe(false);
  });

  it('preserves third-party pushState wrapper while independently restoring replaceState', () => {
    const win = makeWindow('https://www.pinterest.com/');
    const protoReplace = Object.getPrototypeOf(win.history).replaceState as History['replaceState'];
    const onChangeA = vi.fn();
    const stopA = watchRouteChanges(win, onChangeA);

    const wrappedByUs = win.history.pushState;
    const thirdPartyCalls: string[] = [];
    const thirdPartyPush: History['pushState'] = function thirdParty(this: History, ...args) {
      thirdPartyCalls.push(String(args[2] ?? ''));
      return wrappedByUs.apply(this, args);
    };
    win.history.pushState = thirdPartyPush;

    stopA();
    expect(win.history.pushState).toBe(thirdPartyPush);
    expect(Object.prototype.hasOwnProperty.call(win.history, 'replaceState')).toBe(false);
    expect(win.history.replaceState).toBe(protoReplace);

    win.history.pushState({}, '', '/after-a/');
    expect(thirdPartyCalls).toEqual(['/after-a/']);
    expect(onChangeA).not.toHaveBeenCalled();

    const onChangeB = vi.fn();
    const stopB = watchRouteChanges(win, onChangeB);
    win.history.pushState({}, '', '/with-b/');
    expect(thirdPartyCalls).toEqual(['/after-a/', '/with-b/']);
    expect(onChangeB).toHaveBeenCalledTimes(1);
    stopB();
    expect(win.history.pushState).toBe(thirdPartyPush);
  });

  it('handles popstate, hashchange, A -> B -> A revisits, re-entrant navigation, multi-window isolation, and frozen history', () => {
    const win1 = makeWindow('https://www.pinterest.com/a/');
    const win2 = makeWindow('https://www.pinterest.com/other/');
    const events1: Array<[string, string]> = [];
    const events2: Array<[string, string]> = [];

    const stop1 = watchRouteChanges(win1, (next, prev) => {
      events1.push([next, prev]);
      if (next === 'https://www.pinterest.com/b/') {
        win1.history.pushState({}, '', '/c/');
      }
    });
    const stop2 = watchRouteChanges(win2, (next, prev) => {
      events2.push([next, prev]);
    });

    win1.history.pushState({}, '', '/b/');
    win1.history.pushState({}, '', '/a/');
    win1.history.back();
    win1.history.forward();
    win1.location.hash = '#top';
    win1.dispatchEvent(new HashChangeEvent('hashchange'));

    expect(events1).toContainEqual([
      'https://www.pinterest.com/b/',
      'https://www.pinterest.com/a/',
    ]);
    expect(events1).toContainEqual([
      'https://www.pinterest.com/c/',
      'https://www.pinterest.com/b/',
    ]);
    expect(events1).toContainEqual([
      'https://www.pinterest.com/a/',
      'https://www.pinterest.com/c/',
    ]);
    expect(events1).toContainEqual([
      'https://www.pinterest.com/a/#top',
      'https://www.pinterest.com/a/',
    ]);
    expect(events2).toEqual([]);

    stop1();
    stop2();

    // Frozen/read-only history degrades gracefully without throwing.
    const win3 = makeWindow('https://www.pinterest.com/');
    Object.defineProperty(win3.history, 'pushState', {
      value: win3.history.pushState,
      writable: false,
      configurable: false,
    });
    const stop3 = watchRouteChanges(win3, vi.fn());
    stop3();
  });

  it('emits on explicit PopStateEvent after location change', () => {
    const win = makeWindow('https://www.pinterest.com/start/');
    const onChange = vi.fn();
    const stop = watchRouteChanges(win, onChange);

    win.history.replaceState({}, '', '/next/');
    expect(onChange).toHaveBeenCalledTimes(1);

    win.location.href = 'https://www.pinterest.com/popped/';
    win.dispatchEvent(new PopStateEvent('popstate'));
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith(
      'https://www.pinterest.com/popped/',
      'https://www.pinterest.com/next/',
    );
    stop();
  });

  it('R1-R4: survives throwing onurlchange/history getters, missing history methods, and skips malformed urlchange', () => {
    const winThrowingUrlChange = makeWindow('https://www.pinterest.com/');
    Object.defineProperty(winThrowingUrlChange, 'onurlchange', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
    const stopA = watchRouteChanges(winThrowingUrlChange, vi.fn());
    stopA();

    const winEmptyHistory = makeWindow('https://www.pinterest.com/');
    Object.defineProperty(winEmptyHistory, 'history', {
      configurable: true,
      value: {},
    });
    const stopB = watchRouteChanges(winEmptyHistory, vi.fn());
    expect(typeof winEmptyHistory.history.pushState).toBe('undefined');
    expect(typeof winEmptyHistory.history.replaceState).toBe('undefined');
    stopB();

    const winThrowingPush = makeWindow('https://www.pinterest.com/');
    Object.defineProperty(winThrowingPush.history, 'pushState', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
    const stopC = watchRouteChanges(winThrowingPush, vi.fn());
    stopC();

    const winThrowOnUnsub = makeWindow('https://www.pinterest.com/');
    const stopD = watchRouteChanges(winThrowOnUnsub, vi.fn());
    Object.defineProperty(winThrowOnUnsub.history, 'pushState', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
    expect(() => stopD()).not.toThrow();

    const winBadUrl = makeWindow('https://www.pinterest.com/');
    Object.defineProperty(winBadUrl, 'onurlchange', {
      value: null,
      configurable: true,
      writable: true,
    });
    const onBadUrl = vi.fn();
    const stopE = watchRouteChanges(winBadUrl, onBadUrl);
    winBadUrl.dispatchEvent(Object.assign(new Event('urlchange'), { url: 'http://[::1' }));
    expect(onBadUrl).not.toHaveBeenCalled();
    stopE();
  });
});
