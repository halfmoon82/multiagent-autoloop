import path from 'node:path';
import { createRequire } from 'node:module';
import { createBindingStore } from '../../desktop/src/binding-store.mjs';
import { createDesktopApp } from '../../desktop/src/main.mjs';

const require = createRequire(new URL('../../desktop/package.json', import.meta.url));
const electron = require('electron');
electron.protocol.registerSchemesAsPrivileged([{ scheme: 'nomoto', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from(value),
  decryptString: value => value.toString(),
};
void electron.app.whenReady().then(async () => {
  const dataDir = path.join(electron.app.getPath('userData'), 'nomoto-desktop');
  const bindingStore = createBindingStore({ dir: dataDir, safeStorage });
  await createDesktopApp({ bindingStore, electron, dataDir, pollIntervalMs: 0 }).start();
}).catch(error => { console.error(error); electron.app.exit(1); });
