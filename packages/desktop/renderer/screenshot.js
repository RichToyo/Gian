import {
  AnnotationHistory, clamp, drawAnnotation, exactImagePoint, fillAt, fillRect, fillsOf,
  imagePoint as toImagePoint, mosaicGrid, moveFill, moveSelection, nextStampNumber,
  normalizedRect, optionsPosition, resizeSelection, stampAt, stampDiameter, stampPoint, statusTop, toolbarPosition,
} from '../dist/screenshot/annotations.js';
import { blurCell, blurCells } from '../dist/screenshot/blur.js';
import { hexColor, LOUPE_PIXELS, loupeCell, loupePosition, pixelAt } from '../dist/screenshot/loupe.js';
import { MAX_PINS } from '../dist/screenshot/pin-geometry.js';
import './tip.js';

(() => {
  const api = window.gianScreenshotOverlay;
  const canvas = document.getElementById('capture-canvas');
  const context = canvas.getContext('2d', { alpha: false });
  const toolbar = document.getElementById('toolbar');
  const options = document.getElementById('options');
  const targetLabel = document.getElementById('target-label');
  const selectionSize = document.getElementById('selection-size');
  const status = document.getElementById('capture-status');
  const loupe = document.getElementById('loupe');
  const loupeCanvas = document.getElementById('loupe-canvas');
  const loupeContext = loupeCanvas.getContext('2d', { alpha: false });
  const loupeSwatch = document.getElementById('loupe-swatch');
  const loupeColor = document.getElementById('loupe-color');
  const loupeSize = document.getElementById('loupe-size');
  const loupeSample = new OffscreenCanvas(LOUPE_PIXELS, LOUPE_PIXELS).getContext('2d');
  const undoButton = document.getElementById('undo-button');
  const redoButton = document.getElementById('redo-button');
  const copyButton = document.getElementById('copy-button');
  const pinButton = document.getElementById('pin-button');
  const saveButton = document.getElementById('save-button');
  const cancelButton = document.getElementById('cancel-button');
  const completeButton = document.getElementById('complete-button');
  const deleteButton = document.getElementById('delete-selected');
  const customColor = document.getElementById('custom-color');
  const textEditor = document.getElementById('text-editor');

  // The frozen screen, as an ImageBitmap.
  let image = null;
  let capture = null;
  let selection = null;
  let drag = null;
  let activeAction = null;
  const history = new AnnotationHistory();
  let fontSize = 18;
  let generation = 0;
  let tool = 'cursor';
  let color = '#ff4d4f';
  // A filled rectangle starts out black, so it keeps a colour of its own.
  let fillColor = '#111111';
  let lineWidthCss = 2;
  let claimed = false;
  let pendingClaim = null;
  let completing = false;
  let textPoint = null;
  // The mosaic of the whole frame, with the filled rectangles it was made with.
  let frameMosaic = null;
  // Blurred copies of the crop and, while the crop is being changed, of the
  // whole frame. Each is a pattern with the rectangle it was made from.
  let cropBlur = null;
  let frameBlur = null;
  // CPU copy of the frozen frame with the filled rectangles painted in.
  // Everything that reads pixels samples this, so nothing that a rectangle hides
  // gets into a blur, a mosaic block next to it or the loupe.
  let source = null;
  let sourceFills = [];
  let cover = 'mosaic';
  // The pointer in CSS pixels while it is over this display.
  let cursor = null;
  // Index of the stamp or filled rectangle that the arrow and Delete keys act
  // on, or -1.
  let selectedLayer = -1;
  let nudging = false;
  // The menu of the tool in use. Choosing a tool opens it, drawing closes it.
  let optionsOpen = false;

  const HANDLE_NAMES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

  function scaleX() {
    return canvas.width / Math.max(1, window.innerWidth);
  }

  function scaleY() {
    return canvas.height / Math.max(1, window.innerHeight);
  }

  function scaleAverage() {
    const dpr = window.devicePixelRatio;
    if (Math.round(innerWidth * dpr) === canvas.width && Math.round(innerHeight * dpr) === canvas.height) {
      return dpr;
    }
    return (scaleX() + scaleY()) / 2;
  }

  // Use physical source pixels throughout. scaleX/Y map CSS coordinates to
  // the actual per-display DPR, including fractional Windows display scales.
  function sizeCanvasToDisplay() {
    canvas.width = image.width;
    canvas.height = image.height;
  }

  function imagePoint(event) {
    return toImagePoint(
      { x: event.clientX, y: event.clientY }, canvas.getBoundingClientRect(), canvas,
    );
  }

  function exactPoint(event) {
    return exactImagePoint(
      { x: event.clientX, y: event.clientY }, canvas.getBoundingClientRect(), canvas,
    );
  }

  function cssPoint(point) {
    return { x: point.x / scaleX(), y: point.y / scaleY() };
  }

  function pointInRect(point, rect) {
    return point.x >= rect.x && point.x <= rect.x + rect.width
      && point.y >= rect.y && point.y <= rect.y + rect.height;
  }

  function clampToSelection(point) {
    return {
      x: clamp(point.x, selection.x, selection.x + selection.width),
      y: clamp(point.y, selection.y, selection.y + selection.height),
    };
  }

  function displayStatus(message) {
    status.textContent = message;
    status.hidden = !message;
    placeStatus();
  }

  /** The bar and the menu of the tool in use, where they are now. */
  function shownBars() {
    return [toolbar, options].filter(box => box.checkVisibility())
      .map(box => ({ x: box.offsetLeft, y: box.offsetTop, width: box.offsetWidth, height: box.offsetHeight }));
  }

  function placeStatus() {
    if (status.hidden) return;
    const height = status.offsetHeight;
    // The bar and its open menu are one thing to keep clear of.
    const boxes = shownBars();
    const y = Math.min(...boxes.map(box => box.y));
    const bar = boxes.length ? { y, height: Math.max(...boxes.map(box => box.y + box.height)) - y } : null;
    status.style.top = `${statusTop(height, bar, innerHeight) + height / 2}px`;
  }

  function flashStatus(message, duration) {
    const current = capture;
    displayStatus(message);
    window.setTimeout(() => {
      if (capture === current && status.textContent === message) displayStatus('');
    }, duration);
  }

  function releaseCaptureMemory() {
    // The renderer survives cancellation and completion. Ownership does not.
    generation++;
    claimed = false;
    pendingClaim = null;
    completing = false;
    toolbar.inert = false;
    targetLabel.textContent = '';
    textEditor.hidden = true;
    textEditor.value = '';
    textPoint = null;
    displayStatus('');
    capture = null;
    selection = null;
    drag = null;
    activeAction = null;
    history.clear();
    selectLayer(-1);
    frameMosaic = cropBlur = frameBlur = source = cursor = null;
    sourceFills = [];
    image?.close();
    image = null;
    canvas.width = 1;
    canvas.height = 1;
    setTool('cursor');
  }

  function selectLayer(index) {
    selectedLayer = index;
    nudging = false;
  }

  function setCover(nextCover) {
    cover = nextCover;
    markChoice('[data-cover]', document.querySelector(`[data-cover="${cover}"]`));
  }

  function toolButton(name) {
    return toolbar.querySelector(`[data-tool="${name}"]`);
  }

  function setTool(nextTool) {
    commitText();
    selectLayer(-1);
    const button = toolButton(nextTool);
    if (tool !== nextTool) {
      const before = toolButton(tool);
      before.setAttribute('aria-pressed', 'false');
      before.removeAttribute('aria-expanded');
      before.removeAttribute('aria-controls');
      delete before.dataset.hint;
      button.setAttribute('aria-pressed', 'true');
      // Right after its button, for Tab and for a screen reader.
      button.after(options);
    }
    tool = nextTool;
    optionsOpen = tool !== 'cursor';
    options.setAttribute('aria-label', `${button.getAttribute('aria-label')} options`);
    options.querySelector('.colors').hidden = tool === 'cover';
    options.querySelector('.covers').hidden = tool !== 'cover';
    const selectable = { stamp: ' stamp', fill: ' rectangle' }[tool] ?? '';
    deleteButton.dataset.tip = `Delete selected${selectable}`;
    deleteButton.setAttribute('aria-label', deleteButton.dataset.tip);
    showColor();
    options.querySelector('.fonts').hidden = tool !== 'text';
    const widths = options.querySelector('.widths');
    widths.hidden = tool === 'text' || tool === 'fill';
    // One set of three sizes serves strokes, brushes and stamps.
    const [group, names] = tool === 'stamp' ? ['Stamp size', ['Small', 'Medium', 'Large']]
      : [tool === 'cover' ? 'Brush size' : 'Stroke width', ['Thin', 'Medium', 'Thick']];
    widths.setAttribute('aria-label', group);
    widths.querySelectorAll('button').forEach((choice, i) => {
      choice.dataset.tip = names[i];
      choice.setAttribute('aria-label', names[i]);
    });
    canvas.style.cursor = tool === 'text' ? 'text' : 'crosshair';
    updateFloatingUi();
  }

  function mosaicSource() {
    const fills = committedFills();
    if (frameMosaic && sameLayers(frameMosaic.fills, fills)) return frameMosaic.pattern;
    const grid = mosaicGrid(canvas, scaleAverage());
    const small = document.createElement('canvas');
    small.width = grid.width;
    small.height = grid.height;
    const ctx = small.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(fills.length ? sourceContext().canvas : image, 0, 0, small.width, small.height);
    const pattern = context.createPattern(small, 'no-repeat');
    if (!pattern) throw new Error('Could not create mosaic');
    // Keep the block grid anchored to the source even in a translated crop.
    pattern.setTransform(new DOMMatrix().scale(grid.scaleX, grid.scaleY));
    frameMosaic = { fills, pattern };
    return pattern;
  }

  // Without the rectangle that is being drawn or moved. What samples the frame
  // follows when the pointer is released, before anything can be exported.
  function committedFills() {
    return fillsOf(history.layers);
  }

  // Layers are never changed in place, so the same objects mean the same pixels.
  function sameLayers(a, b) {
    return a.length === b.length && a.every((layer, i) => layer === b[i]);
  }

  function sourceContext() {
    const fills = committedFills();
    if (source && sameLayers(sourceFills, fills)) return source;
    if (!source) {
      const copy = document.createElement('canvas');
      copy.width = image.width;
      copy.height = image.height;
      source = copy.getContext('2d', { alpha: false, willReadFrequently: true });
    }
    source.drawImage(image, 0, 0);
    for (const fill of fills) drawAnnotation(source, fill, null);
    sourceFills = fills;
    return source;
  }

  function buildBlur(rect) {
    const cell = blurCell(scaleAverage());
    const pixels = sourceContext().getImageData(rect.x, rect.y, rect.width, rect.height).data;
    const cells = blurCells(pixels, rect.width, rect.height, cell);
    const small = document.createElement('canvas');
    small.width = cells.width;
    small.height = cells.height;
    small.getContext('2d').putImageData(new ImageData(cells.data, cells.width, cells.height), 0, 0);
    const pattern = context.createPattern(small, 'no-repeat');
    if (!pattern) throw new Error('Could not create blur');
    pattern.setTransform(new DOMMatrix().translate(rect.x - cell, rect.y - cell).scale(cell));
    return { rect, pattern, fills: sourceFills };
  }

  // Blur only what is inside the crop, so nothing that was cropped out shows
  // up in the export. Redoing that on every frame of a resize would be slow:
  // until the pointer is released, the preview uses the whole frame instead.
  function blurSource() {
    if (drag?.kind === 'move-selection' || drag?.kind === 'resize-selection') {
      if (!frameBlur || !sameLayers(frameBlur.fills, committedFills())) {
        frameBlur = buildBlur({ x: 0, y: 0, width: canvas.width, height: canvas.height });
      }
      return frameBlur.pattern;
    }
    if (!cropBlur || !sameLayers(cropBlur.fills, committedFills())
      || ['x', 'y', 'width', 'height'].some(key => cropBlur.rect[key] !== selection[key])) {
      cropBlur = buildBlur({ ...selection });
    }
    return cropBlur.pattern;
  }

  // The layers on screen: one that is being dragged replaces its old state in
  // place, keeping its order, and a new one comes last.
  function shownLayers() {
    if (!activeAction) return history.layers;
    return drag?.kind === 'move-layer'
      ? history.layers.map((layer, i) => i === drag.index ? activeAction : layer)
      : [...history.layers, activeAction];
  }

  function drawLayers(ctx) {
    const layers = shownLayers();
    const fills = fillsOf(layers);
    for (const layer of layers) {
      if (layer.kind !== 'blur' && layer.kind !== 'mosaic') {
        drawAnnotation(ctx, layer, null);
        continue;
      }
      // A mosaic or blur of one solid colour is that colour. Leaving filled
      // rectangles out of the brush keeps every one of their pixels exact.
      ctx.save();
      for (const { rect } of fills) {
        ctx.beginPath();
        ctx.rect(0, 0, canvas.width, canvas.height);
        ctx.rect(rect.x, rect.y, rect.width, rect.height);
        ctx.clip('evenodd');
      }
      drawAnnotation(ctx, layer, layer.kind === 'blur' ? blurSource() : mosaicSource());
      ctx.restore();
    }
  }

  // The preview and export share the same native-pixel compositor. Only
  // the output origin changes; selection chrome is drawn separately.
  function drawFrame(ctx) {
    ctx.drawImage(image, 0, 0);
    if (!selection) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(selection.x, selection.y, selection.width, selection.height);
    ctx.clip();
    drawLayers(ctx);
    ctx.restore();
  }

  function handlePoints(rect) {
    const left = rect.x;
    const centerX = rect.x + rect.width / 2;
    const right = rect.x + rect.width;
    const top = rect.y;
    const centerY = rect.y + rect.height / 2;
    const bottom = rect.y + rect.height;
    return [
      { x: left, y: top }, { x: centerX, y: top }, { x: right, y: top },
      { x: right, y: centerY }, { x: right, y: bottom }, { x: centerX, y: bottom },
      { x: left, y: bottom }, { x: left, y: centerY },
    ];
  }

  function drawSelection(ctx) {
    if (!selection) {
      ctx.fillStyle = 'rgba(0, 0, 0, 0.42)';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return;
    }
    ctx.save();
    ctx.fillStyle = 'rgba(0, 0, 0, 0.48)';
    ctx.beginPath();
    ctx.rect(0, 0, canvas.width, canvas.height);
    ctx.rect(selection.x, selection.y, selection.width, selection.height);
    ctx.fill('evenodd');
    ctx.strokeStyle = '#27d885';
    ctx.lineWidth = Math.max(1, scaleAverage());
    ctx.strokeRect(selection.x, selection.y, selection.width, selection.height);
    const radius = 3.5 * scaleAverage();
    ctx.fillStyle = '#fff';
    ctx.strokeStyle = '#0bb66a';
    ctx.lineWidth = Math.max(1, scaleAverage());
    for (const point of handlePoints(selection)) {
      ctx.beginPath();
      ctx.arc(point.x, point.y, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    const selected = drag?.kind === 'move-layer' ? activeAction : history.layers[selectedLayer];
    if (selected) {
      // Chrome only: the export draws layers without this ring.
      const gap = 3 * scaleAverage();
      ctx.beginPath();
      if (selected.kind === 'fill') {
        const { x, y, width, height } = selected.rect;
        ctx.rect(x - gap, y - gap, width + gap * 2, height + gap * 2);
      } else {
        ctx.arc(selected.point.x, selected.point.y, selected.size / 2 + gap, 0, Math.PI * 2);
      }
      ctx.strokeStyle = '#111';
      ctx.lineWidth = 3 * scaleAverage();
      ctx.stroke();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = scaleAverage();
      ctx.stroke();
    }
    ctx.restore();
  }

  function render() {
    if (!image) return;
    context.setTransform(1, 0, 0, 1, 0, 0);
    drawFrame(context);
    drawSelection(context);
    updateFloatingUi();
  }

  // Pointermove fires far more often than the display refreshes; coalesce the
  // full-canvas re-blit into one paint per animation frame.
  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      render();
    });
  }

  // Shown while aiming for the first corner, drawing the selection and moving
  // one of its edges. All of it is drawn from one copy of the frozen frame.
  function updateLoupe() {
    const active = capture && cursor && !completing
      && (drag ? drag.kind === 'new-selection' || drag.kind === 'resize-selection' : !selection);
    loupe.hidden = !active;
    if (!active) return null;

    const pixel = pixelAt(cursor, canvas.getBoundingClientRect(), canvas);
    const cell = loupeCell(devicePixelRatio);
    const side = LOUPE_PIXELS * cell;
    const half = (LOUPE_PIXELS - 1) / 2;
    const left = pixel.x - half;
    const top = pixel.y - half;
    const sample = sourceContext().getImageData(left, top, LOUPE_PIXELS, LOUPE_PIXELS);
    const middle = (LOUPE_PIXELS * half + half) * 4;
    const color = hexColor(sample.data[middle], sample.data[middle + 1], sample.data[middle + 2]);

    if (loupeCanvas.width !== side) {
      loupeCanvas.width = loupeCanvas.height = side;
      loupeCanvas.style.width = loupeCanvas.style.height = `${side / devicePixelRatio}px`;
    }
    const ctx = loupeContext;
    ctx.fillStyle = '#1e2025';
    ctx.fillRect(0, 0, side, side);
    loupeSample.putImageData(sample, 0, 0);
    // Beyond the display there is nothing to show. The sample is black there.
    const [x1, y1] = [Math.max(0, -left), Math.max(0, -top)];
    const x2 = Math.min(LOUPE_PIXELS, canvas.width - left);
    const y2 = Math.min(LOUPE_PIXELS, canvas.height - top);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(loupeSample.canvas, x1, y1, x2 - x1, y2 - y1,
      x1 * cell, y1 * cell, (x2 - x1) * cell, (y2 - y1) * cell);

    const line = ctx.lineWidth = Math.max(1, Math.round(devicePixelRatio));
    // A sharp frame around a rectangle, covering none of it.
    const frame = (style, x, y, width, height, gap = 0) => {
      const outset = gap + line / 2;
      ctx.strokeStyle = style;
      ctx.strokeRect(x - outset, y - outset, width + outset * 2, height + outset * 2);
    };
    const start = half * cell;
    if (selection) {
      // Dim what the export will cut off, but not the pixel being read.
      const crop = [
        (selection.x - left) * cell, (selection.y - top) * cell,
        selection.width * cell, selection.height * cell,
      ];
      ctx.fillStyle = 'rgba(0, 0, 0, 0.48)';
      ctx.beginPath();
      ctx.rect(0, 0, side, side);
      ctx.rect(...crop);
      ctx.fill('evenodd');
      frame('#27d885', ...crop);
      ctx.fillStyle = color;
      ctx.fillRect(start, start, cell, cell);
    }
    // Lines point at the pixel without covering it.
    ctx.fillStyle = 'rgba(39, 216, 133, 0.4)';
    for (const at of [0, start + cell]) {
      ctx.fillRect(at, start, start, cell);
      ctx.fillRect(start, at, cell, start);
    }
    frame('#fff', start, start, cell, cell);
    frame('#000', start, start, cell, cell, line);

    loupeSwatch.style.background = loupeColor.textContent = color;
    loupeSize.hidden = !selection;
    loupeSize.textContent = selection ? `${selection.width} × ${selection.height} px` : '';
    const size = { width: loupe.offsetWidth, height: loupe.offsetHeight };
    const position = loupePosition(cursor, size, { width: innerWidth, height: innerHeight });
    loupe.style.transform = `translate(${position.x}px, ${position.y}px)`;
    return { ...position, ...size };
  }

  let loupeQueued = false;
  function scheduleLoupe() {
    if (loupeQueued) return;
    loupeQueued = true;
    requestAnimationFrame(() => {
      loupeQueued = false;
      updateLoupe();
    });
  }

  function updateFloatingUi() {
    const magnifier = updateLoupe();
    targetLabel.hidden = !capture || !!selection;
    if (!selection || selection.width < 1 || selection.height < 1) {
      toolbar.hidden = true;
      selectionSize.hidden = true;
      placeStatus();
      return;
    }
    toolbar.hidden = !!drag;
    options.hidden = !optionsOpen;
    if (tool !== 'cursor') {
      const button = toolButton(tool);
      button.setAttribute('aria-expanded', String(optionsOpen));
      button.setAttribute('aria-controls', 'options');
      button.dataset.hint = 'Click for its options';
    }
    selectionSize.hidden = false;
    selectionSize.textContent = `${selection.width} × ${selection.height} px`;
    undoButton.disabled = !history.canUndo;
    redoButton.disabled = !history.canRedo;
    deleteButton.disabled = selectedLayer < 0;

    const rect = {
      ...cssPoint(selection),
      width: selection.width / scaleX(),
      height: selection.height / scaleY(),
    };
    const bar = { width: toolbar.offsetWidth, height: toolbar.offsetHeight };
    const viewport = { width: innerWidth, height: innerHeight };
    const pos = toolbarPosition(rect, bar, viewport);
    toolbar.style.left = `${pos.x}px`;
    toolbar.style.top = `${pos.y}px`;
    if (optionsOpen && !toolbar.hidden) {
      const button = toolButton(tool);
      // Its words are not whole pixels wide.
      const menu = { width: Math.ceil(options.getBoundingClientRect().width), height: options.offsetHeight };
      const at = optionsPosition(pos.x + button.offsetLeft + button.offsetWidth / 2, menu, { ...pos, ...bar }, rect, viewport);
      options.style.left = `${at.x}px`;
      options.style.top = `${at.y}px`;
      // Tooltips go where neither the bar nor its menu is.
      options.dataset.tipSide = at.side;
      toolbar.dataset.tipSide = at.side === 'above' ? 'below' : 'above';
    } else {
      delete toolbar.dataset.tipSide;
    }
    placeStatus();

    const badgeWidth = selectionSize.offsetWidth;
    const badgeHeight = selectionSize.offsetHeight;
    const left = clamp(rect.x, 6, innerWidth - badgeWidth - 6);
    let top = rect.y - badgeHeight - 9;
    if (top < 6) top = rect.y + 9;
    // The nearest place above the bar and its menu, or below them.
    const boxes = shownBars().filter(box => left < box.x + box.width && left + badgeWidth > box.x);
    if (boxes.some(box => top < box.y + box.height && top + badgeHeight > box.y)) {
      const above = Math.min(...boxes.map(box => box.y)) - badgeHeight - 6;
      top = above >= 6 ? above : Math.max(...boxes.map(box => box.y + box.height)) + 6;
    }
    top = clamp(top, 6, innerHeight - badgeHeight - 6);
    selectionSize.style.left = `${left}px`;
    selectionSize.style.top = `${top}px`;
    // The loupe says the same size, so do not show half a label behind it.
    const covered = magnifier && left < magnifier.x + magnifier.width && left + badgeWidth > magnifier.x
      && top < magnifier.y + magnifier.height && top + badgeHeight > magnifier.y;
    selectionSize.style.visibility = covered ? 'hidden' : 'visible';
  }

  function handleAt(point) {
    if (!selection) return null;
    const radius = 9 * scaleAverage();
    const handles = handlePoints(selection);
    for (let index = 0; index < handles.length; index += 1) {
      const handle = handles[index];
      if (Math.hypot(point.x - handle.x, point.y - handle.y) <= radius) {
        return HANDLE_NAMES[index];
      }
    }
    return null;
  }

  function beginSelection(point) {
    commitText();
    history.clear();
    activeAction = null;
    selection = { x: point.x, y: point.y, width: 0, height: 0 };
    drag = { kind: 'new-selection', start: point };
    setTool('cursor');
  }

  function beginPointerAction(point, exact = point) {
    if (!selection) {
      beginSelection(point);
      return;
    }
    if (tool === 'cursor') {
      const handle = handleAt(point);
      if (handle) {
        drag = { kind: 'resize-selection', handle, start: point, original: { ...selection } };
      } else if (pointInRect(point, selection)) {
        drag = { kind: 'move-selection', start: point, original: { ...selection } };
      } else {
        beginSelection(point);
      }
      return;
    }
    // Back to the picture: the menu has had its turn.
    optionsOpen = false;
    if (!pointInRect(point, selection)) return;
    if (tool === 'stamp') {
      const index = stampAt(history.layers, point);
      selectLayer(index);
      const size = stampDiameter(lineWidthCss) * scaleAverage();
      activeAction = index < 0 ? {
        kind: 'stamp',
        point: stampPoint(point, selection, size),
        number: nextStampNumber(history.layers),
        color,
        size,
      } : history.layers[index];
      // Drag from where the pointer went down, or a click would move the stamp.
      drag = index < 0
        ? { kind: 'place-stamp', start: point, original: point }
        : { kind: 'move-layer', index, start: point, original: activeAction.point };
      return;
    }
    if (tool === 'fill') {
      const index = fillAt(history.layers, exact);
      selectLayer(index);
      if (index < 0) {
        const start = clampToSelection(exact);
        activeAction = { kind: 'fill', rect: fillRect(start, start), color: fillColor };
        drag = { kind: 'place-fill', start, end: start };
      } else {
        activeAction = history.layers[index];
        drag = { kind: 'move-layer', index, start: point, original: activeAction.rect };
      }
      return;
    }
    const clamped = clampToSelection(point);
    if (tool === 'text') {
      openTextEditor(clamped);
      return;
    }
    if (tool === 'pen' || tool === 'cover') {
      const kind = tool === 'pen' ? tool : cover;
      activeAction = {
        kind,
        points: [clamped],
        color,
        width: (tool === 'cover' ? 12 + lineWidthCss * 6 : lineWidthCss) * scaleAverage(),
      };
    } else {
      activeAction = {
        kind: tool,
        start: clamped,
        end: clamped,
        color,
        width: lineWidthCss * scaleAverage(),
      };
    }
    drag = { kind: 'annotation' };
  }

  function updateDrag(point, exact = point) {
    if (!drag) return;
    if (drag.kind === 'new-selection') {
      selection = normalizedRect(drag.start, point);
    } else if (drag.kind === 'move-selection') {
      selection = moveSelection(drag.original, drag.start, point, canvas);
    } else if (drag.kind === 'resize-selection') {
      selection = resizeSelection(drag.original, drag.handle, point, Math.ceil(3 * scaleAverage()));
    } else if (drag.kind === 'place-fill') {
      drag.end = clampToSelection(exact);
      activeAction = { ...activeAction, rect: fillRect(drag.start, drag.end) };
    } else if (activeAction?.kind === 'fill') {
      const rect = moveFill(drag.original, point.x - drag.start.x, point.y - drag.start.y, selection);
      const { x, y } = activeAction.rect;
      if (rect.x !== x || rect.y !== y) activeAction = { ...activeAction, rect };
    } else if (activeAction?.kind === 'stamp') {
      if (point.x !== drag.start.x || point.y !== drag.start.y) moveActiveStamp(point);
    } else if (drag.kind === 'annotation' && activeAction) {
      const clamped = clampToSelection(point);
      if (activeAction.points) {
        const last = activeAction.points[activeAction.points.length - 1];
        if (Math.hypot(clamped.x - last.x, clamped.y - last.y) >= scaleAverage()) {
          activeAction.points.push(clamped);
        }
      } else {
        activeAction.end = clamped;
      }
    }
    scheduleRender();
  }

  function moveActiveStamp(point) {
    const target = { x: drag.original.x + point.x - drag.start.x, y: drag.original.y + point.y - drag.start.y };
    activeAction = { ...activeAction, point: stampPoint(target, selection, activeAction.size) };
  }

  function finishDrag() {
    if (!drag) return;
    if (drag.kind === 'new-selection' && selection) {
      const minSize = 3 * scaleAverage();
      if (selection.width < minSize || selection.height < minSize) selection = null;
    } else if (drag.kind === 'annotation' && activeAction) {
      const useful = activeAction.points
        ? activeAction.points.length > 0
        : Math.hypot(
            activeAction.end.x - activeAction.start.x,
            activeAction.end.y - activeAction.start.y,
          ) > scaleAverage();
      if (useful) history.push(activeAction);
      activeAction = null;
    } else if (drag.kind === 'place-fill') {
      const { width, height } = activeAction.rect;
      const length = Math.hypot(drag.end.x - drag.start.x, drag.end.y - drag.start.y);
      if (width && height && length > scaleAverage()) {
        history.push(activeAction);
        selectLayer(history.layers.length - 1);
      }
      activeAction = null;
    } else if (activeAction) {
      if (drag.kind === 'place-stamp') {
        history.push(activeAction);
        selectLayer(history.layers.length - 1);
      } else if (activeAction !== history.layers[drag.index]) {
        history.replace(drag.index, activeAction);
      }
      activeAction = null;
    }
    drag = null;
    render();
  }

  function deleteSelected() {
    if (selectedLayer < 0 || completing || drag) return;
    history.remove(selectedLayer);
    selectLayer(-1);
    render();
  }

  function nudgeSelected(x, y) {
    const layer = history.layers[selectedLayer];
    const from = layer.kind === 'fill' ? layer.rect : layer.point;
    const to = layer.kind === 'fill' ? moveFill(layer.rect, x, y, selection)
      : stampPoint({ x: from.x + x, y: from.y + y }, selection, layer.size);
    if (to.x === from.x && to.y === from.y) return;
    // A run of arrow presses is one move, so it takes one undo.
    if (nudging) history.undo();
    history.replace(selectedLayer, { ...layer, [layer.kind === 'fill' ? 'rect' : 'point']: to });
    nudging = true;
    render();
  }

  function openTextEditor(point) {
    commitText();
    const rect = cssPoint(selection);
    const width = selection.width / scaleX();
    const height = selection.height / scaleY();
    const css = cssPoint(point);
    const left = clamp(css.x, rect.x, rect.x + width - 80);
    const top = clamp(css.y, rect.y, rect.y + height - fontSize * 1.35);
    textPoint = { x: Math.round(left * scaleX()), y: Math.round(top * scaleY()) };
    textEditor.value = '';
    textEditor.style.fontSize = `${fontSize}px`;
    textEditor.style.left = `${left}px`;
    textEditor.style.top = `${top}px`;
    textEditor.style.width = `${Math.min(440, rect.x + width - left)}px`;
    textEditor.style.maxHeight = `${rect.y + height - top}px`;
    textEditor.style.setProperty('--text-color', color);
    textEditor.hidden = false;
    autosizeTextEditor();
    textEditor.focus();
  }

  function autosizeTextEditor() {
    textEditor.style.height = 'auto';
    textEditor.style.height = `${Math.min(220, textEditor.scrollHeight + 2)}px`;
  }

  function commitText() {
    if (textEditor.hidden || !textPoint) return;
    const value = textEditor.value;
    if (value.trim()) {
      history.push({
        kind: 'text',
        point: textPoint,
        text: value,
        color,
        fontSize: fontSize * scaleAverage(),
      });
    }
    textEditor.hidden = true;
    textEditor.value = '';
    textPoint = null;
    render();
  }

  function cancelText() {
    textEditor.hidden = true;
    textEditor.value = '';
    textPoint = null;
    render();
  }

  async function completeCapture(action) {
    if (!capture || !claimed || !selection || completing || drag) return;
    commitText();
    const current = capture;
    completing = true;
    toolbar.inert = true;
    try {
      const output = document.createElement('canvas');
      output.width = selection.width;
      output.height = selection.height;
      const outputContext = output.getContext('2d', { alpha: false });
      outputContext.translate(-selection.x, -selection.y);
      drawFrame(outputContext);
      const blob = await new Promise((resolve, reject) => {
        output.toBlob(value => value ? resolve(value) : reject(new Error('PNG encode failed')), 'image/png');
      });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      // A topology change can invalidate this selection during PNG encoding.
      if (capture !== current) return;
      const accepted = action === 'pin'
        ? await api.complete(current.captureId, bytes, action, { x: selection.x, y: selection.y })
        : await api.complete(current.captureId, bytes, action);
      if (capture !== current) return;
      if (accepted === 'cancelled' || accepted === 'pin-limit') {
        completing = false;
        toolbar.inert = false;
        // This overlay covers the pins, so they cannot be closed from here.
        if (accepted === 'pin-limit') {
          flashStatus(`${MAX_PINS} screenshots are already pinned, the most there can be. Copy or save this one, or press Esc, close a pin and capture again.`, 6000);
        }
        return;
      }
      if (!accepted) throw new Error('Screenshot was not accepted');
      releaseCaptureMemory();
    } catch {
      if (capture !== current) return;
      completing = false;
      toolbar.inert = false;
      flashStatus('Could not finish the screenshot. Retry or press Esc to cancel.', 2600);
    }
  }

  async function cancelCapture() {
    if (completing) return;
    const current = capture;
    try {
      if (await api.cancel() && capture === current) releaseCaptureMemory();
    } catch {
      if (capture === current) displayStatus('Could not leave the screenshot. Press Esc and try again.');
    }
  }

  async function claimAndBegin(event) {
    if (!capture || completing || drag || pendingClaim || !event.isPrimary || event.button !== 0) return;
    canvas.setPointerCapture(event.pointerId);
    cursor = { x: event.clientX, y: event.clientY };
    const point = imagePoint(event);
    const exact = exactPoint(event);
    if (!claimed) {
      const pending = { pointerId: event.pointerId, end: null, cancelled: false };
      pendingClaim = pending;
      let accepted = false;
      const current = capture;
      try {
        accepted = await api.claim(current.captureId);
        if (capture !== current) return;
      } catch {
        if (capture === current) displayStatus('Could not start the selection. Try again.');
        return;
      } finally {
        if (pendingClaim === pending) pendingClaim = null;
      }
      if (!accepted) {
        displayStatus('Continue on the screen where the selection started');
        return;
      }
      claimed = true;
      displayStatus('');
      if (pending.cancelled) return;
      // Fast drags can finish before the main process grants ownership.
      if (pending.end) {
        beginSelection(point);
        updateDrag(pending.end);
        finishDrag();
        return;
      }
    }
    beginPointerAction(point, exact);
    render();
  }

  canvas.addEventListener('pointerdown', event => {
    // The default mouse focus change would immediately blur the inline editor.
    if (tool === 'text') event.preventDefault();
    void claimAndBegin(event);
  });
  canvas.addEventListener('pointerleave', () => {
    cursor = null;
    updateLoupe();
  });
  canvas.addEventListener('pointermove', event => {
    if (!event.isPrimary) return;
    cursor = { x: event.clientX, y: event.clientY };
    if (!drag) {
      if (!selection) scheduleLoupe();
      if (tool === 'cursor' && selection) {
        const point = imagePoint(event);
        const handle = handleAt(point);
        canvas.style.cursor = handle
          ? `${handle}-resize`
          : pointInRect(point, selection) ? 'move' : 'crosshair';
      } else if (tool === 'stamp' && selection) {
        canvas.style.cursor = stampAt(history.layers, imagePoint(event)) < 0 ? 'crosshair' : 'move';
      } else if (tool === 'fill' && selection) {
        canvas.style.cursor = fillAt(history.layers, exactPoint(event)) < 0 ? 'crosshair' : 'move';
      }
      return;
    }
    updateDrag(imagePoint(event), exactPoint(event));
  });
  canvas.addEventListener('pointerup', event => {
    if (!event.isPrimary) return;
    if (pendingClaim?.pointerId === event.pointerId) pendingClaim.end = imagePoint(event);
    if (drag) updateDrag(imagePoint(event), exactPoint(event));
    finishDrag();
  });
  canvas.addEventListener('pointercancel', event => {
    if (!event.isPrimary) return;
    if (pendingClaim?.pointerId === event.pointerId) pendingClaim.cancelled = true;
    finishDrag();
  });
  canvas.addEventListener('contextmenu', event => event.preventDefault());
  canvas.addEventListener('dblclick', event => {
    // Two quick clicks are two stamps, or pick a filled rectangle twice. Neither
    // confirms the screenshot.
    if (tool === 'stamp' || tool === 'fill') return;
    if (selection && pointInRect(imagePoint(event), selection)) void completeCapture();
  });

  document.querySelectorAll('[data-tool]').forEach(button => {
    button.addEventListener('click', () => {
      // A second click on the tool in use shuts its menu, a third opens it.
      const shut = button.dataset.tool === tool && optionsOpen;
      setTool(button.dataset.tool);
      if (!shut) return;
      optionsOpen = false;
      updateFloatingUi();
    });
  });
  function markChoice(selector, selected) {
    document.querySelectorAll(selector).forEach(item => {
      item.setAttribute('aria-pressed', String(item === selected));
    });
  }

  function showColor() {
    const current = tool === 'fill' ? fillColor : color;
    const swatch = document.querySelector(`[data-color="${current}"]`);
    customColor.value = current;
    markChoice('[data-color]', swatch);
    // The menu shuts, so the button of the tool says its color.
    toolbar.style.setProperty('--now', current);
    customColor.closest('.custom-color').classList.toggle('active', !swatch);
  }

  function setColor(next) {
    if (tool === 'fill') fillColor = next;
    else color = next;
    showColor();
  }

  document.querySelectorAll('[data-color]').forEach(button => {
    button.addEventListener('click', () => setColor(button.dataset.color));
  });
  customColor.addEventListener('input', event => {
    setColor(event.target.value);
    textEditor.style.setProperty('--text-color', color);
  });
  document.querySelectorAll('[data-cover]').forEach(button => {
    button.addEventListener('click', () => setCover(button.dataset.cover));
  });
  document.querySelectorAll('[data-width]').forEach(button => {
    button.addEventListener('click', () => {
      lineWidthCss = Number(button.dataset.width);
      markChoice('[data-width]', button);
    });
  });
  document.querySelectorAll('[data-size]').forEach(button => {
    button.addEventListener('click', () => {
      fontSize = Number(button.dataset.size);
      markChoice('[data-size]', button);
    });
  });

  function changeHistory(redo) {
    if (completing || drag) return;
    commitText();
    selectLayer(-1);
    if (redo) history.redo();
    else history.undo();
    render();
  }
  undoButton.addEventListener('click', () => changeHistory(false));
  redoButton.addEventListener('click', () => changeHistory(true));
  deleteButton.addEventListener('click', deleteSelected);
  saveButton.addEventListener('click', () => { void completeCapture('save'); });
  pinButton.addEventListener('click', () => { void completeCapture('pin'); });
  copyButton.addEventListener('click', () => { void completeCapture('copy'); });
  cancelButton.addEventListener('click', () => { void cancelCapture(); });
  completeButton.addEventListener('click', () => { void completeCapture(); });
  textEditor.addEventListener('input', autosizeTextEditor);
  textEditor.addEventListener('blur', commitText);
  textEditor.addEventListener('pointerdown', event => event.stopPropagation());
  textEditor.addEventListener('keydown', event => {
    // Keep native editing shortcuts and IME composition in the editor.
    event.stopPropagation();
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelText();
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      commitText();
    }
  });

  window.addEventListener('keydown', event => {
    if (completing || event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!textEditor.hidden) cancelText();
      else void cancelCapture();
      return;
    }
    if (!selection || drag) return;
    const key = event.key.toLowerCase();
    if (event.metaKey || event.ctrlKey) {
      const action = { c: 'copy', s: 'save', p: 'pin' }[key];
      if (key === 'z' || action) {
        event.preventDefault();
        if (action) void completeCapture(action);
        else changeHistory(event.shiftKey);
      }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      void completeCapture();
      return;
    }
    if (selectedLayer >= 0 && event.target !== customColor) {
      const step = event.shiftKey ? 10 : 1;
      const arrow = {
        ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step],
      }[event.key];
      if (arrow || event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        if (arrow) nudgeSelected(...arrow);
        else deleteSelected();
        return;
      }
    }
    if (!event.altKey) {
      const shortcuts = {
        v: 'cursor', r: 'rect', o: 'ellipse', l: 'line', a: 'arrow', p: 'pen', t: 'text', m: 'cover', b: 'cover', f: 'fill', n: 'stamp',
      };
      const next = shortcuts[key];
      if (next === 'cover') setCover(key === 'b' ? 'blur' : 'mosaic');
      if (next) setTool(next);
    }
  });

  window.addEventListener('resize', () => {
    if (!image) return;
    sizeCanvasToDisplay();
    render();
  });
  window.addEventListener('dragstart', event => event.preventDefault());

  async function loadCapture(nextCapture) {
    const received = Date.now();
    if (!api || !context) {
      displayStatus('The screenshot tools failed to start');
      return;
    }
    releaseCaptureMemory();
    const loading = generation;
    try {
      if (!nextCapture) throw new Error('No active capture');
      const started = performance.now();
      // An image element unpacks a large picture twice, for decode() and again
      // to draw it. A bitmap does it once, with the same colours, and its
      // memory is free as soon as it is closed.
      const bitmap = await createImageBitmap(new Blob([nextCapture.imagePngBytes], { type: 'image/png' }));
      if (generation !== loading) {
        bitmap.close();
        return;
      }
      image = bitmap;
      const decoded = performance.now();
      capture = nextCapture;
      targetLabel.textContent = capture.clipboardOnly ? 'Clipboard' : capture.targetLabel;
      sizeCanvasToDisplay();
      render();
      api.painted({ captureId: capture.captureId, received, decode: decoded - started, paint: performance.now() - decoded });
      // Copy the frame now, after the first paint, so the first move is smooth.
      window.setTimeout(() => {
        if (generation === loading) sourceContext();
      });
    } catch {
      if (generation !== loading) return;
      displayStatus('Could not load the screen image. Press Esc to exit.');
      api.painted();
    }
  }

  // The page is loaded long before there is a capture, which then comes in one
  // message.
  api?.onRefresh?.(next => { void loadCapture(next); });
  api?.onClear?.(releaseCaptureMemory);
})();
