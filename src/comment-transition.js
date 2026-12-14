window.commentTransition = {
  create({ element, onContent }) {
    let displayed = null;
    let requested = null;
    let fading = null;
    let entering = null;
    let entranceEffect = 'none';
    let blocked = new Set();

    function stopFade() {
      if (!fading) return;
      fading.onfinish = null;
      fading.cancel();
      fading = null;
    }

    function show(comment) {
      const isNew = comment && displayed?.id !== comment.id;
      if ((!comment || isNew) && entering) { entering.cancel(); entering = null; }
      displayed = comment;
      element.hidden = !comment;
      onContent(comment);
      if (!isNew || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      const from = {
        fade: { opacity: 0 },
        'slide-up': { opacity: 0, transform: 'translateY(36px)' },
        'slide-left': { opacity: 0, transform: 'translateX(-72px)' },
      }[entranceEffect];
      if (from) {
        entering = element.animate([from, { opacity: 1, transform: 'translate(0, 0)' }], { duration: 380, easing: 'cubic-bezier(.2,.8,.2,1)' });
      }
    }

    function finish() {
      stopFade();
      show(null);
      if (requested && !blocked.has(requested.id)) show(requested);
    }

    return {
      update(comment, blockedIds = [], effect = 'none') {
        entranceEffect = effect;
        blocked = new Set(blockedIds);
        requested = comment && !blocked.has(comment.id) ? comment : null;
        // 配信停止は演出より優先し、フェード中でも直ちに画面から除去する。
        if (displayed && blocked.has(displayed.id)) {
          finish();
          return;
        }
        if (!displayed || requested?.id === displayed.id) {
          stopFade();
          show(requested);
          return;
        }
        // 同じ非表示状態が何度届いても、消えるまでの時間を延長しない。
        if (fading) return;
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
          finish();
          return;
        }
        if (entering) { entering.cancel(); entering = null; }
        fading = element.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 300, easing: 'ease-out', fill: 'forwards' });
        fading.onfinish = finish;
      },
    };
  },
};
