// TC_SF_NS_E2E_001 — End-to-End Salesforce (CRM) to NetSuite (ERP) Order-to-Cash Flow
//
// Salesforce org : ja1793614781137 (standard Quotes + Revenue Cloud; no Salesforce CPQ package)
// NetSuite acct  : tstdrv2370578 (SS MFG PRM US)
//
// How this org differs from the written test case (each one is also logged as a report
// annotation when the run reaches it):
//   * No Salesforce CPQ: the quote is a standard Quote (Add Products, Start Sync = Primary).
//   * Picklist values: Account Type "Customer - Direct" does not exist (left blank),
//     Opportunity Type "New Customer" -> "New Business", Lead Source "Web" -> "Website",
//     Stage "Prospecting" -> "Qualification". Account has no Payment Terms field.
//   * Integration: when the Opportunity is Closed Won, the Salesforce -> NetSuite sync
//     creates the NetSuite Customer AND a Sales Order from the synced Quote (PO # = the
//     Quote Number, memo = the Quote name, item SP-000370), about 2-3 minutes later. The
//     script WAITS for both and works on that same Sales Order: it never creates a
//     customer or an order of its own, so a late or missing sync fails the test. The sync
//     leaves the order without a location; the script assigns 3PL Shipping WH (US).
//   * Sync back: the Salesforce Account gets the NetSuite customer's internal id
//     (NetSuite_Internal_ID__c). Payment status / balance are not synced back.
//
// Logins. No credentials are stored in this file.
//   1. Xenon's Execute agent signs in BEFORE the script runs, using the project's active
//      environments (Settings -> Configurations), and hands the script that session. The
//      script uses it when it is there and skips the login page.
//   2. Otherwise the script signs in itself with these executor environment variables
//      (list the names in EXECUTOR_ENV_PASSTHROUGH, or the executor strips them):
//        O2C_SF_USERNAME, O2C_SF_PASSWORD, O2C_NS_EMAIL, O2C_NS_PASSWORD, O2C_NS_SECURITY_ANSWER
//   The Salesforce org (ja1793614781137) has SOAP API login disabled, so Execute cannot
//   pre-sign-in to Salesforce there and the script always uses route 2 for Salesforce.
const { test, expect } = require('@playwright/test');

// Fail a missing element in under a minute instead of spending the whole run on it.
test.use({ actionTimeout: 45000, navigationTimeout: 90000 });

const CFG = {
  sf: {
    loginUrl: process.env.O2C_SF_LOGIN_URL || 'https://ja1793614781137.my.salesforce.com/',
    base: process.env.O2C_SF_BASE_URL || 'https://ja1793614781137.lightning.force.com',
    username: process.env.O2C_SF_USERNAME || '',
    password: process.env.O2C_SF_PASSWORD || '',
    productCode: 'SP-000370',
    productName: '370 Watt Solar Panel',
  },
  ns: {
    loginUrl: process.env.O2C_NS_LOGIN_URL || 'https://system.netsuite.com/pages/customerlogin.jsp',
    base: process.env.O2C_NS_BASE_URL || 'https://tstdrv2370578.app.netsuite.com',
    email: process.env.O2C_NS_EMAIL || '',
    password: process.env.O2C_NS_PASSWORD || '',
    securityAnswer: process.env.O2C_NS_SECURITY_ANSWER || '',
    item: 'SP-000370', // the synced order's item: the Salesforce product code
    location: '3PL Shipping WH (US)',
    subsidiary: 'Parent Subsidiary',
  },
  quantity: 2,
  unitPrice: 300,
  // Execute allows a run 15 minutes (EXECUTION_RUN_TIMEOUT_S=900); the test gets 14.
  // The sync delivers the Customer and Sales Order ~2-3 min after Closed Won; wait for
  // them as long as the run allows: everything after (fulfil -> payment, the record
  // checks, log out) needs about 5 min, so keep 6 min of the 14 for that.
  testTimeoutMs: 14 * 60 * 1000,
  afterSyncReserveMs: 6 * 60 * 1000,
  syncPollMs: 10 * 1000,
};

const STAMP = new Date().toISOString().replace(/\D/g, '').slice(4, 12); // MMDDhhmm (UTC)
const DATA = {
  account: `TEST_AcmeCorp_${STAMP}`,
  opportunity: `TEST_Acme_Deal_${STAMP}`,
  quote: `TEST_Acme_Quote_${STAMP}`,
  address: { Street: '100 Test Street', City: 'San Francisco', 'State/Province': 'CA', 'Zip/Postal Code': '94105', Country: 'United States' },
  checkRef: 'CHK-9999',
};
const TOTAL = (CFG.quantity * CFG.unitPrice).toFixed(2); // "600.00"

// ---------------------------------------------------------------- helpers
const note = (description) => {
  test.info().annotations.push({ type: 'note', description });
  console.log(`NOTE: ${description}`);
};
const usDate = (d) => `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
const isoDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const bodyText = async (page) =>
  (await page.evaluate(() => document.body.innerText)).replace(/[ \t]+/g, ' ');
// isVisible() does not wait; this does (up to ms) and never throws.
const appears = (locator, ms) =>
  locator.first().waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
const snap = async (page, name) =>
  test.info().attach(name, { body: await page.screenshot(), contentType: 'image/png' });

// Salesforce ---------------------------------------------------------------
async function sfToast(page, re) {
  const toast = page.locator('.forceToastMessage').filter({ hasText: re }).first();
  await expect(toast).toBeVisible({ timeout: 30000 });
  return (await toast.innerText()).replace(/\s+/g, ' ');
}

// Lightning picklist inside a dialog/form. Tries each wanted value in turn; when none is
// offered, closes the list and returns null (the caller records the deviation).
async function sfPick(page, scope, label, ...values) {
  const box = scope.getByRole('combobox', { name: label, exact: true });
  await box.click();
  for (const v of values) {
    const opt = page.locator(`lightning-base-combobox-item[data-value="${v}"]`).filter({ visible: true });
    if (await opt.count()) {
      await opt.first().click();
      return v;
    }
  }
  await box.click(); // close the list without leaving the modal
  return null;
}

// Click a button that should open a modal; Lightning sometimes swallows a click that lands
// while the page is still hydrating, so click again until the modal is really there.
async function sfOpen(page, button, dialog) {
  for (let attempt = 0; attempt < 4; attempt++) {
    await button.click({ timeout: 30000 });
    if (await appears(dialog, 12000)) return;
  }
  await expect(dialog.first()).toBeVisible();
}

async function sfRelatedCard(page, heading) {
  const tab = page.getByRole('tab', { name: 'Related', exact: true });
  if (await appears(tab, 15000)) await tab.click();
  const card = page.locator(`article:has(h2:has-text("${heading}"))`).first();
  // Lightning lazy-renders related lists and often re-renders them once more right
  // after the tab switch, so retry until the card stays put with its buttons shown.
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      await card.waitFor({ state: 'attached', timeout: 15000 });
      await card.scrollIntoViewIfNeeded({ timeout: 5000 });
      await page.waitForTimeout(700);
      if (await card.locator('button, a').first().isVisible()) return card;
    } catch {
      // detached mid-render: try again
    }
    await page.waitForTimeout(1500);
  }
  return card;
}

// Price-book prompt -> product picker -> quantity grid. Used for quote lines and order lines.
async function sfAddProduct(page) {
  const pb = page.getByRole('dialog', { name: 'Choose Price Book' });
  if (await appears(pb, 10000)) {
    await pb.getByRole('button', { name: 'Save' }).click();
  }
  const picker = page.getByRole('dialog', { name: 'Add Products' });
  await picker.getByRole('combobox', { name: /Search Products/ }).pressSequentially(CFG.sf.productCode, { delay: 30 });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1500); // let the filtered results replace the full list
  // The results grid can refresh under the click; retry until the picker counts 1 selected.
  const selected = picker.getByRole('button', { name: /Show Selected \(1\)/ });
  for (let attempt = 0; attempt < 5 && !(await selected.isVisible()); attempt++) {
    const row = picker.getByRole('checkbox', { name: `Select item ${CFG.sf.productName}` }).first();
    await row.waitFor({ timeout: 20000 });
    await row.click({ force: true }).catch(() => {});
    await appears(selected, 3000);
  }
  await expect(selected).toBeVisible();
  await picker.getByRole('button', { name: 'Next' }).click();
  const grid = page.getByRole('dialog', { name: /^Edit Selected/ });
  await grid.getByRole('button', { name: /^Edit Quantity/ }).click();
  const qty = grid.locator('input').filter({ visible: true }).last();
  await qty.fill(String(CFG.quantity));
  await page.keyboard.press('Tab');
  await grid.getByRole('button', { name: 'Save', exact: true }).click();
}

// NetSuite -----------------------------------------------------------------
async function nsButton(page, selector) {
  // NetSuite buttons submit and navigate; wait for the next page to settle.
  await Promise.all([
    page.waitForNavigation({ timeout: 90000 }),
    page.locator(selector).first().click({ noWaitAfter: true }),
  ]);
  await page.waitForLoadState('domcontentloaded');
}

// Open a Sales Order in edit mode and wait until NetSuite's form scripts are ready.
async function nsEdit(page, url) {
  await page.goto(`${url}&e=T`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof NLInvokeButton === 'function', null, { timeout: 30000 });
  await page.waitForTimeout(3000);
}

// Save the record being edited and expect NetSuite's confirmation.
async function nsSave(page) {
  await nsButton(page, '#btn_multibutton_submitter');
  await expect(page.getByText('Transaction successfully Saved')).toBeVisible({ timeout: 30000 });
}

// Give a Sales Order a warehouse: save the header location, then edit again and re-enter
// the first line's quantity so that line is committed against the location too.
async function nsAssignLocation(page, soUrl, location, quantity) {
  await nsEdit(page, soUrl);
  // The edit page has more than one location input; the header's is the visible one.
  await nsPickDropdown(page, page.locator('input[name="inpt_location"]').filter({ visible: true }).first(), location);
  await page.waitForTimeout(3000);
  await nsSave(page);

  await nsEdit(page, soUrl);
  const hdrs = (await page.locator('#item_splits tr').first().locator('td').allInnerTexts()).map((h) => h.trim());
  await page.locator('#item_splits tr').nth(1).locator('td').nth(hdrs.findIndex((h) => /^QUANTITY/.test(h))).click({ position: { x: 20, y: 10 } });
  await page.waitForTimeout(1500);
  const qty = page.locator('#quantity_formattedValue');
  await qty.fill(String(quantity));
  await qty.press('Tab');
  await page.waitForTimeout(2000);
  await page.locator('#item_addedit').click();
  await page.waitForTimeout(2000);
  await nsSave(page);
}

async function nsStatus(page) {
  const t = await bodyText(page);
  const m = t.match(/\n\s*(?:[A-Z]{2,}[\w-]*\d+|To Be Generated)\s+\d+\s+[^\n]+?\s+(PENDING [A-Z ]+|BILLED|OPEN|PAID IN FULL|PICKED|PACKED|SHIPPED|NOT DEPOSITED|DEPOSITED)\s*\n/);
  return m ? m[1].trim() : '';
}

// NetSuite attaches a dropdown's handlers a moment after the page loads, so a click can
// land before the list exists. Click until the list opens, then pick the option.
async function nsPickDropdown(page, input, optionText) {
  const field = typeof input === 'string' ? page.locator(input).first() : input;
  const option = page.locator('.dropdownDiv div').filter({ hasText: new RegExp(`^${optionText.replace(/[()]/g, '\\$&')}$`) }).first();
  for (let attempt = 1; ; attempt++) {
    await field.click();
    if (await option.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) break;
    if (attempt === 5) throw new Error(`NetSuite dropdown did not offer "${optionText}"`);
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(1500);
  }
  await option.click();
}

// Internal ids of every NetSuite customer with this exact company name (newest first).
async function nsCustomersFor(page, companyName) {
  await page.goto(`${CFG.ns.base}/app/common/entity/custjoblist.nl?sortcol=Entity_DATECREATED_raw&sortdir=DESC`, { waitUntil: 'domcontentloaded' });
  await page.locator('a[href*="custjob.nl?id="]').first().waitFor({ timeout: 30000 }).catch(() => {});
  return page.evaluate((name) => {
    const ids = new Set();
    for (const row of document.querySelectorAll('tr')) {
      if (row.querySelector('tr')) continue; // only innermost rows
      const cells = [...row.querySelectorAll('td')].map((td) => td.innerText.trim());
      if (!cells.some((c) => c === name || c.endsWith(` ${name}`))) continue;
      const a = row.querySelector('a[href*="custjob.nl?id="]');
      if (a) ids.add(a.getAttribute('href').match(/id=(\d+)/)[1]);
    }
    return [...ids];
  }, companyName);
}

// Sales Orders of the customer with this exact company name: [{ id, text }] (newest first).
async function nsSalesOrdersFor(page, companyName) {
  await page.goto(`${CFG.ns.base}/app/accounting/transactions/transactionlist.nl?Transaction_TYPE=SalesOrd`, { waitUntil: 'domcontentloaded' });
  await page.locator('a[href*="salesord.nl?id="]').first().waitFor({ timeout: 30000 }).catch(() => {});
  return page.evaluate((name) => {
    const out = [];
    for (const row of document.querySelectorAll('tr')) {
      if (row.querySelector('tr')) continue; // only innermost rows
      const cells = [...row.querySelectorAll('td')].map((td) => td.innerText.trim());
      if (!cells.some((c) => c === name || c.endsWith(` ${name}`))) continue;
      const a = row.querySelector('a[href*="salesord.nl?id="]');
      if (a) out.push({ id: a.getAttribute('href').match(/id=(\d+)/)[1], text: row.innerText.replace(/\s+/g, ' ').trim() });
    }
    return out;
  }, companyName);
}

const requireEnv = (...names) => {
  const missing = names.filter((k) => !process.env[k]);
  expect(missing, `No session from the project configuration, and these executor env vars are not set (add them to EXECUTOR_ENV_PASSTHROUGH too): ${missing.join(', ')}`).toEqual([]);
};

async function nsLogin(page) {
  // Session Execute opened from the project's NetSuite environment (Configurations).
  await page.goto(`${CFG.ns.base}/app/center/card.nl`, { waitUntil: 'domcontentloaded' }).catch(() => {});
  if (/\.app\.netsuite\.com\/app\//.test(page.url()) && !/\/app\/login\//.test(page.url())) {
    console.log('NetSuite: using the session Execute signed in with from the project configuration.');
    return;
  }
  console.log('NetSuite: no project session; signing in with the executor credentials.');
  requireEnv('O2C_NS_EMAIL', 'O2C_NS_PASSWORD', 'O2C_NS_SECURITY_ANSWER');
  await page.goto(CFG.ns.loginUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('#email, input[name="email"]').first().fill(CFG.ns.email);
  await page.locator('#password, input[name="password"]').first().fill(CFG.ns.password);
  // Login hops through system.netsuite.com redirect pages (transport.nl, authenticaterole.nl)
  // before it lands on either the security question or the account's dashboard.
  const inApp = (u) => /\.app\.netsuite\.com\/app\//.test(u) && !/\/app\/login\//.test(u);
  const challenged = (u) => /securityquestions/i.test(u);
  await page.locator('#login-submit, button[type="submit"], input[type="submit"]').first().click({ noWaitAfter: true });
  await page.waitForURL((u) => inApp(u.href) || challenged(u.href), { timeout: 90000 });
  if (challenged(page.url())) {
    const answer = page.locator('input[name="answer"]');
    await answer.waitFor({ timeout: 30000 });
    const q = ((await bodyText(page)).match(/Question:\s*([^\n]+)/) || [])[1] || '';
    console.log(`NetSuite security question: ${q.trim()}`);
    await answer.fill(CFG.ns.securityAnswer);
    await page.locator('input[name="submitter"], input[type="submit"], button[type="submit"]').first().click({ noWaitAfter: true });
    await page.waitForURL((u) => inApp(u.href), { timeout: 90000 });
  }
  await page.waitForLoadState('domcontentloaded');
  expect(page.url(), 'NetSuite did not reach an app page after login').toMatch(/\.app\.netsuite\.com\/app\//);
}

// ---------------------------------------------------------------- the test
// Zephyr: this script is test case SCI-T19 (story SCI-28). Xenon's Execute agent reads
// the annotation and reports the result to the suite's Zephyr test cycle.
test('TC_SF_NS_E2E_001 — Salesforce to NetSuite Order-to-Cash', {
  annotation: { type: 'zephyr', description: 'SCI-T19' },
}, async ({ page, context }) => {
  test.setTimeout(CFG.testTimeoutMs);
  const started = Date.now();
  // Keep any session Execute injected from the project configuration (see the header).
  page.on('dialog', (d) => { console.log(`dialog: ${d.message()}`); d.accept().catch(() => {}); });

  const sf = page;
  const rec = {};

  await test.step('1. Log in to Salesforce', async () => {
    // Session Execute opened from the project's Salesforce environment, if it could.
    await sf.goto(`${CFG.sf.base}/lightning/page/home`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    if (await appears(sf.getByRole('button', { name: 'App Launcher' }), 20000)) {
      console.log('Salesforce: using the session Execute signed in with from the project configuration.');
      await snap(sf, '01-salesforce-home');
      return;
    }
    console.log('Salesforce: no project session; signing in with the executor credentials.');
    requireEnv('O2C_SF_USERNAME', 'O2C_SF_PASSWORD');
    await sf.goto(CFG.sf.loginUrl, { waitUntil: 'domcontentloaded' });
    const user = sf.getByRole('textbox', { name: 'Username' });
    await user.fill(CFG.sf.username);
    const pass = sf.locator('input[type="password"]');
    if (!(await pass.isVisible().catch(() => false))) {
      await sf.getByRole('button', { name: 'Log In', exact: true }).click(); // identifier-first page
    }
    await pass.fill(CFG.sf.password);
    await sf.getByRole('button', { name: /^Log In/ }).first().click();
    await sf.waitForURL(/lightning\.force\.com\/lightning\//, { timeout: 60000, waitUntil: 'commit' });
    await expect(sf.getByRole('button', { name: 'App Launcher' })).toBeVisible({ timeout: 60000 });
    await snap(sf, '01-salesforce-home');
  });

  await test.step('2. Open the Sales app from the App Launcher', async () => {
    await sf.getByRole('button', { name: 'App Launcher' }).click();
    await sf.getByPlaceholder(/search apps and items/i).fill('Sales');
    await sf.getByRole('listbox', { name: 'Apps' }).getByRole('option', { name: 'Sales', exact: true }).first().click();
    const nav = sf.getByRole('navigation', { name: 'Global' });
    for (const tab of ['Accounts', 'Opportunities', 'Quotes']) {
      await expect(nav.getByRole('link', { name: tab, exact: true })).toBeVisible({ timeout: 30000 });
    }
    note('Sales app tabs: Accounts, Opportunities and Quotes are on the bar; Orders sits under "More". Salesforce CPQ is not installed in this org.');
  });

  await test.step('3. Create Account TEST_AcmeCorp', async () => {
    await sf.getByRole('navigation', { name: 'Global' }).getByRole('link', { name: 'Accounts', exact: true }).click();
    await sfOpen(sf, sf.getByRole('button', { name: 'New', exact: true }), sf.getByRole('dialog', { name: /^New Account/ }));
    const rt = sf.getByRole('dialog', { name: 'New Account' });
    if (await appears(rt.getByRole('button', { name: 'Next' }), 15000)) {
      await rt.getByRole('button', { name: 'Next' }).click(); // default record type "Account"
    }
    const form = sf.getByRole('dialog', { name: /^New Account/ }).last();
    await form.getByRole('textbox', { name: 'Account Name' }).fill(DATA.account);
    const type = await sfPick(sf, form, 'Type', 'Customer - Direct');
    if (!type) note('Account Type "Customer - Direct" is not offered for this record type (only "Partner"); left blank.');
    for (const kind of ['Billing', 'Shipping']) {
      for (const [k, v] of Object.entries(DATA.address)) {
        await form.getByRole('textbox', { name: `${kind} ${k}` }).fill(v);
      }
    }
    note('Account has no Payment Terms or Currency field on its layout (records default to USD).');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    console.log(await sfToast(sf, new RegExp(`Account "${DATA.account}" was created`)));
    await sf.waitForURL(/\/Account\/001\w+\/view/, { timeout: 30000, waitUntil: 'commit' });
    rec.accountUrl = sf.url();
    rec.accountId = rec.accountUrl.match(/001\w{15}/)[0];
    await snap(sf, '03-account-created');
  });

  await test.step('4. Create Opportunity TEST_Acme_Deal from the Account', async () => {
    const card = await sfRelatedCard(sf, 'Opportunities');
    await sfOpen(sf, card.getByRole('button', { name: 'New' }), sf.getByRole('dialog', { name: /^New Opportunity/ }));
    const rt = sf.getByRole('dialog', { name: 'New Opportunity' });
    await rt.getByRole('radio', { name: /^Simple Opportunity/ }).check({ force: true });
    await rt.getByRole('button', { name: 'Next' }).click();
    const form = sf.getByRole('dialog', { name: /^New Opportunity:/ });
    await form.getByRole('textbox', { name: 'Opportunity Name' }).fill(DATA.opportunity);
    await form.getByRole('textbox', { name: 'Close Date' }).fill(usDate(new Date()));
    const type = await sfPick(sf, form, 'Type', 'New Customer', 'New Business');
    const src = await sfPick(sf, form, 'Lead Source', 'Web', 'Website');
    const stage = await sfPick(sf, form, 'Stage', 'Prospecting', 'Qualification');
    note(`Opportunity picklists used: Type "${type}" (asked: New Customer), Lead Source "${src}" (asked: Web), Stage "${stage}" (asked: Prospecting).`);
    Object.assign(rec, { oppType: type, leadSource: src, closeDate: isoDate(new Date()) });
    await expect(form.getByRole('combobox', { name: 'Account Name' })).toHaveValue(DATA.account);
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    console.log(await sfToast(sf, new RegExp(`Opportunity "${DATA.opportunity}" was created`)));
    const link = (await sfRelatedCard(sf, 'Opportunities')).getByRole('link', { name: DATA.opportunity });
    await link.click({ timeout: 30000 });
    await sf.waitForURL(/\/Opportunity\/006\w+\/view/, { timeout: 30000, waitUntil: 'commit' });
    rec.oppUrl = sf.url();
    await expect(sf.getByRole('listbox', { name: 'Path Options' }).getByRole('option', { name: stage })).toHaveAttribute('aria-selected', 'true', { timeout: 30000 });
    await snap(sf, '04-opportunity-created');
  });

  await test.step('5. Create the Quote, add the product (Qty 2) and approve it', async () => {
    note('No Salesforce CPQ: a standard Quote is used ("Add Products" instead of Edit Lines, "Start Sync" instead of Primary = True; Salesforce prices the lines on save).');
    await sf.getByRole('navigation', { name: 'Global' }).getByRole('link', { name: 'Quotes', exact: true }).click();
    await sfOpen(sf, sf.getByRole('button', { name: 'New Quote', exact: true }), sf.getByRole('dialog', { name: 'New Quote' }));
    const form = sf.getByRole('dialog', { name: 'New Quote' });
    await form.getByRole('textbox', { name: 'Quote Name' }).fill(DATA.quote);
    await form.getByRole('textbox', { name: 'Expiration Date' }).fill(usDate(new Date(Date.now() + 30 * 864e5)));
    const opp = form.getByRole('combobox', { name: 'Opportunity Name' });
    await opp.pressSequentially(DATA.opportunity, { delay: 30 });
    await sf.getByRole('option', { name: new RegExp(`^${DATA.opportunity} `) }).first().click({ timeout: 20000 });
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    console.log(await sfToast(sf, new RegExp(`Quote "${DATA.quote}" was created`)));
    await sf.waitForURL(/\/Quote\/0Q0\w+\/view/, { timeout: 30000, waitUntil: 'commit' });
    rec.quoteUrl = sf.url();

    await sfOpen(sf, (await sfRelatedCard(sf, 'Quote Line Items')).getByRole('button', { name: 'Add Products' }), sf.getByRole('dialog', { name: /Choose Price Book|Add Products/ }));
    await sfAddProduct(sf);
    await sfToast(sf, /Quote Line Item/);

    await sf.getByRole('tab', { name: 'Details', exact: true }).click();
    await sf.getByRole('button', { name: 'Edit Status' }).click({ timeout: 30000 });
    expect(await sfPick(sf, sf, 'Status', 'Approved')).toBe('Approved');
    await sf.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(sf.getByRole('button', { name: 'Edit Status' })).toBeVisible({ timeout: 30000 });

    await sf.getByRole('button', { name: 'Show more actions' }).first().click();
    await sf.getByRole('menuitem', { name: 'Start Sync' }).click();
    await sf.getByRole('dialog', { name: 'Sync Quote' }).getByRole('button', { name: 'Continue' }).click();
    await expect(sf.getByRole('dialog', { name: 'Sync Quote' })).toBeHidden({ timeout: 30000 });
    const t = await bodyText(sf);
    expect(t, 'Quote status should be Approved').toMatch(/Status\s*\n\s*Approved/);
    // The sync puts the Quote Number on the NetSuite Sales Order as its PO #.
    rec.quoteNumber = (t.match(/Quote Number\s*\n\s*(\d+)/) || [])[1];
    expect(rec.quoteNumber, 'Quote Number on the Quote record').toBeTruthy();
    console.log(`Salesforce Quote Number: ${rec.quoteNumber}`);
    await snap(sf, '05-quote-approved');
  });

  await test.step('6. Close the Opportunity as Won, then create and activate the Order', async () => {
    await sf.goto(rec.oppUrl, { waitUntil: 'domcontentloaded' });
    await expect(sf.getByText(`USD ${Number(TOTAL).toLocaleString('en-US', { minimumFractionDigits: 2 })}`).first()).toBeVisible({ timeout: 45000 });
    await expect(sf.getByRole('link', { name: DATA.account }).first()).toBeVisible();
    await sf.getByRole('listbox', { name: 'Path Options' }).getByRole('option', { name: 'Closed', exact: true }).click();
    await sfOpen(sf, sf.getByRole('button', { name: 'Select Closed Stage' }), sf.getByRole('dialog', { name: 'Close This Opportunity' }));
    const close = sf.getByRole('dialog', { name: 'Close This Opportunity' });
    await close.getByRole('combobox', { name: 'Stage' }).selectOption('Closed Won');
    await close.getByRole('button', { name: 'Save' }).click();
    console.log(await sfToast(sf, /Stage changed successfully/));
    rec.closedWonAt = Date.now();
    await expect(sf.getByRole('listbox', { name: 'Path Options' }).getByRole('option', { name: 'Closed Won' })).toBeVisible({ timeout: 30000 });
    expect(await bodyText(sf)).toMatch(/Probability \(%\)\s*\n\s*100%/);
    await snap(sf, '06a-opportunity-closed-won');

    // Order from the quote (Revenue Cloud's "Create Order" does not produce one in this org).
    await sf.goto(rec.quoteUrl, { waitUntil: 'domcontentloaded' });
    await sfOpen(sf, (await sfRelatedCard(sf, 'Orders')).getByRole('button', { name: 'New Order' }), sf.getByRole('dialog', { name: /^New Order/ }));
    const rt = sf.getByRole('dialog', { name: 'New Order' });
    if (await appears(rt.getByRole('button', { name: 'Next' }), 15000)) {
      await rt.getByRole('button', { name: 'Next' }).click(); // Order - Business
    }
    const form = sf.getByRole('dialog', { name: /^New Order:/ });
    await expect(form.getByRole('combobox', { name: 'Account Name' })).toHaveValue(DATA.account);
    await form.getByRole('textbox', { name: 'Order Start Date' }).fill(usDate(new Date()));
    expect(await sfPick(sf, form, 'Status', 'Draft')).toBe('Draft');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    const toast = await sfToast(sf, /Order "\d+" was created/);
    rec.orderNumber = toast.match(/Order "(\d+)"/)[1];
    console.log(`Salesforce Order Number: ${rec.orderNumber}`);

    await (await sfRelatedCard(sf, 'Orders')).getByRole('link', { name: rec.orderNumber }).click({ timeout: 30000 });
    await sf.waitForURL(/\/Order\/801\w+\/view/, { timeout: 30000, waitUntil: 'commit' });
    rec.orderUrl = sf.url();
    await sfOpen(sf, (await sfRelatedCard(sf, 'Order Products')).getByRole('button', { name: 'Add Products' }), sf.getByRole('dialog', { name: /Choose Price Book|Add Products/ }));
    await sfAddProduct(sf);
    await sfToast(sf, /Order Product/);
    await sfOpen(sf, sf.getByRole('button', { name: 'Activate', exact: true }).first(), sf.getByRole('dialog').filter({ hasText: 'Activate order?' }));
    await sf.getByRole('dialog').filter({ hasText: 'Activate order?' }).getByRole('button', { name: 'Activate' }).click();
    console.log(await sfToast(sf, new RegExp(`Order "${rec.orderNumber}" was activated`)));
    await sf.reload({ waitUntil: 'domcontentloaded' });
    await sf.getByRole('tab', { name: 'Details', exact: true }).click({ timeout: 30000 });
    const t = await bodyText(sf);
    expect(t, 'Order status').toMatch(/Status\s*\n\s*Activated/);
    expect(t, 'Order amount').toContain(Number(TOTAL).toLocaleString('en-US', { minimumFractionDigits: 2 }));
    await snap(sf, '06b-order-activated');
  });

  // NetSuite runs in the same tab as Salesforce: Playwright records one video per tab and
  // Execute shows one video per test, so a single tab gives one continuous video of the
  // whole flow. (The test case opens NetSuite in a new tab; nothing else changes.)
  const ns = sf;

  await test.step('7. Wait for the Salesforce -> NetSuite sync (Customer + Sales Order)', async () => {
    await nsLogin(ns);
    // Closed Won makes the integration create the NetSuite Customer and, from the synced
    // Quote, a Sales Order with PO # = the Quote Number. The script never creates either:
    // it waits for both, and a sync that does not arrive in time fails the test.
    const since = () => `${Math.round((Date.now() - rec.closedWonAt) / 1000)}s since Closed Won`;
    const deadline = started + CFG.testTimeoutMs - CFG.afterSyncReserveMs;
    let custIds = [];
    let orders = [];
    for (;;) {
      custIds = await nsCustomersFor(ns, DATA.account);
      orders = custIds.length ? await nsSalesOrdersFor(ns, DATA.account) : [];
      if (custIds.length && orders.length) break;
      if (Date.now() >= deadline) break;
      console.log(`Waiting for the sync: customer ${custIds.length ? 'arrived' : 'not yet'}, sales order ${orders.length ? 'arrived' : 'not yet'} (${since()})...`);
      await ns.waitForTimeout(CFG.syncPollMs);
    }
    expect(custIds.length, `The Salesforce -> NetSuite sync did not create customer ${DATA.account} within ${since()}`).toBeGreaterThan(0);
    expect(custIds, `exactly one NetSuite customer for ${DATA.account} (found ${custIds.join(', ')})`).toHaveLength(1);
    expect(orders.length, `The sync created customer ${DATA.account} but no Sales Order for Quote ${rec.quoteNumber} within ${since()}`).toBeGreaterThan(0);
    expect(orders.map((o) => o.text), `exactly one Sales Order for ${DATA.account}: the synced one`).toHaveLength(1);
    rec.custId = custIds[0];
    rec.soId = orders[0].id;
    rec.syncSeconds = Math.round((Date.now() - rec.closedWonAt) / 1000);
    console.log(`Sync delivered customer ${rec.custId} and Sales Order ${rec.soId} (${since()}).`);
  });

  await test.step('8. NetSuite: check the synced Customer and Sales Order, assign the warehouse', async () => {
    await ns.goto(`${CFG.ns.base}/app/common/entity/custjob.nl?id=${rec.custId}`, { waitUntil: 'domcontentloaded' });
    expect(await bodyText(ns), 'Customer should carry the Salesforce Account ID').toMatch(new RegExp(`SALESFORCE ACCOUNT ID\\s*\\n\\s*${rec.accountId}`));
    await snap(ns, '08a-netsuite-customer');

    rec.soUrl = `${CFG.ns.base}/app/accounting/transactions/salesord.nl?id=${rec.soId}`;
    await ns.goto(rec.soUrl, { waitUntil: 'domcontentloaded' });
    let t = await bodyText(ns);
    const fieldOf = (label) => ((t.match(new RegExp(`\\n\\s*${label}\\s*\\n\\s*([^\\n]*)`)) || [])[1] || '').trim();
    rec.soNumber = (t.match(/\n\s*(SO\d+)\s+\d+\s/) || [])[1];
    expect(fieldOf('PO #'), 'synced Sales Order PO # = Salesforce Quote Number').toBe(rec.quoteNumber);
    expect(fieldOf('MEMO'), 'synced Sales Order memo = Salesforce Quote name').toBe(DATA.quote);
    expect(t, 'synced Sales Order customer').toContain(DATA.account);
    expect(t, `synced Sales Order item ${CFG.ns.item}`).toContain(CFG.ns.item);
    expect(t, `synced Sales Order total ${TOTAL}`).toMatch(new RegExp(`TOTAL\\s*\\n\\s*${TOTAL.replace('.', '\\.')}`));
    if ((await nsStatus(ns)) === 'PENDING APPROVAL') await nsButton(ns, 'input[value="Approve"]');

    // The sync leaves the order without a location, so nothing is committed to ship.
    // Assign the warehouse on THIS order in two saves: first the header location, then
    // re-enter the line's quantity so the existing line takes that location too.
    // (Doing both in one edit leaves NetSuite busy sourcing the location, and it then
    // ignores the line commit and the Save without any message.)
    if (!fieldOf('LOCATION') || /^DATE$/.test(fieldOf('LOCATION'))) {
      await nsAssignLocation(ns, rec.soUrl, CFG.ns.location, CFG.quantity);
      note(`The synced Sales Order had no location; assigned ${CFG.ns.location} on the same order.`);
    }
    t = await bodyText(ns);
    expect(await nsStatus(ns)).toBe('PENDING FULFILLMENT');
    expect(fieldOf('LOCATION'), 'warehouse on the Sales Order').toBe(CFG.ns.location);
    console.log(`NetSuite Sales Order ${rec.soNumber} (synced from Quote ${rec.quoteNumber}): PENDING FULFILLMENT, total ${TOTAL}, location ${CFG.ns.location}`);
    await snap(ns, '08b-sales-order');
  });

  await test.step('9. Fulfill: Picked -> Packed -> Shipped', async () => {
    await nsButton(ns, '#process'); // Fulfill
    await expect(ns).toHaveURL(/itemship\.nl/);
    // The item tracks inventory status: confirm "Good" in the line's Inventory Detail.
    await ns.locator('#item_splits tr').nth(1).click({ position: { x: 200, y: 10 } }).catch(() => {});
    await ns.locator('#inventorydetail_helper_popup_1').click();
    await expect.poll(() => ns.frames().some((f) => /inventorydetail\.nl/.test(f.url())), { timeout: 20000 }).toBe(true);
    const inv = ns.frames().find((f) => /inventorydetail\.nl/.test(f.url()));
    await inv.locator('#inpt_inventorystatus_1, input[name="inpt_inventorystatus"]').first().waitFor({ timeout: 20000 });
    await inv.locator('#ok').click();
    await expect.poll(() => ns.frames().some((f) => /inventorydetail\.nl/.test(f.url())), { timeout: 20000 }).toBe(false);
    await nsButton(ns, '#btn_multibutton_submitter'); // saved as Picked
    expect(await nsStatus(ns)).toBe('PICKED');
    rec.ifUrl = ns.url().replace(/&cmid=.*/, '');
    rec.ifNumber = ((await bodyText(ns)).match(/\n\s*(IF\d+)\s/) || [])[1];
    await nsButton(ns, 'input[value="Mark Packed"]');
    expect(await nsStatus(ns)).toBe('PACKED');
    await nsButton(ns, 'input[value="Mark Shipped"]');
    expect(await nsStatus(ns)).toBe('SHIPPED');
    note('Tracking number not entered: the fulfillment shipped without one ("if needed").');
    await snap(ns, '09-fulfillment-shipped');
  });

  await test.step('10. Bill the Sales Order and check GL Impact', async () => {
    await ns.getByRole('link', { name: new RegExp(`Sales Order #${rec.soNumber}`) }).first().click(); // Created From
    await ns.waitForLoadState('domcontentloaded');
    await expect.poll(() => nsStatus(ns), { timeout: 30000 }).toBe('PENDING BILLING');
    const billBtn = (await ns.locator('#bill').count()) ? '#bill' : '#billremaining';
    await nsButton(ns, billBtn);
    await expect(ns).toHaveURL(/custinvc\.nl/);
    // The invoice form fills its lines and totals a moment after it loads.
    await expect
      .poll(async () => ((await bodyText(ns)).match(/\nTOTAL\s*\n\s*([\d,.]+)/) || [])[1], { timeout: 30000 })
      .toBe(TOTAL);
    // On an edit form the customer sits in an input, not in the page text.
    const values = await ns.evaluate(() => [...document.querySelectorAll('input')].map((e) => e.value).join('\n'));
    expect(values, 'Invoice customer').toContain(DATA.account);
    await nsButton(ns, '#btn_multibutton_submitter');
    await expect(ns.getByText('Transaction successfully Saved')).toBeVisible({ timeout: 30000 });
    rec.invUrl = ns.url().replace(/&cmid=.*/, '');
    expect(await nsStatus(ns)).toBe('OPEN');
    const t = await bodyText(ns);
    rec.invoiceNumber = (t.match(/INVOICE #\s*\n\s*(\S+)/) || [])[1];
    const terms = ((t.match(/\nTERMS[^\S\n]*\n[^\S\n]*([^\n]*)/) || [])[1] || '').trim();
    console.log(`NetSuite Invoice ${rec.invoiceNumber}: OPEN; terms: ${terms && !/^DUE DATE/.test(terms) ? terms : '(none set on the customer)'}`);
    await snap(ns, '10a-invoice-open');

    // Actions -> GL Impact
    const href = await ns.locator('#menu_glimpact').first().getAttribute('href');
    await ns.getByText('Actions', { exact: true }).first().hover();
    const menu = ns.locator('#menu_glimpact:visible');
    if (await menu.count()) await menu.first().click();
    else await ns.goto(CFG.ns.base + href, { waitUntil: 'domcontentloaded' });
    await expect(ns.getByText('GL Impact').first()).toBeVisible({ timeout: 30000 });
    const gl = await bodyText(ns);
    expect(gl, 'AR debit').toMatch(new RegExp(`Accounts Receivable[^\\n]*?\\$${Number(TOTAL).toLocaleString('en-US', { minimumFractionDigits: 2 })}`));
    // The income account depends on the item: SP-000370 posts to "4000 Sales".
    expect(gl, 'income (Sales/Revenue) credit').toMatch(new RegExp(`\\b(?:Sales|Revenue)\\s+\\$${Number(TOTAL).toLocaleString('en-US', { minimumFractionDigits: 2 })}`));
    console.log('GL Impact: AR debit and income (Sales) credit balance.');
    await snap(ns, '10b-gl-impact');
    await ns.goto(rec.soUrl, { waitUntil: 'domcontentloaded' });
    expect(await nsStatus(ns), 'Sales Order after billing').toBe('BILLED');
    await ns.goto(rec.invUrl, { waitUntil: 'domcontentloaded' });
  });

  await test.step('11. Accept the Payment', async () => {
    await nsButton(ns, '#acceptpayment');
    await expect(ns).toHaveURL(/custpymt\.nl/);
    await expect(ns.locator('#payment_formattedValue')).toHaveValue(Number(TOTAL).toLocaleString('en-US', { minimumFractionDigits: 2 }));
    await expect(ns.locator('#apply1')).toBeChecked();
    // "Payment Method" subtab: a click before the form's scripts are ready is ignored.
    const method = ns.locator('input[name="inpt_paymentmethod"]').first();
    for (let attempt = 0; attempt < 6 && !(await method.isVisible()); attempt++) {
      await ns.locator('#paymenttxt').click();
      await appears(method, 3000);
    }
    await expect(method).toBeVisible();
    await nsPickDropdown(ns, 'input[name="inpt_paymentmethod"]', 'Check');
    await ns.locator('#checknum').fill(DATA.checkRef);
    await ns.keyboard.press('Tab');
    // Choosing the payment method makes NetSuite source the form again; a Save clicked
    // during that is dropped. Let it settle, then confirm the save produced a record.
    await ns.waitForTimeout(2500);
    for (let attempt = 0; attempt < 2; attempt++) {
      await ns.locator('#btn_multibutton_submitter').click({ noWaitAfter: true });
      const saved = await ns
        .waitForURL(/custpymt\.nl\?id=\d+/, { timeout: 60000, waitUntil: 'domcontentloaded' })
        .then(() => true, () => false);
      if (saved) break;
    }
    await expect(ns.getByText('Transaction successfully Saved')).toBeVisible({ timeout: 30000 });
    rec.pymtUrl = ns.url().replace(/&cmid=.*/, '');
    rec.paymentNumber = ((await bodyText(ns)).match(/\n\s*(PYMT\d+)\s/) || [])[1];
    console.log(`Payment ${rec.paymentNumber} saved (Check ${DATA.checkRef}).`);
    await ns.goto(rec.invUrl, { waitUntil: 'domcontentloaded' });
    expect(await nsStatus(ns)).toBe('PAID IN FULL');
    expect(await bodyText(ns)).toMatch(/AMOUNT DUE\s*\n\s*0\.00/);
    await snap(ns, '11-invoice-paid-in-full');
  });

  await test.step('12. Sync back to Salesforce: the Account carries the NetSuite customer id', async () => {
    await sf.goto(rec.accountUrl, { waitUntil: 'domcontentloaded' });
    await expect(sf.getByText(DATA.account).first()).toBeVisible({ timeout: 45000 });
    // The sync writes the NetSuite customer's internal id to Account.NetSuite_Internal_ID__c
    // (read through the REST API with the browser's own session: the field need not be on
    // the page layout).
    const sid = (await context.cookies(CFG.sf.loginUrl)).find((c) => c.name === 'sid');
    expect(sid, 'Salesforce session cookie for the API').toBeTruthy();
    const url = `${new URL(CFG.sf.loginUrl).origin}/services/data/v62.0/sobjects/Account/${rec.accountId}?fields=NetSuite_Internal_ID__c`;
    await expect
      .poll(async () => {
        const r = await context.request.get(url, { headers: { Authorization: `Bearer ${sid.value}` } });
        return r.ok() ? String((await r.json()).NetSuite_Internal_ID__c || '') : `HTTP ${r.status()}`;
      }, { message: 'Salesforce Account NetSuite_Internal_ID__c = the synced NetSuite customer', timeout: 90000, intervals: [5000] })
      .toBe(String(rec.custId));
    console.log(`Salesforce Account ${DATA.account}: NetSuite_Internal_ID__c = ${rec.custId}`);
    note('Sync back covers the NetSuite customer id only: payment status and open balance are not synced to the Salesforce Account.');
    await snap(sf, '12-salesforce-account');
  });

  await test.step('13. Verify every record (Salesforce <-> NetSuite)', async () => {
    // Every check is soft: a mismatch is recorded and the run carries on, so one run
    // reports all discrepancies. Any mismatch still fails the test at the end.
    const rows = [];
    const check = (system, record, field, expected, actual, ok) => {
      const shown = actual === undefined || actual === null || actual === '' ? '(empty)' : String(actual);
      const pass = ok === undefined ? shown === String(expected) : Boolean(ok);
      rows.push({ system, record, field, expected: String(expected), actual: shown, pass });
      expect.soft(pass, `${system} ${record} - ${field}: expected "${expected}", got "${shown}"`).toBe(true);
    };
    const money = (n) => (n === undefined || n === null || n === '' ? '' : Number(String(n).replace(/,/g, '')).toFixed(2));
    const id15 = (url, prefix) => (url.match(new RegExp(`${prefix}\\w{15}`)) || [])[0];

    // ---- Salesforce: read through the REST API with the browser's own session.
    const sid = (await context.cookies(CFG.sf.loginUrl)).find((c) => c.name === 'sid');
    expect(sid, 'Salesforce session cookie for the API').toBeTruthy();
    const api = `${new URL(CFG.sf.loginUrl).origin}/services/data/v62.0`;
    const soql = async (q) => {
      const r = await context.request.get(`${api}/query?q=${encodeURIComponent(q)}`, {
        headers: { Authorization: `Bearer ${sid.value}` },
      });
      expect(r.ok(), `Salesforce query failed (${r.status()}): ${q}`).toBe(true);
      return (await r.json()).records || [];
    };
    const oppId = id15(rec.oppUrl, '006');
    const quoteId = id15(rec.quoteUrl, '0Q0');
    const orderId = id15(rec.orderUrl, '801');
    const lines = (items) => items.map((l) => `${l.Product2 && l.Product2.ProductCode} x ${Number(l.Quantity)} @ ${money(l.UnitPrice)}`).join('; ');
    const wantLine = `${CFG.sf.productCode} x ${CFG.quantity} @ ${money(CFG.unitPrice)}`;

    const [acc = {}] = await soql(`SELECT Name, BillingStreet, BillingCity, BillingState, BillingPostalCode, BillingCountry, ShippingStreet, ShippingCity, NetSuite_Internal_ID__c FROM Account WHERE Id = '${rec.accountId}'`);
    const a = DATA.address;
    check('Salesforce', 'Account', 'Name', DATA.account, acc.Name);
    check('Salesforce', 'Account', 'Billing address', `${a.Street}, ${a.City}, ${a['State/Province']} ${a['Zip/Postal Code']}, ${a.Country}`,
      `${acc.BillingStreet}, ${acc.BillingCity}, ${acc.BillingState} ${acc.BillingPostalCode}, ${acc.BillingCountry}`);
    check('Salesforce', 'Account', 'Shipping address', `${a.Street}, ${a.City}`, `${acc.ShippingStreet}, ${acc.ShippingCity}`);

    const [opp = {}] = await soql(`SELECT Name, AccountId, StageName, Probability, Type, LeadSource, CloseDate, Amount, SyncedQuoteId FROM Opportunity WHERE Id = '${oppId}'`);
    check('Salesforce', 'Opportunity', 'Name', DATA.opportunity, opp.Name);
    check('Salesforce', 'Opportunity', 'Account', rec.accountId, opp.AccountId);
    check('Salesforce', 'Opportunity', 'Stage', 'Closed Won', opp.StageName);
    check('Salesforce', 'Opportunity', 'Probability (%)', '100', opp.Probability);
    check('Salesforce', 'Opportunity', 'Type', rec.oppType, opp.Type);
    check('Salesforce', 'Opportunity', 'Lead Source', rec.leadSource, opp.LeadSource);
    check('Salesforce', 'Opportunity', 'Close Date', rec.closeDate, opp.CloseDate);
    check('Salesforce', 'Opportunity', 'Amount = quote total', TOTAL, money(opp.Amount));
    check('Salesforce', 'Opportunity', 'Synced (primary) quote', quoteId, opp.SyncedQuoteId);

    const [q = {}] = await soql(`SELECT Name, QuoteNumber, Status, OpportunityId, IsSyncing, GrandTotal FROM Quote WHERE Id = '${quoteId}'`);
    check('Salesforce', 'Quote', 'Name', DATA.quote, q.Name);
    check('Salesforce', 'Quote', 'Quote Number', rec.quoteNumber, q.QuoteNumber);
    check('Salesforce', 'Quote', 'Opportunity', oppId, q.OpportunityId);
    check('Salesforce', 'Quote', 'Status', 'Approved', q.Status);
    check('Salesforce', 'Quote', 'Syncing to opportunity', 'true', q.IsSyncing);
    check('Salesforce', 'Quote', 'Grand Total', TOTAL, money(q.GrandTotal));
    check('Salesforce', 'Quote', 'Line items', wantLine,
      lines(await soql(`SELECT Product2.ProductCode, Quantity, UnitPrice FROM QuoteLineItem WHERE QuoteId = '${quoteId}'`)));

    const [o = {}] = await soql(`SELECT OrderNumber, Status, AccountId, QuoteId, TotalAmount FROM Order WHERE Id = '${orderId}'`);
    check('Salesforce', 'Order', 'Order Number', rec.orderNumber, o.OrderNumber);
    check('Salesforce', 'Order', 'Status', 'Activated', o.Status);
    check('Salesforce', 'Order', 'Account', rec.accountId, o.AccountId);
    check('Salesforce', 'Order', 'Quote', quoteId, o.QuoteId);
    check('Salesforce', 'Order', 'Total', TOTAL, money(o.TotalAmount));
    check('Salesforce', 'Order', 'Order products', wantLine,
      lines(await soql(`SELECT Product2.ProductCode, Quantity, UnitPrice FROM OrderItem WHERE OrderId = '${orderId}'`)));

    // ---- NetSuite: open each record and read it off the page.
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\#]/g, '\\$&');
    const open = async (url) => { await ns.goto(url, { waitUntil: 'domcontentloaded' }); return bodyText(ns); };
    const field = (t, label) => ((t.match(new RegExp(`\\n\\s*${esc(label)}\\s*\\n\\s*([^\\n]*)`)) || [])[1] || '').trim();
    const itemLine = (t) => ((t.match(new RegExp(`\\n[^\\n]*\\b${esc(CFG.ns.item)}\\b[^\\n]*`)) || [])[0] || '').trim();
    const tokens = (line) => line.split(/\s+/);
    const soRef = `Sales Order #${rec.soNumber}`;

    let t = await open(`${CFG.ns.base}/app/common/entity/custjob.nl?id=${rec.custId}`);
    check('NetSuite', 'Customer', 'Company name', DATA.account, field(t, 'COMPANY NAME'));
    check('NetSuite', 'Customer', 'Subsidiary', CFG.ns.subsidiary, field(t, 'SUBSIDIARY'));
    check('Reconcile', 'SF Account = NS Customer', 'Salesforce Account ID', rec.accountId, field(t, 'SALESFORCE ACCOUNT ID'));
    check('Reconcile', 'SF Account = NS Customer', 'SF Account NetSuite Internal ID (sync back)', rec.custId, acc.NetSuite_Internal_ID__c);
    // One Salesforce Account must map to exactly one NetSuite customer and, for this one
    // Closed Won deal, exactly one Sales Order: the synced one (no duplicates).
    const custIds = await nsCustomersFor(ns, DATA.account);
    check('Reconcile', 'SF Account = NS Customer', 'NetSuite customers with this name', `1 (internal id ${rec.custId})`,
      `${custIds.length}${custIds.length ? ` (internal id ${custIds.join(', ')})` : ''}`,
      custIds.length === 1 && custIds[0] === rec.custId);
    const soIds = (await nsSalesOrdersFor(ns, DATA.account)).map((o) => o.id);
    check('Reconcile', 'SF Quote = NS Sales Order', 'NetSuite Sales Orders for this customer', `1 (internal id ${rec.soId})`,
      `${soIds.length}${soIds.length ? ` (internal id ${soIds.join(', ')})` : ''}`,
      soIds.length === 1 && soIds[0] === rec.soId);

    t = await open(rec.soUrl);
    const soTotal = money(field(t, 'TOTAL'));
    check('NetSuite', `Sales Order ${rec.soNumber}`, 'Status', 'BILLED', await nsStatus(ns));
    check('NetSuite', `Sales Order ${rec.soNumber}`, 'Customer', DATA.account, field(t, 'CUSTOMER'), field(t, 'CUSTOMER').includes(DATA.account));
    check('NetSuite', `Sales Order ${rec.soNumber}`, 'Location', CFG.ns.location, field(t, 'LOCATION'));
    check('NetSuite', `Sales Order ${rec.soNumber}`, 'Total', TOTAL, soTotal);
    const soLine = itemLine(t);
    check('NetSuite', `Sales Order ${rec.soNumber}`, 'Item line', `${CFG.ns.item} qty ${CFG.quantity}, amount ${TOTAL}`, soLine,
      tokens(soLine).includes(String(CFG.quantity)) && soLine.includes(TOTAL));
    check('Reconcile', 'SF Quote = NS Sales Order', 'PO # = Salesforce Quote Number', rec.quoteNumber, field(t, 'PO #'));
    check('Reconcile', 'SF Quote = NS Sales Order', 'Memo = Salesforce Quote name', DATA.quote, field(t, 'MEMO'));

    t = await open(rec.ifUrl);
    check('NetSuite', `Fulfillment ${rec.ifNumber}`, 'Status', 'SHIPPED', await nsStatus(ns));
    check('NetSuite', `Fulfillment ${rec.ifNumber}`, 'Created from', soRef, field(t, 'CREATED FROM'));
    const ifLine = itemLine(t);
    check('NetSuite', `Fulfillment ${rec.ifNumber}`, 'Item line', `${CFG.ns.item}, ${CFG.ns.location}, qty ${CFG.quantity}`, ifLine,
      ifLine.includes(CFG.ns.location) && new RegExp(`\\b${CFG.quantity}\\b`).test(ifLine.split(CFG.ns.location).pop()));

    t = await open(rec.invUrl);
    const invTotal = money(field(t, 'TOTAL'));
    check('NetSuite', `Invoice ${rec.invoiceNumber}`, 'Status', 'PAID IN FULL', await nsStatus(ns));
    check('NetSuite', `Invoice ${rec.invoiceNumber}`, 'Created from', soRef, field(t, 'CREATED FROM'));
    check('NetSuite', `Invoice ${rec.invoiceNumber}`, 'Total', TOTAL, invTotal);
    check('NetSuite', `Invoice ${rec.invoiceNumber}`, 'Amount due', '0.00', money(field(t, 'AMOUNT DUE')));

    t = await open(rec.pymtUrl);
    const applied = ((t.match(new RegExp(`\\n[^\\n]*${esc(rec.invoiceNumber || '?')}[^\\n]*`)) || [])[0] || '').trim();
    check('NetSuite', `Payment ${rec.paymentNumber}`, 'Customer', DATA.account, field(t, 'CUSTOMER'), field(t, 'CUSTOMER').includes(DATA.account));
    check('NetSuite', `Payment ${rec.paymentNumber}`, `Applied to ${rec.invoiceNumber}`, TOTAL, applied, applied.includes(TOTAL));

    const amounts = { 'SF Order': money(o.TotalAmount), 'NS Sales Order': soTotal, 'NS Invoice': invTotal, 'NS Payment applied': applied.includes(TOTAL) ? TOTAL : '?' };
    check('Reconcile', 'Amounts', 'SF Order = NS SO = Invoice = Payment', TOTAL,
      Object.entries(amounts).map(([k, v]) => `${k} ${v}`).join(', '), Object.values(amounts).every((v) => v === TOTAL));

    // ---- The verification table, in the log and as a report attachment.
    const failed = rows.filter((r) => !r.pass).length;
    const table = [
      `Verification: ${rows.length - failed}/${rows.length} checks passed`,
      '| | System | Record | Field | Expected | Actual |',
      '|---|---|---|---|---|---|',
      ...rows.map((r) => `| ${r.pass ? 'PASS' : 'FAIL'} | ${r.system} | ${r.record} | ${r.field} | ${r.expected} | ${r.actual} |`),
    ].join('\n');
    console.log(table);
    await test.info().attach('13-verification.md', { body: table, contentType: 'text/markdown' });
    console.log(`Summary: SF Account ${DATA.account}, Opportunity ${DATA.opportunity}, Quote ${DATA.quote} (#${rec.quoteNumber}), Order ${rec.orderNumber} | NS customer ${rec.custId}, synced ${rec.soNumber} (${rec.syncSeconds}s after Closed Won), ${rec.ifNumber}, Invoice ${rec.invoiceNumber} PAID IN FULL, ${rec.paymentNumber}`);
  });

  await test.step('14. Log out of NetSuite and Salesforce', async () => {
    await ns.goto(`${CFG.ns.base}/pages/nllogoutnoback.jsp`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await sf.goto(`${CFG.sf.base}/secur/logout.jsp`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    // Salesforce lands on either the org's login page or the generic one.
    await expect(sf.getByText(/Salesforce login|Log in to Salesforce|Log In with Username/i).first()).toBeVisible({ timeout: 30000 });
    expect(sf.url(), 'Salesforce should be logged out').not.toMatch(/lightning\.force\.com\/lightning/);
  });
});
