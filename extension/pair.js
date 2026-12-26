// Runs on the control panel's page and passes on the way to reach twinwork.
(() => {
  if (globalThis.twinworkPair) return;
  globalThis.twinworkPair = true;

  const say = (msg) => window.postMessage(msg, location.origin);
  const hello = () => say({ type: 'twinwork:extension', version: chrome.runtime.getManifest().version });
  const isHere = (url) => {
    try {
      return new URL(url).origin === location.origin;
    } catch {
      return false;
    }
  };

  window.addEventListener('message', async ({ source, origin, data }) => {
    // Without an id, the extension was updated and a newer copy of this script has taken over.
    if (source !== window || origin !== location.origin || !chrome.runtime?.id) return;
    if (data?.type === 'twinwork:hello') hello();
    if (data?.type !== 'twinwork:pair' || !isHere(data.url)) return;
    const { token, project } = data;
    const clicked = navigator.userActivation?.isActive ?? true;
    const answer = await chrome.runtime.sendMessage({ do: 'pair', token, project, clicked }).catch(() => null);
    if (answer?.paired) say({ type: 'twinwork:paired' });
  });

  hello(); // for a page that was open before the extension was installed
})();
