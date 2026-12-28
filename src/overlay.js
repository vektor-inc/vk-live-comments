let desiredSize = 32;
let currentLayout = window.commentLayoutView.defaults;
const streamView = window.chatStreamView.create(document.getElementById('chat-stream'));
const reactions = window.reactionsView.create(document.getElementById('reactions'));
window.liveComments.onReactions(counts => reactions.show(counts));
function fitText() {
  window.commentLayoutView.apply(document.getElementById('card'), currentLayout, 1, desiredSize);
}
window.addEventListener('resize', fitText);
window.addEventListener('resize', () => streamView.fit());
const transition = window.commentTransition.create({ element: document.getElementById('card'), onContent(selected) {
  document.getElementById('name').textContent = selected?.author || '';
  window.commentAvatar.render(document.getElementById('avatar'), selected);
  document.getElementById('message').textContent = selected?.text || '';
  if (selected) fitText();
} });
window.liveComments.onOverlay(({ selected, fontSize, blockedComments, clearedKeys, entranceEffect, chatStream, commentLayout, accentColor, reactions: lane }) => {
  reactions.update(lane);
  window.colorTheme.apply(accentColor);
  desiredSize = fontSize;
  currentLayout = commentLayout || window.commentLayoutView.defaults;
  fitText();
  transition.update(selected, { blockedComments, clearedKeys }, entranceEffect);
  streamView.update(chatStream);
});
