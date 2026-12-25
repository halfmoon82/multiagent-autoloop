import { existsSync } from 'node:fs';
import { chromium } from '@playwright/test';

const CANDIDATE_CHROMIUM = [
  process.env.PLAYWRIGHT_CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

function hasBundledChromium() {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

if (!hasBundledChromium()) {
  const fallback = CANDIDATE_CHROMIUM.find((candidate) => existsSync(candidate));
  if (fallback) {
    chromium.executablePath = () => fallback;

    const originalLaunch = chromium.launch;
    chromium.launch = (options) =>
      originalLaunch.call(
        chromium,
        options?.executablePath || options?.channel
          ? options
          : { ...options, executablePath: fallback }
      );

    const originalLaunchPersistentContext = chromium.launchPersistentContext;
    chromium.launchPersistentContext = (userDataDir, options) =>
      originalLaunchPersistentContext.call(
        chromium,
        userDataDir,
        options?.executablePath || options?.channel
          ? options
          : { ...options, executablePath: fallback }
      );
  }
}