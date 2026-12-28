const api = window.liveComments;
const $ = id => document.getElementById(id);
let current;
let listSignature = '';
let keyOperation = false;
let effectOperation = false;
let streamDirty = false;
let layoutDemo = false;
let colorDirty = false;
let outputOperation = false;
let colorOperation = false;
let draftLayout = null;
let layoutFrame;
let layoutVersion = 0;
let newCommentTimer;
const animatedComments = new Set();
const streamPreview = window.chatStreamView.create($('preview-stream'));
const previewTransition = window.commentTransition.create({ element: $('preview-card'), onContent(selected) {
  $('preview-empty').hidden = Boolean(selected || current?.chatStream?.comments?.length);
  $('preview-name').textContent = selected?.author || '';
  window.commentAvatar.render($('preview-avatar'), selected);
  $('preview-text').textContent = selected?.text || '';
  applyPreviewLayout();
} });

function applyPreviewLayout() {
  if (!current) return;
  const displayWidth = current.displays.find(d => d.id === current.displayId)?.width || 1920;
  window.commentLayoutView.apply($('preview-card'), draftLayout || current.commentLayout, $('preview-stage').clientWidth / displayWidth, current.fontSize);
}

function previewComment() {
  return current.selected || (layoutDemo ? { id: 'layout-demo', author: '表示位置の確認', text: 'コメントは、この位置と幅で表示されます。左右のハンドルで幅を調整できます。' } : null);
}

function updateLayoutDraft(layout) {
  layoutVersion++;
  draftLayout = layout;
  $('layout-status').textContent = '調整中';
  applyPreviewLayout();
  if (layoutFrame) return;
  layoutFrame = requestAnimationFrame(() => {
    layoutFrame = null;
    api.setCommentLayout(draftLayout, false).then(result => { if (!result.ok) notice(result.error); }).catch(notice);
  });
}

async function commitLayout(layout) {
  if (layoutFrame) cancelAnimationFrame(layoutFrame);
  layoutFrame = null;
  const version = layoutVersion;
  $('layout-status').textContent = '保存中…';
  try {
    const result = await api.setCommentLayout(layout);
    if (!result.ok) throw new Error(result.error);
    if (version === layoutVersion) {
      draftLayout = null;
      $('layout-status').textContent = '保存しました';
    }
    render(current);
  } catch (error) { $('layout-status').textContent = '保存できませんでした'; throw error; }
}

const layoutEditor = window.commentLayoutView.createEditor({ element: $('preview-card'), stage: $('preview-stage'), onInput: updateLayoutDraft, onCommit: layout => perform(() => commitLayout(layout)) });

function renderStreamPreview() {
  if (!current) return;
  const displayWidth = current.displays.find(d => d.id === current.displayId)?.width || 1920;
  streamPreview.update(current.chatStream, $('preview-stage').clientWidth / displayWidth);
  applyPreviewLayout();
}
new ResizeObserver(renderStreamPreview).observe($('preview-stage'));

function notice(error) {
  $('notice').textContent = error.message || String(error);
  $('notice').hidden = false;
}

function perform(action) {
  $('notice').hidden = true;
  return Promise.resolve().then(action).catch(notice);
}

function renderList() {
  clearTimeout(newCommentTimer);
  const now = Date.now();
  const isNew = comment => Number.isFinite(comment.receivedAt) && now - comment.receivedAt < 10000;
  const expires = current.comments.filter(isNew).map(c => c.receivedAt + 10000);
  if (expires.length) newCommentTimer = setTimeout(renderList, Math.max(1, Math.min(...expires) - now));
  const retained = new Set(current.comments.map(c => c.key));
  for (const key of animatedComments) if (!retained.has(key)) animatedComments.delete(key);
  const query = $('search').value.trim().toLocaleLowerCase();
  const shown = current.comments.filter(c => `${c.author} ${c.text}`.toLocaleLowerCase().includes(query));
  const signature = JSON.stringify([shown.map(c => [c, isNew(c)]), current.selected?.key]);
  if (signature === listSignature) return;
  listSignature = signature;
  const oldScroll = $('comments').scrollTop;
  const nearBottom = $('comments').scrollHeight - oldScroll - $('comments').clientHeight < 60;
  const focusedId = document.activeElement?.closest('[data-comment-id]')?.dataset.commentId;
  const focusedModerationId = document.activeElement?.dataset.moderationId;
  const fragment = document.createDocumentFragment();
  for (const comment of shown) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'comment-item';
    item.classList.toggle('is-new', isNew(comment));
    if (isNew(comment) && !animatedComments.has(comment.key)) {
      item.classList.add('is-arriving');
      animatedComments.add(comment.key);
    }
    item.dataset.commentId = comment.key;
    item.setAttribute('aria-pressed', String(current.selected?.key === comment.key));
    item.disabled = Boolean(comment.blocked);
    const meta = document.createElement('span');
    meta.className = 'comment-meta';
    const name = document.createElement('strong');
    name.textContent = comment.author;
    const source = document.createElement('span');
    source.className = 'source';
    source.textContent = { youtube: 'YouTube', demo: 'サンプル', manual: '手入力' }[comment.source];
    const time = document.createElement('time');
    time.textContent = new Date(comment.timestamp).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
    meta.append(name, source, time);
    if (isNew(comment)) {
      const badge = document.createElement('span');
      badge.className = 'new-badge';
      badge.textContent = '新着';
      meta.insertBefore(badge, time);
    }
    const text = document.createElement('span');
    text.className = 'comment-body';
    text.textContent = comment.text;
    item.title = comment.blocked ? '配信には出しません' : current.selected?.key === comment.key ? 'もう一度クリックして消す' : 'クリックして今すぐ表示';
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    window.commentAvatar.render(avatar, comment);
    item.append(avatar, meta, text);
    item.addEventListener('click', () => perform(() => api.select(comment.key)));
    const row = document.createElement('div');
    row.className = 'comment-row';
    row.classList.toggle('is-blocked', Boolean(comment.blocked));
    const moderation = document.createElement('div');
    moderation.className = 'comment-moderation';
    const status = document.createElement('span');
    status.className = 'queue-status';
    status.dataset.queueStatus = comment.key;
    const label = document.createElement('label');
    label.className = 'switch-label';
    const allowed = document.createElement('input');
    allowed.type = 'checkbox';
    allowed.dataset.moderationId = comment.key;
    allowed.setAttribute('role', 'switch');
    allowed.setAttribute('aria-label', `${comment.author}のコメントを配信に出す`);
    allowed.checked = !comment.blocked;
    allowed.addEventListener('change', () => perform(() => api.setBlocked(comment.key, !allowed.checked)));
    label.append(allowed, '配信に出す');
    moderation.append(status, label);
    row.append(item, moderation);
    fragment.append(row);
  }
  $('comments').replaceChildren(fragment);
  if (focusedId) Array.from($('comments').querySelectorAll('[data-comment-id]')).find(el => el.dataset.commentId === focusedId)?.focus({ preventScroll: true });
  if (focusedModerationId) Array.from($('comments').querySelectorAll('[data-moderation-id]')).find(el => el.dataset.moderationId === focusedModerationId)?.focus({ preventScroll: true });
  $('comments').scrollTop = nearBottom ? $('comments').scrollHeight : oldScroll;
  $('empty').hidden = shown.length > 0;
  $('empty').textContent = query ? '一致するコメントがありません。' : '「サンプルを追加」で、コメント表示を試せます。';
  updateCountdowns();
}

function updateCountdowns() {
  if (!current) return;
  const byKey = new Map(current.comments.map(c => [c.key, c]));
  for (const element of $('comments').querySelectorAll('[data-queue-status]')) {
    const comment = byKey.get(element.dataset.queueStatus);
    if (!comment) continue;
    const seconds = Math.max(0, Math.ceil((comment.readyAt - Date.now()) / 1000));
    element.textContent = comment.displayStatus === 'pending'
      ? seconds ? `あと${seconds}秒で表示` : '表示待ち'
      : { blocked: '非表示', showing: '表示中', displayed: '表示済み', manual: '手動で表示' }[comment.displayStatus] || '';
  }
}

let reactionOperation = false;
const relayForm = window.relayForm.create();
const videoForm = window.viewerVideoForm.create();
let shownRelayUrl;
let shownViewerUrl = '';
// 接続先の欄の URL へ接続した場合に、作った部屋へ戻るか
let urlReturnsToRoom = false;

// 中継サーバー経由の取得の状態。[状態の名前, 説明, 取得できていないか]
const RELAY_CHAT = {
  none: ['配信未指定', '「視聴者ページ」の欄で映す配信を指定すると、コメントを取得します。'],
  waiting: ['配信待ち', 'ライブチャットの開始を待っています。'],
  active: ['中継で受信中', '中継サーバー経由でコメントを受け取っています。'],
  quota: ['取得停止', 'YouTube API の利用枠を使い切りました。利用枠は日本時間の 17 時（夏時間は 16 時）に戻ります。それまでは YouTube でコメントを確認してください。取得は 15 分ごとに自動で試し直します。', true],
  error: ['取得停止', 'YouTube から取得できません。自動で取得し直します。', true],
  config: ['取得停止', '中継サーバーの YouTube API の設定に問題があります。API キーと API の有効化を確認してください。', true],
  unavailable: ['取得停止', 'この配信のチャットは取得できません。映像の指定と、配信のチャットの設定を確認してください。', true],
  ended: ['配信終了', 'ライブ配信が終了しました。'],
};

// 中継サーバーがチャットを配らないときの案内
const RELAY_NO_CHAT = {
  keyMissing: '接続中の中継サーバーはチャットを取得しないため、視聴者ページにコメントは表示されません。表示するには、中継サーバーの環境変数 YOUTUBE_API_KEY を設定して起動し直し、接続し直してください。この一覧には「YouTubeに接続」でコメントを取り込めます。',
  unsupported: '接続中の中継サーバーはチャットに対応していないため、視聴者ページにコメントは表示されません。表示するには、中継サーバーを最新版にし、環境変数 YOUTUBE_API_KEY を設定して起動し直してから、接続し直してください。この一覧には「YouTubeに接続」でコメントを取り込めます。',
};

// コメントの取得元の状態。中継サーバーが配る間は、直接の接続を始められない
function renderSource({ connection, relay }) {
  const relayed = relay.phase === 'connected' && relay.chatSupported;
  const { phase } = connection;
  const [label, message, failed] = relayed
    ? RELAY_CHAT[relay.chatStatus] ?? RELAY_CHAT.none
    : [{ idle: '未接続', connecting: '接続中…', connected: '接続中', error: '接続エラー' }[phase], connection.message, phase === 'error'];
  $('connection-status').textContent = label;
  $('connection-status').classList.toggle('active', relayed ? relay.chatStatus === 'active' : phase === 'connected');
  // 同じ文を書き直すと読み上げが繰り返されるため、変わった時だけ入れる
  if ($('connection-message').textContent !== message) $('connection-message').textContent = message;
  $('connection-message').classList.toggle('error', Boolean(failed));
  $('source-lock').hidden = !relayed;
  const noChat = relay.phase === 'connected' && !relay.chatSupported;
  const noChatText = noChat ? RELAY_NO_CHAT[relay.chatKeyMissing ? 'keyMissing' : 'unsupported'] : '';
  if ($('relay-no-chat').textContent !== noChatText) $('relay-no-chat').textContent = noChatText;
  if (relayed) $('connect').disabled = true;
}

function renderReactions(state) {
  if (!reactionOperation) $('reaction-enabled').checked = state.reactionsEnabled;
  $('reaction-status').textContent = state.reactionsEnabled ? '表示中' : '非表示';
  $('reaction-status').classList.toggle('active', state.reactionsEnabled);
  $('test-reactions').disabled = !state.reactionsEnabled;
  $('open-viewer-settings').hidden = state.relay.phase === 'connected';
}

function renderRelayKey({ hasSavedKey, keyOrigin }) {
  const url = $('relay-url').value.trim();
  const savedMatches = hasSavedKey && window.relayForm.origin(url) === keyOrigin;
  // 保存したキー、または入力して消したキーと、接続先が違う
  const changed = !savedMatches && ((hasSavedKey && url !== '') || relayForm.needsKey(url, $('relay-key').value));
  $('relay-key').required = !hasSavedKey || changed;
  $('relay-key').placeholder = changed
    ? '接続先が変わったため、接続キーを入力'
    : hasSavedKey ? '保存済みのキーを使用（変更するときだけ入力）' : '接続キーを入力';
  $('relay-key-status').textContent = changed ? '再入力が必要' : hasSavedKey ? '保存済み' : '未保存';
}

function renderVideoForm(relay) {
  const value = $('viewer-video').value;
  const { message, error } = videoForm.status(relay, value, urlReturnsToRoom);
  // 同じ文を書き直すと読み上げが繰り返されるため、変わった時だけ入れる
  if ($('viewer-video-message').textContent !== message) $('viewer-video-message').textContent = message;
  $('viewer-video-message').classList.toggle('error', error);
  $('apply-video').disabled = !relay.inRoom || relay.videoId === null;
  // 前の映像のコメントを外すのは、中継サーバーがチャットを配っていて、映像を指定している間
  const removes = relay.phase === 'connected' && relay.chatSupported && Boolean(relay.videoId);
  $('apply-video-help').hidden = !removes;
  if (removes) $('apply-video').setAttribute('aria-describedby', 'apply-video-help');
  else $('apply-video').removeAttribute('aria-describedby');
}

// 接続先の URL の読み方は、接続を始めるメインプロセスに任せる
async function checkRoomReturn() {
  const url = $('relay-url').value;
  const returns = await api.returnsToRoom(url);
  // 確かめる間に接続先の欄が変わった場合は、古い結果を使わない
  if ($('relay-url').value !== url) return;
  urlReturnsToRoom = returns;
  if (current) renderVideoForm(current.relay);
}

async function applyVideo() {
  const value = $('viewer-video').value;
  const request = videoForm.sending(value);
  renderVideoForm(current.relay);
  let result = { ok: false };
  try {
    result = await api.setVideo(value);
  } finally {
    if (result.ok) videoForm.applied(request, result.videoId, result.removed);
    else if (result.invalid) videoForm.invalid(request);
    else videoForm.failed(request);
    renderVideoForm(current.relay);
  }
}

// 配信URL の欄の値を写す。送信はしない
async function prefillVideo() {
  const source = $('video-url').value.trim();
  if (!videoForm.canPrefill($('viewer-video').value) || !source) return;
  if (!(await api.parseVideo(source)).ok || !videoForm.canPrefill($('viewer-video').value)) return;
  // 確かめる間に配信URL の欄が変わった場合は、古い値を写さない
  if ($('video-url').value.trim() !== source) return;
  $('viewer-video').value = source;
  // 値の代入では input が起きないため、フォームへ知らせる
  videoForm.prefilled(Boolean(current?.relay.inRoom));
  if (current) renderVideoForm(current.relay);
}

function renderRelay({ phase, message, error, saveError, url, viewerUrl, canCreateRoom, hasSavedKey, keyOrigin, chatSupported }) {
  const busy = ['connecting', 'reconnecting', 'connected'].includes(phase);
  // 入力中の URL は上書きせず、保存された値が変わったときだけ反映する
  if (url !== shownRelayUrl) {
    $('relay-url').value = url;
    shownRelayUrl = url;
    relayForm.discardMovedKey(url, $('relay-key'));
  }
  $('relay-status').textContent = { idle: '未接続', connecting: '接続中…', reconnecting: '再接続中…', connected: '接続中', error: '接続エラー' }[phase];
  $('relay-status').classList.toggle('active', phase === 'connected');
  $('relay-url').disabled = busy || relayForm.operating;
  $('relay-key').disabled = busy || relayForm.operating;
  renderRelayKey({ hasSavedKey, keyOrigin });
  $('relay-connect').textContent = phase === 'error' ? '再接続する' : '中継サーバーに接続';
  $('relay-connect').disabled = busy || relayForm.operating;
  // 保存したキーの読み出し中や保存中も、取り消せるようにする
  $('relay-disconnect').disabled = !(busy || relayForm.operating);
  $('relay-disconnect-help').hidden = !(phase === 'connected' && chatSupported);
  $('relay-message').textContent = error || message;
  $('relay-message').classList.toggle('error', Boolean(error) || phase === 'error');
  // 同じ文を書き直すと読み上げが繰り返されるため、変わった時だけ入れる
  if ($('relay-save-error').textContent !== (saveError || '')) $('relay-save-error').textContent = saveError || '';
  $('create-room').hidden = !canCreateRoom;
  $('viewer-url-block').hidden = !viewerUrl;
  if (viewerUrl !== shownViewerUrl) { $('viewer-url').value = viewerUrl; $('copy-status').textContent = ''; shownViewerUrl = viewerUrl; }
}

function render(state) {
  current = state;
  if (!outputOperation) $('output-mode').value = state.outputMode || 'desktop';
  $('output-help').textContent = state.outputMode === 'obs'
    ? 'OBSで「macOS画面キャプチャ」→「ウィンドウキャプチャ」を選び、「VK Live Comments - コメント出力」を指定してください。出力ウィンドウは最小化せず、OBSではコメントのソースを映像ソースより上に配置してください。'
    : '選択した画面にコメントを重ねて表示します。Zoomでは画面全体を共有してください。';
  if (!colorDirty && !colorOperation) {
    $('accent-color').value = state.accentColor || window.colorTheme.defaultColor;
    $('color-value').textContent = $('accent-color').value;
    window.colorTheme.apply($('accent-color').value);
  }
  renderStreamPreview();
  const stream = state.chatStream;
  if (stream) {
    for (const [id, value] of [['stream-enabled', stream.enabled], ['stream-count', stream.count], ['stream-position', stream.position], ['stream-font', stream.fontSize]]) {
      if (streamDirty || document.activeElement === $(id) || $('save-stream').disabled) continue;
      if (id === 'stream-enabled') $(id).checked = value;
      else $(id).value = value;
    }
    $('stream-status').textContent = stream.enabled ? `${stream.comments.length}件表示中` : '非表示';
  }
  $('count').textContent = state.comments.length;
  layoutEditor.setLayout(draftLayout || state.commentLayout);
  previewTransition.update(previewComment(), { blockedComments: state.comments.filter(c => c.blocked), clearedKeys: state.clearedKeys }, state.entranceEffect);
  applyPreviewLayout();
  $('edit-layout').setAttribute('aria-pressed', String(layoutDemo));
  $('edit-layout').textContent = layoutDemo ? '調整用サンプルを閉じる' : '位置・幅を調整';
  if (!effectOperation) $('entrance-effect').value = state.entranceEffect || 'none';
  $('hide').disabled = !state.selected && !state.autoDisplay?.enabled && !state.chatStream?.enabled;
  $('auto-display').checked = Boolean(state.autoDisplay?.enabled);
  const delaySeconds = (state.autoDisplay?.delayMs ?? 10000) / 1000;
  if (document.activeElement !== $('review-seconds')) $('review-seconds').value = delaySeconds;
  $('delay-status').textContent = `現在 ${delaySeconds}秒`;
  $('auto-help').textContent = state.autoDisplay?.enabled && state.autoDisplay?.manualHold
    ? '手動で選んだコメントを固定表示中です。自動表示をオフ→オンにすると、自動切り替えを再開します。'
    : state.autoDisplay?.enabled
      ? `取り込みから${delaySeconds}秒後に、1件ずつ10秒間表示します。出したくないコメントは「配信に出す」をオフにしてください。`
      : '自動表示は停止中です。コメントを選ぶと手動で表示できます。オンにすると、それ以降の新着から自動表示します。';
  const visible = Boolean(state.selected || state.chatStream?.comments?.length);
  $('visible-status').textContent = visible ? '表示中' : layoutDemo ? '調整用サンプル' : '非表示';
  $('visible-status').classList.toggle('active', visible);
  $('font-size').value = state.fontSize;
  $('font-value').textContent = `${state.fontSize} px`;
  const signature = JSON.stringify(state.displays);
  if ($('display').dataset.signature !== signature) {
    $('display').replaceChildren(...state.displays.map(d => new Option(d.label, d.id)));
    $('display').dataset.signature = signature;
  }
  $('display').value = state.displayId;
  const { phase } = state.connection;
  const busy = ['connecting', 'connected'].includes(phase);
  $('connect').disabled = busy || keyOperation;
  $('disconnect').disabled = !busy;
  $('video-url').disabled = busy;
  $('api-key').disabled = busy || keyOperation;
  $('api-key').required = !state.hasSavedKey;
  $('api-key').placeholder = state.hasSavedKey ? '保存済みのキーを使用（変更するときだけ入力）' : 'APIキーを入力';
  $('key-status').textContent = state.hasSavedKey ? '保存済み' : '未保存';
  $('key-help').textContent = state.hasSavedKey
    ? '保存したAPIキーを使います。配信URLを入力して接続してください。'
    : '一度保存すれば、次回からは配信URLだけで接続できます。接続時にも自動で保存します。';
  $('save-key').disabled = busy || keyOperation || !$('api-key').value.trim();
  $('delete-key').disabled = busy || keyOperation || !state.hasSavedKey;
  renderSource(state);
  renderReactions(state);
  renderRelay(state.relay);
  const enteredRoom = videoForm.entered(state.relay, $('viewer-video').value);
  renderVideoForm(state.relay);
  // perform() は操作のエラー表示を消すため、描画からの確認と送信には使わない
  checkRoomReturn().catch(notice);
  if (enteredRoom) applyVideo().catch(notice);
  renderList();
}

$('output-mode').addEventListener('change', () => perform(async () => {
  outputOperation = true;
  $('output-mode').disabled = true;
  try {
    const result = await api.setOutputMode($('output-mode').value);
    if (!result.ok) throw new Error(result.error);
  } finally { outputOperation = false; $('output-mode').disabled = false; render(current); }
}));

$('accent-color').addEventListener('input', () => {
  colorDirty = true;
  $('color-value').textContent = $('accent-color').value;
  window.colorTheme.apply($('accent-color').value);
  $('color-status').textContent = 'プレビュー中。保存すると配信画面にも反映されます。';
});
async function saveColor(color) {
  colorOperation = true;
  $('save-color').disabled = $('reset-color').disabled = $('accent-color').disabled = true;
  try {
    const result = await api.setAccentColor(color);
    if (!result.ok) throw new Error(result.error);
    colorDirty = false;
    $('color-status').textContent = '保存しました';
  } catch (error) { $('color-status').textContent = '保存できませんでした。もう一度お試しください。'; throw error; }
  finally {
    colorOperation = false;
    $('save-color').disabled = $('reset-color').disabled = $('accent-color').disabled = false;
    render(current);
  }
}
$('color-form').addEventListener('submit', event => { event.preventDefault(); perform(() => saveColor($('accent-color').value)); });
$('reset-color').addEventListener('click', () => perform(() => saveColor(window.colorTheme.defaultColor)));

$('demo').addEventListener('click', () => perform(() => api.demo()));
$('hide').addEventListener('click', () => perform(() => api.hide()));
$('edit-layout').addEventListener('click', () => { layoutDemo = !layoutDemo; render(current); });
$('reset-layout').addEventListener('click', () => perform(async () => {
  layoutDemo = true;
  const layout = { ...window.commentLayoutView.defaults };
  updateLayoutDraft(layout);
  layoutEditor.setLayout(layout);
  await commitLayout(layout);
}));
$('auto-display').addEventListener('change', () => perform(() => api.setAutoDisplay($('auto-display').checked)));
$('stream-form').addEventListener('submit', event => {
  event.preventDefault();
  perform(async () => {
    const settings = { enabled: $('stream-enabled').checked, count: $('stream-count').valueAsNumber, position: $('stream-position').value, fontSize: $('stream-font').valueAsNumber };
    $('save-stream').disabled = true;
    try {
      const result = await api.setChatStream(settings);
      if (!result.ok) throw new Error(result.error);
      streamDirty = false;
    } finally { $('save-stream').disabled = false; render(current); }
  });
});
$('stream-form').addEventListener('input', () => { streamDirty = true; });
$('stream-form').addEventListener('change', () => { streamDirty = true; });
$('entrance-effect').addEventListener('change', () => perform(async () => {
  const effect = $('entrance-effect').value;
  effectOperation = true;
  $('entrance-effect').disabled = true;
  try {
    const result = await api.setEntranceEffect(effect);
    if (!result.ok) throw new Error(result.error);
  } finally {
    effectOperation = false;
    $('entrance-effect').disabled = false;
    render(current);
  }
}));
$('delay-form').addEventListener('submit', event => {
  event.preventDefault();
  perform(async () => {
    const seconds = $('review-seconds').valueAsNumber;
    $('save-delay').disabled = true;
    try {
      const result = await api.setReviewSeconds(seconds);
      if (!result.ok) throw new Error(result.error);
    } finally { $('save-delay').disabled = false; }
  });
});
$('search').addEventListener('input', () => current && renderList());
$('display').addEventListener('change', () => perform(() => api.setDisplay(Number($('display').value))));
$('font-size').addEventListener('input', () => perform(() => api.setFontSize(Number($('font-size').value))));
$('manual-form').addEventListener('submit', event => {
  event.preventDefault();
  perform(async () => { await api.add({ author: $('author').value, text: $('text').value }); $('text').value = ''; });
});
$('youtube-form').addEventListener('submit', event => {
  event.preventDefault();
  perform(async () => {
    const options = { url: $('video-url').value, key: $('api-key').value };
    keyOperation = true;
    $('api-key').value = '';
    render(current);
    try {
      const result = await api.connect(options);
      if (!result.ok) notice(result.error);
    } finally { keyOperation = false; render(current); }
  });
});
$('api-key').addEventListener('input', () => render(current));
async function changeKey(action) {
  keyOperation = true;
  render(current);
  try {
    const result = await action();
    if (!result.ok) throw new Error(result.error);
    $('api-key').value = '';
  } finally { keyOperation = false; render(current); }
}
$('save-key').addEventListener('click', () => perform(() => changeKey(() => api.saveKey($('api-key').value))));
$('delete-key').addEventListener('click', () => perform(() => changeKey(() => api.deleteKey())));
$('disconnect').addEventListener('click', () => perform(() => api.disconnect()));
$('reaction-enabled').addEventListener('change', () => perform(async () => {
  reactionOperation = true;
  $('reaction-enabled').disabled = true;
  try {
    const result = await api.setReactionsEnabled($('reaction-enabled').checked);
    if (!result.ok) throw new Error(result.error);
  } finally { reactionOperation = false; $('reaction-enabled').disabled = false; render(current); }
}));
$('test-reactions').addEventListener('click', () => perform(() => api.testReactions()));
function openViewerSettings() {
  $('viewer-title').scrollIntoView({ block: 'start' });
  const target = $(relayForm.settingsField($('relay-url').disabled, current?.relay));
  target.focus({ preventScroll: true });
}
$('open-viewer-settings').addEventListener('click', openViewerSettings);
$('open-source-settings').addEventListener('click', openViewerSettings);
$('relay-url').addEventListener('input', () => {
  if (current) renderRelayKey(current.relay);
  checkRoomReturn().catch(notice);
});
// 打っている途中では消さず、URL の入力を確定した時に確かめる
$('relay-url').addEventListener('change', () => {
  relayForm.discardMovedKey($('relay-url').value, $('relay-key'));
  if (current) renderRelayKey(current.relay);
  checkRoomReturn().catch(notice);
});
$('relay-key').addEventListener('input', () => {
  relayForm.keyEntered($('relay-url').value, $('relay-key').value);
  if (current) renderRelayKey(current.relay);
});
$('relay-form').addEventListener('submit', event => {
  event.preventDefault();
  perform(async () => {
    // 接続先を変えた後の入力は送らず、入れ直しを求める
    if (relayForm.discardMovedKey($('relay-url').value, $('relay-key'))) return renderRelayKey(current.relay);
    const options = { url: $('relay-url').value, key: $('relay-key').value };
    const id = relayForm.start(options.url, options.key);
    render(current);
    let saved = false;
    try {
      // 失敗の理由は状態として届く
      saved = (await api.connectRelay(options)).ok;
    } finally { if (relayForm.finish(id, saved, $('relay-key'))) render(current); }
  });
});
$('relay-disconnect').addEventListener('click', () => perform(() => {
  // 前の要求の完了を待たずに、次の接続を入力できるようにする
  relayForm.cancel();
  const result = api.disconnectRelay();
  render(current);
  return result;
}));
$('create-room').addEventListener('click', () => perform(() => api.createRoom()));
$('video-url').addEventListener('change', () => perform(prefillVideo));
$('viewer-video').addEventListener('input', () => {
  videoForm.edited(Boolean(current?.relay.inRoom));
  if (current) renderVideoForm(current.relay);
});
$('viewer-video-form').addEventListener('submit', event => {
  event.preventDefault();
  perform(applyVideo);
});
$('copy-viewer-url').addEventListener('click', () => perform(async () => {
  const result = await api.copyViewerUrl();
  if (!result.ok) throw new Error(result.error);
  $('copy-status').textContent = 'コピーしました';
}));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') perform(() => api.hide());
});
api.onState(render);
setInterval(updateCountdowns, 1000);
perform(async () => render(await api.getState()));
