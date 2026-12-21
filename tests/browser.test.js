import test from 'node:test';
import { expect } from '@playwright/test';
import { localApp } from './browser-fixture.js';

test('local login, theme persistence and role navigation at desktop and phone widths', async t => {
  const {login, errors} = await localApp(t);
  const owner = await login('owner', 1440);
  await expect(owner.locator('html')).toHaveClass(/light/);
  await expect(owner.locator('[data-section="roster"]')).toBeVisible();
  const admin = await login('admin', 390);
  await expect(admin.locator('html')).not.toHaveClass(/light/);
  await expect(admin.locator('[data-section="roster"]')).toHaveCount(0);
  await expect(admin.locator('#payrollForm')).toBeVisible();
  expect(errors).toEqual([]);
});
