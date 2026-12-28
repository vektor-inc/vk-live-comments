// チャットの一覧。名前と本文は textContent だけで入れる
(() => {
  const MAX_ITEMS = 200;
  const MAX_REMOVED = 2000;
  // 最下部とみなす余り
  const BOTTOM_GAP = 24;
  const TONES = 6;
  const ANNOUNCEMENT = '新しいコメントがあります。';

  window.createChatList = ({ scroller, list, button, announcer }) => {
    const items = new Map();
    // 削除と追放の記録。後から届いても出さない
    const removed = new Set();
    const banned = new Map();
    // 記録がどの動画のものか。映像が未指定の間は変えない
    let recordedVideo = '';
    // さかのぼって読んでいる間に届いた、まだ見ていないコメント
    const unseen = new Set();
    let stick = true;
    // 最後に位置を合わせた時の、一覧の高さ
    let height = 0;

    const atBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < BOTTOM_GAP;
    const toBottom = () => { scroller.scrollTop = scroller.scrollHeight; };
    // 高さが変わった直後のスクロールの通知では、最下部から離れたと判定しない
    const onScroll = () => {
      if (!stick || scroller.clientHeight === height) follow();
    };

    function updateButton() {
      const count = unseen.size;
      if (count) button.textContent = `新しいコメント ${count} 件`;
      // 件数が増えるたびには読み上げず、ボタンが出た時だけ知らせる
      if (button.hidden === (count === 0)) return;
      button.hidden = count === 0;
      announcer.textContent = count ? ANNOUNCEMENT : '';
    }

    function follow() {
      // コメントが無い間は、空の状態の文が欄からあふれていても、最下部を見ているとみなす
      stick = !items.size || atBottom();
      if (stick) unseen.clear();
      updateButton();
    }

    // 画像が読めない場合は、下の頭文字が残る
    function avatar({ name, avatar: url, by }) {
      const element = document.createElement('span');
      element.className = 'chat-avatar';
      element.setAttribute('aria-hidden', 'true');
      element.dataset.tone = String([...by].reduce((sum, c) => sum + c.charCodeAt(0), 0) % TONES);
      element.textContent = (Array.from(name.trim())[0] || '？').toLocaleUpperCase('ja-JP');
      if (url.startsWith('https://')) {
        const image = document.createElement('img');
        image.alt = '';
        // 部屋の URL を、画像の取得先へ渡さない
        image.referrerPolicy = 'no-referrer';
        image.decoding = 'async';
        image.addEventListener('error', () => image.remove(), { once: true });
        image.src = url;
        element.append(image);
      }
      return element;
    }

    function row(item) {
      const element = document.createElement('li');
      element.className = 'chat-item';
      element.dataset.id = item.id;
      const body = document.createElement('div');
      const name = document.createElement('p');
      name.className = 'chat-name';
      name.textContent = item.name;
      const text = document.createElement('p');
      text.className = 'chat-text';
      text.textContent = item.text;
      body.append(name, text);
      element.append(avatar(item), body);
      return element;
    }

    // 一覧を変える。さかのぼって読んでいる間は、読んでいるコメントの画面上の位置を保つ
    function keepPosition(change) {
      const bottom = !items.size || atBottom();
      const top = scroller.scrollTop;
      const visible = bottom ? [] : [...list.children]
        .filter((element) => element.offsetTop + element.offsetHeight > top)
        .map((element) => ({ element, offset: element.offsetTop - top }));
      change(bottom);
      // コメントが無い場合は、空の状態の文を先頭から見せる
      if (!items.size) scroller.scrollTop = 0;
      else if (bottom) toBottom();
      else {
        const anchor = visible.find(({ element }) => element.isConnected);
        if (anchor) scroller.scrollTop = anchor.element.offsetTop - anchor.offset;
      }
      follow();
    }

    function drop(id) {
      items.get(id)?.element.remove();
      items.delete(id);
      unseen.delete(id);
    }

    scroller.addEventListener('scroll', onScroll);
    // 画面の向きや帯の表示で高さが変わっても、最下部を見ていた場合は最下部のままにする
    new ResizeObserver(() => {
      // コメントが無い間の文は、収まらない場合も先頭から見せる
      height = scroller.clientHeight;
      if (stick && items.size) toBottom();
    }).observe(scroller);
    button.addEventListener('click', () => {
      // ボタンは消えるため、フォーカスを一覧へ移す
      scroller.focus({ preventScroll: true });
      toBottom();
      follow();
    });

    return {
      get size() { return items.size; },

      // 接続し直した時、直近の一覧に入れ替える時、動画が変わった時は、持っている一覧を捨てる。
      // 削除と追放の記録は、別の動画になった場合だけ捨てる
      reset(videoId) {
        for (const id of [...items.keys()]) drop(id);
        if (videoId && videoId !== recordedVideo) {
          removed.clear();
          banned.clear();
          recordedVideo = videoId;
        }
        stick = true;
        updateButton();
      },

      add(messages) {
        keepPosition((bottom) => {
          for (const item of messages) {
            if (items.has(item.id) || removed.has(item.id) || item.at <= banned.get(item.by)) continue;
            const element = row(item);
            list.append(element);
            items.set(item.id, { element, by: item.by, at: item.at });
            if (!bottom) unseen.add(item.id);
          }
          while (items.size > MAX_ITEMS) drop(items.keys().next().value);
        });
      },

      remove({ ids, authors }) {
        keepPosition(() => {
          for (const id of ids) {
            // 通知が重なった記録は、上限で捨てる順の最後にする
            removed.delete(id);
            removed.add(id);
            drop(id);
          }
          for (const { by, before } of authors) {
            banned.set(by, Math.max(before, banned.get(by) ?? 0));
            for (const [id, item] of items) {
              if (item.by === by && item.at <= before) drop(id);
            }
          }
          while (removed.size > MAX_REMOVED) removed.delete(removed.values().next().value);
        });
      },
    };
  };
})();
