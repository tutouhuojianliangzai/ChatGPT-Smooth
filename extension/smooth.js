(() => {
  'use strict';

  if (!Element.prototype.checkVisibility || !CSS.supports('content-visibility', 'auto') ||
      !CSS.supports('contain-intrinsic-block-size', 'auto calc(attr(data-cgs-height type(<number>)) / 64 * 1px)')) return;

  const HEIGHT = 'data-cgs-height';
  const TURN = '[data-turn-key], [data-testid^="conversation-turn-"], ' +
    'article[data-turn-id], section[data-turn-id], [data-content-search-turn-key]';
  const UNIT = '[data-chatgpt-search-unit-key], [data-content-search-unit-key]';
  const ANY_ROW = TURN + ', ' + UNIT;
  const ROOT = '[data-thread-find-target="conversation"]';
  const EXCLUDE = 'aside, nav, dialog, [role="dialog"], [inert], [aria-hidden="true"], ' +
    '[data-app-action-timeline-scroll][role="presentation"]';
  const INTERACTIVE = 'textarea, [contenteditable="true"], form, iframe, audio, video, ' +
    'canvas, [aria-busy="true"], [aria-expanded="true"], [data-is-streaming="true"]';
  const nearby = new Set();
  const tracked = new Set();
  const waiting = new Set();
  let timeline = null;
  let scanTimer = 0;
  let widthTimer = 0;
  let lastWidth;

  function restore(el) {
    waiting.delete(el);
    sizes.unobserve(el);
    if (el.hasAttribute(HEIGHT)) el.removeAttribute(HEIGHT);
  }

  function measure(el) {
    if (!widthTimer && tracked.has(el) && !nearby.has(el) && !el.hasAttribute(HEIGHT)) {
      waiting.add(el);
      sizes.observe(el);
    }
  }

  // One size sample per trip off screen. Collect all reads before writes.
  // contentRect excludes borders and padding, like contain-intrinsic-block-size.
  const sizes = new ResizeObserver(entries => {
    const ready = [];
    for (const {target: el, contentRect: box} of entries) {
      if (!waiting.delete(el)) continue;
      sizes.unobserve(el);
      if (!el.isConnected || !el.hasChildNodes() || box.height < 24 || !box.width || el.matches(':focus-within') ||
          el.querySelector(INTERACTIVE) || el.closest(EXCLUDE)) continue;
      const style = getComputedStyle(el);
      if (style.contentVisibility !== 'visible' || style.writingMode !== 'horizontal-tb' ||
          !['block', 'flex', 'grid', 'flow-root'].includes(style.display) ||
          !el.checkVisibility({contentVisibilityAuto: true})) continue;
      ready.push([el, box.height]);
    }
    // Use Blink layout units: typed CSS attr() rounds fractional values
    // in decimal form, which otherwise accumulates across hundreds of rows.
    for (const [el, height] of ready) el.setAttribute(HEIGHT, String(height * 64));
  });

  // scrollMargin extends the look-ahead through nested overflow containers.
  // The browser also has its own safety margin for content-visibility:auto.
  const distance = new IntersectionObserver(entries => {
    for (const {target: el, isIntersecting} of entries) {
      if (!tracked.has(el)) continue;
      if (isIntersecting) {
        nearby.add(el);
        restore(el);
      } else {
        nearby.delete(el);
        measure(el);
      }
    }
  }, {rootMargin: '1400px 0px', scrollMargin: '1400px 0px'});

  // Reflow at native size when the sidebar, a split pane or zoom changes wrapping.
  const widths = new ResizeObserver(([entry]) => {
    const width = entry.contentRect.width;
    const previous = lastWidth;
    lastWidth = width;
    if (previous === undefined || width === previous) return;
    if (!widthTimer) tracked.forEach(restore);
    clearTimeout(widthTimer);
    widthTimer = setTimeout(() => {
      widthTimer = 0;
      tracked.forEach(measure);
    }, 220);
  });

  function sync() {
    scanTimer = 0;
    const root = [...document.querySelectorAll(ROOT)].find(el =>
      !el.closest(EXCLUDE) && el.querySelector(ANY_ROW)
    ) || document.querySelector('main, [role="main"]');

    if (root !== timeline) {
      widths.disconnect();
      timeline = root;
      lastWidth = undefined;
      if (root) widths.observe(root);
    }
    const selector = root?.querySelector(TURN) ? TURN : UNIT;
    const rows = root ? [...root.querySelectorAll(selector)].filter(el =>
      !el.parentElement.closest(selector) && !el.closest(EXCLUDE)
    ) : [];
    // Newer pages group a question and reply together, older pages split them.
    // Never contain the current exchange, even while reading earlier messages.
    const tail = rows.at(-1)?.matches('[data-turn-key], [data-content-search-turn-key]') ? 1 : 2;
    const keep = new Set(rows.slice(0, -tail));
    for (const el of tracked) {
      if (keep.has(el)) continue;
      distance.unobserve(el);
      restore(el);
      nearby.delete(el);
      tracked.delete(el);
    }
    for (const el of keep) {
      if (tracked.has(el)) continue;
      tracked.add(el);
      distance.observe(el);
    }
  }

  function scheduleSync() {
    if (!scanTimer) scanTimer = setTimeout(sync, 90);
  }

  function refresh(el) {
    // A native virtualizer may replace the contents of the same outer
    // wrapper. Recheck it even if it was previously empty and unmarked.
    while (el && !tracked.has(el)) el = el.parentElement?.closest(ANY_ROW);
    if (!el || nearby.has(el) || waiting.has(el)) return;
    restore(el);
    measure(el);
  }

  // Observe structural changes only. Streaming text and typing must never cause
  // a document scan per token. No scroll handler, polling or text extraction.
  const changes = new MutationObserver(records => {
    for (const record of records) {
      const target = record.target;
      const row = target.closest?.(ANY_ROW);
      if (row) {
        refresh(row);
        continue;
      }
      if (scanTimer || target.closest?.('form, [contenteditable="true"], aside, nav')) continue;
      if (timeline && !timeline.isConnected) {
        scheduleSync();
        continue;
      }
      for (const nodes of [record.addedNodes, record.removedNodes]) {
        for (const node of nodes) {
          if (node.nodeType !== 1) continue;
          if (node.matches(ANY_ROW) || node.querySelector(ANY_ROW)) {
            scheduleSync();
            break;
          }
        }
      }
    }
  });
  changes.observe(document.documentElement, {childList: true, subtree: true});
  for (const event of ['load', 'toggle']) {
    document.addEventListener(event, e => refresh(e.target.closest?.(ANY_ROW)), true);
  }
  window.addEventListener('pageshow', scheduleSync);
  sync();
})();
