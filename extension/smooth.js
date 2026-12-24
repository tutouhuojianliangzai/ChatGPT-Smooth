(() => {
  'use strict';

  if (!Element.prototype.checkVisibility || !CSS.supports('content-visibility', 'auto') ||
      !CSS.supports('contain-intrinsic-block-size', 'auto calc(attr(data-cgs-height type(<number>)) / 64 * 1px)')) return;

  const HEIGHT = 'data-cgs-height';
  const TURN = '[data-turn-key], [data-testid^="conversation-turn-"], ' +
    'article[data-turn-id], section[data-turn-id], [data-content-search-turn-key]';
  const UNIT = '[data-chatgpt-search-unit-key], [data-content-search-unit-key]';
  const ROW = TURN + ', ' + UNIT;
  const ROOT = '[data-thread-find-target="conversation"]';
  const BODY = '[data-markdown-text-style="assistant-message"], .markdown';
  const EXCLUDE = 'aside, nav, dialog, [role="dialog"], [inert], [aria-hidden="true"], ' +
    '[data-app-action-timeline-scroll][role="presentation"]';
  const STREAMING = '[data-is-streaming="true"], .result-streaming';
  const BUSY = '[aria-busy="true"], ' + STREAMING;
  const PROTECTED = 'textarea, [contenteditable]:not([contenteditable="false"]), form, iframe, ' +
    'object, embed, audio, video, canvas, details, [aria-expanded="true"], ' + BUSY;
  const BLOCK = 'p, pre, div, figure, blockquote, ul, ol, section, article';
  const GROUP = 'div, section, article';
  const SPLIT_HEIGHT = 1800;
  const QUIET_MS = 800;

  const rows = new Map();
  const tracked = new Set();
  const far = new Set();
  const pending = new Set();
  let settleTimer = 0;
  let timeline = null;
  let scanTimer = 0;
  let widthTimer = 0;
  let lastWidth;

  // The browser owns the text, selection and scroll position. Never detach,
  // wrap, clone or resize a message or enter an embedded document.
  function restore(el) {
    pending.delete(el);
    sizes.unobserve(el);
    if (el.hasAttribute(HEIGHT)) el.removeAttribute(HEIGHT);
  }

  function measure(el) {
    if (!widthTimer && far.has(el) && !el.hasAttribute(HEIGHT)) sizes.observe(el);
  }

  function heightUnits(el, style, height) {
    // At fractional zoom ResizeObserver truncates to 1/64 CSS px. Recover
    // the missing fraction from the border box, but reject transforms,
    // horizontal scrollbars or other differences larger than one unit.
    const outer = el.getBoundingClientRect().height / (el.currentCSSZoom || 1);
    const inner = outer - parseFloat(style.borderTopWidth) - parseFloat(style.borderBottomWidth)
      - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    if (inner > height && inner - height <= 1 / 64) {
      // A small fraction of one unit prevents decimal serialization from
      // rounding the recovered size down a second time.
      return inner * 64 + 0.0625;
    }
    return height * 64;
  }

  const sizes = new ResizeObserver(entries => {
    const ready = [];
    for (const {target: el, contentRect: box} of entries) {
      sizes.unobserve(el);
      if (!far.has(el) || widthTimer || !el.isConnected || !el.hasChildNodes() ||
          box.height < 24 || !box.width || el.matches(':focus-within') ||
          el.closest(EXCLUDE) || el.closest(PROTECTED) || el.querySelector(PROTECTED)) continue;
      if (el.localName === 'p' && !el.firstElementChild && box.height < 40) continue;
      if ([...el.querySelectorAll('img')].some(img => !img.complete)) continue;
      const style = getComputedStyle(el);
      if (style.contentVisibility !== 'visible' || style.writingMode !== 'horizontal-tb' ||
          !['block', 'flex', 'grid', 'flow-root'].includes(style.display) ||
          ['sticky', 'absolute', 'fixed'].includes(style.position) ||
          !el.checkVisibility({contentVisibilityAuto: true, visibilityProperty: true})) continue;
      // Containment creates a formatting context. A plain block whose child
      // margins collapse through it would change height when that happens.
      if (!rows.has(el) && style.display === 'block' && style.overflowY === 'visible' &&
          el.firstElementChild && !el.matches('p, pre') &&
          !['flex', 'grid'].includes(getComputedStyle(el.parentElement).display) &&
          (parseFloat(getComputedStyle(el.firstElementChild).marginTop) ||
           parseFloat(getComputedStyle(el.lastElementChild).marginBottom))) continue;
      ready.push([el, heightUnits(el, style, box.height)]);
    }
    // Preserve fractional heights in Blink layout units. Finish reads before writes.
    for (const [el, units] of ready) el.setAttribute(HEIGHT, String(units));
  });

  // Reveal immediately on approach. Coalesce the work on the trailing edge
  // of a fast scroll rather than causing a reflow on every passing block.
  const distance = new IntersectionObserver(entries => {
    for (const {target: el, isIntersecting} of entries) {
      if (!tracked.has(el)) continue;
      if (isIntersecting) {
        far.delete(el);
        restore(el);
      } else {
        far.add(el);
        pending.add(el);
      }
    }
    if (pending.size) {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        pending.forEach(measure);
        pending.clear();
      }, 90);
    }
  }, {rootMargin: '1000px 0px', scrollMargin: '1000px 0px'});

  function reconcile(state, next) {
    for (const el of state.targets) {
      if (next.has(el)) continue;
      tracked.delete(el);
      distance.unobserve(el);
      far.delete(el);
      restore(el);
    }
    for (const el of next) {
      if (state.targets.has(el)) continue;
      tracked.add(el);
      distance.observe(el);
    }
    state.targets = next;
  }

  // A markdown root can have several transparent shells before the actual
  // column. Stop at each independent block, including the outer scroller of
  // a table/code sample or a picture container. Never contain a table cell.
  function blocks(parent, next, depth = 0) {
    if (depth > 12) return;
    for (const el of parent.children) {
      if (!el.matches(BLOCK) || el.matches(PROTECTED) || el.matches(EXCLUDE)) continue;
      if (el.querySelector(PROTECTED)) {
        if (el.matches(GROUP)) blocks(el, next, depth + 1);
        continue;
      }
      if (el.matches(GROUP) && el.firstElementChild) {
        // Keep a single media widget intact. Recurse through large wrappers
        // even when their contents are all plain text and there is no iframe.
        const media = el.querySelector('table, pre, img, picture');
        if (!media || el.querySelector('h1, h2, h3, p + p') ||
            el.querySelectorAll('table, pre, img').length > 1) {
          const prev = next.size;
          blocks(el, next, depth + 1);
          if (next.size > prev) continue;
        }
      }
      next.add(el);
    }
  }

  function plan(row, state) {
    state.timer = 0;
    if (!row.isConnected || !rows.has(row)) return;
    const next = new Set();
    if (!row.closest(EXCLUDE) && !row.closest(BUSY) && !row.querySelector(STREAMING)) {
      if (!state.large && !state.recent && !row.querySelector(PROTECTED)) {
        next.add(row);
      } else if (state.large || !state.recent) {
        const bodies = [...row.querySelectorAll(BODY)].filter(el =>
          !el.parentElement.closest(BODY) && !el.closest(PROTECTED));
        if (bodies.length) {
          for (const body of bodies) blocks(body, next);
        } else {
          blocks(row, next);
        }
      }
    }
    reconcile(state, next);
  }

  function queue(row, state) {
    clearTimeout(state.timer);
    if (row.matches(BUSY)) {
      if (state.targets.size) reconcile(state, new Set());
      return;
    }
    // No scan on each streamed token. A recent reply can only be optimized
    // in parts after it has settled, never as a whole.
    if (state.recent && !state.large) {
      if (state.targets.size) reconcile(state, new Set());
      return;
    }
    state.timer = setTimeout(() => plan(row, state), state.recent ? QUIET_MS : 100);
  }

  const rowSizes = new ResizeObserver(entries => {
    for (const {target: row, contentRect} of entries) {
      const state = rows.get(row);
      if (!state) continue;
      const large = contentRect.height >= SPLIT_HEIGHT;
      if (large === state.large) continue;
      const first = state.large === undefined;
      state.large = large;
      if (first && !state.recent) plan(row, state);
      else queue(row, state);
    }
  });

  function reflow() {
    if (!far.size) return;
    if (!widthTimer) far.forEach(restore);
    clearTimeout(widthTimer);
    widthTimer = setTimeout(() => {
      widthTimer = 0;
      far.forEach(measure);
    }, 220);
  }

  const widths = new ResizeObserver(([entry]) => {
    const width = entry.contentRect.width;
    if (lastWidth !== undefined && lastWidth !== width) reflow();
    lastWidth = width;
  });

  function sync() {
    scanTimer = 0;
    const root = [...document.querySelectorAll(ROOT)].find(el =>
      !el.closest(EXCLUDE) && el.querySelector(ROW)
    ) || document.querySelector('main, [role="main"]');

    if (root !== timeline) {
      widths.disconnect();
      timeline = root;
      lastWidth = undefined;
      if (root) widths.observe(root);
    }
    const selector = root?.querySelector(TURN) ? TURN : UNIT;
    const active = root ? [...root.querySelectorAll(selector)].filter(el =>
      !el.parentElement.closest(selector) && !el.closest(EXCLUDE)
    ) : [];
    const tail = active.at(-1)?.matches('[data-turn-key], [data-content-search-turn-key]') ? 1 : 2;
    const keep = new Set(active);
    for (const [row, state] of rows) {
      if (keep.has(row)) continue;
      clearTimeout(state.timer);
      rowSizes.unobserve(row);
      reconcile(state, new Set());
      rows.delete(row);
    }
    active.forEach((row, index) => {
      const recent = index >= active.length - tail;
      let state = rows.get(row);
      if (!state) {
        state = {targets: new Set(), timer: 0};
        rows.set(row, state);
        rowSizes.observe(row);
      }
      if (state.recent === recent) return;
      state.recent = recent;
      if (state.large !== undefined) queue(row, state);
    });
  }

  function scheduleSync() {
    if (!scanTimer) scanTimer = setTimeout(sync, 80);
  }

  // Invalidate only the affected block. Native windowing may keep a turn
  // element alive and replace everything inside it.
  function invalidate(el) {
    for (let target = el; target; target = target.parentElement) {
      if (tracked.has(target)) {
        if (far.has(target)) {
          restore(target);
          measure(target);
        }
        break;
      }
      if (rows.has(target)) break;
    }
  }

  const changes = new MutationObserver(records => {
    const dirty = new Set();
    for (const record of records) {
      const el = record.target.nodeType === 1 ? record.target : record.target.parentElement;
      if (!el) continue;
      let row = el.closest(ROW);
      if (row) {
        while (row && !rows.has(row)) row = row.parentElement?.closest(ROW);
        if (!row) continue;
        const state = rows.get(row);
        if (state.targets.size) invalidate(el);
        if (state.recent && !state.large) continue;
        if (record.type !== 'characterData' || state.recent) dirty.add(row);
        continue;
      }
      if (scanTimer || record.type !== 'childList' ||
          el.closest('form, [contenteditable="true"], aside, nav')) continue;
      if (timeline && !timeline.isConnected) {
        scheduleSync();
        continue;
      }
      for (const nodes of [record.addedNodes, record.removedNodes]) {
        for (const node of nodes) {
          if (node.nodeType === 1 && (node.matches(ROW) || node.querySelector(ROW))) {
            scheduleSync();
            break;
          }
        }
      }
    }
    for (const row of dirty) queue(row, rows.get(row));
  });
  changes.observe(document.documentElement, {
    subtree: true, childList: true, characterData: true,
    attributeFilter: ['aria-expanded', 'aria-busy', 'data-is-streaming', 'contenteditable']
  });
  for (const event of ['load', 'error', 'toggle']) {
    document.addEventListener(event, e => {
      if (!(e.target instanceof Element)) return;
      invalidate(e.target);
    }, true);
  }
  document.fonts?.addEventListener('loadingdone', reflow);
  window.addEventListener('pageshow', scheduleSync);
  sync();
})();
