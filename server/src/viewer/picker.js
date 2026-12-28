// 絵文字を選ぶパネルの開閉とキーボード操作
(() => {
  const $ = (id) => document.getElementById(id);

  // 分類ごとのボタンの並びを作る
  function build(container, groups) {
    groups.forEach(([name, items], index) => {
      const group = document.createElement('div');
      group.className = 'picker-group';
      group.setAttribute('role', 'group');
      const heading = document.createElement('h3');
      heading.id = `picker-group-${index}`;
      heading.textContent = name;
      group.setAttribute('aria-labelledby', heading.id);
      const grid = document.createElement('div');
      grid.className = 'picker-grid';
      for (const [emoji, label] of items) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'emoji';
        button.dataset.type = emoji;
        button.tabIndex = -1;
        button.title = `${label}を送る`;
        button.setAttribute('aria-label', button.title);
        const glyph = document.createElement('span');
        glyph.textContent = emoji;
        button.append(glyph);
        grid.append(button);
      }
      group.append(heading, grid);
      container.append(group);
    });
  }

  /**
   * パネルを重ねずに、ボタンの上へ流し込むかを判定する。長さの単位は px。
   *
   * @param {Object}  layout
   * @param {boolean} layout.twoColumns 2列の配置か。
   * @param {boolean} layout.tall       画面の高さが30em以上か。
   * @param {number}  layout.room       映像の下端から5種類のボタンの上端までの高さ。
   * @param {number}  layout.rem        1rem の大きさ。
   * @return {boolean} 流し込む場合は true。
   */
  window.pickerInline = ({ twoColumns, tall, room, rem }) => !twoColumns && (!tall || room < 10 * rem);

  /**
   * 低くなった一覧で、フォーカスのある絵文字を見せるために scrollTop へ足す量を求める。長さの単位は px。
   * 縮む前に見えていたかは絵文字の本体で、移動量はボタンの外枠で求める。
   *
   * @param {Object}  layout
   * @param {DOMRect} layout.list     低くなった後の一覧の位置。
   * @param {DOMRect} layout.button   ボタンの外枠の位置。
   * @param {DOMRect} layout.glyph    絵文字の本体の位置。
   * @param {number}  layout.previous 低くなる前の一覧の高さ。
   * @param {number}  layout.fade     下端のぼかしの幅。
   * @return {number} 縮む前から本体が見えていなかった場合は 0。
   */
  window.pickerScrollBy = ({ list, button, glyph, previous, fade }) => {
    if (glyph.bottom <= list.top || glyph.top >= list.top + previous) return 0;
    return Math.min(button.top - list.top, Math.max(0, button.bottom - list.bottom + fade));
  };

  /**
   * @param {Object} options
   * @param {Function} options.onSelect 絵文字のボタンが押されたときに、そのボタンを渡して呼ぶ。
   * @return {{render: Function}} render は、画面の状態（viewerState の戻り値）を反映する。
   */
  window.createEmojiPicker = ({ onSelect }) => {
    const panel = $('picker');
    const opener = $('open-picker');
    const scroll = $('picker-scroll');
    const area = panel.parentElement;
    const root = document.documentElement;
    const tall = window.matchMedia('(min-height: 30em)');
    build(scroll, window.EMOJI_GROUPS);
    const cells = [...scroll.querySelectorAll('.emoji')];
    // Tab で止まる絵文字。次に開いたときもここから始める
    let current = cells[0];
    current.tabIndex = 0;
    let buttons = 'off';
    let dismissed = false;
    // 配置を決めた時の画面の大きさ。開いている間は、これが変わった場合だけ決め直す
    let placedSize = '';
    // 直前の一覧の高さ
    let listHeight = 0;
    const viewportSize = () => `${root.clientWidth}x${root.clientHeight}`;
    const remSize = () => parseFloat(getComputedStyle(root).fontSize);

    function setCurrent(cell) {
      current.tabIndex = -1;
      current = cell;
      current.tabIndex = 0;
    }

    // 受け付けていない間は開けないが、開いているものは閉じられる
    function updateOpener() {
      opener.setAttribute('aria-disabled', String(dismissed || buttons === 'off' && panel.hidden));
    }

    // 今の画面を測って、流し込むかを判定する
    function needsInline() {
      const video = $('video').getBoundingClientRect();
      // ボタンが画面の下端にある状態の残りの高さ。スクロール位置や、今どちらの配置かで値が変わらないように求める
      const buttonsHeight = area.getBoundingClientRect().bottom - $('buttons').getBoundingClientRect().top;
      return window.pickerInline({
        twoColumns: getComputedStyle($('app')).display === 'grid',
        tall: tall.matches,
        room: root.clientHeight - buttonsHeight - (video.bottom + window.scrollY),
        rem: remSize(),
      });
    }

    // 重ねる場合に映像を覆わないよう、映像の下端からボタンの上端までの高さを渡す
    function fit() {
      const room = area.getBoundingClientRect().top - $('video').getBoundingClientRect().bottom;
      panel.style.setProperty('--room', `${Math.max(0, room)}px`);
    }

    // 配置を決める。配置が切り替わった場合は true
    function place() {
      placedSize = viewportSize();
      const inline = needsInline();
      const changed = inline !== area.hasAttribute('data-inline');
      area.toggleAttribute('data-inline', inline);
      fit();
      return changed;
    }

    // ボタンの上へ流し込む配置では画面の外に出ることがあるため、パネルとボタンをまとめて画面に入れる
    function reveal() {
      area.scrollIntoView({ block: 'nearest' });
      // 下の1行まで入らない高さでは、パネルの上端に合わせる
      if (area.hasAttribute('data-inline') && area.offsetHeight > root.clientHeight) panel.scrollIntoView({ block: 'start' });
    }

    // 下に続きがある間は、下端をぼかす
    function showMore() {
      scroll.toggleAttribute('data-more', scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop > 4);
    }

    // 状態の文などで一覧が低くなった場合は、フォーカスのある絵文字を一覧の中だけで見える位置へ送る。
    // scrollIntoView はページも動かすため使わない
    function keepFocused() {
      const height = scroll.clientHeight;
      const previous = listHeight;
      listHeight = height;
      const cell = document.activeElement;
      if (height >= previous || !height || !scroll.contains(cell) || !cell.matches('.emoji')) return;
      // 利用者が一覧をスクロールして、本体が見えなくなった絵文字には戻さない
      scroll.scrollTop += window.pickerScrollBy({
        list: scroll.getBoundingClientRect(),
        button: cell.getBoundingClientRect(),
        glyph: cell.firstElementChild.getBoundingClientRect(),
        previous,
        // 下端のぼかしの幅。viewer.css の .picker-scroll[data-more] と値をそろえる
        fade: Math.min(2.5 * remSize(), height * .3),
      });
    }

    function open() {
      panel.hidden = false;
      opener.setAttribute('aria-expanded', 'true');
      place();
      reveal();
      current.focus();
    }

    function close(returnFocus) {
      panel.hidden = true;
      // 流し込みの指定が残ると、閉じた後もボタンが下端に固定されない
      area.removeAttribute('data-inline');
      opener.setAttribute('aria-expanded', 'false');
      updateOpener();
      if (returnFocus) opener.focus({ preventScroll: true });
    }

    // 見た目の上下の行で、横の位置がいちばん近い絵文字
    function vertical(from, direction) {
      const start = from.getBoundingClientRect();
      const ahead = cells
        .map((cell) => ({ cell, rect: cell.getBoundingClientRect() }))
        .map(({ cell, rect }) => ({ cell, down: (rect.top - start.top) * direction, side: Math.abs(rect.left - start.left) }))
        .filter(({ down }) => down > 4);
      const row = Math.min(...ahead.map(({ down }) => down));
      return ahead.filter(({ down }) => down < row + 4).sort((a, b) => a.side - b.side)[0]?.cell;
    }

    opener.addEventListener('click', () => {
      if (opener.getAttribute('aria-disabled') === 'true') return;
      if (panel.hidden) open();
      else close(true);
    });
    $('picker-close').addEventListener('click', () => close(true));
    scroll.addEventListener('click', (event) => {
      const cell = event.target.closest('.emoji');
      if (!cell) return;
      setCurrent(cell);
      onSelect(cell);
    });
    scroll.addEventListener('focusin', (event) => {
      if (event.target.matches('.emoji')) setCurrent(event.target);
    });
    scroll.addEventListener('keydown', (event) => {
      const index = cells.indexOf(event.target);
      if (index < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
      const targets = {
        ArrowRight: () => cells[index + 1],
        ArrowLeft: () => cells[index - 1],
        ArrowDown: () => vertical(event.target, 1),
        ArrowUp: () => vertical(event.target, -1),
        Home: () => cells[0],
        End: () => cells.at(-1),
      };
      if (!Object.hasOwn(targets, event.key)) return;
      event.preventDefault();
      targets[event.key]()?.focus();
    });

    // 外側を押したら閉じる。映像の操作では閉じない。
    // iOS の Safari は document では押した通知を受け取れないことがあるため、本文の要素で受ける
    $('app').addEventListener('click', (event) => {
      if (panel.hidden || event.target.closest('.reactions, #video')) return;
      // 別のボタンやリンクを押した場合は、移った先を優先する
      close(!event.target.closest('a, button'));
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !panel.hidden) close(true);
    });

    // Tab でパネルとボタンの外へ出た場合も閉じる。
    // 最後の要素から先へ進むと移った先の通知が無いため、Tab を押している間の離脱で判定する
    let tabbing = false;
    document.addEventListener('keydown', (event) => { tabbing = event.key === 'Tab'; }, true);
    document.addEventListener('keyup', () => { tabbing = false; }, true);
    document.addEventListener('pointerdown', () => { tabbing = false; }, true);
    area.addEventListener('focusout', (event) => {
      if (tabbing && !panel.hidden && !area.contains(event.relatedTarget)) close(false);
    });

    scroll.addEventListener('scroll', showMore);
    new ResizeObserver(() => {
      keepFocused();
      showMore();
    }).observe(scroll);
    // 状態の文の表示やスクロールでは配置を変えず、重ねる場合の高さだけを合わせる
    const follow = () => { if (!panel.hidden) fit(); };
    window.addEventListener('scroll', follow, { passive: true });
    window.addEventListener('resize', () => {
      if (panel.hidden || viewportSize() === placedSize) {
        follow();
        return;
      }
      if (!place() || !area.hasAttribute('data-inline')) return;
      // 開いている間に流し込みへ切り替わった場合も、パネルとフォーカスのある要素を画面に入れる
      reveal();
      if (panel.contains(document.activeElement)) document.activeElement.scrollIntoView({ block: 'nearest' });
    });

    return {
      render(screen) {
        buttons = screen.buttons;
        dismissed = screen.picker.dismiss;
        // 待っても戻らない状態では閉じる。フォーカスがパネルの中にあった場合だけ、開くボタンへ戻す
        if (dismissed && !panel.hidden) close(panel.contains(document.activeElement));
        panel.dataset.state = buttons;
        for (const cell of cells) cell.setAttribute('aria-disabled', String(buttons !== 'ready'));
        updateOpener();
        follow();
      },
    };
  };
})();
