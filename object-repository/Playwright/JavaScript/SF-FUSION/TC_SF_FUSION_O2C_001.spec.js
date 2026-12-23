// TC_SF_FUSION_O2C_001 — End-to-End Salesforce (CRM) to Oracle Fusion (ERP) Order-to-Cash Flow
//
// Salesforce org : Jade Force sandbox "revamp" (jadeforce1--revamp.sandbox.my.salesforce.com)
// Oracle Fusion  : demo pod fa-esev-dev18 (US1 Business Unit)
//
// The flow, as the report reads it:
//   Salesforce : Account -> Contract (activated) -> Order with the product -> Activate the order
//   Hand-off   : the activated order is sent to Oracle Fusion Order Management
//   Fusion     : review the order -> finance review releases the hold -> Import AutoInvoice
//                -> record the customer's payment and apply it -> the invoice is paid
//   Hand-off   : the Fusion order, invoice and payment are written back to the Salesforce order
//
// How this differs from a production landscape (each one is also logged as a report note):
//   * There is NO Salesforce <-> Fusion integration. The two hand-off steps are done by this
//     script through the systems' REST APIs, exactly where an integration would act, and the
//     report labels them "Integration". (The report itself carries no notes about this.)
//   * Fusion has no copy of the Salesforce customer: every Salesforce test account is billed
//     to one existing Fusion customer, Pinnacle Technologies (account 10080, Seattle).
//   * The Salesforce product "Project Initiation" (code 10-0002) is Fusion item 10-0002, a
//     service that needs no shipping, priced USD 25,000 in both systems.
//   * Jade Force needs a Closed Won parent opportunity on the same account for every new
//     opportunity, so the flow starts at the Account and Contract, not at an Opportunity.
//   * The Fusion pod puts a "BioPharma Finance Review Hold" on every new order. Finance
//     reviews and releases it (SCM_IMPL), which is when Fusion sends the line to billing.
//   * Pinnacle's payment terms are 2/10, Net 30: paying now earns a 2% discount on the
//     services amount, so the customer pays the invoice total less that discount.
//
// Logins. No credentials are stored in this file; they come from the executor's environment
// (list the names in EXECUTOR_ENV_PASSTHROUGH, or the executor strips them):
//     O2C_JF_USERNAME, O2C_JF_PASSWORD [, O2C_JF_TOKEN]   Jade Force (API login, then front door)
//     O2C_FUSION_PASSWORD                                  Oracle Fusion SCM_IMPL and FIN_IMPL
// Oracle's bot protection refuses headless browsers, so the Fusion part opens its own
// visible browser: run this test headed (on a server, Execute provides a virtual display).
const { test, expect, chromium } = require('@playwright/test');
const https = require('https');

test.use({ actionTimeout: 45000, navigationTimeout: 120000 });

const CFG = {
  sf: {
    loginUrl: process.env.O2C_JF_LOGIN_URL || 'https://test.salesforce.com',
    base: process.env.O2C_JF_BASE_URL || 'https://jadeforce1--revamp.sandbox.lightning.force.com',
    username: process.env.O2C_JF_USERNAME || '',
    password: process.env.O2C_JF_PASSWORD || '',
    token: process.env.O2C_JF_TOKEN || '',
    priceBookId: '01s41000007Ka1ZAAS', // Standard Price Book
    productName: 'Project Initiation',
    productCode: '10-0002',
    contactRole: 'Decision Maker',
  },
  fusion: {
    base: process.env.O2C_FUSION_BASE_URL || 'https://fa-esev-dev18-saasfademo1.ds-fa.oraclepdemos.com',
    orderUser: process.env.O2C_FUSION_ORDER_USER || 'SCM_IMPL',
    arUser: process.env.O2C_FUSION_AR_USER || 'FIN_IMPL',
    password: process.env.O2C_FUSION_PASSWORD || '',
    channel: process.env.PLAYWRIGHT_FUSION_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome'),
    businessUnit: 'US1 Business Unit',
    // The one Fusion customer every Salesforce test account is billed to (no customer sync).
    customer: {
      name: 'Pinnacle Technologies', account: '10080',
      partyId: 100000000409220, contactId: 100000000409238,
      accountId: 300000048361111, billToSiteUseId: 300000048361115, billToContactId: 300000048361133,
      shipToSiteId: 300000048361113,
    },
    // Salesforce product code -> Fusion item (a service: no shipping, invoiced on fulfilment).
    items: { '10-0002': { item: '10-0002', uom: 'zzu', warehouse: '001' } },
    hold: 'BioPharma Finance Review Hold',
    releaseReason: 'BioPharma Finance Review Release',
    invoiceSource: 'Distributed Order Orchestration',
    receiptMethod: 'Check (Directly/No Remit)',
    earlyPaymentDiscountPct: 2, // Pinnacle's terms: 2/10, Net 30
  },
  quantity: 1,
  testTimeoutMs: 19 * 60 * 1000,
};

const STAMP = new Date().toISOString().replace(/\D/g, '').slice(4, 12); // MMDDhhmm (UTC)
const DATA = { account: `TEST_Fusion_O2C_${STAMP}` };

// ---------------------------------------------------------------- helpers
const note = (description) => {
  test.info().annotations.push({ type: 'note', description });
  console.log(`NOTE: ${description}`);
};
const step = (title, body) => test.step(title, body);
const usDate = (d) => `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
const isoDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const usd = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const appears = (locator, ms) =>
  locator.first().waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
const snap = async (page, name) =>
  test.info().attach(name, { body: await page.screenshot(), contentType: 'image/png' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const xmlEscape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const requireEnv = (...names) => {
  const missing = names.filter((k) => !process.env[k]);
  // A plain check, not an expect: a passing expect would be listed as a step in the report.
  if (missing.length) throw new Error(`These executor environment variables are not set (add them to EXECUTOR_ENV_PASSTHROUGH too): ${missing.join(', ')}`);
};

// API calls go through Node's https, not Playwright's request API: Playwright can record
// request bodies and headers in a failed run's trace, and these carry the logins.
function http(method, url, { headers = {}, body, auth } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const h = { Accept: 'application/json', ...headers };
    if (auth) h.Authorization = `Basic ${Buffer.from(auth).toString('base64')}`;
    const data = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
    if (data !== undefined) h['Content-Length'] = Buffer.byteLength(data);
    const req = https.request({
      method, hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, headers: h,
      rejectUnauthorized: false, timeout: 180000, // corporate TLS inspection re-signs certificates
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`${method} ${u.host} timed out`)));
    if (data !== undefined) req.write(data);
    req.end();
  });
}
const sfApi = (sf, method, path, body) => http(method, `${sf.session.instance}${path}`, {
  headers: { Authorization: `Bearer ${sf.session.sid}`, 'Content-Type': 'application/json' }, body,
});
const fusionApi = (method, path, body, contentType = 'application/json') => http(method, `${CFG.fusion.base}${path}`, {
  auth: `${CFG.fusion.arUser}:${CFG.fusion.password}`, headers: { 'Content-Type': contentType }, body,
});

// Poll fn() until it returns a truthy value or the time is up; returns the last value.
async function waitFor(fn, { timeoutMs, everyMs = 10000 }) {
  const end = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await fn();
    if (last || Date.now() > end) return last;
    await sleep(everyMs);
  }
}

// Salesforce ---------------------------------------------------------------
// Lightning picklist inside a form: open it and click the option with this exact label.
async function sfPick(page, scope, label, value) {
  await step(`Select ${label} = "${value}"`, async () => {
    const box = scope.getByRole('combobox', { name: label, exact: true });
    await box.scrollIntoViewIfNeeded();
    await box.click();
    await page.locator('lightning-base-combobox-item').filter({ visible: true })
      .filter({ hasText: new RegExp(`^\\s*${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) }).first().click();
  });
}

// Save a "New ..." form and wait for the record page it opens; returns the record id.
async function sfSaveNew(page, dialog, idPrefix, what) {
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  const re = new RegExp(`/r/(\\w+/)?(${idPrefix}\\w{15})/view`);
  const saved = await page.waitForURL(re, { timeout: 120000 }).then(() => true, () => false);
  if (!saved) {
    const errors = (await page.locator('records-record-edit-error, .slds-form-element__help').allInnerTexts().catch(() => []))
      .filter((s) => s && !/Format:/.test(s));
    expect(saved, `Salesforce should save the ${what}${errors.length ? ` (form says: ${errors.join(' | ').replace(/\s+/g, ' ')})` : ''}`).toBe(true);
  }
  return page.url().match(re)[2];
}

// Fusion -------------------------------------------------------------------
// Oracle Identity Cloud sign-in in the Fusion browser; returns the signed-in page.
async function fusionSignIn(browser, user) {
  // Start signed out. A context created inside a test inherits the run's session, and when
  // Execute has signed in to Oracle itself that session is someone else's (it skipped this
  // sign-in form and left the step waiting for a username box that never came).
  const ctx = await browser.newContext({
    ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 },
    storageState: { cookies: [], origins: [] },
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(60000);
  page.setDefaultNavigationTimeout(150000);
  await page.goto(`${CFG.fusion.base}/fscmUI/faces/FuseWelcome`, { waitUntil: 'domcontentloaded' });
  const body = await page.textContent('body').catch(() => '');
  expect(/access denied/i.test(body || ''), 'Oracle should show its sign-in page, not "Access Denied" (the browser must be headed)').toBe(false);
  try {
    await page.locator('[id="idcs-signin-basic-signin-form-username|input"]').fill(user, { timeout: 90000 });
  } catch (err) {
    // This window is not in the test's video or trace; keep what Oracle showed instead.
    const shot = await page.screenshot().catch(() => null);
    if (shot) await test.info().attach(`Oracle sign-in page (${user})`, { body: shot, contentType: 'image/png' });
    const title = await page.title().catch(() => '');
    throw new Error(`Oracle sign-in form did not appear for ${user} (page "${title}" at ${page.url().split('?')[0]}). ${err.message.split('\n')[0]}`);
  }
  await page.locator('[id="idcs-signin-basic-signin-form-password|input"]').fill(CFG.fusion.password);
  await page.locator('#idcs-signin-basic-signin-form-submit').click();
  await page.waitForURL(/\/(fscmUI|hcmUI|crmUI)\//, { timeout: 150000 });
  expect(page.url(), `Oracle Fusion should accept the sign-in of ${user}`).not.toContain('identity.oraclecloud.com');
  return page;
}

// Open a Fusion work area by its navigator node id and wait for it to settle.
async function fusionOpen(page, nodeId) {
  await page.goto(`${CFG.fusion.base}/fscmUI/faces/FndOverview?fndGlobalItemNodeId=${nodeId}`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 60000 }).catch(() => {});
}

// Click the arrow of an ADF split button (the part right of its label).
async function adfSplitArrow(page, button) {
  const box = await button.boundingBox();
  await page.mouse.click(box.x + box.width + 10, box.y + box.height / 2);
}

// ---------------------------------------------------------------- the test
test('TC_SF_FUSION_O2C_001 - Salesforce to Oracle Fusion order-to-cash', async ({ page, context }) => {
  test.setTimeout(CFG.testTimeoutMs);
  requireEnv('O2C_JF_USERNAME', 'O2C_JF_PASSWORD', 'O2C_FUSION_PASSWORD');
  // Jade Force asks for the browser's location on some pages; answer it up front so no
  // permission prompt sits over the Salesforce screens.
  await context.grantPermissions(['geolocation']).catch(() => {});

  const sf = { session: null };
  const ids = {};
  let fusionBrowser;

  try {
    // ------------------------------------------------------------ Salesforce
    await step('1. Salesforce | Sign in to Jade Force', async () => {
      const login = await step('Log in through the Salesforce API', async () => {
        const res = await http('POST', `${CFG.sf.loginUrl}/services/Soap/u/62.0`, {
          headers: { 'Content-Type': 'text/xml; charset=UTF-8', SOAPAction: 'login', Accept: 'text/xml' },
          body: `<?xml version="1.0" encoding="utf-8"?><env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/"><env:Body><n1:login xmlns:n1="urn:partner.soap.sforce.com"><n1:username>${xmlEscape(CFG.sf.username)}</n1:username><n1:password>${xmlEscape(CFG.sf.password + CFG.sf.token)}</n1:password></n1:login></env:Body></env:Envelope>`,
        });
        const xml = res.text;
        const sid = (xml.match(/<sessionId>([^<]+)</) || [])[1];
        const server = (xml.match(/<serverUrl>([^<]+)</) || [])[1];
        expect(sid, `Jade Force should accept the API login (${(xml.match(/<faultstring>([^<]+)</) || [])[1] || `HTTP ${res.status}`})`).toBeTruthy();
        return { sid, instance: new URL(server).origin };
      });
      sf.session = login;
      await step('Open Salesforce with that session', async () => {
        // The session is handed to the browser in a separate browser, so the session id never
        // appears in this test's report, trace or video; only the resulting cookies come over.
        const b = await chromium.launch({ headless: true });
        try {
          const c = await b.newContext();
          const p = await c.newPage();
          await p.goto(`${login.instance}/secur/frontdoor.jsp?sid=${encodeURIComponent(login.sid)}&retURL=${encodeURIComponent('/lightning/page/home')}`, { waitUntil: 'domcontentloaded' });
          await p.waitForURL(/lightning\.force\.com\/lightning\//, { timeout: 120000 });
          await context.addCookies((await c.storageState()).cookies);
        } finally {
          await b.close();
        }
        await page.goto(`${CFG.sf.base}/lightning/page/home`, { waitUntil: 'domcontentloaded' });
        await expect(page, 'Salesforce Lightning should open for the signed-in user').toHaveURL(/lightning\.force\.com\/lightning\//, { timeout: 90000 });
      });
    });

    await step('2. Salesforce > Account | Create the customer account', async () => {
      await page.goto(`${CFG.sf.base}/lightning/o/Account/new`, { waitUntil: 'domcontentloaded' });
      const form = page.getByRole('dialog').first();
      await step(`Enter Account Name = ${DATA.account}`, async () => {
        await form.getByRole('textbox', { name: 'Account Name' }).fill(DATA.account);
      });
      await step(`Choose Account Contact Role = ${CFG.sf.contactRole}`, async () => {
        const roles = form.locator('lightning-dual-listbox').filter({ hasText: 'Account Contact Roles' });
        await roles.getByRole('option', { name: CFG.sf.contactRole, exact: true }).click();
        await roles.getByRole('button', { name: /Move selection to Chosen/ }).click();
      });
      ids.account = await step('Save the account', async () => sfSaveNew(page, form, '001', 'account'));
      await expect(page.getByText(DATA.account).first(), `The account page should show ${DATA.account}`).toBeVisible();
      await snap(page, '02 Salesforce account created');
    });

    await step('3. Salesforce > Contract | Create and activate the contract', async () => {
      await page.goto(`${CFG.sf.base}/lightning/o/Contract/new?defaultFieldValues=AccountId=${ids.account},Pricebook2Id=${CFG.sf.priceBookId}`, { waitUntil: 'domcontentloaded' });
      const form = page.getByRole('dialog').first();
      await step(`Enter Contract Start Date = today, Contract Term = 12 months (price book: Standard)`, async () => {
        await form.getByRole('textbox', { name: 'Contract Start Date' }).fill(usDate(new Date()));
        await page.keyboard.press('Tab');
        await form.getByRole('spinbutton', { name: 'Contract Term (months)' }).or(form.getByRole('textbox', { name: 'Contract Term (months)' })).first().fill('12');
        await page.keyboard.press('Tab');
      });
      ids.contract = await step('Save the contract (Draft)', async () => sfSaveNew(page, form, '800', 'contract'));
      await step('Edit the contract and set Status = Activated', async () => {
        await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
        const edit = page.getByRole('dialog').first();
        await sfPick(page, edit, 'Status', 'Activated');
        await edit.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(edit, 'The contract edit form should close after saving').toBeHidden({ timeout: 60000 });
      });
      const c = (await sfApi(sf, 'GET', `/services/data/v62.0/sobjects/Contract/${ids.contract}?fields=ContractNumber,Status`)).json;
      ids.contractNumber = c.ContractNumber;
      expect(c.Status, `Contract ${c.ContractNumber} should be Activated`).toBe('Activated');
      await snap(page, '03 Salesforce contract activated');
    });

    await step('4. Salesforce > Order | Create the order and add the product', async () => {
      await page.goto(`${CFG.sf.base}/lightning/o/Order/new?defaultFieldValues=AccountId=${ids.account},ContractId=${ids.contract},Pricebook2Id=${CFG.sf.priceBookId}`, { waitUntil: 'domcontentloaded' });
      const form = page.getByRole('dialog').first();
      await step(`Enter Order Start Date = today (contract ${ids.contractNumber}, status Draft)`, async () => {
        await form.getByRole('textbox', { name: 'Order Start Date' }).fill(usDate(new Date()));
        await page.keyboard.press('Tab');
      });
      ids.order = await step('Save the order', async () => sfSaveNew(page, form, '801', 'order'));
      await step('Open Add Products', async () => {
        await page.getByRole('button', { name: 'Add Products' }).click();
      });
      const picker = page.getByRole('dialog', { name: 'Add Products' });
      await step(`Find and select product ${CFG.sf.productCode} (${CFG.sf.productName})`, async () => {
        await picker.getByRole('combobox', { name: /Search Products/ }).pressSequentially(CFG.sf.productName, { delay: 30 });
        await page.keyboard.press('Enter');
        await page.waitForTimeout(1500);
        const selected = picker.getByRole('button', { name: /Show Selected \(1\)/ });
        for (let attempt = 0; attempt < 5 && !(await selected.isVisible()); attempt++) {
          const box = picker.getByRole('checkbox', { name: `Select item ${CFG.sf.productName}` }).first();
          await box.waitFor({ timeout: 20000 });
          await box.click({ force: true }).catch(() => {});
          await appears(selected, 3000);
        }
        await expect(selected, `Product ${CFG.sf.productName} should be selected in the product picker`).toBeVisible();
        await picker.getByRole('button', { name: 'Next' }).click();
      });
      await step(`Set Quantity = ${CFG.quantity} and save the order product`, async () => {
        const grid = page.getByRole('dialog', { name: /^Edit Selected/ });
        await grid.getByRole('button', { name: /^Edit Quantity/ }).click();
        await page.keyboard.type(String(CFG.quantity));
        await page.keyboard.press('Enter');
        await grid.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(grid, 'The order product editor should close after saving').toBeHidden({ timeout: 60000 });
      });
      await snap(page, '04 Salesforce order with the product');
    });

    await step('5. Salesforce > Order | Activate the order', async () => {
      await step('Choose Activate from the order actions', async () => {
        await page.getByRole('button', { name: 'Show more actions' }).first().click();
        await page.getByRole('menuitem', { name: 'Activate' }).click();
      });
      await step('Confirm the activation', async () => {
        await page.getByRole('dialog').last().getByRole('button', { name: 'Activate', exact: true }).click();
        await expect(page.locator('.forceToastMessage').filter({ hasText: /was activated/ }), 'Salesforce should confirm the order was activated').toBeVisible({ timeout: 30000 });
      });
      const q = `SELECT OrderNumber, Status, TotalAmount, Account.Name, (SELECT Product2.ProductCode, Product2.Name, Quantity, UnitPrice, TotalPrice FROM OrderItems) FROM Order WHERE Id = '${ids.order}'`;
      const o = (await sfApi(sf, 'GET', `/services/data/v62.0/query?q=${encodeURIComponent(q)}`)).json.records[0];
      Object.assign(ids, { orderNumber: o.OrderNumber, sfTotal: o.TotalAmount, sfLines: o.OrderItems.records });
      expect(o.Status, `Salesforce order ${o.OrderNumber} should be Activated`).toBe('Activated');
      expect(o.TotalAmount, `Salesforce order ${o.OrderNumber} should total ${usd(25000 * CFG.quantity)}`).toBe(25000 * CFG.quantity);
      await snap(page, `05 Salesforce order ${o.OrderNumber} activated`);
    });

    // --------------------------------------------------------------- hand-off
    ids.source = `JF-${ids.orderNumber}-${STAMP}`;

    await step('6. Integration | Send the activated order to Oracle Fusion', async () => {
      const C = CFG.fusion.customer;
      const now = new Date();
      const body = {
        SourceTransactionNumber: ids.source, SourceTransactionId: ids.source, SourceTransactionSystem: 'OPS',
        BusinessUnitName: CFG.fusion.businessUnit, RequestingBusinessUnitName: CFG.fusion.businessUnit,
        BuyingPartyId: C.partyId, BuyingPartyContactId: C.contactId, TransactionalCurrencyCode: 'USD',
        TransactionOn: now.toISOString().replace(/\.\d+Z$/, '+00:00'), CustomerPONumber: ids.orderNumber,
        SubmittedFlag: true, FreezePriceFlag: false, FreezeShippingChargeFlag: false, FreezeTaxFlag: false,
        billToCustomer: [{ CustomerAccountId: C.accountId, SiteUseId: C.billToSiteUseId, ContactId: C.billToContactId }],
        shipToCustomer: [{ PartyId: C.partyId, SiteId: C.shipToSiteId, ContactId: C.contactId }],
        lines: ids.sfLines.map((l, i) => {
          const map = CFG.fusion.items[l.Product2.ProductCode];
          expect(map, `Salesforce product ${l.Product2.ProductCode} should have a Fusion item mapping`).toBeTruthy();
          return {
            SourceTransactionLineId: String(i + 1), SourceTransactionLineNumber: String(i + 1),
            SourceTransactionScheduleId: String(i + 1), SourceScheduleNumber: String(i + 1),
            ProductNumber: map.item, OrderedQuantity: l.Quantity, OrderedUOMCode: map.uom,
            TransactionCategoryCode: 'ORDER', TransactionLineTypeCode: 'ORA_BUY',
            RequestedFulfillmentOrganizationCode: map.warehouse,
            RequestedShipDate: new Date(now.getTime() + 864e5).toISOString().replace(/\.\d+Z$/, '+00:00'),
          };
        }),
      };
      const created = await step(`Create the Fusion sales order for ${C.name} (source ${ids.source}, customer PO = Salesforce order ${ids.orderNumber})`, async () => {
        const res = await fusionApi('POST', '/fscmRestApi/resources/latest/salesOrdersForOrderHub', body, 'application/vnd.oracle.adf.resourceitem+json');
        expect(res.status, `Oracle Fusion should accept the order (HTTP 201): ${res.status === 201 ? '' : res.text.slice(0, 300)}`).toBe(201);
        return res.json;
      });
      Object.assign(ids, { fusionOrder: created.OrderNumber, fusionHeaderId: created.HeaderId });
      const line = created.lines[0];
      expect(line.ExtendedAmount, `Fusion should price the order at the Salesforce amount, USD ${usd(ids.sfTotal)}`).toBe(ids.sfTotal);
      note(`Salesforce order ${ids.orderNumber} -> Oracle Fusion order ${ids.fusionOrder} (source reference ${ids.source}).`);
    });

    // ------------------------------------------------------------- Fusion: OM
    await step(`7. Oracle Fusion | Sign in as the order manager (${CFG.fusion.orderUser})`, async () => {
      fusionBrowser = await step(`Open a visible ${CFG.fusion.channel} browser for Oracle (it refuses headless browsers)`, async () =>
        chromium.launch({ channel: CFG.fusion.channel, headless: false }).catch((e) => {
          throw new Error(`Could not open a visible browser for Oracle Fusion - run this test headed. ${e.message.split('\n')[0]}`);
        }));
      ids.om = await step(`Sign in to Oracle Fusion as ${CFG.fusion.orderUser}`, async () => fusionSignIn(fusionBrowser, CFG.fusion.orderUser));
    });
    const om = ids.om;

    await step(`8. Oracle Fusion > Order Management | Review order ${ids.fusionOrder}`, async () => {
      await step('Open Order Management', async () => fusionOpen(om, 'itemNode_order_management_order_management'));
      await step(`Search for order ${ids.fusionOrder}`, async () => {
        await om.getByRole('textbox').first().fill(String(ids.fusionOrder));
        await om.getByRole('link', { name: 'Search', exact: true }).last().click();
        await expect(om.getByRole('heading', { name: new RegExp(`^Order: .* - ${ids.fusionOrder} - `) }), `Order ${ids.fusionOrder} should open`).toBeVisible({ timeout: 120000 });
      });
      const heading = await om.getByRole('heading', { level: 1 }).first().innerText();
      expect(heading, `The order should be for ${CFG.fusion.customer.name} and be Processing`).toBe(`Order: ${CFG.fusion.customer.name} - ${ids.fusionOrder} - Processing`);
      const body = (await om.locator('body').innerText()).replace(/\s+/g, ' ');
      expect(body, `The order's Purchase Order should be the Salesforce order number ${ids.orderNumber}`).toContain(`Purchase Order ${ids.orderNumber}`);
      const row = (await om.getByRole('table', { name: 'Order Lines' }).getByRole('row').first().innerText()).replace(/\s+/g, ' ');
      expect(row, `Line 1 should be ${CFG.sf.productCode} - ${CFG.sf.productName}`).toContain(`${CFG.sf.productCode} - ${CFG.sf.productName}`);
      expect(row, `Line 1 should be for USD ${usd(ids.sfTotal)}`).toContain(usd(ids.sfTotal));
      await snap(om, `08 Fusion order ${ids.fusionOrder} imported from Salesforce`);
    });

    await step(`9. Oracle Fusion > Order Management | Finance review: release the "${CFG.fusion.hold}"`, async () => {
      // Oracle's ADF page processes each choice on the server; a click that lands while it is
      // still busy is dropped (the dialog can even close without saving). So: pick, let the
      // page settle, Tab out to commit the value, and confirm the release with Fusion itself.
      const settle = async () => { await om.waitForTimeout(1500); await om.keyboard.press('Tab'); await om.waitForTimeout(1000); };
      const lineState = async () => {
        const r = await fusionApi('GET', `/fscmRestApi/resources/latest/salesOrdersForOrderHub/${ids.fusionHeaderId}?expand=lines&onlyData=true&fields=StatusCode;lines:StatusCode,OnHoldFlag,InvoiceInterfacedFlag`);
        return r.json.lines[0];
      };
      let line = null;
      let released = null; // screenshot of the first saved release, attached once Fusion confirms it
      for (let attempt = 1; attempt <= 3 && !line; attempt++) {
        const suffix = attempt > 1 ? ` (attempt ${attempt}: Fusion did not record the previous release)` : '';
        await step(`Open Release Hold on order line 1${suffix}`, async () => {
          await adfSplitArrow(om, om.getByRole('button', { name: 'Apply Hold' }));
          await om.getByRole('menuitem', { name: 'Release Hold' }).click();
        });
        const holdName = om.getByRole('combobox', { name: 'Hold Name' });
        await step(`Select Hold Name = ${CFG.fusion.hold}`, async () => {
          await holdName.click();
          await om.getByText(CFG.fusion.hold, { exact: true }).first().click();
          await settle();
        });
        await step(`Select Release Reason = ${CFG.fusion.releaseReason}`, async () => {
          await om.getByRole('combobox', { name: 'Release Reason' }).click();
          await om.getByText(CFG.fusion.releaseReason, { exact: true }).first().click();
          await settle();
        });
        await step('Enter the release comment and save', async () => {
          await om.getByRole('textbox', { name: 'Release Comments' }).fill(`Finance review completed for Salesforce order ${ids.orderNumber}`);
          await om.waitForTimeout(1000);
          for (let click = 0; click < 3; click++) {
            await om.getByRole('button', { name: 'Save and Close' }).click();
            if (await holdName.waitFor({ state: 'hidden', timeout: 15000 }).then(() => true, () => false)) break;
          }
          if (!released) released = await om.screenshot();
          const ok = om.getByRole('button', { name: 'OK', exact: true });
          if (await appears(ok, 15000)) await ok.first().click();
        });
        line = await step('Check with Fusion that the hold is released and the line went to billing', async () =>
          waitFor(async () => {
            const l = await lineState();
            return !l.OnHoldFlag && l.InvoiceInterfacedFlag ? l : null;
          }, { timeoutMs: attempt === 1 ? 150000 : 60000 })); // Fusion can take 1-2 minutes to process a release
        if (!line && attempt < 3) {
          await om.getByRole('button', { name: 'Refresh' }).click().catch(() => {});
          await om.waitForTimeout(5000);
        }
      }
      expect(line, `Order ${ids.fusionOrder}'s line should be off hold and sent to billing`).toBeTruthy();
      if (released) await test.info().attach(`09 Fusion order ${ids.fusionOrder} hold released`, { body: released, contentType: 'image/png' });
      expect(line.StatusCode, 'The line should be Awaiting Billing').toBe('AWAIT_BILLING');
      await om.context().close();
    });

    // ------------------------------------------------------------- Fusion: AR
    await step(`10. Oracle Fusion | Sign in as the receivables user (${CFG.fusion.arUser})`, async () => {
      ids.ar = await fusionSignIn(fusionBrowser, CFG.fusion.arUser);
    });
    const ar = ids.ar;

    await step(`11. Oracle Fusion > Scheduled Processes | Run Import AutoInvoice for order ${ids.fusionOrder}`, async () => {
      await step('Open Scheduled Processes and choose Schedule New Process', async () => {
        await fusionOpen(ar, 'itemNode_tools_scheduled_processes_fuse_plus');
        await ar.getByRole('button', { name: /Schedule New Process/i }).click();
      });
      await step('Select the process Import AutoInvoice', async () => {
        await ar.getByRole('combobox', { name: 'Name' }).fill('Import AutoInvoice');
        await ar.keyboard.press('Tab');
        await ar.getByRole('row', { name: /^Import AutoInvoice Imports invoices/ }).last().click();
        await ar.getByRole('button', { name: 'OK', exact: true }).last().click();
        await ar.waitForTimeout(1500);
        await ar.getByRole('button', { name: 'OK', exact: true }).first().click();
      });
      await step(`Enter the parameters: ${CFG.fusion.businessUnit}, source ${CFG.fusion.invoiceSource}, sales order ${ids.source}`, async () => {
        await expect(ar.getByRole('combobox', { name: 'Business Unit' }), `Business Unit should be ${CFG.fusion.businessUnit}`).toHaveValue(CFG.fusion.businessUnit, { timeout: 60000 });
        const src = ar.getByRole('combobox', { name: 'Transaction Source' });
        await src.fill(CFG.fusion.invoiceSource);
        await ar.keyboard.press('Tab');
        await expect(src, `Transaction Source should be ${CFG.fusion.invoiceSource}`).toHaveValue(CFG.fusion.invoiceSource);
        await ar.getByRole('textbox', { name: 'From Sales Order Number' }).fill(ids.source);
        await ar.getByRole('textbox', { name: 'To Sales Order Number' }).fill(ids.source);
        await ar.keyboard.press('Tab');
      });
      ids.process = await step('Submit the process', async () => {
        await ar.getByRole('button', { name: 'Submit', exact: true }).click();
        const msg = ar.getByText(/Process \d+ was submitted/).first();
        await expect(msg, 'Fusion should confirm the process was submitted').toBeVisible({ timeout: 60000 });
        const id = (await msg.innerText()).match(/Process (\d+)/)[1];
        await snap(ar, `11 Import AutoInvoice process ${id} submitted`);
        const ok = ar.getByRole('button', { name: 'OK', exact: true });
        if (await appears(ok, 5000)) await ok.first().click();
        return id;
      });
      const status = await step(`Wait for process ${ids.process} to finish`, async () => waitFor(async () => {
        const r = await fusionApi('GET', `/fscmRestApi/resources/latest/erpintegrations?finder=ESSJobStatusRF;requestId=${ids.process}&onlyData=true&fields=RequestStatus`);
        const s = ((r.json && r.json.items) || [{}])[0].RequestStatus;
        return ['SUCCEEDED', 'ERROR', 'WARNING', 'CANCELLED'].includes(s) ? s : null;
      }, { timeoutMs: 8 * 60000, everyMs: 10000 }));
      expect(status, `Import AutoInvoice (process ${ids.process}) should succeed`).toBe('SUCCEEDED');
      const inv = await step(`Find the invoice for sales order ${ids.source}`, async () => waitFor(async () => {
        const r = await fusionApi('GET', `/fscmRestApi/resources/latest/receivablesInvoices?finder=invoiceSearch;BillToCustomerNumber=${CFG.fusion.customer.account},CrossReference=${encodeURIComponent(ids.source)}&onlyData=true&fields=CustomerTransactionId,TransactionNumber,EnteredAmount,InvoiceBalanceAmount,PaymentTerms`);
        return ((r.json && r.json.items) || [])[0] || null;
      }, { timeoutMs: 120000 }));
      expect(inv, `AutoInvoice should create an invoice for sales order ${ids.source}`).toBeTruthy();
      Object.assign(ids, { invoice: inv.TransactionNumber, invoiceId: inv.CustomerTransactionId, invoiceTotal: inv.EnteredAmount });
      expect(inv.EnteredAmount, `Invoice ${inv.TransactionNumber} should be at least the order amount, USD ${usd(ids.sfTotal)} (plus tax)`).toBeGreaterThanOrEqual(ids.sfTotal);
      note(`Fusion invoice ${ids.invoice}: USD ${usd(ids.invoiceTotal)} (USD ${usd(ids.sfTotal)} + tax), terms ${inv.PaymentTerms}.`);
    });

    await step(`12. Oracle Fusion > Receivables | Record the customer's payment and apply it to invoice ${ids.invoice}`, async () => {
      const discount = Math.round(ids.sfTotal * CFG.fusion.earlyPaymentDiscountPct) / 100;
      ids.receiptAmount = Math.round((ids.invoiceTotal - discount) * 100) / 100;
      ids.receipt = `RCPT-${ids.orderNumber}-${STAMP}`;
      await step('Open Receivables > Create Receipt', async () => {
        await fusionOpen(ar, 'itemNode_receivables_receivables_balances');
        await ar.getByRole('link', { name: 'Tasks' }).first().click();
        await ar.getByRole('link', { name: 'Create Receipt', exact: true }).first().click();
      });
      await step(`Enter Receipt Method = ${CFG.fusion.receiptMethod}, Receipt Number = ${ids.receipt}`, async () => {
        const method = ar.getByRole('combobox', { name: 'Receipt Method' });
        await method.fill(CFG.fusion.receiptMethod);
        await ar.keyboard.press('Tab');
        await expect(method, `Receipt Method should be ${CFG.fusion.receiptMethod}`).toHaveValue(CFG.fusion.receiptMethod, { timeout: 30000 });
        await ar.getByRole('textbox', { name: 'Receipt Number' }).fill(ids.receipt);
      });
      await step(`Enter Amount = ${usd(ids.receiptAmount)} (invoice ${usd(ids.invoiceTotal)} less the ${CFG.fusion.earlyPaymentDiscountPct}% early-payment discount of ${usd(discount)})`, async () => {
        await ar.getByRole('textbox', { name: 'Entered Amount' }).fill(String(ids.receiptAmount));
      });
      await step(`Enter the customer: account ${CFG.fusion.customer.account}`, async () => {
        await ar.getByRole('combobox', { name: 'Account Number' }).fill(CFG.fusion.customer.account);
        await ar.keyboard.press('Tab');
        await expect(ar.getByRole('combobox', { name: 'Name' }).nth(1), `The customer should be ${CFG.fusion.customer.name}`).toHaveValue(CFG.fusion.customer.name, { timeout: 30000 });
      });
      await step('Submit the receipt and apply it manually', async () => {
        await adfSplitArrow(ar, ar.getByRole('button', { name: 'Submit and Create Another' }));
        await ar.getByRole('menuitem', { name: 'Submit and Apply Manually', exact: true }).click();
      });
      const editHeading = ar.getByRole('heading', { name: `Edit Receipt: ${ids.receipt}` });
      if (!(await appears(editHeading, 60000))) {
        await step(`Open receipt ${ids.receipt} from Manage Receipts`, async () => {
          await fusionOpen(ar, 'itemNode_receivables_receivables_balances');
          await ar.getByRole('link', { name: 'Tasks' }).first().click();
          await ar.getByRole('link', { name: 'Manage Receipts', exact: true }).first().click();
          await ar.getByRole('textbox', { name: 'Receipt Number', exact: true }).fill(ids.receipt);
          await ar.getByRole('button', { name: 'Search', exact: true }).first().click();
          const link = ar.getByRole('link', { name: ids.receipt, exact: true });
          await link.waitFor({ timeout: 60000 });
          await link.click();
        });
      }
      await expect(editHeading, `Receipt ${ids.receipt} should open for applying`).toBeVisible({ timeout: 90000 });
      await step(`Add open invoice ${ids.invoice}`, async () => {
        await ar.getByRole('button', { name: 'Add Open Receivables' }).click();
        const ref = ar.getByRole('textbox', { name: 'Receipt Reference Number' });
        await ref.fill(ids.invoice);
        await ar.getByRole('button', { name: 'Search', exact: true }).last().click();
        const row = ar.getByRole('table', { name: 'Search Results' }).getByRole('row').filter({ hasText: ids.invoice }).first();
        await expect(row, `Invoice ${ids.invoice} should be open for ${CFG.fusion.customer.name}, USD ${usd(ids.invoiceTotal)} due`).toContainText(usd(ids.invoiceTotal), { timeout: 60000 });
        await row.click();
        await ar.getByRole('button', { name: 'Add', exact: true }).click();
        await ar.waitForTimeout(2000);
        await ar.getByRole('button', { name: 'Done', exact: true }).click();
        await expect(ar.getByRole('row').filter({ hasText: ids.invoice }).first(), `Invoice ${ids.invoice} should be listed on the receipt's applications`).toBeVisible({ timeout: 30000 });
      });
      await snap(ar, `12 Receipt ${ids.receipt} applied to invoice ${ids.invoice}`);
      await step('Save and close the receipt', async () => {
        await ar.getByRole('button', { name: 'Save and Close' }).click();
        await expect(editHeading, 'The receipt should save and close').toBeHidden({ timeout: 60000 });
      });
    });

    await step(`13. Oracle Fusion > Receivables | Confirm invoice ${ids.invoice} is paid`, async () => {
      const inv = await waitFor(async () => {
        const r = await fusionApi('GET', `/fscmRestApi/resources/latest/receivablesInvoices/${ids.invoiceId}?onlyData=true&fields=TransactionNumber,EnteredAmount,InvoiceBalanceAmount`);
        return r.json && r.json.InvoiceBalanceAmount === 0 ? r.json : null;
      }, { timeoutMs: 60000 });
      expect(inv && inv.InvoiceBalanceAmount, `Invoice ${ids.invoice} should have nothing left to pay`).toBe(0);
      const rc = (await fusionApi('GET', `/fscmRestApi/resources/latest/standardReceipts?q=${encodeURIComponent(`ReceiptNumber='${ids.receipt}'`)}&onlyData=true`)).json || {};
      const receipt = (rc.items || [])[0] || {};
      expect(receipt.UnappliedAmount, `Receipt ${ids.receipt} should be fully applied`).toBe(0);
      ids.paidOn = isoDate(new Date());
    });

    // ------------------------------------------------------------- write-back
    await step('14. Integration | Write the Fusion order, invoice and payment back to Salesforce', async () => {
      ids.writeBack = `Oracle Fusion order ${ids.fusionOrder} | Invoice ${ids.invoice} USD ${usd(ids.invoiceTotal)} | Paid ${ids.paidOn}, receipt ${ids.receipt}`;
      const res = await sfApi(sf, 'PATCH', `/services/data/v62.0/sobjects/Order/${ids.order}`, { Description: ids.writeBack });
      expect(res.status, `Salesforce should accept the update of order ${ids.orderNumber} (HTTP 204)`).toBe(204);
    });

    await step(`15. Salesforce > Order | Confirm order ${ids.orderNumber} shows the Fusion references`, async () => {
      // Oracle is done. Close its browser so the Salesforce window is the one on screen again
      // (a headed run shares one display, and the Fusion window would otherwise cover it).
      await step('Return to the Salesforce window', async () => {
        await fusionBrowser.close().catch(() => {});
        fusionBrowser = null;
        await page.bringToFront().catch(() => {});
      });
      await page.goto(`${CFG.sf.base}/lightning/r/Order/${ids.order}/view`, { waitUntil: 'domcontentloaded' });
      const details = page.getByRole('tab', { name: 'Details', exact: true });
      if (await appears(details, 15000)) await details.click();
      const shown = page.getByText(ids.writeBack).first();
      await expect(shown, `Salesforce order ${ids.orderNumber} should show "${ids.writeBack}"`).toBeVisible({ timeout: 60000 });
      await shown.scrollIntoViewIfNeeded().catch(() => {});
      await page.waitForTimeout(3000); // leave the Fusion references on screen for whoever is watching
      await snap(page, `15 Salesforce order ${ids.orderNumber} with the Fusion references`);
    });
  } finally {
    if (fusionBrowser) await fusionBrowser.close().catch(() => {});
    console.log(`Records: ${JSON.stringify({ account: DATA.account, ...Object.fromEntries(Object.entries(ids).filter(([k]) => !['om', 'ar', 'sfLines'].includes(k))) })}`);
  }
});
