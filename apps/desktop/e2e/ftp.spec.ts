/*
 * FTP environments with NAVETTE_EXPERIMENTAL_FTP=1 (FTP ships off, T63): its own app launched with the
 * flag (worker option of fixtures.ts), demo engines, scratch data, in the background. The flag-off checks
 * are in smoke.spec.ts ("FTP off by default").
 */
import type { Page } from '@playwright/test';
import { expect, resetUi, test } from './fixtures.ts';
import { debugState } from './lib/app.ts';
import { formatReport } from './lib/visibility.ts';

test.use({ navetteEnv: { NAVETTE_EXPERIMENTAL_FTP: '1' } });

const SITE = 'Atelier Nord';
const sidebar = (page: Page) => page.getByRole('complementary');
const main = (page: Page) => page.getByRole('main');

async function openSite(page: Page): Promise<void> {
  await resetUi(page);
  await sidebar(page).getByRole('button', { name: SITE, exact: true }).click();
  await expect(main(page).getByRole('heading', { level: 1, name: SITE })).toBeVisible();
}

/** A call through the preload bridge (window.navette), unwrapped. */
async function bridge<T>(page: Page, method: string, args: unknown[]): Promise<T> {
  const res = await page.evaluate(
    async ([m, a]) => {
      const [ns, name] = m.split('.') as [string, string];
      const b = (globalThis as unknown as { navette: Record<string, Record<string, (...x: unknown[]) => Promise<unknown>>> }).navette;
      return (await b[ns]![name]!(...a)) as { ok: boolean; value?: unknown; error?: { message: string } };
    },
    [method, args] as [string, unknown[]],
  );
  if (!res.ok) throw new Error(`${method}: ${res.error?.message}`);
  return res.value as T;
}

test('FTP environment: FTPS by default, connection tested, an untrusted certificate trusted, plain FTP opt-in only unprotected (demo)', async ({ page, navette }) => {
  await openSite(page);
  expect((await bridge<{ experimentalFtp: boolean }>(page, 'app.info', [])).experimentalFtp).toBe(true);
  await main(page).getByRole('button', { name: 'Add Environment' }).first().click();
  const sheet = page.getByRole('dialog', { name: 'Add environment' });
  await expect(sheet.getByRole('radio', { name: 'Development' })).toBeChecked();
  await sheet.getByRole('radio', { name: 'FTP', exact: true }).click();
  await expect(sheet.getByRole('radio', { name: 'FTPS (TLS)' })).toBeChecked();
  await expect(sheet.getByRole('textbox', { name: 'Port' })).toHaveAttribute('placeholder', '21');
  await sheet.getByRole('textbox', { name: 'Host name' }).fill('ftp.ateliernord.example');
  await sheet.getByRole('textbox', { name: 'User' }).fill('ateliernord');
  await sheet.getByRole('textbox', { name: 'WordPress root' }).fill('/public_html');
  await sheet.getByRole('textbox', { name: 'Public URL' }).fill('https://dev.ateliernord.example');
  await sheet.getByRole('radio', { name: 'Keychain' }).click();
  await sheet.getByLabel('Password', { exact: true }).fill('demo-only-password');

  // Implicit FTPS suggests 990 (the port field was left untouched).
  await sheet.getByRole('radio', { name: 'FTPS implicit' }).click();
  await expect(sheet.getByRole('textbox', { name: 'Port' })).toHaveAttribute('placeholder', '990');
  await sheet.getByRole('radio', { name: 'FTPS (TLS)' }).click();

  const testButton = sheet.getByRole('button', { name: 'Test Connection' });
  await testButton.click();
  const ok = sheet.locator('[data-ftp-test="ok"]');
  await expect(ok.locator('[data-ftp-tls="ca"]')).toContainText('the certificate is valid for this host');
  await expect(ok).toContainText('/public_html looks like WordPress');

  // The server presents a self-signed certificate (demo switch, read by main on each connection).
  await navette.app.evaluate(() => {
    process.env.NAVETTE_DEMO_FTP = 'self-signed';
  });
  try {
    await testButton.click();
    const card = sheet.locator('[data-ftp-cert="untrusted"]');
    await expect(card).toContainText('This server’s certificate isn’t trusted');
    await expect(card).toContainText('self-signed');
    const fingerprint = (await card.locator('[data-fingerprint="actual"]').textContent()) ?? '';
    expect(fingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    await card.getByRole('button', { name: 'Trust This Certificate…' }).click();
    await card.getByRole('button', { name: 'Trust Certificate', exact: true }).click();
    await expect(ok.locator('[data-ftp-fingerprint="pinned"]')).toHaveText(fingerprint);
  } finally {
    await navette.app.evaluate(() => {
      delete process.env.NAVETTE_DEMO_FTP;
    });
  }

  // Plain FTP: an explicit opt-in with its warning; unavailable once Protection is on.
  await sheet.getByRole('radio', { name: 'Plain FTP — not encrypted' }).click();
  const optIn = sheet.getByRole('checkbox', { name: /Allow plain FTP for this environment/ });
  await expect(sheet.locator('[data-ftp-plain="opt-in"]')).toContainText('The password and every file travel unencrypted');
  await expect(sheet.getByRole('button', { name: 'Add Environment' })).toBeDisabled();
  await optIn.click();
  await expect(sheet.getByRole('button', { name: 'Add Environment' })).toBeEnabled();
  await sheet.getByRole('switch').last().click(); // Protection
  await expect(sheet.locator('[data-ftp-plain="blocked"]')).toBeVisible();
  await expect(sheet.getByRole('radio', { name: 'Plain FTP — not encrypted' })).toBeDisabled();
  await expect(sheet.getByRole('button', { name: 'Add Environment' })).toBeDisabled();
  // Main refuses it too, whatever the form says.
  const siteId = (await debugState<{ selectedSiteId?: string }>(page))?.selectedSiteId ?? '';
  const draft = { host: 'ftp.ateliernord.example', user: 'ateliernord', root: '/public_html', publicUrl: 'https://dev.ateliernord.example', security: 'plain', allowInsecureFtp: true, protected: true, secret: { kind: 'keychain' } };
  await expect(bridge(page, 'environments.testFtp', [siteId, draft, { password: 'demo-only-password' }])).rejects.toThrow(/Plain FTP is never allowed for a protected environment/);
  await sheet.getByRole('switch').last().click();
  await sheet.getByRole('radio', { name: 'FTPS (TLS)' }).click();

  await sheet.getByRole('button', { name: 'Add Environment' }).click();
  await expect(sheet).toBeHidden();
  await expect(main(page).getByText('ftp.ateliernord.example')).toBeVisible();
  await expect(main(page).getByText('FTPS', { exact: true })).toBeVisible();

  // Leave the shared app state as found.
  await main(page).getByRole('button', { name: 'Edit environment' }).last().click();
  const edit = page.getByRole('dialog', { name: 'Edit environment' });
  await expect(edit.getByRole('radio', { name: 'FTPS (TLS)' })).toBeChecked();
  await expect(edit.getByLabel('Password', { exact: true })).toHaveAttribute('placeholder', 'Saved in Keychain');
  await edit.getByRole('button', { name: 'Remove Environment' }).click();
  await edit.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(edit).toBeHidden();
  await expect(main(page).getByText('ftp.ateliernord.example')).toHaveCount(0);
});

test('stays out of the way with the FTP flag too: no window on screen, no Dock icon, never frontmost', async ({ navette }) => {
  await navette.visibility.tick();
  const report = navette.visibility.report();
  expect(report.findings, formatReport(report)).toEqual([]);
});
