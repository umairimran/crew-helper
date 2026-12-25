// Fortnite Crew extension helper.
//
// Opens the Crew page in a private Chrome session, like incognito: closing the window forgets
// the login. Until you are subscribed it keeps looking at the page and does whatever it calls for:
//   UNIRSE                        -> click it (again after the sign-in)
//   Microsoft's sign-in           -> enter the email from account.json; you type the password or code
//   Xbox's first-time screens     -> "Save & continue", "Share additional data" + "Continue"
//   checkout without a saved card -> choose Visa/MasterCard, fill in the name and billing address;
//                                    you type the card details and finish that first purchase
// Once you are subscribed, it runs the extension rounds (see rounds.js). In those it does click
// Suscribirse; you type the CVV.
//
//   node extend.js      buys 6 months in total; each one is a real charge
//   node extend.js 2    buys 2 (from 1 to 6)
// A first purchase made in the same run counts as one of them. Months bought in earlier runs do not.
const { chromium } = require('playwright-core');
const config = require('./config.json');
const { email, billing = {} } = require('./account.json');
const { extendRounds, microsoftFrames, dismissPopup, MANAGE, EXTEND } = require('./rounds.js');

const total = Number(process.argv[2] ?? 6);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits until the page shows that you are subscribed. Returns how many months were bought
// on the way (1 for a new subscription, else 0), or null if it never got there.
async function untilSubscribed(page) {
  const isVisible = (locator) => locator.first().isVisible().catch(() => false);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const shareData = page.getByRole('radio', { name: 'Share additional data' });
  // The button's id in Xbox's own data; steadier than its class names or language.
  const join = page.locator('button[data-m*=\'"id":"JoinButton"\']').first();
  const emailBox = page.locator('#usernameEntry');

  let needJoin = true;
  let joinSeenAt = 0;
  let signedIn = false;
  let emailDone = false;
  let bought = 0;
  let checkout = [...CHECKOUT_STEPS];
  let last = '';
  const say = (text) => {
    if (text !== last) console.log(text);
    last = text;
  };

  const deadline = Date.now() + 30 * 60 * 1000; // time to sign in and type the card
  while (Date.now() < deadline && !page.isClosed()) {
    try {
      const host = new URL(page.url()).hostname;
      if (host === 'login.live.com') {
        needJoin = true; // the Crew page comes back with UNIRSE after the sign-in
        signedIn = true;
        if (!emailDone && email && (await isVisible(emailBox))) {
          await emailBox.fill(email, { timeout: 5000 });
          await emailBox.press('Enter', { timeout: 5000 });
          emailDone = true;
          say('Email entered. Type your password or code in Chrome.');
        }
      } else if (/(^|\.)(xbox|xboxlive)\.com$/.test(host)) {
        // Only on Xbox's own pages, so a similar button elsewhere is never clicked.
        if (await isVisible(page.locator(`${MANAGE}, ${EXTEND}`))) return bought;

        if (await isVisible(button('Save & continue'))) {
          joinSeenAt = 0;
          await button('Save & continue').click({ timeout: 5000 });
          say('Done: Save & continue');
        } else if (await isVisible(shareData)) {
          joinSeenAt = 0;
          if ((await shareData.getAttribute('aria-checked')) !== 'true') await shareData.click({ timeout: 5000 });
          await page.locator('[role=radio][aria-checked=true]', { hasText: 'Share additional data' }).waitFor({ timeout: 5000 });
          await button('Continue').click({ timeout: 5000 });
          say('Done: Share additional data + Continue');
        } else {
          for (const step of checkout) {
            if (!(await doCheckoutStep(page, step))) continue;
            checkout = checkout.slice(checkout.indexOf(step) + 1);
            needJoin = false; // the checkout is already open
            if (!checkout.length) say('Now type the card number, expiry and CVV in Chrome yourself.');
            break;
          }
          if (needJoin && (await isVisible(join))) {
            joinSeenAt ||= Date.now();
            // After the sign-in, wait a little in case a setup screen is still loading.
            if (Date.now() - joinSeenAt > (signedIn ? 4000 : 500)) {
              const text = (await join.innerText({ timeout: 5000 })).replace(/\s+/g, ' ').trim();
              await join.click({ timeout: 5000 });
              needJoin = false;
              if (signedIn) bought = 1; // this one opens the checkout of a new subscription
              say(`Clicked: ${text}`);
            }
          } else {
            joinSeenAt = 0;
          }
        }
      }
    } catch (err) {
      if (page.isClosed()) break;
      say(`Something was in the way, trying again: ${err.message.split('\n')[0]}`);
      // Never while the checkout is open: that would close it.
      if (needJoin) await dismissPopup(page);
    }
    await sleep(500);
  }
  return null;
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
// Returns true once the step is done; a step that fails throws and is tried again later.
async function doCheckoutStep(page, { name, selector, run }) {
  for (const frame of microsoftFrames(page)) {
    const target = frame.locator(selector).first();
    if (!(await target.isVisible().catch(() => false))) continue;
    await (run ? run(frame) : target.click({ timeout: 5000 }));
    console.log('Done:', name);
    return true;
  }
  return false;
}

async function main() {
  if (!Number.isInteger(total) || total < 1 || total > 6) {
    throw new Error('Use a number of months from 1 to 6, for example: node extend.js 2');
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
  for (let i = 1; ; i++) {
    try {
      await page.goto(config.url, { waitUntil: 'domcontentloaded' });
      break;
    } catch (err) {
      if (i === 5 || page.isClosed()) throw err;
      console.log('The Crew page did not load, trying again.');
      await sleep(3000);
    }
  }
  console.log('Opened:', await page.title());
  const bought = await untilSubscribed(page);
  if (bought === null) return;
  if (bought) console.log(`The first month is bought. That is 1 of ${total}.`);
  await extendRounds(page, total - bought, config.price);
}

main().catch((err) => {
  console.error('Failed:', err.message);
  process.exitCode = 1;
});
