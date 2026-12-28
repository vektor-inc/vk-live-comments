// 視聴者ページの一覧（chat-list.js）の、削除と追放の記録
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/viewer/chat-list.js'), 'utf8');

// 一覧が使う分だけの要素
function element() {
  const children = [];
  return {
    children, dataset: {}, scrollHeight: 0, scrollTop: 0, clientHeight: 0, offsetTop: 0, offsetHeight: 0, hidden: true,
    setAttribute() {}, addEventListener() {},
    append(...nodes) { for (const node of nodes) { node.parent = children; children.push(node); } },
    remove() { this.parent?.splice(this.parent.indexOf(this), 1); },
  };
}

function createList(scroller = element()) {
  const context = { window: {}, document: { createElement: element }, ResizeObserver: class { observe() {} } };
  vm.runInNewContext(SOURCE, context);
  return context.window.createChatList({ scroller, list: element(), button: element(), announcer: element() });
}

test('削除の記録は、通知が重なった記録を後まで残す', () => {
  const list = createList();
  const remove = (ids) => list.remove({ ids, authors: [] });
  remove(['old']);
  remove(Array.from({ length: 1999 }, (_, i) => `d${i}`));
  remove(['old']);
  remove(['new']);
  list.add([{ id: 'old', name: 'n', text: 't', avatar: '', by: 'k', at: 1 }]);
  assert.equal(list.size, 0);
});

const post = (id, by = 'k', at = 1) => ({ id, name: 'n', text: 't', avatar: '', by, at });

// 動画 A で、コメント gone の削除と、投稿者 k の時刻 10 までの追放を受け取った一覧
function createRecordedList() {
  const list = createList();
  list.reset('videoAAAAAA');
  list.remove({ ids: ['gone'], authors: [{ by: 'k', before: 10 }] });
  return list;
}

test('同じ動画の一覧を入れ替えても、受け取った削除と追放を適用する', () => {
  // 空文字は、映像が未指定の間の入れ替え
  for (const resets of [['videoAAAAAA'], ['videoAAAAAA', 'videoAAAAAA'], ['', 'videoAAAAAA']]) {
    const list = createRecordedList();
    for (const videoId of resets) list.reset(videoId);
    list.add([post('gone', 'j'), post('old', 'k', 10)]);
    assert.equal(list.size, 0, JSON.stringify(resets));
    // 追放の後の投稿は出る
    list.add([post('after', 'k', 11)]);
    assert.equal(list.size, 1, JSON.stringify(resets));
  }
});

test('動画が変わると、前の動画の削除と追放は適用しない', () => {
  for (const resets of [['videoBBBBBB'], ['', 'videoBBBBBB'], ['videoBBBBBB', 'videoAAAAAA']]) {
    const list = createRecordedList();
    for (const videoId of resets) list.reset(videoId);
    list.add([post('gone', 'j'), post('old', 'k', 10)]);
    assert.equal(list.size, 2, JSON.stringify(resets));
  }
});

test('コメントが無くなる変更の後は先頭を見せ、次に届いたコメントは最下部で見せる', () => {
  // 空の状態の文が、欄からあふれている
  const scroller = Object.assign(element(), { scrollHeight: 300, clientHeight: 100, scrollTop: 30 });
  const list = createList(scroller);
  list.add([]);
  assert.equal(scroller.scrollTop, 0);
  list.add([post('a')]);
  assert.equal(scroller.scrollTop, 300);
  // 最後の1件の削除
  scroller.scrollTop = 200;
  list.remove({ ids: ['a'], authors: [] });
  assert.equal(scroller.scrollTop, 0);
  list.add([post('b')]);
  assert.equal(scroller.scrollTop, 300);
  // 空の一覧への入れ替え
  list.reset('videoAAAAAA');
  list.add([]);
  assert.equal(scroller.scrollTop, 0);
});
