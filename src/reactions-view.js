window.reactionsView = {
  create(element) {
    const types = ['heart', 'clap', 'surprised', 'cracker', 'hundred'];
    // 同時に表示する上限。超えた分は捨て、後から再生しない
    const limit = 24;
    const stillDuration = 1200;
    // 表示中の画像と、その削除のタイマー
    const timers = new Map();
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let enabled = true;

    function clear() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      element.replaceChildren();
    }

    function removeAfter(image, ms) {
      clearTimeout(timers.get(image));
      timers.set(image, setTimeout(() => { timers.delete(image); image.remove(); }, ms));
    }

    // 動かさずに表示する場合の置き場所。重ならないように高さを散らす
    function placeStill(image) {
      image.style.bottom = `${4 + Math.random() * 56}vh`;
    }

    // 表示の途中で「動きを減らす」がオンになったら、見えているものはその時の位置と濃さで止め、
    // まだ現れていないものは静止表示にする。どちらも静止表示の時間で消す
    reducedMotion.addEventListener('change', () => {
      if (!reducedMotion.matches) return;
      for (const image of timers.keys()) {
        const animations = image.getAnimations();
        if (!animations.length) continue;
        for (const animation of animations) {
          const waiting = animation.effect.getComputedTiming().progress === 0;
          if (waiting) placeStill(image);
          else animation.commitStyles();
          animation.cancel();
        }
        removeAfter(image, stillDuration);
      }
    });

    function spawn(type) {
      const still = reducedMotion.matches;
      // 5種類は画像、それ以外は OS の絵文字を文字として出す。HTML としては挿入しない
      const drawn = types.includes(type);
      const image = document.createElement(drawn ? 'img' : 'span');
      image.className = 'reaction';
      image.dataset.type = type;
      if (drawn) {
        image.alt = '';
        image.src = `assets/reactions/${type}.svg`;
      } else image.textContent = type;
      // 大きさは画面の高さの5〜7%。帯の左右1vwは、ゆれる幅として空ける
      const size = `min(${5 + Math.random() * 2}vh, 8vw)`;
      image.style.width = size;
      if (!drawn) image.style.fontSize = size;
      image.style.left = `calc(1vw + ${Math.random()} * (8vw - ${size}))`;
      element.append(image);

      let lifetime = stillDuration;
      if (still) {
        placeStill(image);
      } else {
        const duration = 2400 + Math.random() * 800;
        const delay = Math.random() * 400;
        const sway = (Math.random() < .5 ? -1 : 1) * (.4 + Math.random() * .6);
        image.animate([
          { transform: 'translate(0, 0)', opacity: 0 },
          { opacity: 1, offset: .08 },
          { transform: `translate(${sway}vw, -22vh)`, offset: .36 },
          { transform: `translate(${-sway}vw, -42vh)`, opacity: .9, offset: .7 },
          { transform: 'translate(0, -60vh)', opacity: 0 },
        ], { duration, delay, fill: 'both', easing: 'linear' });
        lifetime = duration + delay;
      }
      removeAfter(image, lifetime);
    }

    return {
      update(lane) {
        if (!lane) return;
        element.dataset.side = lane.side;
        enabled = lane.enabled;
        if (!enabled) clear();
      },
      show(counts) {
        if (!enabled) return;
        const emojis = Object.keys(counts ?? {}).filter(name => !types.includes(name));
        const wanted = [...types, ...emojis].map(type => [type, Math.min(Number(counts?.[type]) || 0, limit)]);
        // 種類が偏らないように1つずつ順番に出し、上限で打ち切る
        for (let round = 0; round < limit; round++) {
          for (const [type, count] of wanted) {
            if (element.childElementCount >= limit) return;
            if (round < count) spawn(type);
          }
        }
      },
    };
  },
};
