// Sandboxed page (opaque origin, no extension APIs, no network: connect-src 'none').
// It evaluates the decipher snippet youtubei.js extracts from YouTube's player script.
// Keeping that remote code here means it can never touch cookies, tabs or downloads.

window.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || msg.type !== 'ytd:sandbox-eval' || event.source !== window.parent) return;
  let reply;
  try {
    // eslint-disable-next-line no-new-func
    const result = new Function(msg.code)();
    reply = { id: msg.id, result: JSON.parse(JSON.stringify(result ?? null)) };
  } catch (e) {
    reply = { id: msg.id, error: String((e && e.message) || e) };
  }
  event.source.postMessage(reply, '*');
});
