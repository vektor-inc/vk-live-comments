// chatRemove の受け付ける形と、反映した結果。Mac アプリと視聴者ページの両方のテストで使う。
// 反映前の内容は、Mac の一覧が a・b（中継で受信）・d（直接取得）が CURRENT、c（直接取得）が OTHER。
// 視聴者の一覧は、表示中の動画 CURRENT の a・b。投稿者は、a・c が k、b・d が j
const CURRENT = 'abcdefghijk';
const OTHER = 'zyxwvutsrqp';
const AT = Date.parse('2026-01-01T00:00:00Z');

const video = (fields, videoId = CURRENT) => ({ type: 'chatRemove', videoId, ids: [], authors: [], ...fields });
const room = (fields) => ({ type: 'chatRemove', scope: 'room', ...fields });
const ban = [{ by: 'k', before: AT + 1000 }];
const unchanged = (name, message) => ({ name, message, mac: ['a', 'b', 'c', 'd'], viewer: ['a', 'b'] });

const CASES = [
  { name: 'ID を指定した削除', message: video({ ids: ['a'] }), mac: ['b', 'c', 'd'], viewer: ['b'] },
  { name: '投稿者の追放', message: video({ authors: ban }), mac: ['b', 'c', 'd'], viewer: ['b'] },
  { name: '型が違う要素は飛ばす', message: video({ ids: [1, null, 'a'], authors: [null, { by: 1, before: 1 }] }), mac: ['b', 'c', 'd'], viewer: ['b'] },
  { name: 'all が false', message: video({ ids: ['a'], all: false }), mac: ['b', 'c', 'd'], viewer: ['b'] },
  { name: '動画の全部', message: video({ all: true }), mac: ['c'], viewer: [] },
  { name: 'ルームの全部', message: room(), mac: ['c'], viewer: [] },
  { name: '表示中でない動画の ID', message: video({ ids: ['c'] }, OTHER), mac: ['a', 'b', 'd'], viewer: ['a', 'b'] },
  { name: '表示中でない動画の全部', message: video({ all: true }, OTHER), mac: ['a', 'b', 'd'], viewer: ['a', 'b'] },
  unchanged('ルームと動画の指定の混在', room({ videoId: CURRENT })),
  unchanged('ルームと ids の混在', room({ ids: ['a'] })),
  unchanged('ルームと authors の混在', room({ authors: [] })),
  unchanged('ルームと all の混在', room({ all: true })),
  unchanged('知らない scope', video({ scope: 'video', all: true })),
  unchanged('動画 ID が無い', video({ all: true, videoId: undefined })),
  unchanged('動画 ID が空', video({ all: true }, '')),
  unchanged('動画 ID が短い', video({ all: true }, 'short')),
  unchanged('動画 ID が文字列でない', video({ all: true }, [CURRENT])),
  unchanged('ids が配列でない', video({ ids: 'a' })),
  unchanged('ids が無い', video({ ids: undefined, all: true })),
  unchanged('authors が配列でない', video({ ids: ['a'], authors: {} })),
  unchanged('authors が無い', video({ authors: undefined, all: true })),
  unchanged('all が真偽値でない', video({ ids: ['a'], all: 'true' })),
];

module.exports = { AT, CASES, CURRENT, OTHER };
