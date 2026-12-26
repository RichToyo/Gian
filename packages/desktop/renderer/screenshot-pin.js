(() => {
  const api = window.gianScreenshotPin;
  const canvas = document.getElementById('pin');
  const context = canvas.getContext('2d', { alpha: false });
  let bitmap = null;
  let dragging = false;

  function draw() {
    if (!bitmap) return;
    const scale = devicePixelRatio;
    const width = canvas.width = Math.max(1, Math.round(innerWidth * scale));
    const height = canvas.height = Math.max(1, Math.round(innerHeight * scale));
    const extraX = width - bitmap.width;
    const extraY = height - bitmap.height;
    if (extraX >= 0 && extraY >= 0 && extraX <= scale && extraY <= scale) {
      // Original size: copy pixel for pixel. A window is a whole number of
      // points, so an odd image can leave a line over. Repeat its edge there.
      context.imageSmoothingEnabled = false;
      context.drawImage(bitmap, 0, 0);
      if (extraX) context.drawImage(bitmap, bitmap.width - 1, 0, 1, bitmap.height, bitmap.width, 0, extraX, bitmap.height);
      if (extraY) context.drawImage(canvas, 0, bitmap.height - 1, width, 1, 0, bitmap.height, width, extraY);
    } else {
      context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, 0, 0, width, height);
    }
  }

  // A display with another scale changes the pixel ratio but not the size.
  function watchScale() {
    matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener('change', () => {
      draw();
      watchScale();
    }, { once: true });
  }

  function endDrag() {
    if (dragging) api.drag('end');
    dragging = false;
  }

  canvas.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return;
    canvas.setPointerCapture(event.pointerId);
    dragging = true;
    api.drag('start');
  });
  canvas.addEventListener('pointermove', event => {
    if (dragging && event.isPrimary) api.drag('move');
  });
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('dblclick', () => api.close());
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape') api.close();
  });
  window.addEventListener('contextmenu', event => event.preventDefault());
  window.addEventListener('focus', () => canvas.focus());
  window.addEventListener('resize', draw);
  window.addEventListener('pagehide', () => {
    bitmap?.close();
    bitmap = null;
  });

  async function load() {
    try {
      const bytes = await api.getImage();
      bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      draw();
      watchScale();
      canvas.focus();
      api.ready();
    } catch {
      api.close();
    }
  }
  void load();
})();
