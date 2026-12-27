import { expect, test } from '@playwright/test';
import { mockSignedIn } from './mockApi';

/** A1: the Memories page is reachable from the drawer and fits a phone. */
for (const width of [360, 430]) {
  test(`${width}px: memories page fits and every control is on screen`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await mockSignedIn(page, { features: { memory: true } });
    await page.goto('/');
    await page.getByRole('button', { name: 'Open conversations' }).click();
    await page
      .getByRole('dialog', { name: 'Conversations' })
      .getByRole('button', { name: 'Memories' })
      .click();
    await expect(page).toHaveURL(/\/memories$/);

    const items = page.getByRole('list', { name: 'Memories' }).getByRole('listitem');
    await expect(items).toHaveCount(3);
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(sw).toBeLessThanOrEqual(width);
    for (const button of await page.getByRole('button', { name: /^(Edit|Delete):/ }).all()) {
      const box = (await button.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    }
  });
}

test('the Memories entry is hidden while the flag is off', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await mockSignedIn(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Open conversations' }).click();
  const drawer = page.getByRole('dialog', { name: 'Conversations' });
  await expect(drawer.getByRole('button', { name: 'Switch persona' })).toBeVisible();
  await expect(drawer.getByRole('button', { name: 'Memories' })).toHaveCount(0);
  await page.goto('/memories');
  await expect(page).not.toHaveURL(/\/memories$/);
});
