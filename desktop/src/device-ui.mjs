import { openSessionFromNotification } from '/src/features/notifications/index.mjs';
import { applyPushRoute } from '/src/features/push-registration/routing.mjs';

const proxy = 'nomoto://console';
const virtualOrigin = 'https://nomoto.invalid';
const networkFetch = window.fetch.bind(window);
const toDeviceRoute = (url) => {
  const parsed = new URL(url, window.location.href);
  if (parsed.origin === virtualOrigin) return proxy + parsed.pathname + parsed.search;
  return parsed.href;
};

window.AutoloopConsoleBase = virtualOrigin;
window.AutoloopPreviewOrigin = proxy;
// This is a bound-state marker. The actual device token is added by the main process.
window.AutoloopSecureStorage = { get: async () => 'bound', remove: async () => {} };
window.AutoloopBiometric = { verify: async () => true };
window.AutoloopDownload = {
  async start(url, name) {
    const target = toDeviceRoute(url);
    if (!target.startsWith(proxy + '/api/mobile/')) return { started: false };
    const link = document.createElement('a');
    link.href = target;
    link.download = name;
    link.click();
    return { started: true };
  },
};
window.fetch = (input, init) => networkFetch(
  input instanceof Request ? new Request(toDeviceRoute(input.url), input) : toDeviceRoute(input),
  init,
);

function routeNotification(payload) {
  const route = payload?.route;
  if (route?.page === 'session') return openSessionFromNotification(window, route);
  if (route?.page === 'todos') {
    window.AutoloopNav?.selectTab('todos');
    requestAnimationFrame(() => {
      const card = [...document.querySelectorAll('[data-card-id]')].find(node => node.dataset.cardId === String(route.cardId));
      card?.scrollIntoView({ block: 'center' });
    });
  }
  if (route?.page === 'node-delivery') {
    return applyPushRoute({
      raw: { consoleOrigin: virtualOrigin, route },
      win: window,
      consoles: [{ origin: virtualOrigin }],
      current: virtualOrigin,
    });
  }
}

window.addEventListener('nomoto:notification-click', ({ detail }) => {
  if (!document.getElementById('app-main')?.hidden) {
    delete window.__nomotoPendingNotificationRoute;
    routeNotification(detail);
  }
});

await import('/app.mjs');
const main = document.getElementById('app-main');
const unlock = document.getElementById('unlock');
const boot = new MutationObserver(() => {
  if (!document.getElementById('unlock-card').hidden && !unlock.disabled) unlock.click();
  if (main.hidden) return;
  boot.disconnect();
  const pending = window.__nomotoPendingNotificationRoute;
  delete window.__nomotoPendingNotificationRoute;
  if (pending) routeNotification(pending);
});
boot.observe(document.getElementById('unlock-card'), { attributes: true, attributeFilter: ['hidden'] });
boot.observe(main, { attributes: true, attributeFilter: ['hidden'] });
if (!document.getElementById('unlock-card').hidden) unlock.click();
