import { expect, test, type Locator } from '@playwright/test';
import { mockSignedIn } from './mockApi';

/** Fully inside the viewport once layout and any slide-in animation settle. */
async function expectOnScreen(control: Locator, width: number) {
  await expect(control).toBeVisible();
  await expect
    .poll(
      async () => {
        const box = await control.boundingBox();
        return !!box && box.x >= 0 && box.x + box.width <= width;
      },
      { message: 'control sits fully on screen' },
    )
    .toBe(true);
}

/**
 * Phones (docs/review-findings.md P1): the chat must never scroll sideways,
 * and its primary controls must be fully on screen.
 */
for (const width of [360, 390, 430]) {
  test.describe(`${width}px wide`, () => {
    test.use({ viewport: { width, height: 800 }, isMobile: true, hasTouch: true });

    test('chat has no horizontal overflow and keeps its controls on screen', async ({ page }) => {
      await mockSignedIn(page);
      await page.goto('/');
      await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();

      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(overflow.scrollWidth, 'page is wider than the screen').toBeLessThanOrEqual(
        overflow.innerWidth,
      );

      for (const control of [
        page.getByRole('button', { name: 'Send' }),
        page.getByRole('button', { name: 'Open conversations' }),
        page.getByRole('button', { name: 'Switch persona' }),
      ]) {
        await expectOnScreen(control, width);
      }

      // Sign out moves into the conversations drawer on phones.
      await page.getByRole('button', { name: 'Open conversations' }).click();
      const drawer = page.getByRole('dialog', { name: 'Conversations' });
      await expectOnScreen(drawer.getByRole('button', { name: /sign out/i }), width);
    });
  });
}
