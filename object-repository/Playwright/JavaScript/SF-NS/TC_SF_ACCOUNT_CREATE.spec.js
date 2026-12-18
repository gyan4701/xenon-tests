// TC_SF_ACCOUNT_CREATE — Create a customer Account in Salesforce (Five9 SDO org)
//
// Salesforce org : ja1793614781137 (the same org as TC_SF_NS_E2E_001)
// Zephyr         : test case SCI-T20 (story SCI-31), via the annotation below
//
// The Order-to-Cash flow needs every new customer Account typed "Customer - Direct"
// (manual test case TC_SF_NS_E2E_001, step 3). This org's Account Type picklist has no
// such value — the "Account" record type only offers "Partner" — so this test FAILS at
// the Type field and names the values the org does offer. That failure is a real
// configuration gap (raise it as a defect), not a script problem.
//
// It fails before Save, so a run leaves no record behind.
//
// Report. Each step is named in business terms ("Area > Section | Action") and split into
// named sub-steps, and every check says in plain words what it expected, so the HTML report
// reads as the test case does rather than as a list of clicks.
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
const REQUIRED_TYPE = 'Customer - Direct';
const STAMP = new Date().toISOString().replace(/\D/g, '').slice(4, 12); // MMDDhhmm (UTC)
const ACCOUNT = {
  name: `TEST_Account_${STAMP}`,
  phone: '(415) 555-0100',
  website: 'https://acme.example.com',
  address: { Street: '100 Test Street', City: 'San Francisco', 'State/Province': 'CA', 'Zip/Postal Code': '94105', Country: 'United States' },
};

const appears = (locator, ms) =>
  locator.first().waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
const snap = async (page, name) =>
  test.info().attach(name, { body: await page.screenshot(), contentType: 'image/png' });
// A named sub-step inside a numbered business step.
const step = (title, body) => test.step(title, body);

// Lightning swallows a click that lands while the page is still hydrating: click again
// until the form is really there.
async function sfOpen(title, button, dialog) {
  await step(title, async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      await button.click({ timeout: 30000 });
      if (await appears(dialog, 12000)) return;
    }
    await expect(dialog.first(), `${title}: the form did not open`).toBeVisible();
  });
}

async function sfLogin(page) {
  const signedIn = await step('Check for an existing Salesforce session', async () => {
    await page.goto(`${CFG.base}/lightning/page/home`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    return appears(page.getByRole('button', { name: 'App Launcher' }), 20000);
  });
  if (signedIn) {
    console.log('Salesforce: using the session Execute signed in with.');
    return;
  }
  await step('Enter the Salesforce username and password', async () => {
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
  });
  await step('Wait for the Salesforce home page', async () => {
    await page.waitForURL(/lightning\.force\.com\/lightning\//, { timeout: 60000, waitUntil: 'commit' });
    await expect(page.getByRole('button', { name: 'App Launcher' }), 'Salesforce home page did not open after login').toBeVisible({ timeout: 60000 });
  });
}

test('TC_SF_ACCOUNT_CREATE — Create a customer Account (Type "Customer - Direct")', {
  annotation: { type: 'zephyr', description: 'SCI-T20' },
}, async ({ page }) => {
  test.setTimeout(5 * 60 * 1000);

  await test.step('1. Salesforce | Log in', async () => {
    await sfLogin(page);
  });

  const form = page.getByRole('dialog', { name: /^New Account/ }).last();

  await test.step('2. Account | Open the New Account form', async () => {
    await step('Open the Accounts list', async () => {
      await page.goto(`${CFG.base}/lightning/o/Account/list?filterName=Recent`, { waitUntil: 'domcontentloaded' });
    });
    await sfOpen('Click "New"', page.getByRole('button', { name: 'New', exact: true }), page.getByRole('dialog', { name: /^New Account/ }));
    const recordType = page.getByRole('dialog', { name: 'New Account' });
    if (await appears(recordType.getByRole('button', { name: 'Next' }), 15000)) {
      await step('Keep the default record type "Account"', async () => {
        await recordType.getByRole('button', { name: 'Next' }).click();
      });
    }
    await expect(form.getByRole('textbox', { name: 'Account Name' }), 'The New Account form did not open').toBeVisible({ timeout: 30000 });
  });

  await test.step('3. Account > Details | Enter the customer details', async () => {
    await step(`Enter Account Name "${ACCOUNT.name}", Phone and Website`, async () => {
      await form.getByRole('textbox', { name: 'Account Name' }).fill(ACCOUNT.name);
      await form.getByRole('textbox', { name: 'Phone' }).fill(ACCOUNT.phone);
      await form.getByRole('textbox', { name: 'Website' }).fill(ACCOUNT.website);
    });
    for (const kind of ['Billing', 'Shipping']) {
      await step(`Enter the ${kind} address`, async () => {
        for (const [k, v] of Object.entries(ACCOUNT.address)) {
          await form.getByRole('textbox', { name: `${kind} ${k}` }).fill(v);
        }
      });
    }
    await snap(page, '03-account-details');
  });

  await test.step(`4. Account > Details | Set Type = "${REQUIRED_TYPE}"`, async () => {
    const items = page.locator('lightning-base-combobox-item').filter({ visible: true });
    await step('Open the Type list', async () => {
      await form.getByRole('combobox', { name: 'Type', exact: true }).click();
      await expect(items.first(), 'The Account Type list did not open').toBeVisible({ timeout: 15000 });
    });
    await step(`Check that "${REQUIRED_TYPE}" is offered`, async () => {
      const offered = (await items.evaluateAll((els) => els.map((e) => e.getAttribute('data-value') || ''))).filter(Boolean);
      console.log(`Account Type values offered: ${offered.join(', ') || '(none)'}`);
      await snap(page, '04-account-type-options');
      expect(
        offered,
        `Account Type "${REQUIRED_TYPE}" is not available on this org's Account page ` +
          `(record type "Account" offers: ${offered.join(', ') || 'nothing'}). ` +
          `Order-to-Cash needs customer Accounts typed "${REQUIRED_TYPE}".`,
      ).toContain(REQUIRED_TYPE);
    });
    await step(`Select "${REQUIRED_TYPE}"`, async () => {
      await page.locator(`lightning-base-combobox-item[data-value="${REQUIRED_TYPE}"]`).filter({ visible: true }).first().click();
    });
  });

  await test.step('5. Account | Save and verify', async () => {
    await step('Save the Account', async () => {
      await form.getByRole('button', { name: 'Save', exact: true }).click();
      await page.waitForURL(/\/lightning\/r\/(?:Account\/)?001\w+\/view/, { timeout: 60000, waitUntil: 'commit' });
    });
    await step(`Verify the Account "${ACCOUNT.name}" opened`, async () => {
      await expect(page.locator('lightning-formatted-text[slot="primaryField"]'), `The saved Account's page should show the name ${ACCOUNT.name}`).toHaveText(ACCOUNT.name, { timeout: 30000 });
      await snap(page, '05-account-saved');
    });
  });
});
