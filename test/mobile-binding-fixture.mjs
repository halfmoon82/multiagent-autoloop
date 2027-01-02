import { createHash } from 'node:crypto';
import { parseBindTarget } from '../mobile/app/www/shell.mjs';

const prepared = new WeakSet();

// Fake consoles expose the mobile API directly. Model the relay hop without
// bypassing binding validation, authentication, or existing API route mocks.
export async function officialMobilePayload(page, payload) {
  const target = parseBindTarget(payload);
  const route = target.route || target.base || new URL(page.url()).origin;
  if (!prepared.has(page)) {
    await page.route('**/v1/relay/**/api/mobile/**', async intercepted => {
      const url = new URL(intercepted.request().url());
      url.pathname = url.pathname.replace(/^\/v1\/relay\/[^/]+/, '');
      await intercepted.fallback({ url: url.toString() });
    });
    prepared.add(page);
  }
  await page.locator('#bind-tab-remote').click();
  if (target.kind === 'official-vpn') return payload;
  const peer = `fixture-${createHash('sha256').update(route).digest('hex').slice(0, 16)}`;
  return `autoloop://bind?${new URLSearchParams({ route, peer, fp: 'fixture-fingerprint', token: target.token })}`;
}
