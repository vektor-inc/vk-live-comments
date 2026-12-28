// 画面への反映
(() => {
  const BAND_DELAY_MS = 2000;
  const ANNOUNCE_MS = 5000;
  const MAX_FLOATS = 6;
  const FLOAT_MS = 800;

  const $ = (id) => document.getElementById(id);
  const phrases = (parts) => parts.map((part) => {
    const span = document.createElement('span');
    span.textContent = part;
    return span;
  });

  window.createViewerView = () => {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let lineKey = '';
    let bandKey = '';
    let bandTimer;
    let shownVideoId = null;
    let noteKey = '';
    let emptyKey;
    const announceTimers = {};
    // 帯に今出ている文と、絵文字のパネル内の文の出し方
    let bandParts = [];
    let pickerState = { status: [], fromBand: false };
    let pickerKey = '';

    // 絵文字のパネル内の文。帯の文を出す場合は、帯が遅れて出るのに合わせる
    function renderPickerStatus() {
      const parts = pickerState.fromBand ? bandParts : pickerState.status;
      const key = parts.join('');
      // 帯ではない文は、下の1行と同じため、1列では重ねて出さない
      $('picker-status').toggleAttribute('data-near-line', !pickerState.fromBand);
      if (key === pickerKey) return;
      pickerKey = key;
      $('picker-status').replaceChildren(...phrases(parts));
      $('picker-status').hidden = !key;
    }

    // 画面に出さない読み上げ文
    function announce(id, text) {
      clearTimeout(announceTimers[id]);
      $(id).textContent = text;
      announceTimers[id] = setTimeout(() => { $(id).textContent = ''; }, ANNOUNCE_MS);
    }

    function writeBand({ text, retry = false, reload = false }) {
      $('band-text').replaceChildren(...phrases(text));
      $('retry').hidden = !retry;
      // 取り決めが合わない場合は、接続し直すだけでは直らないためページを読み込み直す
      $('retry').textContent = reload ? 'ページを再読み込み' : '再接続する';
      $('band').classList.toggle('filled', text.length > 0);
      bandParts = text;
      renderPickerStatus();
    }

    // リンクは、指定した場所の1つだけを出す
    function renderLink(link) {
      for (const place of ['band', 'empty']) {
        const anchor = $(`${place}-link`);
        const shown = link?.place === place;
        anchor.hidden = !shown;
        if (shown) anchor.href = link.url;
      }
    }

    // 同じ内容は書き直さない。再接続中の帯は、すぐ直る場合に出さないよう遅らせる
    function renderBand(band) {
      const key = band.text.join('');
      if (key === bandKey) return;
      bandKey = key;
      clearTimeout(bandTimer);
      if (band.delayed) {
        writeBand({ text: [] });
        bandTimer = setTimeout(() => writeBand(band), BAND_DELAY_MS);
      } else writeBand(band);
    }

    function videoNote(parts) {
      const key = parts.join('');
      if (key === noteKey) return;
      noteKey = key;
      $('video-note').replaceChildren(...phrases(parts));
    }

    // 前提が変わったお知らせは、時間を待たずに消す。同じ場所の別のお知らせは残す
    function retract(id, text) {
      if ($(id).textContent !== text) return;
      clearTimeout(announceTimers[id]);
      $(id).textContent = '';
    }

    return {
      announce,
      retract,

      render({ pill, band, buttons, line, empty, link, picker }) {
        const emptyText = empty.join('');
        if (emptyText !== emptyKey) {
          emptyKey = emptyText;
          // 読み上げの対象は消さずに中身だけを変え、空の間は余白を付けない
          $('chat-empty').replaceChildren(...phrases(empty));
          $('chat-state').classList.toggle('filled', Boolean(emptyText));
        }
        renderLink(link);
        $('pill-text').textContent = pill.text;
        $('pill').dataset.tone = pill.tone;
        renderBand(band);
        pickerState = picker;
        renderPickerStatus();
        $('buttons').dataset.state = buttons;
        // 絵文字のパネルを開くボタンは、押せる条件が違うため picker.js が扱う
        for (const button of $('buttons').querySelectorAll('[data-type]')) button.setAttribute('aria-disabled', String(buttons !== 'ready'));
        const key = line.join('');
        if (key !== lineKey) {
          lineKey = key;
          $('line-text').replaceChildren(...phrases(line));
        }
      },

      // プレーヤーは、動画 ID が変わった場合だけ差し替える
      renderVideo(videoId, phase) {
        // 映像を映していない間の案内は、映像が届く見込みのある状態でだけ出す
        const waiting = ['connecting', 'connected', 'reconnecting'].includes(phase);
        if (videoId === null) {
          videoNote(waiting ? ['映像を確認しています…'] : []);
          return;
        }
        if (!videoId) videoNote(waiting ? ['配信の映像は、まだ指定されていません。', '指定されると、ここに表示されます。'] : []);
        if (videoId === shownVideoId) return;
        if (shownVideoId !== null) announce('line-announce', '映像が変わりました。');
        shownVideoId = videoId;
        $('video').querySelector('iframe')?.remove();
        $('video-note').hidden = Boolean(videoId);
        if (!videoId) return;
        const frame = document.createElement('iframe');
        frame.title = '配信の映像';
        // Referer が無いと、YouTube の埋め込みは再生エラーになる
        frame.referrerPolicy = 'strict-origin-when-cross-origin';
        frame.allow = 'fullscreen; encrypted-media; picture-in-picture';
        frame.allowFullscreen = true;
        frame.src = `https://www.youtube-nocookie.com/embed/${videoId}?playsinline=1&rel=0`;
        $('video').append(frame);
      },

      // 存在しないルームと終了後の URL は、案内だけを出す
      showUnavailable(unavailable) {
        $('app').classList.toggle('is-unavailable', unavailable);
        $('unavailable').hidden = !unavailable;
      },

      // 押した手応え。動きを減らす設定では、色の変化だけにする
      pressed(button) {
        button.classList.add('pressed');
        setTimeout(() => button.classList.remove('pressed'), reducedMotion.matches ? 300 : 150);
        // 絵文字はパネルの中に浮かべて切り取り、映像の上へ出さない
        const emoji = button.classList.contains('emoji');
        const area = emoji ? $('picker') : $('buttons').parentElement;
        if (reducedMotion.matches || area.querySelectorAll('.float').length >= MAX_FLOATS) return;
        const float = button.firstElementChild.cloneNode(true);
        float.className = 'float';
        float.setAttribute('aria-hidden', 'true');
        // パネル内の一覧はスクロールするため、画面上の位置の差で置く
        const from = button.getBoundingClientRect();
        const base = area.getBoundingClientRect();
        float.style.left = `${from.left - base.left + from.width / 2}px`;
        float.style.top = `${from.top - base.top}px`;
        area.append(float);
        setTimeout(() => float.remove(), FLOAT_MS);
      },

      // ボタンが消える前に、帯へフォーカスを移す
      focusBand() {
        $('band').focus();
      },
    };
  };
})();
