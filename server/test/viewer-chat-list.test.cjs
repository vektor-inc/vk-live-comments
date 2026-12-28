// 視聴者ページの一覧（chat-list.js）の、削除の記録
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

function createList() {
  const context = { window: {}, document: { createElement: element }, ResizeObserver: class { observe() {} } };
  vm.runInNewContext(SOURCE, context);
  return context.window.createChatList({ scroller: element(), list: element(), button: element(), announcer: element() });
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
