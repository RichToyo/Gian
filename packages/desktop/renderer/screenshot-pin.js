(() => {
  const api = window.gianScreenshotPin;
  const pin = document.getElementById('pin');
  const picture = document.getElementById('picture');
  const exact = document.getElementById('exact');
  let dragging = false;

  // The browser scales the picture. A canvas has to be drawn anew for each size
  // of the window, and there was one frame without it every time (v0.8.5).
  function fit() {
    const { naturalWidth: width, naturalHeight: height } = picture;
    const scale = devicePixelRatio;
    const extraX = Math.round(innerWidth * scale) - width;
    const extraY = Math.round(innerHeight * scale) - height;
    // Original size: pixel for pixel. A window is a whole number of points, so
    // an odd image can leave a line over, and would be stretched by it. Then a
    // canvas over the picture, drawn once, repeats the edge there.
    const odd = extraX >= 0 && extraY >= 0 && extraX <= scale && extraY <= scale && extraX + extraY > 0;
    exact.hidden = !odd;
    if (!odd || (exact.width === width + extraX && exact.height === height + extraY)) return;
    exact.width = width + extraX;
    exact.height = height + extraY;
    const context = exact.getContext('2d');
    context.imageSmoothingEnabled = false;
    context.drawImage(picture, 0, 0);
    if (extraX) context.drawImage(picture, width - 1, 0, 1, height, width, 0, extraX, height);
    if (extraY) context.drawImage(exact, 0, height - 1, exact.width, 1, 0, height, exact.width, extraY);
  }

  // A display with another scale changes the pixel ratio but not the size.
  function watchScale() {
    matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener('change', () => {
      fit();
      watchScale();
    }, { once: true });
  }

  function endDrag() {
    if (dragging) api.drag('end');
    dragging = false;
  }

  pin.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return;
    pin.setPointerCapture(event.pointerId);
    dragging = true;
    api.drag('start');
  });
  pin.addEventListener('pointermove', event => {
    if (dragging && event.isPrimary) api.drag('move');
  });
  pin.addEventListener('pointerup', endDrag);
  pin.addEventListener('pointercancel', endDrag);
  pin.addEventListener('dblclick', () => api.close());
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape') api.close();
  });
  window.addEventListener('contextmenu', event => event.preventDefault());
  window.addEventListener('focus', () => pin.focus());
  window.addEventListener('resize', fit);
  window.addEventListener('pagehide', () => URL.revokeObjectURL(picture.src));

  async function load() {
    try {
      const bytes = await api.getImage();
      picture.src = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
      await picture.decode();
      fit();
      watchScale();
      pin.focus();
      api.ready();
    } catch {
      api.close();
    }
  }
  void load();
})();
