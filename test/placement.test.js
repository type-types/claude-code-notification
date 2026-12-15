const test = require('node:test');
const assert = require('node:assert/strict');
const Placement = require('../src/renderer/dock/placement');

function point([timeStamp, clientX, clientY]) {
  return { timeStamp, clientX, clientY };
}

function drop(path, origin) {
  const gesture = Placement.begin(point(path[0]), origin);
  for (const movement of path.slice(1, -1)) gesture.sample(point(movement));
  return gesture.release(point(path[path.length - 1]), 1000);
}

test('a deliberate short horizontal throw docks from either half of the screen', () => {
  assert.equal(drop([[0, 700, 100], [20, 676, 104], [42, 645, 107], [45, 645, 107]]), 'left');
  assert.equal(drop([[0, 250, 100], [20, 278, 102], [42, 310, 106], [45, 310, 106]]), 'right');
});

test('pulling out a dock card leaves it floating unless released with a deliberate throw', () => {
  for (const origin of ['left', 'right']) {
    const x = n => origin === 'left' ? n : 1000 - n;
    // The card may already be open when the user grabs it away from the tab.
    for (const grab of [12, 145]) {
      const pull = (samples) => drop(samples.map(([t, d]) => [t, x(grab + d), 110]), origin);
      assert.equal(pull([[0,0], [14,30], [30,72], [42,88]]), 'float');
      assert.equal(pull([[0,0], [44,107], [77,178], [98,238]]), 'float');
      assert.equal(pull([[0,0], [80,90], [160,184], [226,261]]), 'float');
      assert.equal(pull([[0,0], [40,94], [86,196], [119,270]]), origin === 'left' ? 'right' : 'left');
      assert.equal(pull([[0,0], [47,153], [84,267], [139,267]]), 'float');
    }
  }
});

test('floating cards ignore short or moderate strokes and accept a deliberate release', () => {
  for (const direction of [-1, 1]) {
    const swipe = samples => drop(samples.map(([t, d]) => [t, 490 + direction * d, 100]), 'float');
    assert.equal(swipe([[0,0], [18,22], [35,39]]), 'float');
    assert.equal(swipe([[0,0], [38,28], [87,65]]), 'float');
    assert.equal(swipe([[0,0], [26,35], [52,75]]), direction < 0 ? 'left' : 'right');
  }
});

test('slow placement, a pause, vertical travel, and reversal leave the card floating', () => {
  const paths = [
    [[0, 500, 200], [100, 525, 200], [220, 548, 200]],
    [[0, 500, 200], [15, 560, 200], [90, 560, 200]],
    [[0, 500, 100], [10, 525, 180], [35, 550, 100]],
    [[0, 500, 100], [15, 580, 100], [28, 558, 100]],
    [[0, 500, 100], [1100, 545, 100]],
  ];
  for (const path of paths) assert.equal(drop(path), 'float');
});

test('only the recent movement contributes to a throw', () => {
  assert.equal(drop([[0, 230, 100], [400, 400, 650], [430, 458, 650], [455, 505, 650]]), 'right');
});

test('dropping within 32px of either edge or beyond the viewport docks even after pausing', () => {
  for (const [x, side] of [[-10, 'left'], [32, 'left'], [33, 'float'], [967, 'float'], [968, 'right'], [1090, 'right']]) {
    assert.equal(drop([[0, 510, 200], [800, x, 200], [1800, x, 200]]), side);
  }
});

function flightTarget(left, right, side, reduced = false) {
  return {
    dataset: { side },
    ownerDocument: { defaultView: { matchMedia: () => ({ matches: reduced }) } },
    getBoundingClientRect: () => ({ left, right, top: 125, bottom: 185 }),
    animations: [],
    animate(frames, options) {
      const animation = { frames, options, cancel() { this.cancelled = true; } };
      this.animations.push(animation);
      return animation;
    },
  };
}

test('flight aligns the visible side and leaves the CSS transform under renderer control', () => {
  const start = { left: 300, right: 500, top: 250, bottom: 350 };
  const rightDock = flightTarget(970, 1170, 'right');
  const leftDock = flightTarget(-218, 32, 'left');
  for (const [target, offset] of [[rightDock, '-670px 145px'], [leftDock, '468px 145px']]) {
    Placement.fly(target, start);
    assert.deepEqual(target.animations[0].frames, [{ translate: offset }, { translate: '0px 0px' }]);
    assert.ok(target.animations[0].options.duration <= 380);
    Placement.fly(target, start);
    assert.equal(target.animations[0].cancelled, true);
    target.animations[0].oncancel();
    Placement.stop(target);
    assert.equal(target.animations[1].cancelled, true);
  }
});

test('reduced motion and an unchanged position do not animate', () => {
  const reduced = flightTarget(970, 1170, 'right', true);
  Placement.fly(reduced, { left: 200, right: 500, top: 350, bottom: 420 });
  assert.equal(reduced.animations.length, 0);
  const same = flightTarget(0, 200, 'left');
  Placement.fly(same, same.getBoundingClientRect());
  assert.equal(same.animations.length, 0);
});
