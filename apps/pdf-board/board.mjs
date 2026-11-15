const byId = (id) => document.getElementById(id);
const workspace = byId('workspace');
const sheet = byId('sheet');
const stage = sheet.parentElement;
const zoomOut = byId('zoom-out');
const zoomIn = byId('zoom-in');
const zoomReset = byId('zoom-reset');
const reflectButton = byId('reflect');
const undoButton = byId('undo');
const undoLimit = 80;
const minZoom = .5;
const maxZoom = 4;
const background = byId('pdf');
const ink = byId('ink');
const ctx = ink.getContext('2d');
const hints = {
  pen: '선을 그은 뒤 펜을 떼지 않고 잠시 멈추면 직선이 됩니다.',
  erase: '지울 획이나 원을 펜으로 쓸어 주세요.',
  lasso: '펜으로 감싸 선택하세요. 안쪽은 이동, 모서리는 크기 조절, 둥근 손잡이는 회전입니다.',
  circle: '원의 중심에서 바깥으로 끌어 그리세요.'
};
const blankSize = { width: 1200, height: 750 };
const penEraserButtons = 2 | 32;
const toolButtons = [...document.querySelectorAll('[data-tool]')];
const swatches = [...document.querySelectorAll('[data-color]')];
let tool = 'pen';
let penEraser = false;
let penButtonReportedOnContact = false;
let penHoverReady = false;
let penHoverButton = false;
let penHoverTouched = false;
let eraseNextStroke = false;
let color = swatches[0].dataset.color;
let thickness = 3;
let pdf = null;
let pdfModule;
let pageIndex = 1;
let pageSize = blankSize;
let strokes = new Map([[1, []]]);
const undoHistory = new Map();
let selection = null;
let awaitingAxis = false;
let gesture = null;
const touchesOnScreen = new Map();
let pinch = null;
let zoom = 1;
let fitScale = 1;
let renderTimer;
let holdTimer;
let pageRequest = 0;
let fileRequest = 0;
let renderTask;
let currentPage = null;
let loading = false;
let canvasDensity = 1;
let displayScale = 1;
let pendingPaint = 0;
const currentStrokes = () => strokes.get(pageIndex);
const cssUnits = (size) => size / displayScale;
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

const axisHint = 'S펜으로 대칭축을 그으세요. 펜을 떼면 선택한 도형이 뒤집힙니다.';

function currentHint() {
  if (gesture?.oneStrokeErase) return 'S펜 지우개 · 펜촉을 떼면 이전 도구로 돌아갑니다.';
  if (penHoverButton && !penHoverTouched) return 'S펜 지우개 · 버튼을 놓고 지울 곳을 쓸어 주세요.';
  if (penEraser) return 'S펜 지우개 · 버튼을 놓으면 이전 도구로 돌아갑니다.';
  if (eraseNextStroke) return '지우개 대기 · 다음 S펜 한 획만 지웁니다.';
  return awaitingAxis ? axisHint : hints[tool];
}

function notice(message = currentHint(), isError = false) {
  byId('hint').textContent = message;
  byId('hint').classList.toggle('error', isError);
}

function clearSelection() {
  selection = null;
  awaitingAxis = false;
  updateReflectionButton();
}

function updateReflectionButton() {
  reflectButton.hidden = !selection;
  reflectButton.setAttribute('aria-pressed', String(awaitingAxis));
  reflectButton.textContent = awaitingAxis ? '선대칭 취소' : '선대칭';
}

function toggleReflection() {
  if (!selection || loading) return;
  stopGesture();
  awaitingAxis = !awaitingAxis;
  updateReflectionButton();
  notice();
  paintSoon();
}

function updateUndoButton() {
  undoButton.disabled = loading || Boolean(gesture) || !undoHistory.get(pageIndex)?.length;
}

function recordGesture() {
  if (gesture.before === currentStrokes()) return;
  const history = undoHistory.get(pageIndex) ?? [];
  history.push(gesture.before);
  if (history.length > undoLimit) history.shift();
  undoHistory.set(pageIndex, history);
}

function undo() {
  if (undoButton.disabled) return;
  strokes.set(pageIndex, undoHistory.get(pageIndex).pop());
  clearSelection();
  eraseNextStroke = false;
  updateToolButtons();
  updateUndoButton();
  notice('마지막 동작을 취소했습니다.');
  paintSoon();
}

undoButton.onclick = undo;
reflectButton.onclick = toggleReflection;
document.addEventListener('keydown', (event) => {
  if (event.key.toLowerCase() === 'z' && (event.ctrlKey || event.metaKey) &&
      !event.shiftKey && !event.altKey && !event.target?.closest?.('input, textarea, [contenteditable]')) {
    if (!undoButton.disabled) {
      event.preventDefault();
      undo();
    }
    return;
  }
  if (event.key !== 'Escape') return;
  if (eraseNextStroke) {
    eraseNextStroke = false;
    updateToolButtons();
    notice();
  } else if (awaitingAxis) toggleReflection();
});

function setTool(next) {
  stopGesture();
  eraseNextStroke = false;
  tool = next;
  clearSelection();
  updateToolButtons();
  notice();
  paintSoon();
}

function updateToolButtons() {
  const activeTool = penEraser || eraseNextStroke || gesture?.oneStrokeErase ? 'erase' : tool;
  for (const button of toolButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.tool === activeTool));
  }
}

function showPenEraser(active) {
  if (penEraser === active) return;
  penEraser = active;
  updateToolButtons();
  notice();
}

for (const button of toolButtons) button.onclick = () => setTool(button.dataset.tool);
function chooseColor(value, custom = false) {
  color = value;
  for (const swatch of swatches) {
    swatch.setAttribute('aria-pressed', String(!custom && swatch.dataset.color === color));
  }
  const picker = byId('custom-color').parentElement;
  picker.classList.toggle('active', custom);
  picker.style.color = custom ? color : '';
}
for (const swatch of swatches) swatch.onclick = () => chooseColor(swatch.dataset.color);
byId('custom-color').oninput = (event) => chooseColor(event.target.value, true);
byId('width').oninput = (event) => {
  thickness = Number(event.target.value);
  byId('width-value').value = thickness;
};

function fitPage() {
  const style = getComputedStyle(stage);
  // Keep the base scale independent of scrollbars appearing during a pinch.
  const viewport = workspace.getBoundingClientRect();
  const width = viewport.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 2;
  const height = viewport.height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - 2;
  const maxWidth = Math.min(width, 1100);
  fitScale = Math.max(.01, pdf ? maxWidth / pageSize.width : Math.min(maxWidth / pageSize.width, height / pageSize.height));
  sizeSheet();
  resizeInk();
}

function sizeSheet() {
  displayScale = fitScale * zoom;
  sheet.style.width = (pageSize.width * displayScale) + 'px';
  sheet.style.height = (pageSize.height * displayScale) + 'px';
}

function resizeInk() {
  canvasDensity = Math.min(
    displayScale * Math.min(devicePixelRatio || 1, 2),
    4096 / Math.max(pageSize.width, pageSize.height)
  );
  const width = Math.max(1, Math.round(pageSize.width * canvasDensity));
  const height = Math.max(1, Math.round(pageSize.height * canvasDensity));
  if (ink.width !== width) ink.width = width;
  if (ink.height !== height) ink.height = height;
  paintSoon();
}

function updateZoomControls() {
  zoomReset.textContent = Math.round(zoom * 100) + '%';
  zoomReset.disabled = loading || zoom === 1;
  zoomOut.disabled = loading || zoom === minZoom;
  zoomIn.disabled = loading || zoom === maxZoom;
}

function changeZoom(next, anchor, client) {
  zoom = Math.max(minZoom, Math.min(maxZoom, next));
  sizeSheet();
  const bounds = sheet.getBoundingClientRect();
  workspace.scrollLeft += bounds.left + anchor.x * displayScale - client.clientX;
  workspace.scrollTop += bounds.top + anchor.y * displayScale - client.clientY;
  updateZoomControls();
  // The two canvases stretch together during the gesture. Render at the new
  // resolution when the gesture settles so PDF rendering never blocks a pinch.
  if (selection) paintSoon();
}

function scheduleZoomRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    resizeInk();
    if (!loading) void renderPDF().catch(() => notice('PDF를 다시 표시할 수 없습니다.', true));
  }, 140);
}

function zoomAroundCenter(next) {
  if (loading || gesture) return;
  const bounds = workspace.getBoundingClientRect();
  const sheetBounds = sheet.getBoundingClientRect();
  const client = {
    clientX: (Math.max(bounds.left, sheetBounds.left) + Math.min(bounds.right, sheetBounds.right)) / 2,
    clientY: (Math.max(bounds.top, sheetBounds.top) + Math.min(bounds.bottom, sheetBounds.bottom)) / 2
  };
  changeZoom(next, position(client), client);
  scheduleZoomRender();
}

zoomOut.onclick = () => zoomAroundCenter(zoom / 1.25);
zoomIn.onclick = () => zoomAroundCenter(zoom * 1.25);
zoomReset.onclick = () => zoomAroundCenter(1);

async function renderPDF() {
  renderTask?.cancel();
  renderTask = null;
  if (!currentPage) {
    background.width = background.height = 1;
    return;
  }
  const viewport = currentPage.getViewport({ scale: canvasDensity });
  const frame = document.createElement('canvas');
  frame.width = Math.max(1, Math.ceil(viewport.width));
  frame.height = Math.max(1, Math.ceil(viewport.height));
  const task = currentPage.render({ canvas: frame, viewport });
  renderTask = task;
  try {
    await task.promise;
    if (renderTask !== task) return;
    background.width = frame.width;
    background.height = frame.height;
    background.getContext('2d').drawImage(frame, 0, 0);
  } catch (error) {
    if (error.name !== 'RenderingCancelledException' && renderTask === task) throw error;
  }
}

function pageControls() {
  const count = pdf?.numPages ?? 1;
  byId('page').textContent = pageIndex + ' / ' + count;
  byId('prev').disabled = loading || pageIndex === 1;
  byId('next').disabled = loading || pageIndex === count;
  updateZoomControls();
  updateUndoButton();
}
async function showPage(index) {
  eraseNextStroke = false;
  updateToolButtons();
  const request = ++pageRequest;
  clearTimeout(renderTimer);
  clearTouches();
  stopGesture();
  clearSelection();
  loading = true;
  pageControls();
  try {
    const next = pdf ? await pdf.getPage(index) : null;
    if (request !== pageRequest) return;
    pageIndex = index;
    currentPage = next;
    pageSize = next ? next.getViewport({ scale: 1 }) : blankSize;
    if (!strokes.has(index)) strokes.set(index, []);
    background.width = background.height = 1;
    fitPage();
    workspace.scrollTop = 0;
    workspace.scrollLeft = (workspace.scrollWidth - workspace.clientWidth) / 2;
    await renderPDF();
    if (request === pageRequest) notice();
  } catch {
    if (request === pageRequest) notice('이 PDF 페이지를 표시할 수 없습니다.', true);
  } finally {
    if (request === pageRequest) {
      loading = false;
      pageControls();
    }
  }
}

byId('open').onclick = () => byId('file').click();
byId('file').onchange = async (event) => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  const request = ++fileRequest;
  notice('PDF를 여는 중입니다.');
  let documentTask;
  try {
    pdfModule ??= import('./vendor/pdf.min.mjs').catch((error) => {
      pdfModule = null;
      throw error;
    });
    const library = await pdfModule;
    library.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs', import.meta.url).href;
    const base = new URL('./vendor/', import.meta.url);
    documentTask = library.getDocument({
      data: new Uint8Array(await file.arrayBuffer()),
      cMapUrl: new URL('cmaps/', base).href,
      cMapPacked: true,
      standardFontDataUrl: new URL('standard_fonts/', base).href,
      wasmUrl: new URL('wasm/', base).href,
      isEvalSupported: false
    });
    const documentPDF = await documentTask.promise;
    if (request !== fileRequest) {
      await documentPDF.destroy();
      return;
    }
    const previous = pdf;
    pdf = documentPDF;
    zoom = 1;
    stopGesture();
    strokes = new Map();
    undoHistory.clear();
    byId('filename').textContent = file.name;
    byId('filename').title = file.name;
    const showing = showPage(1);
    if (previous) void previous.destroy().catch(() => {});
    await showing;
  } catch (error) {
    if (documentTask) void documentTask.destroy().catch(() => {});
    if (request === fileRequest) {
      const message = error.name === 'PasswordException'
        ? '암호가 걸린 PDF입니다. 잠금을 해제한 사본을 열어 주세요.'
        : 'PDF를 열 수 없습니다. 파일을 다시 확인해 주세요.';
      notice(message, true);
    }
  }
};
byId('prev').onclick = () => void showPage(pageIndex - 1);
byId('next').onclick = () => void showPage(pageIndex + 1);

let previousWidth = 0;
let previousHeight = 0;
new ResizeObserver(() => {
  const bounds = workspace.getBoundingClientRect();
  if (bounds.width === previousWidth && bounds.height === previousHeight) return;
  previousWidth = bounds.width;
  previousHeight = bounds.height;
  clearTouches();
  stopGesture();
  fitPage();
  if (!loading) void renderPDF().catch(() => notice('PDF를 다시 표시할 수 없습니다.', true));
}).observe(workspace);

function paintSoon() {
  if (!pendingPaint) pendingPaint = requestAnimationFrame(paint);
}
function paint() {
  pendingPaint = 0;
  ctx.setTransform(canvasDensity, 0, 0, canvasDensity, 0, 0);
  ctx.clearRect(0, 0, pageSize.width, pageSize.height);
  ctx.lineJoin = ctx.lineCap = 'round';
  for (const item of currentStrokes() ?? []) drawItem(item);
  if (gesture?.item) drawItem(gesture.item);
  if (gesture?.kind === 'lasso' && gesture.points.length > 1) {
    const path = gesture.points;
    ctx.beginPath();
    ctx.moveTo(path[0].x, path[0].y);
    for (const point of path.slice(1)) ctx.lineTo(point.x, point.y);
    ctx.closePath();
    ctx.fillStyle = '#318b6822';
    ctx.fill();
    ctx.strokeStyle = '#216a52';
    ctx.lineWidth = cssUnits(1.6);
    ctx.setLineDash([cssUnits(5), cssUnits(4)]);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  if (gesture?.kind === 'axis') {
    const { start, last } = gesture;
    const copies = reflectionItems(start, last);
    if (copies.length) {
      drawItem({ type: 'ink', color: '#526968', width: 1.7 / fitScale, points: [start, last], dash: true });
      ctx.globalAlpha = .6;
      for (const item of copies) drawItem(item);
      ctx.globalAlpha = 1;
    }
  } else if (selection) {
    drawSelection(selection.box);
  }
}
function drawItem(item) {
  ctx.strokeStyle = ctx.fillStyle = item.color;
  ctx.lineWidth = item.width;
  ctx.beginPath();
  if (item.type === 'circle') {
    ctx.arc(item.center.x, item.center.y, item.radius, 0, 2 * Math.PI);
  } else {
    const points = item.points;
    if (points.length === 1 || (points.length === 2 && distance(points[0], points[1]) < .01)) {
      ctx.arc(points[0].x, points[0].y, item.width / 2, 0, 2 * Math.PI);
      ctx.fill();
      return;
    }
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
  }
  if (item.dash) ctx.setLineDash([item.width * 5, item.width * 4]);
  ctx.stroke();
  if (item.dash) ctx.setLineDash([]);
}
function rotate(point, angle) {
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  return { x: point.x * cosine - point.y * sine, y: point.x * sine + point.y * cosine };
}
const add = (a, b) => ({ x: a.x + b.x, y: a.y + b.y });
const subtract = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const times = (point, factor) => ({ x: point.x * factor, y: point.y * factor });
function reflectionItems(start, end) {
  const span = distance(start, end);
  if (span < cssUnits(12)) return [];
  const direction = times(subtract(end, start), 1 / span);
  const reflect = (point) => {
    const relative = subtract(point, start);
    const projection = relative.x * direction.x + relative.y * direction.y;
    const foot = add(start, times(direction, projection));
    return subtract(times(foot, 2), point);
  };
  return selection.items.map((item) => item.type === 'circle'
    ? { ...item, center: reflect(item.center) }
    : { ...item, points: item.points.map(reflect) });
}

function boxPoints(box) {
  const x = box.halfWidth + cssUnits(6);
  const y = box.halfHeight + cssUnits(6);
  const toPage = (p) => add(box.center, rotate(p, box.angle));
  const gap = cssUnits(25);
  const margin = cssUnits(13);
  const candidates = [
    [{ x: 0, y: -y }, { x: 0, y: -y - gap }],
    [{ x: 0, y }, { x: 0, y: y + gap }],
    [{ x, y: 0 }, { x: x + gap, y: 0 }],
    [{ x: -x, y: 0 }, { x: -x - gap, y: 0 }]
  ].map((pair) => pair.map(toPage));
  const visibleHandle = candidates.findIndex(([, p]) =>
    p.x > margin && p.x < pageSize.width - margin &&
    p.y > margin && p.y < pageSize.height - margin
  );
  const handleIndex = box.handleIndex ?? Math.max(0, visibleHandle);
  const [top, handle] = candidates[handleIndex];
  return {
    handleIndex,
    corners: [{ x: -x, y: -y }, { x, y: -y }, { x, y }, { x: -x, y }].map(toPage),
    top,
    handle
  };
}
function drawSelection(box) {
  const { corners, top, handle } = boxPoints(box);
  ctx.beginPath();
  ctx.moveTo(corners[0].x, corners[0].y);
  for (const point of corners.slice(1)) ctx.lineTo(point.x, point.y);
  ctx.closePath();
  ctx.strokeStyle = '#216a52';
  ctx.lineWidth = cssUnits(1.5);
  ctx.setLineDash([cssUnits(5), cssUnits(3)]);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.moveTo(top.x, top.y);
  ctx.lineTo(handle.x, handle.y);
  ctx.stroke();
  for (const p of corners) {
    const side = cssUnits(9);
    ctx.fillStyle = '#fff';
    ctx.fillRect(p.x - side / 2, p.y - side / 2, side, side);
    ctx.strokeRect(p.x - side / 2, p.y - side / 2, side, side);
  }
  ctx.beginPath();
  ctx.arc(handle.x, handle.y, cssUnits(10), 0, 2 * Math.PI);
  ctx.fillStyle = '#216a52';
  ctx.fill();
  ctx.beginPath();
  ctx.strokeStyle = '#fff';
  ctx.arc(handle.x, handle.y, cssUnits(4), -.7, 4.4);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(handle.x - cssUnits(2), handle.y - cssUnits(6));
  ctx.lineTo(handle.x + cssUnits(1), handle.y - cssUnits(4));
  ctx.lineTo(handle.x - cssUnits(2), handle.y - cssUnits(2));
  ctx.stroke();
}

function segmentDistance(p, a, b) {
  const direction = subtract(b, a);
  const lengthSquared = direction.x ** 2 + direction.y ** 2;
  if (!lengthSquared) return distance(p, a);
  const offset = subtract(p, a);
  const t = Math.max(0, Math.min(1, (offset.x * direction.x + offset.y * direction.y) / lengthSquared));
  return distance(p, add(a, times(direction, t)));
}
function crosses(a, b, c, d) {
  const cross = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const abC = cross(a, b, c), abD = cross(a, b, d);
  const cdA = cross(c, d, a), cdB = cross(c, d, b);
  return abC * abD < 0 && cdA * cdB < 0;
}
function touches(item, a, b, margin) {
  const threshold = margin + item.width / 2;
  if (item.type === 'circle') {
    const nearest = segmentDistance(item.center, a, b);
    const farthest = Math.max(distance(item.center, a), distance(item.center, b));
    return nearest <= item.radius + threshold && farthest >= item.radius - threshold;
  }
  const points = item.points;
  if (points.length === 1) return segmentDistance(points[0], a, b) <= threshold;
  return points.some((p, i) => {
    if (!i) return false;
    const q = points[i - 1];
    return crosses(a, b, p, q) || Math.min(
      segmentDistance(p, a, b), segmentDistance(q, a, b),
      segmentDistance(a, p, q), segmentDistance(b, p, q)
    ) <= threshold;
  });
}
function inPolygon(point, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i], b = polygon[j];
    if (segmentDistance(point, a, b) < .01) return true;
    if ((a.y > point.y) !== (b.y > point.y) &&
        point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}
function outline(item) {
  if (item.type !== 'circle') return item.points;
  return Array.from({ length: 24 }, (_, i) => {
    const angle = i * Math.PI / 12;
    return add(item.center, { x: Math.cos(angle) * item.radius, y: Math.sin(angle) * item.radius });
  });
}
function select(items) {
  if (!items.length) {
    clearSelection();
    notice();
    return;
  }
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const item of items) {
    const half = item.width / 2;
    const points = item.type === 'circle'
      ? [add(item.center, { x: -item.radius, y: -item.radius }), add(item.center, { x: item.radius, y: item.radius })]
      : item.points;
    for (const p of points) {
      left = Math.min(left, p.x - half);
      right = Math.max(right, p.x + half);
      top = Math.min(top, p.y - half);
      bottom = Math.max(bottom, p.y + half);
    }
  }
  selection = {
    items,
    box: {
      center: { x: (left + right) / 2, y: (top + bottom) / 2 },
      halfWidth: Math.max(cssUnits(10), (right - left) / 2),
      halfHeight: Math.max(cssUnits(10), (bottom - top) / 2),
      angle: 0
    }
  };
  updateReflectionButton();
  notice(hints.lasso);
}
function targetAt(point, box) {
  const { corners, handle } = boxPoints(box);
  if (distance(point, handle) <= cssUnits(14)) return 'rotate';
  if (corners.some((p) => distance(point, p) <= cssUnits(12))) return 'scale';
  const local = rotate(subtract(point, box.center), -box.angle);
  if (Math.abs(local.x) <= box.halfWidth + cssUnits(6) && Math.abs(local.y) <= box.halfHeight + cssUnits(6)) return 'move';
  return null;
}
function transform(point) {
  const { start, box, original, kind } = gesture;
  const initial = subtract(start, box.center);
  const current = subtract(point, box.center);
  const minSize = cssUnits(10);
  const factor = kind === 'scale'
    ? Math.max(minSize / Math.max(box.halfHeight, box.halfWidth),
      Math.min(10, Math.hypot(current.x, current.y) / Math.hypot(initial.x, initial.y)))
    : 1;
  const angle = kind === 'rotate'
    ? Math.atan2(current.y, current.x) - Math.atan2(initial.y, initial.x)
    : 0;
  const center = kind === 'move' ? add(box.center, subtract(point, start)) : box.center;
  const apply = (p) => add(center, rotate(times(subtract(p, box.center), factor), angle));
  // Keep earlier pages of history immutable. Only the selected objects need
  // writable copies, and only on the first move of this gesture.
  if (!gesture.transformed) {
    if (factor === 1 && angle === 0 && distance(center, box.center) === 0) return;
    const originals = selection.items;
    const copies = originals.map((item) => ({ ...item }));
    const replacements = new Map(originals.map((item, index) => [item, copies[index]]));
    strokes.set(pageIndex, currentStrokes().map((item) => replacements.get(item) ?? item));
    selection.items = copies;
    gesture.transformed = true;
  }
  for (const [i, item] of selection.items.entries()) {
    const source = original[i];
    if (source.type === 'circle') {
      item.center = apply(source.center);
      item.radius = source.radius * factor;
    } else {
      item.points = source.points.map(apply);
    }
    item.width = source.width * factor;
  }
  selection.box = { center, halfWidth: box.halfWidth * factor, halfHeight: box.halfHeight * factor, angle: box.angle + angle, handleIndex: box.handleIndex };
  if (kind === 'rotate') {
    const degrees = ((Math.round(angle * 180 / Math.PI) + 540) % 360) - 180;
    notice('회전 ' + degrees + '°');
  }
}
function position(event) {
  const bounds = ink.getBoundingClientRect();
  return {
    x: (event.clientX - bounds.left) * pageSize.width / bounds.width,
    y: (event.clientY - bounds.top) * pageSize.height / bounds.height
  };
}
function stopGesture() {
  clearTimeout(holdTimer);
  if (!gesture) return;
  const { id, oneStrokeErase } = gesture;
  recordGesture();
  gesture = null;
  updateUndoButton();
  if (oneStrokeErase) {
    updateToolButtons();
    notice();
  }
  if (ink.hasPointerCapture(id)) ink.releasePointerCapture(id);
  paintSoon();
}
function armHold(point) {
  clearTimeout(holdTimer);
  const active = gesture;
  active.holdPoint = point;
  holdTimer = setTimeout(() => {
    if (gesture !== active || active.kind !== 'pen' || active.straight) return;
    const points = active.item.points;
    const first = points[0], last = points[points.length - 1];
    const chord = distance(first, last);
    if (chord < cssUnits(18)) return;
    let length = 0;
    let deviation = 0;
    for (let i = 1; i < points.length; i++) {
      length += distance(points[i - 1], points[i]);
      deviation = Math.max(deviation, segmentDistance(points[i], first, last));
    }
    if (length > chord * 1.35 || deviation > Math.max(cssUnits(7), chord * .14)) return;
    active.straight = true;
    active.item.points = [first, last];
    paintSoon();
  }, 470);
}
function eraseAt(a, b) {
  const remaining = currentStrokes().filter((item) => !touches(item, a, b, cssUnits(8)));
  if (remaining.length === currentStrokes().length) return;
  strokes.set(pageIndex, remaining);
  if (selection?.items.some((item) => !remaining.includes(item))) clearSelection();
}
function clearTouches() {
  pinch = null;
  touchesOnScreen.clear();
}

function touchPoint(event) {
  return { x: event.clientX, y: event.clientY };
}
function pinchGeometry() {
  const [first, second] = touchesOnScreen.values();
  return {
    span: distance(first, second),
    client: { clientX: (first.x + second.x) / 2, clientY: (first.y + second.y) / 2 }
  };
}
workspace.addEventListener('pointerdown', (event) => {
  if (event.pointerType !== 'touch' || loading || gesture || touchesOnScreen.size >= 2) return;
  workspace.setPointerCapture(event.pointerId);
  touchesOnScreen.set(event.pointerId, touchPoint(event));
  if (touchesOnScreen.size === 2) {
    clearTimeout(renderTimer);
    const { span, client } = pinchGeometry();
    pinch = { span: Math.max(1, span), anchor: position(client), zoom };
  }
});
workspace.addEventListener('pointermove', (event) => {
  const previous = touchesOnScreen.get(event.pointerId);
  if (!previous) return;
  const current = touchPoint(event);
  touchesOnScreen.set(event.pointerId, current);
  if (pinch) {
    const { span, client } = pinchGeometry();
    changeZoom(pinch.zoom * span / pinch.span, pinch.anchor, client);
  } else {
    workspace.scrollLeft += previous.x - current.x;
    workspace.scrollTop += previous.y - current.y;
  }
});
function releaseTouch(event) {
  if (touchesOnScreen.delete(event.pointerId) && pinch) {
    pinch = null;
    scheduleZoomRender();
  }
}
for (const eventName of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  workspace.addEventListener(eventName, releaseTouch);
}

function penTouchesPage(event) {
  return (event.buttons & 32) !== 0 || event.pressure > 0 ||
    (!penHoverButton && event.type === 'pointerdown' && event.button === 0) ||
    (event.type === 'pointerdown' && event.button === 5);
}

function updatePenInput(event, touching) {
  const modifierReported = (event.buttons & penEraserButtons) !== 0 ||
    (event.type === 'pointerdown' && (event.button === 2 || event.button === 5));
  // A browser may report the side button during hover, but omit it on
  // contact. Keep that press until an explicit release or a new hover event.
  const explicitRelease = event.button === 2 || event.button === 5;
  // Some Android pen events use the primary bit even when the tip is
  // hovering. Recognize its transition only from an observed idle hover.
  if (event.buttons === 0 || (explicitRelease && !modifierReported)) {
    if (penHoverButton) {
      penButtonReportedOnContact = false;
      if (!penHoverTouched && tool !== 'erase') eraseNextStroke = !eraseNextStroke;
      penHoverButton = false;
    }
  }
  if (!touching && !gesture && event.type === 'pointermove') {
    if (event.buttons === 1 && penHoverReady) {
      penHoverButton = true;
      penHoverTouched = false;
    }
    penHoverReady = event.buttons === 0;
  } else {
    penHoverReady = false;
  }
  if (penHoverButton && touching) penHoverTouched = true;
  const held = modifierReported || penHoverButton ||
    (penEraser && touching && !explicitRelease && !penButtonReportedOnContact);
  if (!touching || !held) penButtonReportedOnContact = false;
  else if (modifierReported) penButtonReportedOnContact = true;
  showPenEraser(held);
  return held;
}

function startGesture(event, point, temporaryErase, resumed = false) {
  const mode = temporaryErase ? 'erase' : awaitingAxis ? 'axis' : tool;
  gesture = {
    id: event.pointerId, start: point, last: point, kind: mode,
    temporaryErase, resumed, before: currentStrokes()
  };
  updateUndoButton();
  if (mode === 'axis') {
    paintSoon();
    return;
  }
  if (mode === 'lasso' && selection) {
    const kind = targetAt(point, selection.box);
    if (kind) {
      Object.assign(gesture, {
        kind,
        box: {
          ...selection.box,
          handleIndex: kind === 'rotate' ? boxPoints(selection.box).handleIndex : undefined
        },
        original: selection.items.map((item) => ({ ...item }))
      });
      return;
    }
  }
  if (!temporaryErase) clearSelection();
  const style = { color, width: thickness / fitScale };
  if (mode === 'pen') {
    gesture.item = { ...style, type: 'ink', points: [point] };
  } else if (mode === 'circle') {
    gesture.item = { ...style, type: 'circle', center: point, radius: 0 };
  } else if (mode === 'lasso') {
    gesture.points = [point];
  } else {
    eraseAt(point, point);
  }
  paintSoon();
}

function beginContact(event, temporaryErase) {
  const oneStrokeErase = event.pointerType === 'pen' && eraseNextStroke && !temporaryErase;
  if (pinch) scheduleZoomRender();
  clearTouches();
  event.preventDefault();
  ink.setPointerCapture(event.pointerId);
  startGesture(event, position(event), temporaryErase || oneStrokeErase);
  if (oneStrokeErase) {
    eraseNextStroke = false;
    gesture.oneStrokeErase = true;
    updateToolButtons();
    notice();
  }
}

ink.addEventListener('pointerdown', (event) => {
  if (loading || gesture || event.pointerType === 'touch') return;
  if (event.pointerType === 'pen') {
    const touching = penTouchesPage(event);
    const temporaryErase = updatePenInput(event, touching);
    // Cancel the browser's default action even if the side button was pressed
    // before the tip touched the page.
    if (temporaryErase) event.preventDefault();
    if (touching) beginContact(event, temporaryErase);
  } else if (event.button === 0) {
    beginContact(event, false);
  }
});
function advance(point) {
  const active = gesture;
  const delta = distance(point, active.last);
  if (delta < cssUnits(.35)) return;
  switch (active.kind) {
    case 'pen':
      if (active.straight) {
        active.item.points[1] = point;
      } else {
        active.item.points.push(point);
        if (!active.holdPoint || distance(point, active.holdPoint) > cssUnits(2.5)) armHold(point);
      }
      break;
    case 'circle':
      active.item.radius = distance(active.start, point);
      break;
    case 'erase':
      eraseAt(active.last, point);
      break;
    case 'lasso':
      active.points.push(point);
      break;
    case 'axis':
      break;
    default:
      transform(point);
  }
  active.last = point;
  paintSoon();
}
ink.addEventListener('pointermove', (event) => {
  if (gesture && gesture.id !== event.pointerId) return;
  if (event.pointerType !== 'pen') {
    if (gesture) advance(position(event));
    return;
  }
  const touching = penTouchesPage(event);
  const temporaryErase = updatePenInput(event, touching);
  if (!gesture && !loading && touching) {
    beginContact(event, temporaryErase);
    return;
  }
  if (gesture && !gesture.oneStrokeErase && gesture.temporaryErase !== temporaryErase) {
    if (gesture.kind === 'pen' || !touching) finishGesture();
    else if (gesture.kind === 'rotate') delete selection.box.handleIndex;
    if (touching) {
      recordGesture();
      startGesture(event, position(event), temporaryErase, true);
    } else stopGesture();
  } else if (gesture) {
    if (touching) advance(position(event));
    else {
      finishGesture();
      stopGesture();
    }
  }
});

function finishGesture() {
  clearTimeout(holdTimer);
  const active = gesture;
  if (active.kind === 'pen' && (!active.resumed || active.item.points.length > 1)) {
    strokes.set(pageIndex, [...currentStrokes(), active.item]);
  }
  if (active.kind === 'circle' && active.item.radius >= cssUnits(3)) {
    strokes.set(pageIndex, [...currentStrokes(), active.item]);
    tool = 'lasso';
    updateToolButtons();
    select([active.item]);
  }
  if (active.kind === 'lasso') {
    const { points, start } = active;
    const loop = points.length > 3 && points.some((p) => distance(p, start) >= cssUnits(10));
    const items = loop
      ? currentStrokes().filter((item) => outline(item).every((p) => inPolygon(p, points)))
      : [...currentStrokes()].reverse().filter((item) => touches(item, start, start, cssUnits(8))).slice(0, 1);
    select(items);
  }
  if (active.kind === 'axis') {
    const copies = reflectionItems(active.start, active.last);
    if (copies.length) {
      const replacements = new Map(selection.items.map((item, index) => [item, copies[index]]));
      strokes.set(pageIndex, currentStrokes().map((item) => replacements.get(item) ?? item));
      clearSelection();
      notice('선대칭을 적용했습니다.');
    } else {
      notice('대칭축을 조금 더 길게 그어 주세요.');
    }
  }
  if (active.kind === 'rotate') {
    delete selection.box.handleIndex;
    notice();
  }
}

ink.addEventListener('pointerup', (event) => {
  if (gesture?.id === event.pointerId) {
    if (!gesture.temporaryErase) advance(position(event));
    finishGesture();
    stopGesture();
  }
  if (event.pointerType === 'pen') updatePenInput(event, false);
});
for (const eventName of ['pointercancel', 'lostpointercapture', 'pointerleave']) {
  ink.addEventListener(eventName, (event) => {
    if (eventName !== 'pointerleave' && gesture?.id === event.pointerId) stopGesture();
    if (!gesture && event.pointerType === 'pen') {
      if (eventName === 'lostpointercapture') return;
      resetPenInput();
    }
  });
}
function resetPenInput() {
  penButtonReportedOnContact = false;
  penHoverReady = false;
  penHoverButton = false;
  showPenEraser(false);
}
window.addEventListener('blur', () => {
  stopGesture();
  eraseNextStroke = false;
  resetPenInput();
  updateToolButtons();
  notice();
});
ink.addEventListener('contextmenu', (event) => event.preventDefault());
if (new URLSearchParams(window.location.search).has('pen-debug')) {
  const report = document.createElement('pre');
  report.className = 'pen-debug';
  report.textContent = 'S펜 입력 확인 · 화면에서 펜을 움직여 주세요.';
  document.body.append(report);
  const lines = [];
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'pointerleave', 'lostpointercapture', 'contextmenu']) {
    ink.addEventListener(type, (event) => {
      const line = [
        type, event.pointerType || '–', 'button=' + event.button, 'buttons=' + event.buttons,
        'pressure=' + (event.pressure?.toFixed(2) ?? '–'),
        penHoverButton ? '지우개(호버 신호)' :
          (eraseNextStroke || gesture?.oneStrokeErase) ? '지우개(한 획)' : penEraser ? '지우개' : tool,
        gesture ? '접촉' : '대기'
      ].join('  ');
      if (line === lines.at(-1)) return;
      lines.push(line);
      if (lines.length > 12) lines.shift();
      report.textContent = lines.join('\n');
    });
  }
}
fitPage();
pageControls();
