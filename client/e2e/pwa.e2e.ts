import { expect, test } from '@playwright/test';
import { mockSignedIn } from './mockApi';

/**
 * B8: the app installs as a standalone app. Lighthouse dropped its PWA audit
 * (v12), and current Chrome reports any site as installable, so this checks
 * what Chrome actually parsed: a linked manifest with no errors, standalone
 * display, and icons that are really served (192 and 512 px PNGs for
 * Android, plus the iOS home-screen icon).
 */
test('ships a manifest Chrome parses into a standalone app with real icons', async ({
  page,
  context,
}) => {
  await mockSignedIn(page);
  await page.goto('/');
  await page.waitForLoadState('networkidle');

  const cdp = await context.newCDPSession(page);
  const app = (await cdp.send('Page.getAppManifest' as never)) as {
    url: string;
    errors: unknown[];
    data: string;
  };
  expect(app.url).toMatch(/\/manifest\.webmanifest$/);
  expect(app.errors).toEqual([]);

  const manifest = JSON.parse(app.data);
  expect(manifest).toMatchObject({ display: 'standalone', start_url: '/' });
  const sizes = (manifest.icons as Array<{ sizes: string }>).map((i) => i.sizes);
  expect(sizes).toEqual(expect.arrayContaining(['192x192', '512x512']));

  const icons = [
    ...(manifest.icons as Array<{ src: string; type: string }>),
    {
      src: (await page.locator('link[rel="apple-touch-icon"]').getAttribute('href'))!,
      type: 'image/png',
    },
  ];
  for (const icon of icons) {
    const res = await page.request.get(icon.src);
    expect(res.status(), icon.src).toBe(200);
    expect(res.headers()['content-type'], icon.src).toContain(icon.type.split('+')[0]);
  }
});
