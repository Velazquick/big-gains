import { test } from '@playwright/test';

// Chromium can report a download before a file is available to the runner.
// Keep both stages visible in the trace, even if the browser never finishes.
export async function downloadFile(page, selector) {
  const [download] = await test.step(`Download ${selector} · trigger and receive event`, () =>
    Promise.all([page.waitForEvent('download'), page.locator(selector).click()]));
  const path = await test.step(`Download ${selector} · wait for file`, () => download.path());
  return { download, path };
}
