window.chatStreamView = {
  create(element) {
    let latest;
    let scale = 1;

    function fit() {
      if (!latest?.enabled || element.hidden) return;
      let size = latest.fontSize;
      element.style.setProperty('--stream-font-size', `${size * scale}px`);
      while (element.scrollHeight > element.clientHeight + 1 && size > 8) {
        size--;
        element.style.setProperty('--stream-font-size', `${size * scale}px`);
      }
    }

    return {
      update(settings, nextScale = 1) {
        latest = settings;
        scale = Math.max(.05, nextScale);
        element.hidden = !settings?.enabled || !settings.comments?.length;
        if (element.hidden) { element.replaceChildren(); return; }
        element.dataset.position = settings.position;
        element.style.setProperty('--stream-scale', scale);
        const existing = new Map([...element.children].map(node => [node.dataset.id, node]));
        const fragment = document.createDocumentFragment();
        for (const comment of settings.comments) {
          let card = existing.get(comment.key);
          if (!card) {
            card = document.createElement('article');
            card.className = 'stream-card';
            card.dataset.id = comment.key;
            const avatar = document.createElement('span');
            avatar.className = 'avatar stream-avatar';
            const name = document.createElement('p');
            name.className = 'stream-name';
            const text = document.createElement('p');
            text.className = 'stream-text';
            card.append(avatar, name, text);
          }
          window.commentAvatar.render(card.querySelector('.avatar'), comment);
          card.querySelector('.stream-name').textContent = comment.author;
          card.querySelector('.stream-text').textContent = comment.text;
          fragment.append(card);
        }
        element.replaceChildren(fragment);
        fit();
      },
      fit,
    };
  },
};
