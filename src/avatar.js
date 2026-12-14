// 名前・本文の描画と分離し、取得元を追加しても同じ表示を使えるようにする。
window.commentAvatar = {
  imageUrl(value) {
    try {
      const url = new URL(value);
      const allowed = ['ggpht.com', 'googleusercontent.com'].some(host => url.hostname === host || url.hostname.endsWith(`.${host}`));
      if (url.protocol === 'https:' && allowed && !url.username && !url.password && !url.port) return url.href;
    } catch {}
    return '';
  },

  render(element, comment) {
    const author = String(comment?.author || '').trim();
    const url = this.imageUrl(comment?.avatarUrl);
    const signature = JSON.stringify([author, url]);
    if (element.dataset.avatar === signature) return;
    element.dataset.avatar = signature;
    element.setAttribute('aria-hidden', 'true');
    // 画像の読込中と失敗時にも、同じ大きさの頭文字を残して位置ずれを防ぐ。
    const initial = Array.from(author)[0] || '？';
    element.textContent = initial.toLocaleUpperCase('ja-JP');
    if (!url) return;
    const image = document.createElement('img');
    image.alt = '';
    image.referrerPolicy = 'no-referrer';
    image.decoding = 'async';
    image.hidden = true;
    image.addEventListener('load', () => { image.hidden = false; }, { once: true });
    image.addEventListener('error', () => image.remove(), { once: true });
    image.src = url;
    element.append(image);
  },
};
