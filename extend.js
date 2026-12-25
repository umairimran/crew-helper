// Fortnite Crew extension helper.
// Step 1: open the Crew page in a private Chrome session, like incognito.
//         Closing the window forgets the login, so you sign in on every run.
// Step 2: click the join button (UNIRSE). It never clicks the first purchase's final payment.
// Step 3: if Microsoft asks for sign-in, enter the email from account.json.
//         You type the password or code yourself.
// Step 4: after sign-in, get through Xbox's first-time screens if they appear:
//         "Save & continue", and "Share additional data" + "Continue".
// Step 5: back on the Crew page after sign-in, click UNIRSE once more.
// Step 6: in the checkout, click "Agrega un método de pago", then the
//         Visa/MasterCard option, if they are shown.
// Step 7: fill in the name and billing address from account.json.
//         You type the card number, expiry and CVV, and click Guardar yourself.
// Step 8: once you are subscribed, run the extension rounds (see rounds.js).
//         In those it does click Suscribirse; you type the CVV.
//
//   node extend.js      one extension round
//   node extend.js 5    five rounds (6 at most); each one is a real charge
const { chromium } = require('playwright-core');
const config = require('./config.json');
const { email, billing = {} } = require('./account.json');
const { extendRounds, microsoftFrames, MANAGE, EXTEND } = require('./rounds.js');

const rounds = Number(process.argv[2] ?? 1);

// Handles the screens in whatever order they show up, each one once.
// Only on Xbox's own pages, so a similar button elsewhere is never clicked.
// After a sign-in (joinAgain), also clicks the join button once the Crew page settles.
// Returns true once the page shows that you are subscribed.
async function afterFirstClick(page, join, joinAgain) {
  const button = (name) => page.getByRole('button', { name, exact: true });
  const shareData = page.getByRole('radio', { name: 'Share additional data' });
  const todo = new Map([
    ['Save & continue', { marker: button('Save & continue'), run: () => button('Save & continue').click({ timeout: 10000 }) }],
    ['Share additional data + Continue', {
      marker: shareData,
      run: async () => {
        if ((await shareData.getAttribute('aria-checked')) !== 'true') await shareData.click({ timeout: 10000 });
        await page.locator('[role=radio][aria-checked=true]', { hasText: 'Share additional data' }).waitFor({ timeout: 5000 });
        await button('Continue').click({ timeout: 10000 });
      },
    }],
  ]);

  let checkout = [...CHECKOUT_STEPS];
  let joinSeenAt = 0;
  const deadline = Date.now() + 30 * 60 * 1000; // time to sign in and type the card
  while (Date.now() < deadline && !page.isClosed()) {
    if (/(^|\.)(xbox|xboxlive)\.com$/.test(new URL(page.url()).hostname)) {
      if (await page.locator(`${MANAGE}, ${EXTEND}`).first().isVisible().catch(() => false)) return true;
      for (const [name, screen] of todo) {
        if (!(await screen.marker.isVisible().catch(() => false))) continue;
        todo.delete(name);
        joinSeenAt = 0;
        await screen.run().then(
          () => console.log('Done:', name),
          (err) => console.log(`Could not finish "${name}", do it yourself in Chrome. (${err.message.split('\n')[0]})`),
        );
      }
      for (const step of checkout) {
        if (!(await doCheckoutStep(page, step))) continue;
        checkout = checkout.slice(checkout.indexOf(step) + 1);
        joinAgain = false; // the checkout is already open
        if (!checkout.length) console.log('Now type the card number, expiry and CVV in Chrome yourself.');
        break;
      }
      // Wait until the button has been there for 4 seconds, in case a setup screen is still loading.
      if (joinAgain && (await join.isVisible().catch(() => false))) {
        joinSeenAt ||= Date.now();
        if (Date.now() - joinSeenAt > 4000) {
          joinAgain = false;
          await clickJoin(join).catch(() => console.log('Could not click UNIRSE again, do it yourself in Chrome.'));
        }
      } else {
        joinSeenAt = 0;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

// Form field id -> key in account.json "billing". Never put card numbers here.
const BILLING_FIELDS = {
  accountHolderName: 'cardholderName',
  address_line1: 'addressLine1',
  address_line2: 'addressLine2',
  city: 'city',
  region: 'region',
  postal_code: 'postalCode',
};

async function fillBilling(frame) {
  for (const [id, key] of Object.entries(BILLING_FIELDS)) {
    if (billing[key]) await frame.locator(`#${id}`).fill(String(billing[key]), { timeout: 5000 });
  }
}

const CHECKOUT_STEPS = [
  { name: 'Agrega un método de pago', selector: 'button:has-text("Agrega un método de pago")' },
  { name: 'Tarjeta de crédito o de débito (Visa/MasterCard)', selector: '#displayId_credit_card_visa_mc' },
  { name: 'Name and billing address', selector: '#address_line1', run: fillBilling },
];

// The checkout can sit in a frame inside the Xbox page, so look in every Microsoft frame.
// Returns true once the step's element has been found, whether or not the step worked.
async function doCheckoutStep(page, { name, selector, run }) {
  for (const frame of microsoftFrames(page)) {
    const target = frame.locator(selector).first();
    if (!(await target.isVisible().catch(() => false))) continue;
    await (run ? run(frame) : target.click({ timeout: 10000 })).then(
      () => console.log('Done:', name),
      () => console.log(`Could not finish "${name}", do it yourself in Chrome.`),
    );
    return true;
  }
  return false;
}

async function clickJoin(join) {
  await join.waitFor({ state: 'visible', timeout: 20000 });
  console.log('Clicking:', (await join.innerText()).replace(/\s+/g, ' ').trim());
  await join.click({ timeout: 10000 });
}

async function main() {
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 6) {
    throw new Error('Use a number of rounds from 1 to 6, for example: node extend.js 5');
  }
  const browser = await chromium.launch({ channel: 'chrome', headless: false });
  const context = await browser.newContext({ viewport: null });
  // Finished when the last tab is closed, or Chrome itself goes away.
  const closed = new Promise((resolve) => {
    browser.once('disconnected', resolve);
    context.on('page', (p) => p.once('close', () => context.pages().length || resolve()));
  });
  const page = await context.newPage();

  try {
    // On a problem, leave Chrome open so you can see what happened.
    await run(page).catch((err) => {
      console.error('STOPPED:', err.message.split('\n')[0]);
      process.exitCode = 1;
    });
    console.log('Close the Chrome window when you are finished.');
    await closed;
  } finally {
    await browser.close();
  }
  console.log('Chrome closed. The login from this session is gone.');
}

async function run(page) {
  await page.goto(config.url, { waitUntil: 'domcontentloaded' });
  console.log('Opened:', await page.title());

  // The button's id in Xbox's own data; steadier than its class names or language.
  const join = page.locator('button[data-m*=\'"id":"JoinButton"\']').first();
  await clickJoin(join);

  const signingIn = await page
    .waitForURL((u) => u.hostname === 'login.live.com', { timeout: 15000, waitUntil: 'commit' })
    .then(() => true, () => false);
  if (signingIn) {
    // Microsoft may show an account picker instead of the email box; then you pick the account.
    const emailBox = page.locator('#usernameEntry');
    const askedForEmail = await emailBox
      .waitFor({ state: 'visible', timeout: 10000 })
      .then(() => true, () => false);
    if (askedForEmail && email) {
      await emailBox.fill(email);
      await emailBox.press('Enter');
      console.log('Email entered. Type your password or code in Chrome.');
    } else {
      console.log('Finish the sign-in yourself in Chrome.');
    }
  }

  if (await afterFirstClick(page, join, signingIn)) await extendRounds(page, rounds, config.price);
}

main().catch((err) => {
  console.error('Failed:', err.message);
  process.exitCode = 1;
});
