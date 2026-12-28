// 同じコメントかは、動画とコメント ID の組で判定する。comment-playback.cjs と同じ形にする
const commentKey = ({ videoId, id }) => (videoId ? `${videoId}\n${id}` : id);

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
      const isNew = comment && (!displayed || commentKey(displayed) !== commentKey(comment));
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
      if (requested && !blocked.has(commentKey(requested))) show(requested);
    }

    return {
      // blockedComments は「配信に出す」を外したコメント、clearedKeys は今回の更新で一覧から外したコメントの組
      update(comment, { blockedComments = [], clearedKeys = [] } = {}, effect = 'none') {
        entranceEffect = effect;
        blocked = new Set([...blockedComments.map(commentKey), ...clearedKeys]);
        requested = comment && !blocked.has(commentKey(comment)) ? comment : null;
        // 配信停止は演出より優先し、フェード中でも直ちに画面から除去する。
        if (displayed && blocked.has(commentKey(displayed))) {
          finish();
          return;
        }
        if (!displayed || requested && commentKey(requested) === commentKey(displayed)) {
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
