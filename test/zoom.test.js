import test from 'node:test';
import assert from 'node:assert/strict';
import { FIT, MAX_SCALE, isZoomed, clampView, pinchView, settleView, carryView, visibleBox } from '../web/js/zoom.js';

// A 300x200 photo fitted into a 300x500 stage, as on a phone held upright.
const box = { left: 0, top: 150, width: 300, height: 200, frameWidth: 300, frameHeight: 500 };
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);
const point = (view, at) => ({ x: (at.x - view.x) / view.scale, y: (at.y - view.y) / view.scale });

test('pinchView scales by how far the fingers spread', () => {
  assert.equal(pinchView(FIT, box, { x: 0, y: 0, spread: 100 }, { x: 0, y: 0, spread: 250 }).scale, 2.5);
  const twice = { scale: 2, x: 0, y: 0 };
  assert.equal(pinchView(twice, box, { x: 0, y: 0, spread: 100 }, { x: 0, y: 0, spread: 150 }).scale, 3);
});

test('pinchView keeps the point between the fingers under them, also while they move', () => {
  const start = { scale: 2, x: 20, y: 0 };
  const from = { x: 40, y: 10, spread: 100 };
  const to = { x: 55, y: 5, spread: 180 };
  const next = pinchView(start, { ...box, frameHeight: 200 }, from, to);
  near(point(next, to).x, point(start, from).x);
  near(point(next, to).y, point(start, from).y);
});

test('pinchView stops at the largest scale and stays finite when the fingers meet', () => {
  assert.equal(pinchView(FIT, box, { x: 0, y: 0, spread: 50 }, { x: 0, y: 0, spread: 900 }).scale, MAX_SCALE);
  const odd = pinchView(FIT, box, { x: 0, y: 0, spread: 0 }, { x: 0, y: 0, spread: 10 });
  assert.ok(Number.isFinite(odd.scale) && Number.isFinite(odd.x) && Number.isFinite(odd.y));
});

test('clampView never pulls an edge of the photo inside the stage', () => {
  const view = clampView({ scale: 3, x: 9999, y: -9999 }, box);
  assert.equal(view.x, 300); // (300 * 3 - 300) / 2
  assert.equal(view.y, -50); // (200 * 3 - 500) / 2
});

test('clampView centres the photo along a side that still fits', () => {
  assert.equal(clampView({ scale: 2, x: 0, y: 80 }, box).y, 0);
});

test('settleView returns to the whole photo from a pinch that ends near or below its size', () => {
  assert.deepEqual(settleView({ scale: 0.7, x: 0, y: 0 }), FIT);
  assert.deepEqual(settleView({ scale: 1.05, x: 3, y: 0 }), FIT);
  const kept = { scale: 1.5, x: 3, y: 0 };
  assert.deepEqual(settleView(kept), kept);
  assert.equal(isZoomed(FIT), false);
  assert.equal(isZoomed(kept), true);
});

test('carryView shows the same part of a photo of another size', () => {
  const wide = { ...box, frameHeight: 200 };
  const half = { ...wide, width: 150, height: 100, frameWidth: 150, frameHeight: 100 };
  assert.deepEqual(carryView({ scale: 3, x: 200, y: -100 }, wide, half), { scale: 3, x: 100, y: -50 });
});

test('carryView keeps a view inside a photo of another shape', () => {
  const portrait = { left: 0, top: 25, width: 300, height: 450, frameWidth: 300, frameHeight: 500 };
  const view = carryView({ scale: 2, x: 150, y: 200 }, portrait, box);
  assert.equal(view.x, 150);
  assert.equal(view.y, 0); // 200 * 2 is lower than the stage, so it is centred.
});

test('visibleBox is the fitted box itself while the whole photo shows', () => {
  assert.deepEqual(visibleBox(FIT, box), { left: 0, top: 150, width: 300, height: 200 });
});

test('visibleBox is the part of a zoomed photo that lies inside the stage', () => {
  assert.deepEqual(visibleBox({ scale: 2, x: 0, y: 0 }, box), { left: 0, top: 50, width: 300, height: 400 });
  assert.deepEqual(visibleBox({ scale: 4, x: 0, y: 0 }, box), { left: 0, top: 0, width: 300, height: 500 });
});

test('visibleBox respects the safe-area inset beside the stage', () => {
  // The stage has 40 px of padding on the left; the photo is centred in what is left.
  const inset = { left: 90, top: 0, width: 300, height: 200, frameWidth: 400, frameHeight: 200 };
  assert.deepEqual(visibleBox({ scale: 2, x: 0, y: 0 }, inset), { left: 40, top: 0, width: 400, height: 200 });
});
