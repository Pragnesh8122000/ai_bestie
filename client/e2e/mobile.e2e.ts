import { expect, test } from '@playwright/test';
import { mockSignedIn } from './mockApi';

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
        page.getByRole('button', { name: /sign out/i }),
        page.getByRole('button', { name: 'Open conversations' }),
      ]) {
        const box = await control.boundingBox();
        expect(box, 'control is rendered').not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      }
    });
  });
}
