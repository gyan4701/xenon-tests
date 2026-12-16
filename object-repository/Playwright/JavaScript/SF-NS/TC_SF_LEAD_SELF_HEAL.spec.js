// TC_SF_LEAD_SELF_HEAL — Create a Lead in Salesforce (Five9 SDO org), self-heal demo
//
// Salesforce org : ja1793614781137 (the same org as TC_SF_NS_E2E_001)
// Zephyr         : test case SCI-T21 (story SCI-32), via the annotation below
//
// EXACTLY ONE thing is wrong with this script: the click on the Leads list's "New"
// button uses a locator that matches nothing on this org. The first run fails there.
// Xenon's self-heal replaces that one line with a ladder of candidate locators; on this
// page the ladder lands on getByRole('button', { name: 'New' }), which matches exactly
// one element (measured: the two candidates before it match 0, the text/title ones
// after it match 12 and 13). The rerun with the healed script then creates the Lead
// and passes. Everything after the broken line has to work, or a good heal would be
// followed by a red rerun.
//
// The broken locator is deliberately NOT quoted in these comments: self-heal patches the
// FIRST line containing it, so a copy up here would be patched instead of the real one.
//
// Logins. No credentials are stored in this file.
//   1. Xenon's Execute agent signs in before the run when it can (project environment).
//   2. Otherwise the script signs in with the executor variables O2C_SF_USERNAME and
//      O2C_SF_PASSWORD (listed in EXECUTOR_ENV_PASSTHROUGH). This org has SOAP API login
//      disabled, so Execute cannot pre-sign-in here and route 2 is what runs.
const { test, expect } = require('@playwright/test');

test.use({ actionTimeout: 45000, navigationTimeout: 90000 });

const CFG = {
  loginUrl: process.env.O2C_SF_LOGIN_URL || 'https://ja1793614781137.my.salesforce.com/',
  base: process.env.O2C_SF_BASE_URL || 'https://ja1793614781137.lightning.force.com',
  username: process.env.O2C_SF_USERNAME || '',
  password: process.env.O2C_SF_PASSWORD || '',
};
const STAMP = new Date().toISOString().replace(/\D/g, '').slice(4, 12); // MMDDhhmm (UTC)
const LEAD = {
  first: 'SelfHeal',
  last: `TEST_Lead_${STAMP}`,
  company: `TEST_Lead_Co_${STAMP}`,
  email: `self.heal.${STAMP}@example.com`,
  phone: '(415) 555-0101',
  title: 'Self Heal Demo Lead',
  source: 'Website',
};

const appears = (locator, ms) =>
  locator.first().waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
const snap = async (page, name) =>
  test.info().attach(name, { body: await page.screenshot(), contentType: 'image/png' });

async function sfLogin(page) {
  await page.goto(`${CFG.base}/lightning/page/home`, { waitUntil: 'domcontentloaded' }).catch(() => {});
  if (await appears(page.getByRole('button', { name: 'App Launcher' }), 20000)) {
    console.log('Salesforce: using the session Execute signed in with.');
    return;
  }
  const missing = ['O2C_SF_USERNAME', 'O2C_SF_PASSWORD'].filter((k) => !process.env[k]);
  expect(missing, `No Salesforce session and these executor env vars are not set: ${missing.join(', ')}`).toEqual([]);
  await page.goto(CFG.loginUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('textbox', { name: 'Username' }).fill(CFG.username);
  const pass = page.locator('input[type="password"]');
  if (!(await pass.isVisible().catch(() => false))) {
    await page.getByRole('button', { name: 'Log In', exact: true }).click(); // identifier-first page
  }
  await pass.fill(CFG.password);
  await page.getByRole('button', { name: /^Log In/ }).first().click();
  await page.waitForURL(/lightning\.force\.com\/lightning\//, { timeout: 60000, waitUntil: 'commit' });
  await expect(page.getByRole('button', { name: 'App Launcher' })).toBeVisible({ timeout: 60000 });
}

test('TC_SF_LEAD_SELF_HEAL — Create a Lead (self-heal demo: broken "New" locator)', {
  annotation: { type: 'zephyr', description: 'SCI-T21' },
}, async ({ page }) => {
  test.setTimeout(5 * 60 * 1000);

  // 1. Log in to Salesforce
  await sfLogin(page);

  // 2. Open the Leads list and wait until it is ready to use
  await page.goto(`${CFG.base}/lightning/o/Lead/list?filterName=Recent`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'New', exact: true })).toBeVisible({ timeout: 60000 });
  await page.waitForTimeout(2000); // Lightning swallows clicks while the list is still hydrating

  // 3. Click "New" -- THE INTENTIONAL BREAK: keep it a single-line Playwright action.
  await page.locator('div[aria-label="New"]').click({ timeout: 10000 });

  // 4. Record type: keep the default ("Lead")
  const recordType = page.getByRole('dialog', { name: 'New Lead' });
  if (await appears(recordType.getByRole('button', { name: 'Next' }), 15000)) {
    await recordType.getByRole('button', { name: 'Next' }).click();
  }
  const form = page.getByRole('dialog', { name: /^New Lead/ }).last();
  const lastName = form.getByRole('textbox', { name: 'Last Name' });
  await expect(lastName, 'the New Lead form did not open').toBeVisible({ timeout: 60000 });

  // 5. Fill the Lead
  await form.getByRole('textbox', { name: 'First Name' }).fill(LEAD.first);
  await lastName.fill(LEAD.last);
  await form.getByRole('textbox', { name: 'Company' }).fill(LEAD.company);
  await form.getByRole('textbox', { name: 'Title' }).fill(LEAD.title);
  await form.getByRole('textbox', { name: 'Phone' }).fill(LEAD.phone);
  await form.getByRole('textbox', { name: 'Email' }).fill(LEAD.email);
  await form.getByRole('combobox', { name: 'Lead Source', exact: true }).click();
  await page.locator(`lightning-base-combobox-item[data-value="${LEAD.source}"]`).filter({ visible: true }).first().click();
  await expect(form.getByRole('combobox', { name: 'Lead Status', exact: true })).toHaveText(/New/);
  await snap(page, '05-lead-form');

  // 6. Save and verify on the record page
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  // This org's Lead duplicate rule only WARNS: once earlier test Leads exist, Save shows a
  // "Similar Records Exist" dialog instead of saving, and saving again goes through. The
  // dialog also hides the form's accessible name, so close it and use the page's Save.
  const saved = /\/lightning\/r\/(?:Lead\/)?00Q\w+\/view/;
  const similar = page.getByRole('dialog', { name: 'Similar Records Exist', exact: true });
  let warned = false;
  for (let i = 0; i < 90 && !saved.test(page.url()); i++) {
    if (await similar.first().isVisible().catch(() => false)) {
      if (!warned) {
        warned = true;
        test.info().annotations.push({ type: 'note', description: 'Salesforce warned "Similar Records Exist" (duplicate rule, alert only); saved again.' });
        console.log('Duplicate warning shown; saving again.');
      }
      await page.getByRole('button', { name: 'Close error dialog' }).first().click({ timeout: 5000 }).catch(() => {});
      await page.getByRole('button', { name: 'Save', exact: true }).filter({ visible: true }).last().click({ timeout: 10000 }).catch(() => {});
      await page.waitForTimeout(3000);
    }
    await page.waitForTimeout(1000);
  }
  await page.waitForURL(saved, { timeout: 30000, waitUntil: 'commit' });
  await expect(page.locator('lightning-formatted-name[slot="primaryField"]')).toContainText(LEAD.last, { timeout: 30000 });
  console.log(`Lead created: ${LEAD.first} ${LEAD.last} (${page.url()})`);
  await snap(page, '06-lead-saved');
});
