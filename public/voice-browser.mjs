// Call Brain needs Chrome or Edge: browser speech recognition is unreliable in Safari and Firefox.
// A web link cannot force the OS default browser, so a non-Chrome browser gets a hand-off instead.
export function browserKind(ua = '', brands = []) {
  const names = brands.map(b => b.brand || b).join(' ');
  if (/Google Chrome|Microsoft Edge/.test(names) || /\bEdgA?\/|\bEdg\/|\bCriOS\//.test(ua) ||
      (/\bChrome\//.test(ua) && !/\b(OPR|SamsungBrowser|Firefox|FxiOS)\b/.test(ua))) return 'ok';
  return /iPhone|iPad|iPod/.test(ua) ? 'ios' : 'other';
}

// iOS can open Chrome with its own URL scheme. Desktop and Android get a copy-link hand-off.
export function chromeLink(href) {
  return href.replace(/^https:\/\//, 'googlechromes://').replace(/^http:\/\//, 'googlechrome://');
}
