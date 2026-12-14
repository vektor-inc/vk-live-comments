(function (root) {
  const defaultColor = '#96e7c5';
  const validColor = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
  const mix = (color, target, amount) => color.map((v, i) => Math.round(v * (1 - amount) + target[i] * amount));
  const hex = color => '#' + color.map(v => v.toString(16).padStart(2, '0')).join('');
  function luminance(color) {
    const channels = color.map(v => { const c = v / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; });
    return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
  }
  function palette(value) {
    const color = validColor(value) ? value.toLowerCase() : defaultColor;
    const rgb = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
    let light = rgb, dark = rgb;
    // 半透明バナー上の名前と、白い管理画面上のアクセントの可読性を保つ。
    for (let i = 0; luminance(light) < .58 && i < 30; i++) light = mix(light, [255, 255, 255], .1);
    for (let i = 0; luminance(dark) > .18 && i < 30; i++) dark = mix(dark, [0, 0, 0], .1);
    return { '--comment-line': color, '--comment-accent': hex(light), '--comment-label': hex(mix(light, [255, 255, 255], .35)), '--theme-dark': hex(dark), '--theme-light-bg': hex(mix(rgb, [255, 255, 255], .9)), '--theme-dark-bg': hex(mix(rgb, [24, 29, 37], .85)), '--avatar-background': color };
  }
  function apply(color) {
    for (const [name, value] of Object.entries(palette(color))) document.documentElement.style.setProperty(name, value);
  }
  const theme = { defaultColor, validColor, palette, apply };
  if (typeof module !== 'undefined' && module.exports) module.exports = theme;
  else root.colorTheme = theme;
})(globalThis);
