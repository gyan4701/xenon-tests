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
// Report. Each step is named in business terms ("System > Record | Action") and split into
// named sub-steps, and every check says in plain words what it expected, so the HTML report
// reads as the test case does rather than as a list of clicks.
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
  // Execute allows a run 20 minutes (EXECUTION_RUN_TIMEOUT_S=1200); the test gets 14.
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
// A named sub-step inside a numbered business step.
const step = (title, body) => test.step(title, body);
const usd = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2 });

// Salesforce ---------------------------------------------------------------
// Salesforce's confirmation toast; `what` says in plain words what it confirms.
async function sfToast(page, re, what) {
  const toast = page.locator('.forceToastMessage').filter({ hasText: re }).first();
  await expect(toast, `Salesforce should confirm: ${what}`).toBeVisible({ timeout: 30000 });
  return (await toast.innerText()).replace(/\s+/g, ' ');
}

// Lightning picklist inside a dialog/form. Tries each wanted value in turn; when none is
// offered, closes the list and returns null (the caller records the deviation).
async function sfPick(page, scope, label, ...values) {
  const box = scope.getByRole('combobox', { name: label, exact: true });
  const option = (v) => page.locator(`lightning-base-combobox-item[data-value="${v}"]`).filter({ visible: true });
  // The sub-step is named after what really happens: the value used, or that none was offered.
  const chosen = await step(`Open the ${label} list`, async () => {
    await box.click();
    for (const v of values) {
      if (await option(v).count()) return v;
    }
    return null;
  });
  if (!chosen) {
    await step(`${label} "${values[0]}" is not offered: leave it blank`, async () => {
      await box.click(); // close the list without leaving the modal
    });
    return null;
  }
  const asked = chosen === values[0] ? '' : ` (the test case asks for "${values[0]}")`;
  await step(`Select ${label} = "${chosen}"${asked}`, async () => {
    await option(chosen).first().click();
  });
  return chosen;
}

// Click a button that should open a form; Lightning sometimes swallows a click that lands
// while the page is still hydrating, so click again until the form is really there.
async function sfOpen(title, button, dialog) {
  await step(title, async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      await button.click({ timeout: 30000 });
      if (await appears(dialog, 12000)) return;
    }
    await expect(dialog.first(), `${title}: the form did not open`).toBeVisible();
  });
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
  const picker = page.getByRole('dialog', { name: 'Add Products' });
  await step('Choose the price book', async () => {
    const pb = page.getByRole('dialog', { name: 'Choose Price Book' });
    if (await appears(pb, 10000)) {
      await pb.getByRole('button', { name: 'Save' }).click();
    }
  });
  await step(`Find and select product ${CFG.sf.productCode} (${CFG.sf.productName})`, async () => {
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
    await expect(selected, `Product ${CFG.sf.productCode} should be selected in the product picker`).toBeVisible();
    await picker.getByRole('button', { name: 'Next' }).click();
  });
  await step(`Set Quantity = ${CFG.quantity} and save the line`, async () => {
    const grid = page.getByRole('dialog', { name: /^Edit Selected/ });
    await grid.getByRole('button', { name: /^Edit Quantity/ }).click();
    const qty = grid.locator('input').filter({ visible: true }).last();
    await qty.fill(String(CFG.quantity));
    await page.keyboard.press('Tab');
    await grid.getByRole('button', { name: 'Save', exact: true }).click();
  });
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
  await expect(page.getByText('Transaction successfully Saved'), 'NetSuite should confirm "Transaction successfully Saved"').toBeVisible({ timeout: 30000 });
}

// Give a Sales Order a warehouse: save the header location, then edit again and re-enter
// the first line's quantity so that line is committed against the location too.
async function nsAssignLocation(page, soUrl, location, quantity) {
  await step(`Set the order's Location = ${location} and save`, async () => {
    await nsEdit(page, soUrl);
    // The edit page has more than one location input; the header's is the visible one.
    await nsPickDropdown(page, page.locator('input[name="inpt_location"]').filter({ visible: true }).first(), location);
    await page.waitForTimeout(3000);
    await nsSave(page);
  });
  await step(`Re-enter the line quantity (${quantity}) so the line ships from ${location}`, async () => {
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
  });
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
  const signedIn = await step('Check for an existing NetSuite session', async () => {
    await page.goto(`${CFG.ns.base}/app/center/card.nl`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    return /\.app\.netsuite\.com\/app\//.test(page.url()) && !/\/app\/login\//.test(page.url());
  });
  if (signedIn) {
    console.log('NetSuite: using the session Execute signed in with from the project configuration.');
    return;
  }
  console.log('NetSuite: no project session; signing in with the executor credentials.');
  // Login hops through system.netsuite.com redirect pages (transport.nl, authenticaterole.nl)
  // before it lands on either the security question or the account's dashboard.
  const inApp = (u) => /\.app\.netsuite\.com\/app\//.test(u) && !/\/app\/login\//.test(u);
  const challenged = (u) => /securityquestions/i.test(u);
  await step('Enter the NetSuite email and password', async () => {
    requireEnv('O2C_NS_EMAIL', 'O2C_NS_PASSWORD', 'O2C_NS_SECURITY_ANSWER');
    await page.goto(CFG.ns.loginUrl, { waitUntil: 'domcontentloaded' });
    await page.locator('#email, input[name="email"]').first().fill(CFG.ns.email);
    await page.locator('#password, input[name="password"]').first().fill(CFG.ns.password);
    await page.locator('#login-submit, button[type="submit"], input[type="submit"]').first().click({ noWaitAfter: true });
    await page.waitForURL((u) => inApp(u.href) || challenged(u.href), { timeout: 90000 });
  });
  if (challenged(page.url())) {
    await step('Answer the NetSuite security question', async () => {
      const answer = page.locator('input[name="answer"]');
      await answer.waitFor({ timeout: 30000 });
      const q = ((await bodyText(page)).match(/Question:\s*([^\n]+)/) || [])[1] || '';
      console.log(`NetSuite security question: ${q.trim()}`);
      await answer.fill(CFG.ns.securityAnswer);
      await page.locator('input[name="submitter"], input[type="submit"], button[type="submit"]').first().click({ noWaitAfter: true });
      await page.waitForURL((u) => inApp(u.href), { timeout: 90000 });
    });
  }
  await step('Wait for the NetSuite home page', async () => {
    await page.waitForLoadState('domcontentloaded');
    expect(page.url(), 'NetSuite did not reach an app page after login').toMatch(/\.app\.netsuite\.com\/app\//);
  });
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

  await test.step('1. Salesforce | Log in', async () => {
    // Session Execute opened from the project's Salesforce environment, if it could.
    const signedIn = await step('Check for an existing Salesforce session', async () => {
      await sf.goto(`${CFG.sf.base}/lightning/page/home`, { waitUntil: 'domcontentloaded' }).catch(() => {});
      return appears(sf.getByRole('button', { name: 'App Launcher' }), 20000);
    });
    if (signedIn) {
      console.log('Salesforce: using the session Execute signed in with from the project configuration.');
      await snap(sf, '01-salesforce-home');
      return;
    }
    console.log('Salesforce: no project session; signing in with the executor credentials.');
    await step('Enter the Salesforce username and password', async () => {
      requireEnv('O2C_SF_USERNAME', 'O2C_SF_PASSWORD');
      await sf.goto(CFG.sf.loginUrl, { waitUntil: 'domcontentloaded' });
      await sf.getByRole('textbox', { name: 'Username' }).fill(CFG.sf.username);
      const pass = sf.locator('input[type="password"]');
      if (!(await pass.isVisible().catch(() => false))) {
        await sf.getByRole('button', { name: 'Log In', exact: true }).click(); // identifier-first page
      }
      await pass.fill(CFG.sf.password);
      await sf.getByRole('button', { name: /^Log In/ }).first().click();
    });
    await step('Wait for the Salesforce home page', async () => {
      await sf.waitForURL(/lightning\.force\.com\/lightning\//, { timeout: 60000, waitUntil: 'commit' });
      await expect(sf.getByRole('button', { name: 'App Launcher' }), 'Salesforce home page did not open after login').toBeVisible({ timeout: 60000 });
      await snap(sf, '01-salesforce-home');
    });
  });

  await test.step('2. Salesforce | Open the Sales app', async () => {
    await step('Open the Sales app from the App Launcher', async () => {
      await sf.getByRole('button', { name: 'App Launcher' }).click();
      await sf.getByPlaceholder(/search apps and items/i).fill('Sales');
      await sf.getByRole('listbox', { name: 'Apps' }).getByRole('option', { name: 'Sales', exact: true }).first().click();
    });
    await step('Check the Accounts, Opportunities and Quotes tabs are on the bar', async () => {
      const nav = sf.getByRole('navigation', { name: 'Global' });
      for (const tab of ['Accounts', 'Opportunities', 'Quotes']) {
        await expect(nav.getByRole('link', { name: tab, exact: true }), `The Sales app should show the ${tab} tab`).toBeVisible({ timeout: 30000 });
      }
    });
    note('Sales app tabs: Accounts, Opportunities and Quotes are on the bar; Orders sits under "More". Salesforce CPQ is not installed in this org.');
  });

  await test.step(`3. Salesforce > Account | Create Account ${DATA.account}`, async () => {
    await step('Open the Accounts tab', async () => {
      await sf.getByRole('navigation', { name: 'Global' }).getByRole('link', { name: 'Accounts', exact: true }).click();
    });
    await sfOpen('Click "New"', sf.getByRole('button', { name: 'New', exact: true }), sf.getByRole('dialog', { name: /^New Account/ }));
    const rt = sf.getByRole('dialog', { name: 'New Account' });
    if (await appears(rt.getByRole('button', { name: 'Next' }), 15000)) {
      await step('Keep the default record type "Account"', async () => {
        await rt.getByRole('button', { name: 'Next' }).click();
      });
    }
    const form = sf.getByRole('dialog', { name: /^New Account/ }).last();
    await step(`Enter Account Name "${DATA.account}"`, async () => {
      await form.getByRole('textbox', { name: 'Account Name' }).fill(DATA.account);
    });
    const type = await sfPick(sf, form, 'Type', 'Customer - Direct');
    if (!type) note('Account Type "Customer - Direct" is not offered for this record type (only "Partner"); left blank.');
    for (const kind of ['Billing', 'Shipping']) {
      await step(`Enter the ${kind} address`, async () => {
        for (const [k, v] of Object.entries(DATA.address)) {
          await form.getByRole('textbox', { name: `${kind} ${k}` }).fill(v);
        }
      });
    }
    note('Account has no Payment Terms or Currency field on its layout (records default to USD).');
    await step('Save the Account', async () => {
      await form.getByRole('button', { name: 'Save', exact: true }).click();
      console.log(await sfToast(sf, new RegExp(`Account "${DATA.account}" was created`), `Account "${DATA.account}" was created`));
      await sf.waitForURL(/\/Account\/001\w+\/view/, { timeout: 30000, waitUntil: 'commit' });
      rec.accountUrl = sf.url();
      rec.accountId = rec.accountUrl.match(/001\w{15}/)[0];
      await snap(sf, '03-account-created');
    });
  });

  await test.step(`4. Salesforce > Opportunity | Create Opportunity ${DATA.opportunity} from the Account`, async () => {
    await sfOpen('Click "New" on the Account\'s Opportunities list', (await sfRelatedCard(sf, 'Opportunities')).getByRole('button', { name: 'New' }), sf.getByRole('dialog', { name: /^New Opportunity/ }));
    await step('Choose the "Simple Opportunity" record type', async () => {
      const rt = sf.getByRole('dialog', { name: 'New Opportunity' });
      await rt.getByRole('radio', { name: /^Simple Opportunity/ }).check({ force: true });
      await rt.getByRole('button', { name: 'Next' }).click();
    });
    const form = sf.getByRole('dialog', { name: /^New Opportunity:/ });
    await step(`Enter Opportunity Name "${DATA.opportunity}" and Close Date = today`, async () => {
      await form.getByRole('textbox', { name: 'Opportunity Name' }).fill(DATA.opportunity);
      await form.getByRole('textbox', { name: 'Close Date' }).fill(usDate(new Date()));
    });
    const type = await sfPick(sf, form, 'Type', 'New Customer', 'New Business');
    const src = await sfPick(sf, form, 'Lead Source', 'Web', 'Website');
    const stage = await sfPick(sf, form, 'Stage', 'Prospecting', 'Qualification');
    note(`Opportunity picklists used: Type "${type}" (asked: New Customer), Lead Source "${src}" (asked: Web), Stage "${stage}" (asked: Prospecting).`);
    Object.assign(rec, { oppType: type, leadSource: src, closeDate: isoDate(new Date()) });
    await step('Check the Opportunity is linked to the Account', async () => {
      await expect(form.getByRole('combobox', { name: 'Account Name' }), `The Opportunity should belong to Account ${DATA.account}`).toHaveValue(DATA.account);
    });
    await step('Save the Opportunity and open it', async () => {
      await form.getByRole('button', { name: 'Save', exact: true }).click();
      console.log(await sfToast(sf, new RegExp(`Opportunity "${DATA.opportunity}" was created`), `Opportunity "${DATA.opportunity}" was created`));
      const link = (await sfRelatedCard(sf, 'Opportunities')).getByRole('link', { name: DATA.opportunity });
      await link.click({ timeout: 30000 });
      await sf.waitForURL(/\/Opportunity\/006\w+\/view/, { timeout: 30000, waitUntil: 'commit' });
      rec.oppUrl = sf.url();
    });
    await step(`Check the Opportunity stage is "${stage}"`, async () => {
      await expect(sf.getByRole('listbox', { name: 'Path Options' }).getByRole('option', { name: stage }), `The new Opportunity should be at stage "${stage}"`).toHaveAttribute('aria-selected', 'true', { timeout: 30000 });
      await snap(sf, '04-opportunity-created');
    });
  });

  await test.step(`5. Salesforce > Quote | Create the Quote, add the product (Qty ${CFG.quantity}) and approve it`, async () => {
    note('No Salesforce CPQ: a standard Quote is used ("Add Products" instead of Edit Lines, "Start Sync" instead of Primary = True; Salesforce prices the lines on save).');
    await step('Open the Quotes tab', async () => {
      await sf.getByRole('navigation', { name: 'Global' }).getByRole('link', { name: 'Quotes', exact: true }).click();
    });
    await sfOpen('Click "New Quote"', sf.getByRole('button', { name: 'New Quote', exact: true }), sf.getByRole('dialog', { name: 'New Quote' }));
    const form = sf.getByRole('dialog', { name: 'New Quote' });
    await step(`Enter Quote Name "${DATA.quote}" and Expiration Date (today + 30 days)`, async () => {
      await form.getByRole('textbox', { name: 'Quote Name' }).fill(DATA.quote);
      await form.getByRole('textbox', { name: 'Expiration Date' }).fill(usDate(new Date(Date.now() + 30 * 864e5)));
    });
    await step(`Link the Quote to Opportunity ${DATA.opportunity}`, async () => {
      const opp = form.getByRole('combobox', { name: 'Opportunity Name' });
      await opp.pressSequentially(DATA.opportunity, { delay: 30 });
      await sf.getByRole('option', { name: new RegExp(`^${DATA.opportunity} `) }).first().click({ timeout: 20000 });
    });
    await step('Save the Quote', async () => {
      await form.getByRole('button', { name: 'Save', exact: true }).click();
      console.log(await sfToast(sf, new RegExp(`Quote "${DATA.quote}" was created`), `Quote "${DATA.quote}" was created`));
      await sf.waitForURL(/\/Quote\/0Q0\w+\/view/, { timeout: 30000, waitUntil: 'commit' });
      rec.quoteUrl = sf.url();
    });

    await step(`Add the product ${CFG.sf.productCode} to the Quote`, async () => {
      await sfOpen('Click "Add Products"', (await sfRelatedCard(sf, 'Quote Line Items')).getByRole('button', { name: 'Add Products' }), sf.getByRole('dialog', { name: /Choose Price Book|Add Products/ }));
      await sfAddProduct(sf);
      await sfToast(sf, /Quote Line Item/, 'the Quote Line Item was saved');
    });

    await step('Approve the Quote', async () => {
      await sf.getByRole('tab', { name: 'Details', exact: true }).click();
      await sf.getByRole('button', { name: 'Edit Status' }).click({ timeout: 30000 });
      expect(await sfPick(sf, sf, 'Status', 'Approved'), 'The Quote Status list should offer "Approved"').toBe('Approved');
      await sf.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(sf.getByRole('button', { name: 'Edit Status' }), 'The Quote should leave edit mode after Save').toBeVisible({ timeout: 30000 });
    });

    await step('Start Sync: make it the Opportunity\'s synced (primary) Quote', async () => {
      await sf.getByRole('button', { name: 'Show more actions' }).first().click();
      await sf.getByRole('menuitem', { name: 'Start Sync' }).click();
      await sf.getByRole('dialog', { name: 'Sync Quote' }).getByRole('button', { name: 'Continue' }).click();
      await expect(sf.getByRole('dialog', { name: 'Sync Quote' }), 'The Sync Quote dialog should close once the sync starts').toBeHidden({ timeout: 30000 });
    });
    await step('Check the Quote is Approved and read its Quote Number', async () => {
      const t = await bodyText(sf);
      expect(t, 'Quote status should be Approved').toMatch(/Status\s*\n\s*Approved/);
      // The sync puts the Quote Number on the NetSuite Sales Order as its PO #.
      rec.quoteNumber = (t.match(/Quote Number\s*\n\s*(\d+)/) || [])[1];
      expect(rec.quoteNumber, 'The Quote record should show a Quote Number').toBeTruthy();
      console.log(`Salesforce Quote Number: ${rec.quoteNumber}`);
      await snap(sf, '05-quote-approved');
    });
  });

  await test.step('6. Salesforce > Opportunity | Close as Won, then create and activate the Order', async () => {
    await step(`Check the Opportunity amount is USD ${usd(TOTAL)} (from the synced Quote)`, async () => {
      await sf.goto(rec.oppUrl, { waitUntil: 'domcontentloaded' });
      await expect(sf.getByText(`USD ${usd(TOTAL)}`).first(), `The Opportunity amount should be USD ${usd(TOTAL)}, the synced Quote's total`).toBeVisible({ timeout: 45000 });
      await expect(sf.getByRole('link', { name: DATA.account }).first(), `The Opportunity should show Account ${DATA.account}`).toBeVisible();
    });
    await step('Close the Opportunity as "Closed Won"', async () => {
      await sf.getByRole('listbox', { name: 'Path Options' }).getByRole('option', { name: 'Closed', exact: true }).click();
      await sfOpen('Click "Select Closed Stage"', sf.getByRole('button', { name: 'Select Closed Stage' }), sf.getByRole('dialog', { name: 'Close This Opportunity' }));
      const close = sf.getByRole('dialog', { name: 'Close This Opportunity' });
      await close.getByRole('combobox', { name: 'Stage' }).selectOption('Closed Won');
      await close.getByRole('button', { name: 'Save' }).click();
      console.log(await sfToast(sf, /Stage changed successfully/, 'the stage was changed'));
      rec.closedWonAt = Date.now();
    });
    await step('Check the stage is Closed Won with Probability 100%', async () => {
      await expect(sf.getByRole('listbox', { name: 'Path Options' }).getByRole('option', { name: 'Closed Won' }), 'The Opportunity path should show "Closed Won"').toBeVisible({ timeout: 30000 });
      expect(await bodyText(sf), 'A Closed Won Opportunity should have Probability 100%').toMatch(/Probability \(%\)\s*\n\s*100%/);
      await snap(sf, '06a-opportunity-closed-won');
    });

    // Order from the quote (Revenue Cloud's "Create Order" does not produce one in this org).
    await step('Create a Draft Order from the Quote', async () => {
      await sf.goto(rec.quoteUrl, { waitUntil: 'domcontentloaded' });
      await sfOpen('Click "New Order" on the Quote\'s Orders list', (await sfRelatedCard(sf, 'Orders')).getByRole('button', { name: 'New Order' }), sf.getByRole('dialog', { name: /^New Order/ }));
      const rt = sf.getByRole('dialog', { name: 'New Order' });
      if (await appears(rt.getByRole('button', { name: 'Next' }), 15000)) {
        await rt.getByRole('button', { name: 'Next' }).click(); // Order - Business
      }
      const form = sf.getByRole('dialog', { name: /^New Order:/ });
      await expect(form.getByRole('combobox', { name: 'Account Name' }), `The Order should belong to Account ${DATA.account}`).toHaveValue(DATA.account);
      await form.getByRole('textbox', { name: 'Order Start Date' }).fill(usDate(new Date()));
      expect(await sfPick(sf, form, 'Status', 'Draft'), 'The Order Status list should offer "Draft"').toBe('Draft');
      await form.getByRole('button', { name: 'Save', exact: true }).click();
      const toast = await sfToast(sf, /Order "\d+" was created/, 'the Order was created');
      rec.orderNumber = toast.match(/Order "(\d+)"/)[1];
      console.log(`Salesforce Order Number: ${rec.orderNumber}`);
    });

    await step(`Add the product ${CFG.sf.productCode} to the Order`, async () => {
      await (await sfRelatedCard(sf, 'Orders')).getByRole('link', { name: rec.orderNumber }).click({ timeout: 30000 });
      await sf.waitForURL(/\/Order\/801\w+\/view/, { timeout: 30000, waitUntil: 'commit' });
      rec.orderUrl = sf.url();
      await sfOpen('Click "Add Products"', (await sfRelatedCard(sf, 'Order Products')).getByRole('button', { name: 'Add Products' }), sf.getByRole('dialog', { name: /Choose Price Book|Add Products/ }));
      await sfAddProduct(sf);
      await sfToast(sf, /Order Product/, 'the Order Product was saved');
    });
    await step('Activate the Order', async () => {
      await sfOpen('Click "Activate"', sf.getByRole('button', { name: 'Activate', exact: true }).first(), sf.getByRole('dialog').filter({ hasText: 'Activate order?' }));
      await sf.getByRole('dialog').filter({ hasText: 'Activate order?' }).getByRole('button', { name: 'Activate' }).click();
      console.log(await sfToast(sf, new RegExp(`Order "${rec.orderNumber}" was activated`), `Order "${rec.orderNumber}" was activated`));
    });
    await step(`Check the Order is Activated with amount ${usd(TOTAL)}`, async () => {
      await sf.reload({ waitUntil: 'domcontentloaded' });
      await sf.getByRole('tab', { name: 'Details', exact: true }).click({ timeout: 30000 });
      const t = await bodyText(sf);
      expect(t, 'The Order status should be Activated').toMatch(/Status\s*\n\s*Activated/);
      expect(t, `The Order amount should be ${usd(TOTAL)}`).toContain(usd(TOTAL));
      await snap(sf, '06b-order-activated');
    });
  });

  // NetSuite runs in the same tab as Salesforce: Playwright records one video per tab and
  // Execute shows one video per test, so a single tab gives one continuous video of the
  // whole flow. (The test case opens NetSuite in a new tab; nothing else changes.)
  const ns = sf;

  await test.step('7. Integration | Wait for the Salesforce -> NetSuite sync (Customer + Sales Order)', async () => {
    await step('Log in to NetSuite', async () => {
      await nsLogin(ns);
    });
    // Closed Won makes the integration create the NetSuite Customer and, from the synced
    // Quote, a Sales Order with PO # = the Quote Number. The script never creates either:
    // it waits for both, and a sync that does not arrive in time fails the test.
    const since = () => `${Math.round((Date.now() - rec.closedWonAt) / 1000)}s since Closed Won`;
    const deadline = started + CFG.testTimeoutMs - CFG.afterSyncReserveMs;
    let custIds = [];
    let orders = [];
    await step(`Wait for NetSuite Customer ${DATA.account} and its Sales Order`, async () => {
      for (;;) {
        custIds = await nsCustomersFor(ns, DATA.account);
        orders = custIds.length ? await nsSalesOrdersFor(ns, DATA.account) : [];
        if (custIds.length && orders.length) break;
        if (Date.now() >= deadline) break;
        console.log(`Waiting for the sync: customer ${custIds.length ? 'arrived' : 'not yet'}, sales order ${orders.length ? 'arrived' : 'not yet'} (${since()})...`);
        await ns.waitForTimeout(CFG.syncPollMs);
      }
    });
    await step('Check the sync created exactly one Customer and one Sales Order', async () => {
      expect(custIds.length, `The Salesforce -> NetSuite sync did not create customer ${DATA.account} within ${since()}`).toBeGreaterThan(0);
      expect(custIds, `There should be exactly one NetSuite customer for ${DATA.account} (found ${custIds.join(', ')})`).toHaveLength(1);
      expect(orders.length, `The sync created customer ${DATA.account} but no Sales Order for Quote ${rec.quoteNumber} within ${since()}`).toBeGreaterThan(0);
      expect(orders.map((o) => o.text), `There should be exactly one Sales Order for ${DATA.account}: the synced one`).toHaveLength(1);
      rec.custId = custIds[0];
      rec.soId = orders[0].id;
      rec.syncSeconds = Math.round((Date.now() - rec.closedWonAt) / 1000);
      console.log(`Sync delivered customer ${rec.custId} and Sales Order ${rec.soId} (${since()}).`);
    });
  });

  await test.step('8. NetSuite > Sales Order | Check the synced Customer and Sales Order, assign the warehouse', async () => {
    await step('Check the Customer carries the Salesforce Account ID', async () => {
      await ns.goto(`${CFG.ns.base}/app/common/entity/custjob.nl?id=${rec.custId}`, { waitUntil: 'domcontentloaded' });
      expect(await bodyText(ns), `The NetSuite Customer should carry Salesforce Account ID ${rec.accountId}`).toMatch(new RegExp(`SALESFORCE ACCOUNT ID\\s*\\n\\s*${rec.accountId}`));
      await snap(ns, '08a-netsuite-customer');
    });

    rec.soUrl = `${CFG.ns.base}/app/accounting/transactions/salesord.nl?id=${rec.soId}`;
    let t = '';
    const fieldOf = (label) => ((t.match(new RegExp(`\\n\\s*${label}\\s*\\n\\s*([^\\n]*)`)) || [])[1] || '').trim();
    await step('Check the Sales Order matches the Salesforce Quote', async () => {
      await ns.goto(rec.soUrl, { waitUntil: 'domcontentloaded' });
      t = await bodyText(ns);
      rec.soNumber = (t.match(/\n\s*(SO\d+)\s+\d+\s/) || [])[1];
      expect(fieldOf('PO #'), `The Sales Order PO # should be the Salesforce Quote Number ${rec.quoteNumber}`).toBe(rec.quoteNumber);
      expect(fieldOf('MEMO'), `The Sales Order memo should be the Salesforce Quote name ${DATA.quote}`).toBe(DATA.quote);
      expect(t, `The Sales Order customer should be ${DATA.account}`).toContain(DATA.account);
      expect(t, `The Sales Order should have item ${CFG.ns.item}`).toContain(CFG.ns.item);
      expect(t, `The Sales Order total should be ${TOTAL}`).toMatch(new RegExp(`TOTAL\\s*\\n\\s*${TOTAL.replace('.', '\\.')}`));
    });
    if ((await nsStatus(ns)) === 'PENDING APPROVAL') {
      await step('Approve the Sales Order', async () => {
        await nsButton(ns, 'input[value="Approve"]');
      });
    }

    // The sync leaves the order without a location, so nothing is committed to ship.
    // Assign the warehouse on THIS order in two saves: first the header location, then
    // re-enter the line's quantity so the existing line takes that location too.
    // (Doing both in one edit leaves NetSuite busy sourcing the location, and it then
    // ignores the line commit and the Save without any message.)
    if (!fieldOf('LOCATION') || /^DATE$/.test(fieldOf('LOCATION'))) {
      await step(`Assign the warehouse ${CFG.ns.location}`, async () => {
        await nsAssignLocation(ns, rec.soUrl, CFG.ns.location, CFG.quantity);
        note(`The synced Sales Order had no location; assigned ${CFG.ns.location} on the same order.`);
      });
    }
    await step(`Check the Sales Order is Pending Fulfillment from ${CFG.ns.location}`, async () => {
      t = await bodyText(ns);
      expect(await nsStatus(ns), 'The Sales Order should be Pending Fulfillment').toBe('PENDING FULFILLMENT');
      expect(fieldOf('LOCATION'), `The Sales Order warehouse should be ${CFG.ns.location}`).toBe(CFG.ns.location);
      console.log(`NetSuite Sales Order ${rec.soNumber} (synced from Quote ${rec.quoteNumber}): PENDING FULFILLMENT, total ${TOTAL}, location ${CFG.ns.location}`);
      await snap(ns, '08b-sales-order');
    });
  });

  await test.step('9. NetSuite > Fulfillment | Pick, pack and ship', async () => {
    await step('Open the Item Fulfillment from the Sales Order', async () => {
      await nsButton(ns, '#process'); // Fulfill
      await expect(ns, 'The Fulfill button should open an Item Fulfillment').toHaveURL(/itemship\.nl/);
    });
    // The item tracks inventory status: confirm "Good" in the line's Inventory Detail.
    await step('Confirm the inventory status "Good" in the line\'s Inventory Detail', async () => {
      await ns.locator('#item_splits tr').nth(1).click({ position: { x: 200, y: 10 } }).catch(() => {});
      await ns.locator('#inventorydetail_helper_popup_1').click();
      await expect.poll(() => ns.frames().some((f) => /inventorydetail\.nl/.test(f.url())), { message: 'The Inventory Detail window should open', timeout: 20000 }).toBe(true);
      const inv = ns.frames().find((f) => /inventorydetail\.nl/.test(f.url()));
      await inv.locator('#inpt_inventorystatus_1, input[name="inpt_inventorystatus"]').first().waitFor({ timeout: 20000 });
      await inv.locator('#ok').click();
      await expect.poll(() => ns.frames().some((f) => /inventorydetail\.nl/.test(f.url())), { message: 'The Inventory Detail window should close after OK', timeout: 20000 }).toBe(false);
    });
    await step('Save the fulfillment as Picked', async () => {
      await nsButton(ns, '#btn_multibutton_submitter'); // saved as Picked
      expect(await nsStatus(ns), 'The Item Fulfillment should be saved as Picked').toBe('PICKED');
      rec.ifUrl = ns.url().replace(/&cmid=.*/, '');
      rec.ifNumber = ((await bodyText(ns)).match(/\n\s*(IF\d+)\s/) || [])[1];
    });
    await step('Mark Packed', async () => {
      await nsButton(ns, 'input[value="Mark Packed"]');
      expect(await nsStatus(ns), 'The Item Fulfillment should be Packed').toBe('PACKED');
    });
    await step('Mark Shipped', async () => {
      await nsButton(ns, 'input[value="Mark Shipped"]');
      expect(await nsStatus(ns), 'The Item Fulfillment should be Shipped').toBe('SHIPPED');
      note('Tracking number not entered: the fulfillment shipped without one ("if needed").');
      await snap(ns, '09-fulfillment-shipped');
    });
  });

  await test.step('10. NetSuite > Invoice | Bill the Sales Order and check GL Impact', async () => {
    await step('Open the Sales Order and check it is Pending Billing', async () => {
      await ns.getByRole('link', { name: new RegExp(`Sales Order #${rec.soNumber}`) }).first().click(); // Created From
      await ns.waitForLoadState('domcontentloaded');
      await expect.poll(() => nsStatus(ns), { message: 'After shipping, the Sales Order should be Pending Billing', timeout: 30000 }).toBe('PENDING BILLING');
    });
    await step(`Bill the Sales Order (invoice total ${TOTAL})`, async () => {
      const billBtn = (await ns.locator('#bill').count()) ? '#bill' : '#billremaining';
      await nsButton(ns, billBtn);
      await expect(ns, 'The Bill button should open an Invoice').toHaveURL(/custinvc\.nl/);
      // The invoice form fills its lines and totals a moment after it loads.
      await expect
        .poll(async () => ((await bodyText(ns)).match(/\nTOTAL\s*\n\s*([\d,.]+)/) || [])[1], { message: `The Invoice total should be ${TOTAL}`, timeout: 30000 })
        .toBe(TOTAL);
      // On an edit form the customer sits in an input, not in the page text.
      const values = await ns.evaluate(() => [...document.querySelectorAll('input')].map((e) => e.value).join('\n'));
      expect(values, `The Invoice customer should be ${DATA.account}`).toContain(DATA.account);
    });
    await step('Save the Invoice and check it is Open', async () => {
      await nsButton(ns, '#btn_multibutton_submitter');
      await expect(ns.getByText('Transaction successfully Saved'), 'NetSuite should confirm the Invoice was saved').toBeVisible({ timeout: 30000 });
      rec.invUrl = ns.url().replace(/&cmid=.*/, '');
      expect(await nsStatus(ns), 'The new Invoice should be Open').toBe('OPEN');
      const t = await bodyText(ns);
      rec.invoiceNumber = (t.match(/INVOICE #\s*\n\s*(\S+)/) || [])[1];
      const terms = ((t.match(/\nTERMS[^\S\n]*\n[^\S\n]*([^\n]*)/) || [])[1] || '').trim();
      console.log(`NetSuite Invoice ${rec.invoiceNumber}: OPEN; terms: ${terms && !/^DUE DATE/.test(terms) ? terms : '(none set on the customer)'}`);
      await snap(ns, '10a-invoice-open');
    });

    await step('Check the GL Impact: Accounts Receivable debit, Sales credit', async () => {
      // Actions -> GL Impact
      const href = await ns.locator('#menu_glimpact').first().getAttribute('href');
      await ns.getByText('Actions', { exact: true }).first().hover();
      const menu = ns.locator('#menu_glimpact:visible');
      if (await menu.count()) await menu.first().click();
      else await ns.goto(CFG.ns.base + href, { waitUntil: 'domcontentloaded' });
      await expect(ns.getByText('GL Impact').first(), 'The GL Impact page should open').toBeVisible({ timeout: 30000 });
      const gl = await bodyText(ns);
      expect(gl, `GL Impact should debit Accounts Receivable $${usd(TOTAL)}`).toMatch(new RegExp(`Accounts Receivable[^\\n]*?\\$${usd(TOTAL)}`));
      // The income account depends on the item: SP-000370 posts to "4000 Sales".
      expect(gl, `GL Impact should credit income (Sales/Revenue) $${usd(TOTAL)}`).toMatch(new RegExp(`\\b(?:Sales|Revenue)\\s+\\$${usd(TOTAL)}`));
      console.log('GL Impact: AR debit and income (Sales) credit balance.');
      await snap(ns, '10b-gl-impact');
    });
    await step('Check the Sales Order is now Billed', async () => {
      await ns.goto(rec.soUrl, { waitUntil: 'domcontentloaded' });
      expect(await nsStatus(ns), 'After invoicing, the Sales Order should be Billed').toBe('BILLED');
      await ns.goto(rec.invUrl, { waitUntil: 'domcontentloaded' });
    });
  });

  await test.step('11. NetSuite > Payment | Accept the payment', async () => {
    await step(`Open Accept Payment: ${usd(TOTAL)} applied to the Invoice`, async () => {
      await nsButton(ns, '#acceptpayment');
      await expect(ns, 'Accept Payment should open a Customer Payment').toHaveURL(/custpymt\.nl/);
      await expect(ns.locator('#payment_formattedValue'), `The payment amount should default to ${usd(TOTAL)}`).toHaveValue(usd(TOTAL));
      await expect(ns.locator('#apply1'), 'The payment should be applied to the Invoice').toBeChecked();
    });
    await step(`Pay by Check, reference ${DATA.checkRef}`, async () => {
      // "Payment Method" subtab: a click before the form's scripts are ready is ignored.
      const method = ns.locator('input[name="inpt_paymentmethod"]').first();
      for (let attempt = 0; attempt < 6 && !(await method.isVisible()); attempt++) {
        await ns.locator('#paymenttxt').click();
        await appears(method, 3000);
      }
      await expect(method, 'The Payment Method field should be shown').toBeVisible();
      await nsPickDropdown(ns, 'input[name="inpt_paymentmethod"]', 'Check');
      await ns.locator('#checknum').fill(DATA.checkRef);
      await ns.keyboard.press('Tab');
    });
    await step('Save the payment', async () => {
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
      await expect(ns.getByText('Transaction successfully Saved'), 'NetSuite should confirm the payment was saved').toBeVisible({ timeout: 30000 });
      rec.pymtUrl = ns.url().replace(/&cmid=.*/, '');
      rec.paymentNumber = ((await bodyText(ns)).match(/\n\s*(PYMT\d+)\s/) || [])[1];
      console.log(`Payment ${rec.paymentNumber} saved (Check ${DATA.checkRef}).`);
    });
    await step('Check the Invoice is Paid In Full', async () => {
      await ns.goto(rec.invUrl, { waitUntil: 'domcontentloaded' });
      expect(await nsStatus(ns), 'After the payment, the Invoice should be Paid In Full').toBe('PAID IN FULL');
      expect(await bodyText(ns), 'After the payment, the Invoice amount due should be 0.00').toMatch(/AMOUNT DUE\s*\n\s*0\.00/);
      await snap(ns, '11-invoice-paid-in-full');
    });
  });

  await test.step('12. Integration | Sync back: the Salesforce Account carries the NetSuite customer id', async () => {
    await step(`Open Account ${DATA.account} in Salesforce`, async () => {
      await sf.goto(rec.accountUrl, { waitUntil: 'domcontentloaded' });
      await expect(sf.getByText(DATA.account).first(), `The Salesforce Account ${DATA.account} should open`).toBeVisible({ timeout: 45000 });
    });
    await step(`Check NetSuite Internal ID = ${rec.custId}`, async () => {
      // The sync writes the NetSuite customer's internal id to Account.NetSuite_Internal_ID__c
      // (read through the REST API with the browser's own session: the field need not be on
      // the page layout).
      const sid = (await context.cookies(CFG.sf.loginUrl)).find((c) => c.name === 'sid');
      expect(sid, 'The Salesforce session should allow reading the Account through the API').toBeTruthy();
      const url = `${new URL(CFG.sf.loginUrl).origin}/services/data/v62.0/sobjects/Account/${rec.accountId}?fields=NetSuite_Internal_ID__c`;
      await expect
        .poll(async () => {
          const r = await context.request.get(url, { headers: { Authorization: `Bearer ${sid.value}` } });
          return r.ok() ? String((await r.json()).NetSuite_Internal_ID__c || '') : `HTTP ${r.status()}`;
        }, { message: `The Salesforce Account's NetSuite Internal ID should be the synced NetSuite customer ${rec.custId}`, timeout: 90000, intervals: [5000] })
        .toBe(String(rec.custId));
      console.log(`Salesforce Account ${DATA.account}: NetSuite_Internal_ID__c = ${rec.custId}`);
      note('Sync back covers the NetSuite customer id only: payment status and open balance are not synced to the Salesforce Account.');
      await snap(sf, '12-salesforce-account');
    });
  });

  await test.step('13. Verification | Check every record (Salesforce <-> NetSuite)', async () => {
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
    expect(sid, 'The Salesforce session should allow reading the records through the API').toBeTruthy();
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

    let acc = {};
    let o = {};
    await step('Salesforce: check the Account, Opportunity, Quote and Order', async () => {
      [acc = {}] = await soql(`SELECT Name, BillingStreet, BillingCity, BillingState, BillingPostalCode, BillingCountry, ShippingStreet, ShippingCity, NetSuite_Internal_ID__c FROM Account WHERE Id = '${rec.accountId}'`);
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

      [o = {}] = await soql(`SELECT OrderNumber, Status, AccountId, QuoteId, TotalAmount FROM Order WHERE Id = '${orderId}'`);
      check('Salesforce', 'Order', 'Order Number', rec.orderNumber, o.OrderNumber);
      check('Salesforce', 'Order', 'Status', 'Activated', o.Status);
      check('Salesforce', 'Order', 'Account', rec.accountId, o.AccountId);
      check('Salesforce', 'Order', 'Quote', quoteId, o.QuoteId);
      check('Salesforce', 'Order', 'Total', TOTAL, money(o.TotalAmount));
      check('Salesforce', 'Order', 'Order products', wantLine,
        lines(await soql(`SELECT Product2.ProductCode, Quantity, UnitPrice FROM OrderItem WHERE OrderId = '${orderId}'`)));
    });

    // ---- NetSuite: open each record and read it off the page.
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\#]/g, '\\$&');
    const open = async (url) => { await ns.goto(url, { waitUntil: 'domcontentloaded' }); return bodyText(ns); };
    const field = (t, label) => ((t.match(new RegExp(`\\n\\s*${esc(label)}\\s*\\n\\s*([^\\n]*)`)) || [])[1] || '').trim();
    const itemLine = (t) => ((t.match(new RegExp(`\\n[^\\n]*\\b${esc(CFG.ns.item)}\\b[^\\n]*`)) || [])[0] || '').trim();
    const tokens = (line) => line.split(/\s+/);
    const soRef = `Sales Order #${rec.soNumber}`;

    await step('NetSuite: check the Customer, with no duplicate Customer or Sales Order', async () => {
      const t = await open(`${CFG.ns.base}/app/common/entity/custjob.nl?id=${rec.custId}`);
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
      const soIds = (await nsSalesOrdersFor(ns, DATA.account)).map((x) => x.id);
      check('Reconcile', 'SF Quote = NS Sales Order', 'NetSuite Sales Orders for this customer', `1 (internal id ${rec.soId})`,
        `${soIds.length}${soIds.length ? ` (internal id ${soIds.join(', ')})` : ''}`,
        soIds.length === 1 && soIds[0] === rec.soId);
    });

    let soTotal = '';
    await step(`NetSuite: check Sales Order ${rec.soNumber} against the Salesforce Quote`, async () => {
      const t = await open(rec.soUrl);
      soTotal = money(field(t, 'TOTAL'));
      check('NetSuite', `Sales Order ${rec.soNumber}`, 'Status', 'BILLED', await nsStatus(ns));
      check('NetSuite', `Sales Order ${rec.soNumber}`, 'Customer', DATA.account, field(t, 'CUSTOMER'), field(t, 'CUSTOMER').includes(DATA.account));
      check('NetSuite', `Sales Order ${rec.soNumber}`, 'Location', CFG.ns.location, field(t, 'LOCATION'));
      check('NetSuite', `Sales Order ${rec.soNumber}`, 'Total', TOTAL, soTotal);
      const soLine = itemLine(t);
      check('NetSuite', `Sales Order ${rec.soNumber}`, 'Item line', `${CFG.ns.item} qty ${CFG.quantity}, amount ${TOTAL}`, soLine,
        tokens(soLine).includes(String(CFG.quantity)) && soLine.includes(TOTAL));
      check('Reconcile', 'SF Quote = NS Sales Order', 'PO # = Salesforce Quote Number', rec.quoteNumber, field(t, 'PO #'));
      check('Reconcile', 'SF Quote = NS Sales Order', 'Memo = Salesforce Quote name', DATA.quote, field(t, 'MEMO'));
    });

    await step(`NetSuite: check Fulfillment ${rec.ifNumber}`, async () => {
      const t = await open(rec.ifUrl);
      check('NetSuite', `Fulfillment ${rec.ifNumber}`, 'Status', 'SHIPPED', await nsStatus(ns));
      check('NetSuite', `Fulfillment ${rec.ifNumber}`, 'Created from', soRef, field(t, 'CREATED FROM'));
      const ifLine = itemLine(t);
      check('NetSuite', `Fulfillment ${rec.ifNumber}`, 'Item line', `${CFG.ns.item}, ${CFG.ns.location}, qty ${CFG.quantity}`, ifLine,
        ifLine.includes(CFG.ns.location) && new RegExp(`\\b${CFG.quantity}\\b`).test(ifLine.split(CFG.ns.location).pop()));
    });

    let invTotal = '';
    await step(`NetSuite: check Invoice ${rec.invoiceNumber}`, async () => {
      const t = await open(rec.invUrl);
      invTotal = money(field(t, 'TOTAL'));
      check('NetSuite', `Invoice ${rec.invoiceNumber}`, 'Status', 'PAID IN FULL', await nsStatus(ns));
      check('NetSuite', `Invoice ${rec.invoiceNumber}`, 'Created from', soRef, field(t, 'CREATED FROM'));
      check('NetSuite', `Invoice ${rec.invoiceNumber}`, 'Total', TOTAL, invTotal);
      check('NetSuite', `Invoice ${rec.invoiceNumber}`, 'Amount due', '0.00', money(field(t, 'AMOUNT DUE')));
    });

    let applied = '';
    await step(`NetSuite: check Payment ${rec.paymentNumber}`, async () => {
      const t = await open(rec.pymtUrl);
      applied = ((t.match(new RegExp(`\\n[^\\n]*${esc(rec.invoiceNumber || '?')}[^\\n]*`)) || [])[0] || '').trim();
      check('NetSuite', `Payment ${rec.paymentNumber}`, 'Customer', DATA.account, field(t, 'CUSTOMER'), field(t, 'CUSTOMER').includes(DATA.account));
      check('NetSuite', `Payment ${rec.paymentNumber}`, `Applied to ${rec.invoiceNumber}`, TOTAL, applied, applied.includes(TOTAL));
    });

    await step(`Reconcile the amounts: Salesforce Order = Sales Order = Invoice = Payment = ${TOTAL}`, async () => {
      const amounts = { 'SF Order': money(o.TotalAmount), 'NS Sales Order': soTotal, 'NS Invoice': invTotal, 'NS Payment applied': applied.includes(TOTAL) ? TOTAL : '?' };
      check('Reconcile', 'Amounts', 'SF Order = NS SO = Invoice = Payment', TOTAL,
        Object.entries(amounts).map(([k, v]) => `${k} ${v}`).join(', '), Object.values(amounts).every((v) => v === TOTAL));
    });

    // ---- The verification table, in the log and as a report attachment.
    await step('Attach the verification table to the report', async () => {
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
  });

  await test.step('14. Salesforce & NetSuite | Log out', async () => {
    await step('Log out of NetSuite', async () => {
      await ns.goto(`${CFG.ns.base}/pages/nllogoutnoback.jsp`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    });
    await step('Log out of Salesforce', async () => {
      await sf.goto(`${CFG.sf.base}/secur/logout.jsp`, { waitUntil: 'domcontentloaded' }).catch(() => {});
      // Salesforce lands on either the org's login page or the generic one.
      await expect(sf.getByText(/Salesforce login|Log in to Salesforce|Log In with Username/i).first(), 'The Salesforce login page should show after logout').toBeVisible({ timeout: 30000 });
      expect(sf.url(), 'Salesforce should be logged out').not.toMatch(/lightning\.force\.com\/lightning/);
    });
  });
});
