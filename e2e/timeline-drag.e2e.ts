// Dragging and resizing an annotation on the timeline, with a real pointer: jsdom lays nothing
// out, so only a browser can show that the dropped span is the one that is saved.

import { type Page, expect, test } from '@playwright/test';

const HELLO = '00000000-0000-4000-8000-000000000001'; // 0 s to 1 s in src/mocks/dev-seed.ts

const item = (page: Page) => page.locator(`[data-annotation-id="${HELLO}"]`);

async function secondsOf(page: Page): Promise<{ start: number; end: number }> {
  return page.evaluate(async (id) => {
    const a = await (await fetch(`/api/annotations/${id}`)).json();
    const { start, end } = a.reference.interval;
    return { start: start.v / start.r, end: end.v / end.r };
  }, HELLO);
}

/** Press on the item at `at` (a fraction of its width), move by `dx` pixels, let go. */
async function dragBy(page: Page, at: 'middle' | 'end', dx: number): Promise<void> {
  const box = await item(page).boundingBox();
  if (!box) throw new Error('the item is not on the page');
  const x = at === 'middle' ? box.x + box.width / 2 : box.x + box.width - 1;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx / 2, y, { steps: 4 });
  await page.mouse.move(x + dx, y, { steps: 4 });
  await page.mouse.up();
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(item(page)).toBeVisible();
});

test('a drag moves the annotation and keeps its length', async ({ page }) => {
  const before = await item(page).boundingBox();
  await dragBy(page, 'middle', 120);
  await expect.poll(async () => (await secondsOf(page)).start).toBeGreaterThan(1);
  const { start, end } = await secondsOf(page);
  expect(end - start).toBeCloseTo(1, 3);
  // It stays where it was dropped.
  const after = await item(page).boundingBox();
  expect(Math.abs((after?.x ?? 0) - (before?.x ?? 0) - 120)).toBeLessThan(3);
});

test('dragging the right edge moves only the end', async ({ page }) => {
  await dragBy(page, 'end', 60);
  await expect.poll(async () => (await secondsOf(page)).end).toBeGreaterThan(1.5);
  expect((await secondsOf(page)).start).toBe(0);
});

test('a drag past the start stops at zero and keeps the length', async ({ page }) => {
  await dragBy(page, 'middle', 120);
  await expect.poll(async () => (await secondsOf(page)).start).toBeGreaterThan(1);
  await dragBy(page, 'middle', -400);
  await expect.poll(async () => (await secondsOf(page)).start).toBe(0);
  expect((await secondsOf(page)).end).toBeCloseTo(1, 3);
});

test('a plain click selects and writes nothing', async ({ page }) => {
  const writes: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PATCH') writes.push(r.url());
  });
  await item(page).click();
  await expect(item(page)).toHaveAttribute('aria-selected', 'true');
  await page.waitForTimeout(300);
  expect(writes).toEqual([]);
  expect(await secondsOf(page)).toEqual({ start: 0, end: 1 });
});
