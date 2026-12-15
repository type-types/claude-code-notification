const Placement = (() => {
  const edge = 32;
  const sampleWindow = 100;
  const flights = new WeakMap();

  function begin(down) {
    const points = [];
    let lastMotion = down.timeStamp;

    function sample(event) {
      const point = { x: event.clientX, y: event.clientY, time: event.timeStamp };
      const previous = points[points.length - 1];
      if (previous && point.time < previous.time) return;
      if (previous && (point.x !== previous.x || point.y !== previous.y)) lastMotion = point.time;
      points.push(point);
      // Keep one point before the cutoff to interpolate the start of the last 100ms.
      while (points.length > 2 && points[1].time <= point.time - sampleWindow) points.shift();
    }

    function release(event, viewportWidth) {
      sample(event);
      const end = points[points.length - 1];
      if (end.x <= edge) return 'left';
      if (end.x >= viewportWidth - edge) return 'right';
      if (end.time - lastMotion > 65) return 'float';

      let start = points[0];
      const cutoff = end.time - sampleWindow;
      if (start.time < cutoff) {
        const next = points[1];
        const ratio = (cutoff - start.time) / (next.time - start.time);
        start = { time: cutoff, x: start.x + ratio * (next.x - start.x), y: start.y + ratio * (next.y - start.y) };
      }
      const dx = end.x - start.x;
      const speed = Math.abs(dx) / Math.max(12, end.time - start.time);
      if (Math.abs(dx) < 28 || speed < 0.65) return 'float';

      let verticalTravel = 0;
      let y = start.y;
      for (let i = 1; i < points.length; i++) {
        verticalTravel += Math.abs(points[i].y - y);
        y = points[i].y;
      }
      if (Math.abs(dx) < verticalTravel * 1.5) return 'float';
      // A deliberate reversal just before release cancels the earlier throw.
      for (let i = points.length - 2; i >= 0; i--) {
        const finalDx = end.x - points[i].x;
        if (Math.abs(finalDx) < 5) continue;
        if (Math.sign(finalDx) !== Math.sign(dx)) return 'float';
        break;
      }
      return dx < 0 ? 'left' : 'right';
    }

    sample(down);
    return { sample, release };
  }

  function stop(element) {
    const flight = flights.get(element);
    if (flight) {
      flights.delete(element);
      flight.cancel();
    }
  }

  function fly(element, startRect, onFinish) {
    stop(element);
    if (element.ownerDocument.defaultView.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const end = element.getBoundingClientRect();
    // Anchor the visible edge when some of the destination card is outside the screen.
    const fromLeft = element.dataset.side === 'left' || end.left < 0;
    const dx = fromLeft ? startRect.right - end.right : startRect.left - end.left;
    const dy = (startRect.top + startRect.bottom - end.top - end.bottom) / 2;
    const distance = Math.hypot(dx, dy);
    if (distance < 1) return;
    const flight = element.animate(
      [{ translate: dx + 'px ' + dy + 'px' }, { translate: '0px 0px' }],
      { duration: Math.min(380, 175 + distance * 0.20), easing: 'cubic-bezier(.18,.76,.28,1)' }
    );
    flights.set(element, flight);
    const finished = () => {
      if (flights.get(element) === flight) flights.delete(element);
    };
    flight.onfinish = () => {
      finished();
      onFinish?.();
    };
    flight.oncancel = finished;
  }

  return { begin, fly, stop };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = Placement;
