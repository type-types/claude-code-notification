(() => {
  const api = window.api;
  if (!api?.onGlass || !api.syncGlass) return;

  const root = document.documentElement;
  const selector = '#ctrl, .card';
  const reducedTransparency = matchMedia('(prefers-reduced-transparency: reduce)');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const geometry = /^(transform|translate|rotate|scale|top|right|bottom|left|(?:min|max)?(?:width|height)|inset.*|padding.*|margin.*|border.*radius)$/i;
  const items = new Set();
  const observedAnimations = new WeakSet();
  let available = false;
  let pigment = false;
  let enabled = false;
  let frame = 0;
  let last = '[]';

  function publish(rects) {
    const signature = JSON.stringify(rects);
    if (signature === last) return;
    last = signature;
    api.syncGlass(rects);
  }

  function schedule() {
    if (enabled && !frame) frame = requestAnimationFrame(refresh);
  }

  function movingAnimation(a) {
    if (a.effect?.pseudoElement || a.playState !== 'running') return false;
    const affectsGeometry = a.transitionProperty ? geometry.test(a.transitionProperty.replaceAll('-', '')) :
      a.effect?.getKeyframes().some(key => Object.keys(key).some(property => geometry.test(property)));
    if (affectsGeometry && !observedAnimations.has(a)) {
      observedAnimations.add(a);
      a.finished.then(schedule, schedule);
    }
    return affectsGeometry;
  }

  function moving(el) {
    if (el.matches('.dragging, .free-drag') || el.getAnimations().some(movingAnimation)) return true;
    // These two rows change the outer height while an alert expands or folds.
    for (const row of el.querySelectorAll('.summary > .msg, .summary > .desc')) {
      if (row.getAnimations().some(movingAnimation)) return true;
    }
    return false;
  }

  function refresh() {
    frame = 0;
    if (!enabled) return;
    const rects = [];
    for (const el of items) {
      const inMotion = moving(el);
      if (el.classList.contains('glass-moving') !== inMotion) el.classList.toggle('glass-moving', inMotion);
      if (inMotion) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) continue;
      const s = getComputedStyle(el);
      const opacity = Number(s.opacity);
      if (s.visibility !== 'visible' || !Number.isFinite(opacity) || opacity <= 0) continue;
      const tip = parseFloat(el.dataset.side === 'left' ? s.borderTopRightRadius : s.borderTopLeftRadius);
      const rect = [r.left, r.top, r.width, r.height, Math.min(tip || 0, r.width / 2, r.height / 2), opacity];
      if (root.classList.contains('native-pigment') && el.matches('.card.working:not(.out)')) {
        // 접힌 탭의 화면 안쪽 너비. 왼쪽 도킹은 카드 오른쪽 끝을 그린다.
        const visible = Math.min(r.right, innerWidth) - Math.max(0, r.left);
        if (visible > 0 && visible <= 64) rect.push(el.dataset.side === 'left' ? -visible : visible);
      }
      rects.push(rect);
    }
    publish(rects);
  }

  const sizes = new ResizeObserver(schedule);
  const attributes = new MutationObserver(schedule);
  function watchItems() {
    attributes.disconnect();
    sizes.disconnect();
    for (const el of items) {
      if (!el.isConnected || !enabled) el.classList.remove('glass-moving');
    }
    items.clear();
    if (!enabled) return;
    for (const el of document.querySelectorAll(selector)) {
      items.add(el);
      sizes.observe(el, {box: 'border-box'});
      attributes.observe(el, {attributes:true, attributeFilter:['class','style','data-side','data-near','hidden']});
    }
    schedule();
  }
  // Cards and the panel are direct body children. Their decorative layers don't affect geometry.
  const children = new MutationObserver(watchItems);
  function updateMode() {
    const next = available && !reducedTransparency.matches && !document.hidden;
    root.classList.toggle('native-pigment', next && pigment && !reducedMotion.matches);
    root.classList.toggle('dock-hidden', document.hidden);
    if (next && enabled) schedule();
    if (next === enabled) return;
    enabled = next;
    root.classList.toggle('native-glass', enabled);
    if (enabled) children.observe(document.body, {childList:true});
    else {
      children.disconnect();
      cancelAnimationFrame(frame);
      frame = 0;
      publish([]);
    }
    watchItems();
  }

  function onAnimation(event) {
    if (!enabled || event.pseudoElement) return;
    if (event.target.matches(selector + ', .summary > .msg, .summary > .desc')) schedule();
  }
  for (const type of ['transitionrun','transitionend','transitioncancel','animationstart','animationend','animationcancel']) {
    document.addEventListener(type, onAnimation);
  }
  // Hover pauses a bouncing alert at a stable position without ending its CSS animation.
  for (const type of ['pointerenter','pointerleave']) {
    document.addEventListener(type, event => {
      if (enabled && items.has(event.target) && event.target.matches('.alert')) schedule();
    }, true);
  }
  window.addEventListener('resize', schedule);
  reducedTransparency.addEventListener('change', updateMode);
  reducedMotion.addEventListener('change', updateMode);
  document.addEventListener('visibilitychange', updateMode);
  api.onGlass((value, paint) => {
    available = value === true;
    pigment = paint === true;
    updateMode();
  });
})();
