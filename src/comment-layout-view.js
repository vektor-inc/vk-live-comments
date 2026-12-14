window.commentLayoutView = {
  defaults: { left: 5, bottom: 6, width: 90 },

  apply(element, layout, scale = 1, fontSize = 32) {
    const box = layout || this.defaults;
    const parent = element.parentElement;
    element.style.left = `${box.left}%`;
    element.style.width = `${box.width}%`;
    element.style.bottom = `${box.bottom}%`;
    element.style.setProperty('--single-scale', scale);
    element.style.setProperty('--single-text-max-height', `${parent.clientHeight * .5}px`);
    const text = element.querySelector('.single-text');
    let size = fontSize;
    text.style.fontSize = `${size * scale}px`;
    if (element.hidden) return;
    while (text.scrollHeight > text.clientHeight + 1 && size > 12) {
      size--;
      text.style.fontSize = `${size * scale}px`;
    }
    const maxBottom = Math.max(0, 100 - element.offsetHeight / parent.clientHeight * 100);
    element.style.bottom = `${Math.min(box.bottom, maxBottom)}%`;
  },

  createEditor({ element, stage, onInput, onCommit }) {
    let layout = { ...this.defaults };
    let drag = null;
    const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
    const round = value => Math.round(value * 100) / 100;

    function update(next) {
      layout = { left: round(next.left), bottom: round(next.bottom), width: round(next.width) };
      layout.width = Math.min(layout.width, round(100 - layout.left));
      onInput({ ...layout });
    }

    function change(base, edge, dx, dy = 0) {
      const next = { ...base };
      if (edge === 'left') {
        const right = base.left + base.width;
        next.left = clamp(base.left + dx, 0, right - 20);
        next.width = right - next.left;
      } else if (edge === 'right') next.width = clamp(base.width + dx, 20, 100 - base.left);
      else {
        next.left = clamp(base.left + dx, 0, 100 - base.width);
        next.bottom = clamp(base.bottom - dy, 0, Math.min(95, Math.max(0, 100 - element.offsetHeight / stage.clientHeight * 100)));
      }
      update(next);
    }

    element.tabIndex = 0;
    element.setAttribute('role', 'group');
    element.setAttribute('aria-label', 'コメントの表示位置。ドラッグまたは矢印キーで移動');
    for (const edge of ['left', 'right']) {
      const handle = document.createElement('button');
      handle.type = 'button';
      handle.className = `layout-handle layout-handle-${edge}`;
      handle.dataset.resize = edge;
      handle.setAttribute('aria-label', `${edge === 'left' ? '左' : '右'}端をドラッグまたは矢印キーで幅を調整`);
      handle.title = 'ドラッグして幅を調整';
      element.append(handle);
    }

    element.addEventListener('pointerdown', event => {
      if (event.button !== 0 || element.hidden) return;
      event.preventDefault();
      const edge = event.target.closest('[data-resize]')?.dataset.resize;
      drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, edge, start: { ...layout } };
      element.setPointerCapture(event.pointerId);
      (event.target.closest('button') || element).focus({ preventScroll: true });
      element.classList.add('is-layout-dragging');
    });
    element.addEventListener('pointermove', event => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      change(drag.start, drag.edge, (event.clientX - drag.x) / stage.clientWidth * 100, (event.clientY - drag.y) / stage.clientHeight * 100);
    });

    function end(cancelled = false) {
      if (!drag) return;
      const active = drag;
      drag = null;
      element.classList.remove('is-layout-dragging');
      if (cancelled) update(active.start);
      if (element.hasPointerCapture(active.pointerId)) element.releasePointerCapture(active.pointerId);
      onCommit({ ...layout });
    }
    element.addEventListener('pointerup', () => end());
    element.addEventListener('pointercancel', () => end(true));
    element.addEventListener('lostpointercapture', () => end());
    element.addEventListener('keydown', event => {
      if (event.key === 'Escape' && drag) { event.preventDefault(); event.stopPropagation(); end(true); return; }
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      const amount = event.shiftKey ? 5 : 1;
      const dx = event.key === 'ArrowLeft' ? -amount : event.key === 'ArrowRight' ? amount : 0;
      const dy = event.key === 'ArrowUp' ? -amount : event.key === 'ArrowDown' ? amount : 0;
      const edge = event.target.dataset.resize;
      if (edge && dy) return;
      change(layout, edge, dx, dy);
      onCommit({ ...layout });
    });
    return { setLayout(next) { if (!drag) layout = { ...(next || window.commentLayoutView.defaults) }; } };
  },
};
