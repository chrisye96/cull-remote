// Pinch zoom arithmetic, without the page. A view says how the fitted photo is enlarged:
// `scale`, and how far its centre moved from where it sits when it is fitted (`x`, `y`, in
// screen pixels). A box is the fitted photo's place in the stage (left, top, width, height)
// and the room around it (frameWidth, frameHeight); the photo is centred in that room.

export const FIT = { scale: 1, x: 0, y: 0 };
export const MAX_SCALE = 4;
// Below this a pinch means "show the whole photo": a photo enlarged by a hair would look
// fitted and yet not turn the page on a swipe.
export const MIN_ZOOM = 1.1;
const MIN_PINCH = 0.6; // How far a pinch may shrink the photo before it springs back.

export const isZoomed = (view) => view.scale >= MIN_ZOOM;

const limit = (value, low, high) => Math.min(high, Math.max(low, value));

// Keep the photo's edges outside the frame, and centre it along a side that fits.
export function clampView({ scale, x, y }, box) {
  const roomX = Math.max(0, (box.width * scale - box.frameWidth) / 2);
  const roomY = Math.max(0, (box.height * scale - box.frameHeight) / 2);
  // `+ 0` turns the -0 that a limit of zero can give into 0.
  return { scale, x: limit(x, -roomX, roomX) + 0, y: limit(y, -roomY, roomY) + 0 };
}

// The view after two fingers moved: `from` and `to` hold the point halfway between them,
// measured from the fitted photo's centre, and their distance (`spread`). The spot of the
// photo that was between the fingers stays between them.
export function pinchView(start, box, from, to) {
  const scale = limit(start.scale * to.spread / Math.max(1, from.spread), MIN_PINCH, MAX_SCALE);
  const ratio = scale / start.scale;
  return clampView({ scale, x: to.x - (from.x - start.x) * ratio, y: to.y - (from.y - start.y) * ratio }, box);
}

// Where a view comes to rest once the fingers are lifted.
export const settleView = (view) => (isZoomed(view) ? view : FIT);

// The same part of the photo after its fitted box changed: the next photo of a burst, or
// the same one after the screen was turned.
export function carryView({ scale, x, y }, from, to) {
  return clampView({ scale, x: x * to.width / from.width, y: y * to.height / from.height }, to);
}

// The part of the photo that shows, in the coordinates of the box.
export function visibleBox({ scale, x, y }, box) {
  const centreX = box.left + box.width / 2;
  const centreY = box.top + box.height / 2;
  const left = Math.max(centreX + x - box.width * scale / 2, centreX - box.frameWidth / 2);
  const top = Math.max(centreY + y - box.height * scale / 2, centreY - box.frameHeight / 2);
  const right = Math.min(centreX + x + box.width * scale / 2, centreX + box.frameWidth / 2);
  const bottom = Math.min(centreY + y + box.height * scale / 2, centreY + box.frameHeight / 2);
  return { left, top, width: right - left, height: bottom - top };
}
