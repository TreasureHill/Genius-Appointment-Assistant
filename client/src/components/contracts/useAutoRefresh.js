import { useEffect, useRef } from 'react';

// Re-read a page while it is on screen (docs/clients-portal-design.md §9:
// "pages re-read (GET) every 60 s while visible and on focus").
//
//   useAutoRefresh(load, 60000)
//   useAutoRefresh(load, 60000, { enabled: !editing })
//
// * calls fn every `intervalMs` while the tab is visible;
// * pauses while the tab is hidden (no timer runs);
// * calls fn once when the tab becomes visible again or the window gets
//   focus, unless it ran less than `minGapMs` ago (focus + visibilitychange
//   often fire together);
// * never calls fn on mount (the page does its own first load) and never
//   while a previous call is still running (fn may return a promise).
// fn may change on every render: the latest one is always called.

export default function useAutoRefresh(fn, intervalMs = 60000, { enabled = true, minGapMs = 5000 } = {}) {
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    if (!enabled || typeof document === 'undefined') return undefined;
    let timer = null;
    let running = false;
    let lastRun = Date.now();
    let stopped = false;

    const run = async () => {
      if (running || stopped) return;
      running = true;
      lastRun = Date.now();
      try {
        await fnRef.current();
      } catch {
        // The page shows its own errors; a failed background re-read must
        // not stop the next one.
      } finally {
        running = false;
      }
    };

    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const start = () => {
      stop();
      timer = setInterval(() => {
        if (document.visibilityState === 'visible') run();
      }, Math.max(5000, Number(intervalMs) || 60000));
    };

    const onVisible = () => {
      if (document.visibilityState !== 'visible') {
        stop();
        return;
      }
      if (Date.now() - lastRun >= minGapMs) run();
      start();
    };
    const onFocus = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastRun >= minGapMs) run();
    };

    if (document.visibilityState === 'visible') start();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
    return () => {
      stopped = true;
      stop();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
    };
  }, [enabled, intervalMs, minGapMs]);
}
