import { $, icon, playAnimation } from './dom.js';
import { getPhotos, previewUrl } from './api.js';
import { loadPhotos, savePhotos } from './data.js';
import { pushOp, hasPending, photoPending, pendingOps, getLink } from './sync.js';
import { applyQueued } from './queue.js';
import { messageFor } from './messages.js';
import { t, getLang } from './i18n.js';
import { KEY, isUnmarked, toggledValue, setField, shouldAdvance, parseValue, mergeFresh, indexAfterFilter, openingFilter, markSummary, badgeParts, nextRefreshDelay, sortPhotos, swipeFlag, gestureMark, pullProgress, pullOpacity, tapZone, resumeIndex, rememberCapped, exposureText, lensText, histogram, smoothBins, MARK_FILTERS, matchesFilter, filterName, tallyMarks, FLAG_SWIPE_EDGE_PX } from './state.js';
import { readChoice, readObject, readPref, writePref, PHOTO_SORTS, ADVANCE_RULES, FILTERS } from './prefs.js';
import { HD_QUERY, previewSize } from './quality.js';
import { maybeAutoCache } from './autocache.js';
import { initGrid, renderGrid, revealInGrid } from './grid.js';
import { buildMarkMenu, filterSign } from './markmenu.js';
import { FIT, isZoomed, clampView, pinchView, settleView, carryView, visibleBox } from './zoom.js';

const SWIPE_MIN_DX = 50;
const SWIPE_CLICK_GUARD_MS = 400;
const SLIDE_MS = 200; // As long as the .settling transition in the styles.
const SLIDE_GAP_PX = 16; // Between two photos that slide side by side.
const REFRESH_MS = 5000;
const PULL_FOLLOW = 0.35; // The photo moves this fraction of the finger's vertical travel.
const SWAP_GRACE_MS = 150; // How long the photo on screen may stay while the next one loads.
const PULL_MAX_PX = 200; // Far enough that a pull across a phone screen never reaches it.
const PAN_MIN_PX = 10; // A finger that moves less on a zoomed photo is a tap.
const LAST_PHOTO_CAP = 100; // Folders whose last viewed photo is remembered on this device.

let all = [];
let list = [];
let index = 0;
let filter = 'unmarked'; // 'unmarked', 'unrejected', 'all' or one of MARK_FILTERS.
let sourceName = '';
let notice = ''; // Shown in #empty when there is no photo (loading, open failure).
let openSeq = 0; // Bumped on every open and on Back; stale getPhotos results are dropped.
let failedUrl = null; // URL of the preview that failed to load, if it is still the shown one.
let source = null; // The open folder or collection; null on the home page.
let gridOpen = false; // The thumbnail grid is asked for in place of the single photo.
let refreshing = false;
let loading = false; // True while the initial getPhotos of an open is in flight.
let nextRefreshAt = 0; // Earliest time the next timer-driven refresh may run.
let settledOps = 0; // Bumped when marks are confirmed; a fetch that overlapped one may carry older data.
let savedAtSettled = -1; // Value of settledOps when this folder's offline copy was last written.
// sourceId -> id of the photo last shown there, so reopening a folder resumes in place.
const lastPhoto = readObject('lastPhoto');
// Where the photo last on screen sat in the stage. Tap zones are measured against it, and it
// is kept while the next photo loads so that quick taps keep meaning the same thing.
let photoBox = { left: 0, width: 0 };
let view = FIT; // How far the photo is zoomed in. It is kept from one photo to the next.
let zoomBox = null; // The fitted box `view` was measured in.

// Pull Lightroom's current marks for the open source and merge them into the snapshot.
// The timer is throttled by nextRefreshAt so a slow Lightroom is not kept busy; force skips that.
async function refresh({ force = false } = {}) {
  if (!source || loading || refreshing || document.hidden || $('viewer').hidden) return;
  if (getLink() === 'network') return; // The status poll notices when the computer is back.
  if (!force && Date.now() < nextRefreshAt) return;
  refreshing = true;
  const token = openSeq;
  const settledBefore = settledOps;
  let duration = 0; // Stays 0 when the fetch fails.
  try {
    let fresh;
    try {
      const startedAt = Date.now();
      fresh = await getPhotos(source.id);
      duration = Date.now() - startedAt;
    } catch {
      return; // Connectivity problems are reported by the status bar; the next tick retries.
    }
    // Skip when a mark was confirmed meanwhile: the response may predate it. The next tick refetches.
    if (token !== openSeq || settledOps !== settledBefore) return;
    const changed = mergeFresh(all, fresh, hasPending);
    // Keep the offline copy current: after a change, and once after marks were confirmed.
    if (changed > 0 || savedAtSettled !== settledOps) {
      savePhotos(source.id, fresh);
      savedAtSettled = settledOps;
    }
    if (changed > 0) render();
  } finally {
    refreshing = false;
    nextRefreshAt = Date.now() + nextRefreshDelay(duration, REFRESH_MS);
  }
}

// Operation errors only. Preview failures live in #empty, open failures in #empty.
function showError(text) {
  $('error').textContent = text;
  $('error').hidden = !text;
}

function applyFilter(keepPhotoId = null) {
  list = all.filter((photo) => matchesFilter(photo, filter));
  index = indexAfterFilter(list, keepPhotoId);
}

// The scope buttons, beside the photo and at the top of the menu, stay visible with live
// counts; the active one is highlighted. They are static markup: only the count text and
// aria-pressed change.
function renderFilter() {
  const tally = tallyMarks(all);
  const counts = { unmarked: all.filter(isUnmarked).length, unrejected: all.length - tally.reject, all: all.length };
  for (const button of document.querySelectorAll('#filter button, #mark-scope button')) {
    const countEl = button.querySelector('.count');
    const count = String(counts[button.dataset.filter]);
    if (countEl.textContent !== count) countEl.textContent = count;
    button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
  }
  drawMarkMenu(tally, filter);
  // The icon in the tool row says which mark filter is on: its flag, its stars or its colour.
  // "Not rejected" has no mark of its own, so the funnel takes the accent colour instead.
  const marked = MARK_FILTERS.includes(filter);
  const button = $('mark-filter');
  button.hidden = all.length === 0;
  button.classList.toggle('scoped', filter === 'unrejected');
  // Redrawn when the filter or the language changed since the last time.
  const shows = `${filter}|${getLang()}`;
  if (button.dataset.shows !== shows) {
    button.dataset.shows = shows;
    $('mark-sign').replaceChildren(marked ? filterSign(filter) : icon('funnel'));
    $('mark-name').textContent = marked || filter === 'unrejected' ? `${t('filter.label')} ${filterName(filter)}` : t('filter.label');
  }
}

let drawMarkMenu = () => {}; // Set by initMarkMenu.
const MENU_GAP_PX = 6; // Between the funnel and its menu, and between the menu and the screen edge.

// The mark filters open from the funnel as a menu. Tapping the one in use switches it off,
// as tapping a mark that is already set clears it. The menu is modal: a tap outside only
// closes it, and cannot also land on a mark button or step to another photo.
function initMarkMenu() {
  const menu = $('mark-menu');
  const panel = $('mark-panel');
  const button = $('mark-filter');
  button.addEventListener('click', () => {
    // Beside its button: below it, or above when the button sits in the lower half of the
    // screen. It is never taller than the room on that side; on a short screen it scrolls.
    const at = button.getBoundingClientRect();
    const below = at.top < window.innerHeight / 2;
    menu.style.top = below ? `${at.bottom + MENU_GAP_PX}px` : 'auto';
    menu.style.bottom = below ? 'auto' : `${window.innerHeight - at.top + MENU_GAP_PX}px`;
    menu.style.maxHeight = `${(below ? window.innerHeight - at.bottom : at.top) - 2 * MENU_GAP_PX}px`;
    menu.showModal();
    // Its width is known only now, and nothing has been drawn yet: start at the funnel's
    // left edge, pulled back as far as it takes to stay on screen.
    menu.style.left = `${Math.max(MENU_GAP_PX, Math.min(at.left, window.innerWidth - menu.offsetWidth - MENU_GAP_PX))}px`;
    // Not the first button: it would open with a focus ring. Without moving: on a short screen
    // the menu scrolls, and it must open at its top.
    panel.focus({ preventScroll: true });
  });
  // The panel fills the menu, so a tap whose target is the menu itself fell outside it.
  menu.addEventListener('click', (event) => {
    if (event.target === menu) menu.close();
  });
  // The rows at the top pick unmarked, not rejected or all, like the buttons beside the photo.
  $('mark-scope').addEventListener('click', (event) => {
    const choice = event.target.closest('button');
    if (!choice) return;
    menu.close();
    setFilter(choice.dataset.filter);
  });
  drawMarkMenu = buildMarkMenu(panel, (name) => {
    menu.close();
    setFilter(name === filter ? 'all' : name);
  });
}

function setFilter(next) {
  if (next === filter) return;
  const currentId = list[index]?.id ?? null;
  filter = next;
  applyFilter(currentId);
  showError('');
  render();
  if (gridOpen) revealInGrid();
}

let shown = null; // The decoded image now on screen; the histogram is counted from it.
let hideTimer = null; // Runs while a photo that was asked for is not on screen yet.
let held = false; // A flagged photo stays where the pull left it until the next one replaces it.
const decoded = new WeakMap(); // The decoded image behind #photo and #spare, once there is one.

function settleSwap() {
  clearTimeout(hideTimer);
  hideTimer = null;
  if (held) drawPhoto();
  held = false;
}

// Load `src` off screen and put it into `img` once it can be painted. The element may change
// from #spare to #photo meanwhile, so which of the two it is counts only at the end.
function loadInto(img, url, src = url) {
  decoded.delete(img);
  const next = new Image();
  next.src = src;
  next.decode().then(() => {
    if (img.dataset.url !== url) return; // Another photo was asked for meanwhile.
    img.src = src;
    decoded.set(img, next);
    if (img.classList.contains('loading')) {
      img.classList.remove('loading');
      playAnimation(img, 'appear');
    }
    if (img !== $('photo')) return;
    settleSwap();
    sharpUrl = null;
    failedUrl = null;
    shown = next;
    render();
    warmNeighbours();
    sharpen();
  }, () => {
    if (img.dataset.url !== url) return;
    img.classList.add('loading'); // What it still holds is an earlier photo.
    if (img !== $('photo')) {
      delete img.dataset.url; // Asked for again once it is the photo.
      return;
    }
    settleSwap();
    failedUrl = url;
    render();
  });
}

// Ask for the current photo. Until it can be painted the photo already there stays, so two
// cached photos follow each other with no blank between them, which is what flipping back and
// forth to compare needs. The old photo would otherwise sit under the next one's name and
// marks, so it is hidden once the wait passes SWAP_GRACE_MS. The wait is counted from the
// first photo asked for, not restarted by each quick step.
function loadPhoto(url, src = url) {
  const img = $('photo');
  hideTimer ??= setTimeout(() => {
    img.classList.add('loading');
    render();
  }, SWAP_GRACE_MS);
  loadInto(img, url, src);
}

// A zoomed photo needs more pixels than a phone's standard preview has. The high-quality one
// takes its place once it is ready; without a connection the photo stays as it is.
let sharpUrl = null; // The high-quality preview asked for last.

function sharpen() {
  const photo = list[index];
  const img = $('photo');
  if (!photo || !isZoomed(view) || previewSize() === 'hd') return;
  const { url } = img.dataset;
  // Not while the next photo is still loading: loadPhoto calls again once it shows.
  if (hideTimer || failedUrl || img.classList.contains('loading') || url !== previewUrl(photo.id, previewSize())) return;
  // Exactly this size: offline a standard copy in its place would count as the sharp one,
  // and it would not be asked for again once the connection is back.
  const sharp = `${previewUrl(photo.id, 'hd')}&exact=1`;
  if (sharpUrl === sharp) return;
  sharpUrl = sharp;
  const next = new Image();
  next.src = sharp;
  next.decode().then(() => {
    // The photo keeps its own URL as its name, so nothing else takes this for another photo.
    if (img.dataset.url === url && !hideTimer) img.src = sharp;
  }, () => {
    if (sharpUrl === sharp) sharpUrl = null; // The next touch asks again.
  });
}

// Fetch the previews on either side once a photo is on screen, so a step forward or back is
// ready within the grace. Not on every step: skipping quickly through a folder would queue
// three previews behind each photo passed, and Lightroom renders them one at a time.
function warmNeighbours() {
  for (const near of [list[index + 1], list[index + 2], list[index - 1]]) {
    if (near) new Image().src = previewUrl(near.id, previewSize());
  }
}

// Point the image at the current photo only when the URL changed.
function syncImage(url) {
  const img = $('photo');
  if (img.dataset.url === url) return;
  img.dataset.url = url;
  failedUrl = null;
  loadPhoto(url);
}

// All of the photo's marks in one pill. The parts are static; only classes and text
// change, so a mark that is already showing never redraws when another one is added.
let badgesPhotoId = null;

function renderBadges(photo) {
  const box = $('badges');
  // A different photo shows its marks at once; only marks changed on the same photo animate.
  const photoId = photo ? photo.id : null;
  const instant = photoId !== badgesPhotoId;
  badgesPhotoId = photoId;
  if (instant) box.classList.add('instant');
  const parts = photo ? badgeParts(photo) : [];
  const find = (kind) => parts.find((part) => part.kind === kind);
  const flag = find('pick') ?? find('reject');
  const rating = find('rating');
  const label = find('label');
  // Shown only while the connection is down; online, a mark is confirmed within moments.
  const unsynced = Boolean(photo) && getLink() !== '' && photoPending(photo.id);
  let shownBefore = false;
  for (const [name, part] of [['mark-flag', flag], ['mark-rating', rating], ['mark-label', label], ['mark-unsynced', unsynced]]) {
    const el = box.querySelector(`.${name}`);
    el.classList.toggle('on', Boolean(part));
    el.classList.toggle('sep', Boolean(part) && shownBefore);
    if (part) shownBefore = true;
  }
  const flagEl = box.querySelector('.mark-flag');
  // With no flag the last kind stays, so the part fades out showing the icon it had.
  if (flag) {
    flagEl.classList.toggle('pick', flag.kind === 'pick');
    flagEl.classList.toggle('reject', flag.kind === 'reject');
  }
  const valueEl = box.querySelector('.mark-rating .value');
  if (rating && valueEl.textContent !== String(rating.value)) valueEl.textContent = String(rating.value);
  if (label) box.querySelector('.mark-label .dot').className = `dot ${label.value}`;
  box.hidden = !shownBefore;
  if (instant) {
    // Reading a layout value commits the untransitioned state before transitions return.
    void box.offsetWidth;
    box.classList.remove('instant');
  }
}

const HIST_SAMPLE_PX = 320; // Longest side of the downscaled copy the histogram is counted from.
const HIST_SMOOTH = 2; // Levels averaged on either side; 0 draws the raw counts.
const HIST_COLORS =['#ff4d4d', '#3ddc5a', '#4d7dff']; // Together they add up to white.
let histFrom = null; // The image the histogram was counted from; null while it is blank.
let sampler = null;

// Exposure, lens and a histogram of the preview on screen. render() runs on every sync
// and refresh, so the histogram is counted again only when a different bitmap is shown.
function renderInfo(photo) {
  if (slideTimer) return; // endSlide calls again: counting now would make the slide stutter.
  // Settings choose the parts; a tap on the panel folds all of it down to an icon.
  const wantHistogram = readPref('showHistogram', true) === true;
  const exposure = photo && readPref('showExposure', true) === true ? exposureText(photo) : '';
  const lens = photo && readPref('showLens', true) === true ? lensText(photo) : '';
  const collapsed = readPref('infoCollapsed', false) === true;
  const info = $('info');
  info.hidden = !photo || !(wantHistogram || exposure || lens);
  info.classList.toggle('collapsed', collapsed);
  info.setAttribute('aria-expanded', String(!collapsed));
  $('histogram').hidden = !wantHistogram;
  if ($('exposure').textContent !== exposure) $('exposure').textContent = exposure;
  if ($('lens').textContent !== lens) $('lens').textContent = lens;
  // It follows the photo: it changes in the same step as the photo does, and is blank only
  // while the photo is hidden.
  const img = $('photo');
  const onScreen = Boolean(photo) && wantHistogram && !collapsed && !img.hidden && !img.classList.contains('loading');
  const source = onScreen ? shown : null;
  if (source === histFrom) return;
  histFrom = source;
  const canvas = $('histogram');
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!source) return;
  // ponytail: counted from a small copy, where a few clipped pixels average away. Count
  // the full preview if exact clipping ever matters.
  const scale = HIST_SAMPLE_PX / Math.max(source.naturalWidth, source.naturalHeight);
  sampler ??= document.createElement('canvas');
  sampler.width = Math.max(1, Math.round(source.naturalWidth * scale));
  sampler.height = Math.max(1, Math.round(source.naturalHeight * scale));
  const copy = sampler.getContext('2d', { willReadFrequently: true });
  copy.drawImage(source, 0, 0, sampler.width, sampler.height);
  const bins = histogram(copy.getImageData(0, 0, sampler.width, sampler.height).data).map((channel) => smoothBins(channel, HIST_SMOOTH));
  // Pure black and pure white hold the clipped pixels and can dwarf every other level,
  // so they do not set the scale; a clipped end shows as a full-height bar instead.
  const peak = Math.max(1, ...bins.map((channel) => Math.max(...channel.subarray(1, 255))));
  const step = canvas.width / 256;
  const top = (count) => canvas.height * (1 - Math.min(1, count / peak));
  ctx.globalCompositeOperation = 'lighter';
  bins.forEach((channel, at) => {
    ctx.fillStyle = HIST_COLORS[at];
    ctx.beginPath();
    ctx.moveTo(step, canvas.height);
    for (let level = 1; level < 255; level += 1) ctx.lineTo((level + 0.5) * step, top(channel[level]));
    ctx.lineTo(255 * step, canvas.height);
    ctx.fill();
    ctx.fillRect(0, top(channel[0]), step, canvas.height);
    ctx.fillRect(255 * step, top(channel[255]), step, canvas.height);
  });
}

// On a tall landscape screen the rail has room to spare under the filter, so the panel
// sits there and covers nothing. Everywhere else it lies over the corner of the stage.
const RAIL_INFO_QUERY = matchMedia('(orientation: landscape) and (min-height: 700px)');

function placeInfo() {
  if (RAIL_INFO_QUERY.matches) $('side').prepend($('info'));
  else $('stage').insertBefore($('info'), $('flash'));
}

// Short message in the middle of the photo: an icon or a colour dot, then text.
function showFlash(summary) {
  const box = $('flash');
  box.textContent = '';
  box.dataset.tone = summary.tone ?? '';
  if (summary.icon) box.append(icon(summary.icon));
  if (summary.swatch) {
    const dot = document.createElement('span');
    dot.className = `dot ${summary.swatch}`;
    box.append(dot);
  }
  const text = document.createElement('span');
  text.textContent = summary.text;
  box.append(text);
  playAnimation(box, 'show');
}

// The flash, the photo and the mark pill are pictures. This says the same in words, in a
// live region, for a screen reader: the mark just set and the photo now shown.
function announce(text) {
  $('live').textContent = text;
}

// Move the photo to where the zoom puts it, plus a swipe or a pull that is under way.
function drawPhoto({ dx = 0, dy = 0, animate = false } = {}) {
  const img = $('photo');
  const { scale } = view;
  // Whole pixels, so a zoomed photo at rest is not drawn between two of them.
  const x = Math.round(view.x + dx);
  const y = Math.round(view.y + dy);
  img.style.transition = animate ? `transform ${SLIDE_MS}ms ease-out` : 'none';
  img.style.transform = x || y || scale !== 1 ? `translate(${x}px, ${y}px) scale(${scale})` : '';
  $('stage').classList.toggle('settling', animate);
  $('stage').style.setProperty('--ride', `${Math.round(dx)}px`);
}

// A swipe moves two photos side by side: #photo and, in #spare, the one it leads to. When the
// page turns the two elements trade their ids, so the photo that slid in is already the one on
// screen and nothing has to be drawn a second time.
let slideTimer = null; // Runs while the photos slide to rest after the finger has gone.
let spareSide = 1; // The side #spare is on: 1 for the next photo, -1 for the previous one.

function drawSpare(dx, animate = false) {
  const spare = $('spare');
  spare.style.transition = animate ? `transform ${SLIDE_MS}ms ease-out` : 'none';
  spare.style.transform = `translate(${Math.round(dx)}px, 0)`;
}

const pageWidth = () => $('stage').clientWidth + SLIDE_GAP_PX;

function dragPage(dx) {
  const delta = dx < 0 ? 1 : -1;
  const near = list[index + delta];
  drawPhoto({ dx: near ? dx : dx * 0.3 }); // rubber band at the first and last photo
  const spare = $('spare');
  // Zoomed, only a photo that failed to load gets here, and the zoom is kept for the next one.
  spare.hidden = !near || isZoomed(view);
  if (spare.hidden) return;
  spareSide = delta;
  drawSpare(dx + delta * pageWidth());
  const url = previewUrl(near.id, previewSize());
  if (spare.dataset.url === url) return;
  spare.dataset.url = url;
  spare.classList.add('loading');
  loadInto(spare, url);
}

function endSlide() {
  if (!slideTimer) return;
  clearTimeout(slideTimer);
  slideTimer = null;
  $('spare').hidden = true;
  renderInfo(list[index]);
}

function slideBack() {
  drawPhoto({ animate: true });
  if ($('spare').hidden) return;
  drawSpare(spareSide * pageWidth(), true);
  clearTimeout(slideTimer);
  slideTimer = setTimeout(endSlide, SLIDE_MS);
}

// The step counts at once and only the picture is still on its way, so a mark set during the
// slide goes to the photo that is coming in, and a quick second flick loses nothing.
function turnPage(delta, dx) {
  dragPage(dx); // To where the finger left, with the right neighbour beside it.
  const from = $('photo');
  const to = $('spare');
  if (to.hidden) {
    drawPhoto();
    go(delta);
    return;
  }
  if (failedUrl) delete from.dataset.url; // Asked for again when it comes back.
  from.id = 'spare';
  from.alt = '';
  to.id = 'photo';
  settleSwap();
  failedUrl = null;
  sharpUrl = null;
  shown = decoded.get(to) ?? null;
  slideTimer = setTimeout(endSlide, SLIDE_MS);
  go(delta);
  drawPhoto({ dx: dx + delta * pageWidth() });
  void to.offsetWidth; // Commits the starting point, so the marks slide in from there as well.
  drawPhoto({ animate: true });
  drawSpare(-delta * pageWidth(), true);
  if (shown) warmNeighbours();
}

// Pin the corner overlays to the part of the photo that shows. offset* ignores transforms,
// so it gives the fitted box; the zoom is added here.
function placeOverlays() {
  const img = $('photo');
  const stage = $('stage');
  const visible = !img.hidden && img.naturalWidth > 0 && img.offsetWidth > 0;
  const style = getComputedStyle(stage); // Its padding is the landscape safe-area inset.
  const padLeft = parseFloat(style.paddingLeft) || 0;
  const roomWidth = stage.clientWidth - padLeft - (parseFloat(style.paddingRight) || 0);
  let box = { left: padLeft, top: 0, width: stage.clientWidth - padLeft, height: stage.clientHeight };
  if (visible) {
    const fitted = { left: img.offsetLeft, top: img.offsetTop, width: img.offsetWidth, height: img.offsetHeight, frameWidth: roomWidth, frameHeight: stage.clientHeight };
    const moved = zoomBox && Object.keys(fitted).some((key) => fitted[key] !== zoomBox[key]);
    if (moved && view !== FIT) {
      view = carryView(view, zoomBox, fitted);
      drawPhoto();
    }
    zoomBox = fitted;
    box = visibleBox(view, fitted);
    photoBox = { left: box.left, width: box.width };
  }
  stage.style.setProperty('--img-left', `${box.left}px`);
  stage.style.setProperty('--img-top', `${box.top}px`);
  stage.style.setProperty('--img-width', `${box.width}px`);
  stage.style.setProperty('--img-bottom', `${stage.clientHeight - box.top - box.height}px`);
  const zoomed = visible && isZoomed(view);
  stage.classList.toggle('zoomed', zoomed);
  $('zoom-reset').hidden = !zoomed;
  if (zoomed) $('zoom-scale').textContent = `${view.scale.toFixed(1)}×`;
}

function setView(next, animate = false) {
  view = next;
  drawPhoto({ animate });
  placeOverlays();
}

function render() {
  renderFilter();
  const photo = list[index];
  const showGrid = gridOpen && Boolean(photo);
  const url = photo ? previewUrl(photo.id, previewSize()) : null;
  // Behind the grid the large preview would only take Lightroom's time from the thumbnails.
  if (photo && !showGrid) syncImage(url);
  const previewFailed = Boolean(photo) && failedUrl === url;
  $('photo').hidden = !photo || previewFailed;
  $('photo').alt = photo ? photo.name : '';
  $('actions').hidden = !photo;
  $('empty').hidden = Boolean(photo) && !previewFailed;
  $('photo-name').textContent = photo ? photo.name : sourceName;
  const position = photo ? `${index + 1}/${list.length}` : '';
  $('photo-pos').textContent = position;
  $('caption').textContent = photo ? `${photo.name} · ${position}` : '';
  $('caption').hidden = !photo;
  renderBadges(photo);
  renderInfo(photo);
  $('viewer').classList.toggle('grid-open', showGrid);
  $('stage').hidden = showGrid;
  $('grid').hidden = !showGrid;
  $('grid-toggle').hidden = !photo;
  $('grid-toggle').setAttribute('aria-pressed', String(showGrid));
  if (showGrid) renderGrid(list, photo.id);
  if (photo && source && lastPhoto[source.id] !== photo.id) {
    rememberCapped(lastPhoto, source.id, photo.id, LAST_PHOTO_CAP);
    writePref('lastPhoto', lastPhoto);
  }
  if (!photo) {
    $('empty').textContent = notice || t(filter === 'unmarked' ? 'viewer.noUnmarked' : 'viewer.noPhotos');
    placeOverlays();
    return;
  }
  $('empty').textContent = previewFailed ? t(getLink() === 'network' ? 'viewer.notCached' : 'viewer.previewFailed') : '';
  for (const button of $('actions').querySelectorAll('button')) {
    const { field } = button.dataset;
    const value = parseValue(field, button.dataset.value);
    const current = photo[KEY[field]];
    const on = field === 'rating' ? current >= value : current === value;
    button.classList.toggle('on', on);
    button.setAttribute('aria-pressed', String(on));
    // Pulse only while a request is really in flight; offline, the pill shows the waiting state.
    button.classList.toggle('pending', getLink() === '' && hasPending(photo.id, field));
  }
  placeOverlays();
}

function setGrid(open) {
  gridOpen = open;
  if (open) setView(FIT); // A photo picked from the grid opens whole.
  showError('');
  render();
  if (open) revealInGrid();
}

// Returns true when it moved (and rendered).
function go(delta) {
  const target = index + delta;
  if (target < 0 || target >= list.length) return false;
  index = target;
  showError('');
  render();
  announce($('caption').textContent);
  return true;
}

function retryPreview() {
  const photo = list[index];
  if (!photo || failedUrl !== previewUrl(photo.id, previewSize())) return false;
  const url = previewUrl(photo.id, previewSize());
  failedUrl = null;
  $('photo').classList.add('loading');
  // Cache-busting param so the browser refetches instead of replaying the failure.
  loadPhoto(url, `${url}&retry=${Date.now()}`);
  render();
  return true;
}

function mark(field, rawValue, { quiet = false } = {}) {
  const photo = list[index];
  if (!photo) return;
  const value = toggledValue(photo, field, parseValue(field, rawValue));
  setField(photo, field, value);
  showError('');
  const summary = markSummary(field, value);
  if (!quiet) showFlash(summary);
  pushOp(photo, field, value); // Durable queue; sync.js delivers it now or when the connection returns.
  // Pick and reject advance right away; the request happens in the background.
  const advanced = shouldAdvance(field, value, readChoice('advance', ADVANCE_RULES, 'flag')) && go(1);
  if (!advanced) render();
  announce(advanced ? `${summary.text} · ${$('caption').textContent}` : summary.text);
}

// Keyboard marks set a value, as in Lightroom, where the buttons toggle: pressing the key
// of the rating a photo already has leaves it alone.
function clearField(field) {
  const photo = list[index];
  const current = photo?.[KEY[field]];
  if (current) mark(field, String(current)); // Marking the active value again clears it.
}

function rate(stars) {
  const photo = list[index];
  if (!photo || photo.rating === stars) return;
  if (stars === 0) clearField('rating');
  else mark('rating', String(stars));
}

// Swipe up picks, swipe down rejects. Unlike the buttons a gesture never clears a flag:
// repeating it on a photo that already has that flag just moves on.
function flagByGesture(value, quiet = false) {
  const photo = list[index];
  if (!photo) return;
  if (gestureMark(photo, value) === 'advance') go(1);
  else mark('pickStatus', String(value), { quiet });
}

// sync.js reports every queue or connection change; `settled` means marks were confirmed.
export function onSyncChange({ settled }) {
  if (settled) settledOps += 1;
  if (!$('viewer').hidden) render();
}

// Lightroom refused a mark for good, for example because the photo left the catalog.
export function onOpFailed(op, error) {
  showError(t('viewer.opFailed', { name: op.name, reason: messageFor(error) }));
  refresh({ force: true }); // The catalog is the truth: pull the real value back.
}

export function initViewer(onBack) {
  $('back').addEventListener('click', () => {
    openSeq += 1;
    source = null;
    showError('');
    onBack();
  });
  $('filter').addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (button) setFilter(button.dataset.filter);
  });
  initMarkMenu();
  $('actions').addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (button) mark(button.dataset.field, button.dataset.value);
  });
  for (const img of [$('photo'), $('spare')]) {
    // loadInto has already shown the photo; this only moves the overlays to its new box.
    img.addEventListener('load', () => {
      if (img === $('photo')) render();
    });
    img.addEventListener('error', () => {
      if (img !== $('photo')) return;
      failedUrl = img.dataset.url;
      render();
    });
  }
  new ResizeObserver(placeOverlays).observe($('stage'));

  const stage = $('stage');
  let start = null;
  let dragging = false;
  let lastSwipeAt = 0;

  let pinch = null; // { from, view }: where two fingers started and the view they started from.
  let pan = null; // { x, y, view, moved }: one finger on a zoomed photo.

  const setOffset = (dx, animate = false, dy = 0) => drawPhoto({ dx, dy, animate });

  const stageTouches = (event) => [...event.touches].filter((touch) => stage.contains(touch.target));

  // The point halfway between two fingers, from the fitted photo's centre, and their distance.
  function fingers([a, b]) {
    const at = stage.getBoundingClientRect();
    return {
      x: (a.clientX + b.clientX) / 2 - at.left - zoomBox.left - zoomBox.width / 2,
      y: (a.clientY + b.clientY) / 2 - at.top - zoomBox.top - zoomBox.height / 2,
      spread: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
    };
  }

  // Two fingers zoom, one moves a zoomed photo. Called whenever a finger lands or lifts, so
  // the photo never jumps when the count changes. Returns false when neither applies and the
  // touch is left to swipes and flags.
  function followFingers(event) {
    const touches = stageTouches(event);
    const ready = Boolean(list[index]) && !$('photo').hidden && zoomBox !== null;
    pinch = ready && touches.length > 1 ? { from: fingers(touches), view } : null;
    pan = ready && touches.length === 1 && isZoomed(view) ? { x: touches[0].clientX, y: touches[0].clientY, view, moved: false } : null;
    stage.classList.toggle('zooming', Boolean(pinch || pan));
    return Boolean(pinch || pan);
  }

  // Only while the fingers are off the photo is it redrawn sharp, see .zooming in the styles.
  function endZoom() {
    pinch = null;
    pan = null;
    stage.classList.remove('zooming');
    const rest = settleView(view);
    if (rest !== view) setView(rest, true);
  }

  // Live hint while the finger pulls up (pick) or down (reject).
  function showPull(value, progress, armed) {
    const box = $('pull');
    if (box.dataset.value !== String(value)) {
      const summary = markSummary('pickStatus', value);
      box.dataset.value = String(value);
      box.replaceChildren(icon(summary.icon), summary.text);
    }
    box.className = `${value === 1 ? 'pick' : 'reject'}${armed ? ' armed' : ''}`;
    box.style.opacity = String(pullOpacity(progress, armed));
  }

  function hidePull() {
    $('pull').style.opacity = '0';
  }

  // The zoom is kept while a photo that did not load is passed. A swipe there still turns the
  // page, but it sets no flag: up and down were moving the zoomed photo a moment ago.
  const flagOf = (swipe) => (isZoomed(view) ? 0 : swipeFlag(swipe));

  function updatePull(dx, dy) {
    const eligible = Boolean(list[index]) && !isZoomed(view)
      && Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)
      && start.y >= FLAG_SWIPE_EDGE_PX && start.y <= window.innerHeight - FLAG_SWIPE_EDGE_PX;
    if (!eligible) {
      hidePull();
      setOffset(0);
      return;
    }
    const value = dy < 0 ? 1 : -1;
    const armed = flagOf({ dx, dy, startY: start.y, viewportHeight: window.innerHeight, durationMs: Date.now() - start.at }) === value;
    showPull(value, pullProgress(dy), armed);
    setOffset(0, false, Math.max(-PULL_MAX_PX, Math.min(PULL_MAX_PX, dy * PULL_FOLLOW)));
  }

  // Edge taps show a chevron where they landed; a tap with no photo that way nudges the photo.
  function step(delta) {
    const hint = $(delta < 0 ? 'tap-prev' : 'tap-next');
    playAnimation(hint, 'show');
    if (go(delta)) return;
    const img = $('photo');
    const bump = delta < 0 ? 'bump-prev' : 'bump-next';
    img.classList.remove(delta < 0 ? 'bump-next' : 'bump-prev');
    playAnimation(img, bump);
  }

  function toggleOverlays() {
    const off = stage.classList.toggle('overlays-off');
    showFlash(off ? { icon: 'eye-off', text: t('viewer.marksHidden') } : { icon: 'eye', text: t('viewer.marksShown') });
  }

  $('prev-photo').addEventListener('click', () => step(-1));
  $('next-photo').addEventListener('click', () => step(1));

  // The keys Lightroom uses: arrows to move, P, X and U for the flag, 0 to 5 for stars,
  // 6 to 9 for the first four colour labels.
  const LABEL_KEYS = { 6: 'red', 7: 'yellow', 8: 'green', 9: 'blue' };
  document.addEventListener('keydown', (event) => {
    if ($('viewer').hidden || $('mark-menu').open || event.ctrlKey || event.metaKey || event.altKey) return;
    const key = event.key.toLowerCase();
    // G as in Lightroom. The grid only shows, so the marking keys rest while it is open.
    if (key === 'g' && list.length) return setGrid(!gridOpen);
    if (gridOpen) {
      if (key === 'escape') setGrid(false);
      return;
    }
    if (key === 'arrowleft') step(-1);
    else if (key === 'arrowright') step(1);
    else if (key === 'p') flagByGesture(1);
    else if (key === 'x') flagByGesture(-1);
    else if (key === 'u') clearField('pickStatus');
    else if (key >= '0' && key <= '5') rate(Number(key));
    else if (LABEL_KEYS[key]) mark('label', LABEL_KEYS[key]);
  });

  stage.addEventListener('touchstart', (event) => {
    endSlide();
    held = false;
    setOffset(0);
    if (followFingers(event) || event.touches.length > 1) {
      // Zooming or moving a zoomed photo; a second finger is never a swipe or a flag either.
      start = null;
      dragging = false;
      hidePull();
      $('spare').hidden = true;
      return;
    }
    const touch = event.touches[0];
    start = { x: touch.clientX, y: touch.clientY, at: Date.now() };
    dragging = false;
  }, { passive: true });

  stage.addEventListener('touchmove', (event) => {
    if (pinch) {
      setView(pinchView(pinch.view, zoomBox, pinch.from, fingers(stageTouches(event))));
      return;
    }
    if (pan) {
      const { clientX, clientY } = stageTouches(event)[0];
      if (!pan.moved) {
        if (Math.hypot(clientX - pan.x, clientY - pan.y) < PAN_MIN_PX) return;
        Object.assign(pan, { x: clientX, y: clientY, moved: true }); // From here, so it does not jump.
      }
      setView(clampView({ ...pan.view, x: pan.view.x + clientX - pan.x, y: pan.view.y + clientY - pan.y }, zoomBox));
      return;
    }
    if (!start) return;
    const touch = event.touches[0];
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (!dragging && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) dragging = true;
    if (!dragging) {
      updatePull(dx, dy);
      return;
    }
    hidePull();
    dragPage(dx);
  }, { passive: true });

  stage.addEventListener('touchend', (event) => {
    if (pinch || pan) {
      if (pinch || pan.moved) lastSwipeAt = Date.now();
      // The finger that stays goes on moving the photo, unless the pinch ended at its full size.
      if (!followFingers(event)) endZoom();
      sharpen();
      return;
    }
    if (event.touches.length > 0) {
      start = null; // Another finger is still down; this is not a single-finger gesture.
      dragging = false;
      hidePull();
      slideBack();
      return;
    }
    if (!start) return;
    const touch = event.changedTouches[0];
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    const flag = flagOf({ dx, dy, startY: start.y, viewportHeight: window.innerHeight, durationMs: Date.now() - start.at });
    start = null;
    // The pull hint already showed this flag, so the central flash would only repeat it.
    const hinted = $('pull').classList.contains('armed') && Number(getComputedStyle($('pull')).opacity) > 0.5;
    hidePull();
    if (!dragging) {
      // A clearly vertical swipe sets a flag; anything else is left to the click handler.
      if (flag !== 0) {
        lastSwipeAt = Date.now();
        const from = index;
        flagByGesture(flag, hinted);
        // Moving on, the photo does not go back to the middle first only to be replaced there.
        held = index !== from;
        if (!held) setOffset(0, true);
      } else {
        setOffset(0, true); // let the photo settle back after a pull that was not far enough
      }
      return;
    }
    dragging = false;
    lastSwipeAt = Date.now();
    const delta = dx < 0 ? 1 : -1;
    const target = index + delta;
    const passed = Math.abs(dx) > SWIPE_MIN_DX && Math.abs(dx) > Math.abs(dy);
    if (!passed || target < 0 || target >= list.length) {
      slideBack();
      return;
    }
    turnPage(delta, dx);
  });

  stage.addEventListener('touchcancel', () => {
    start = null;
    dragging = false;
    hidePull();
    slideBack();
    endZoom();
    sharpen();
  });
  $('zoom-reset').addEventListener('click', (event) => {
    event.stopPropagation(); // It lies on the photo; the tap is not meant for that.
    setView(FIT, true);
  });
  // Tap the left or right edge to step. Tap the wide middle to retry a failed preview,
  // or otherwise to hide or show the mark pill and the filename tag.
  stage.addEventListener('click', (event) => {
    if (Date.now() - lastSwipeAt < SWIPE_CLICK_GUARD_MS) return; // synthetic click after a swipe
    const box = photoBox.width ? photoBox : { left: 0, width: stage.clientWidth }; // No photo shown yet in this folder.
    const zone = tapZone(event.clientX - stage.getBoundingClientRect().left, box.left, box.width);
    if (zone === 'prev') step(-1);
    else if (zone === 'next') step(1);
    else if (!retryPreview() && list[index]) toggleOverlays();
  });

  setInterval(refresh, 1000); // Cheap tick; nextRefreshAt decides whether a fetch actually happens.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh({ force: true });
  });
  // Rotation or Split View can cross the tier boundary; show the matching preview.
  HD_QUERY.addEventListener('change', () => { if (!$('viewer').hidden) render(); });
  placeInfo();
  RAIL_INFO_QUERY.addEventListener('change', placeInfo);
  initGrid($('grid'), (photoId) => {
    const at = list.findIndex((photo) => photo.id === photoId);
    if (at === -1) return;
    index = at;
    setGrid(false);
    announce($('caption').textContent);
  });
  $('grid-toggle').addEventListener('click', () => setGrid(!gridOpen));
  $('info').addEventListener('click', (event) => {
    event.stopPropagation(); // Over the photo it lies on a tap zone; the tap is for the panel.
    if (Date.now() - lastSwipeAt < SWIPE_CLICK_GUARD_MS) return;
    writePref('infoCollapsed', readPref('infoCollapsed', false) !== true);
    render();
  });
}

// Never throws: failures are shown inside the viewer so Back always works and the
// status bar stays owned by connectivity polling.
export async function openViewer(nextSource) {
  openSeq += 1;
  const token = openSeq;
  source = nextSource;
  // Opening a folder counts as using it, even when the user leaves before its list arrives.
  rememberCapped(lastPhoto, nextSource.id, lastPhoto[nextSource.id] ?? '', LAST_PHOTO_CAP);
  writePref('lastPhoto', lastPhoto);
  nextRefreshAt = Date.now() + REFRESH_MS;
  failedUrl = null;
  gridOpen = false;
  photoBox = { left: 0, width: 0 };
  setView(FIT);
  $('stage').classList.remove('overlays-off');
  // The last folder's photo must not stand in for this one while its list loads.
  delete $('photo').dataset.url;
  $('photo').classList.add('loading');
  shown = null;
  settleSwap();
  sourceName = nextSource.name;
  filter = readChoice('defaultFilter', FILTERS, 'unmarked');
  notice = t('viewer.loading');
  loading = true;
  savedAtSettled = settledOps; // loadPhotos writes the offline copy itself.
  all = [];
  applyFilter();
  showError('');
  render();
  const startedAt = Date.now();
  let fromLightroom = false;
  try {
    const { data: photos, stale } = await loadPhotos(source.id);
    if (token !== openSeq) return;
    fromLightroom = !stale;
    all = sortPhotos(photos, readChoice('photoSort', PHOTO_SORTS, 'time-asc'));
    applyQueued(all, pendingOps()); // Marks still waiting to sync win over the list.
    filter = openingFilter(all, filter);
    notice = '';
  } catch (e) {
    if (token !== openSeq) return;
    // Offline with no copy of this folder: say that, rather than how to fix the connection.
    notice = e.message === 'network' ? t('viewer.folderNotCached') : messageFor(e.message);
  }
  loading = false;
  nextRefreshAt = Date.now() + nextRefreshDelay(Date.now() - startedAt, REFRESH_MS);
  applyFilter();
  index = resumeIndex(all, list, lastPhoto[nextSource.id]);
  render(); // Also remembers the photo now shown.
  if (fromLightroom) maybeAutoCache(nextSource, all);
}
