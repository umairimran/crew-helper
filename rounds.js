// The repeating part. Each round:
//   Extender suscripción is on the Crew page -> use it straight away.
//   It is not there -> cancel on the management page, reload until it appears, then use it.
//   Then Suscribirse, and you type the CVV.
//
// Every round is a real charge, so anything unexpected throws a Stop. Nothing that
// costs money is ever retried.
const fs = require('fs');
const path = require('path');

const SERVICES_URL = 'https://account.microsoft.com/services?lang=en-US';
const MANAGE = '[data-m*=\'"id":"ManageButton"\']:visible';
const EXTEND = '[data-m*=\'"id":"ExtendButton"\']:visible';

class Stop extends Error {}

const DEFAULTS = {
  // Link of the page with the Cancel button, saved the first time. Kept out of Git: it may identify you.
  manageUrlFile: path.join(__dirname, 'manage-url.txt'),
  extendTries: 6, // reloads while waiting for the Extend button
  extendWait: 10000, // per reload
  offerWait: 5000, // Administrar can show up before Extender does
  checkoutWait: 30000,
  pageWait: 60000,
  cancelWait: 20000, // for the cancel button, and then for its pop-up
  signInWait: 5 * 60 * 1000,
  datePoll: 20000,
  dateWait: 10 * 60 * 1000, // time for you to type the CVV and the purchase to finish
};

const clean = (text) => text.replace(/\s+/g, ' ').trim();
const show = (date) => date.toISOString().slice(0, 10);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const visible = (locator, timeout) =>
  locator.waitFor({ state: 'visible', timeout }).then(() => true, () => false);

function microsoftFrames(page) {
  return page.frames().filter((f) => /^https:\/\/([\w-]+\.)*(xbox|microsoft)\.com\//.test(f.url()));
}

async function extendRounds(page, rounds, price, options = {}) {
  const opt = { ...DEFAULTS, ...options };
  let account = null; // the management tab
  let date = null; // last known "Next charge on" date

  for (let n = 1; n <= rounds; n++) {
    console.log(`--- Round ${n} of ${rounds}`);
    if (await extendIsOffered(page, opt)) {
      console.log('The Extend button is already there, so nothing needs cancelling.');
      // Open the tab now: opening it later would take the focus while you type the CVV.
      account ??= await page.context().newPage();
    } else {
      account ??= await openAccountTab(page);
      date = (await readNextCharge(account, opt)) ?? date;
      console.log('Next charge date:', date ? show(date) : 'none shown');
      const cancelled = await cancelCrew(account, opt);
      await waitForExtend(page, cancelled, opt);
    }
    await pay(page, price, opt);
    date = await waitForActive(account, date, opt);
    console.log(`Round ${n} done. Next charge date: ${show(date)}`);
  }
  console.log(`All ${rounds} round(s) finished. Auto-renewal may be on again, so check it on the management page.`);
}

async function openAccountTab(page) {
  const manage = page.locator(MANAGE).first();
  if (await manage.isVisible()) {
    const [tab] = await Promise.all([
      page.waitForEvent('popup', { timeout: 10000 }).catch(() => null),
      manage.click({ timeout: 5000 }).catch(() => {}),
    ]);
    if (tab) {
      await tab.waitForLoadState('domcontentloaded').catch(() => {});
      return tab;
    }
  }
  return page.context().newPage();
}

// Opens the Subscriptions page and returns the title element of the Fortnite Crew row.
async function openServices(account, opt) {
  await account.goto(SERVICES_URL, { waitUntil: 'domcontentloaded' });
  const title = account.locator('[id^="drawerHeaderTitle"]').filter({ hasText: /^\s*Fortnite Crew\s*$/ }).first();
  if (await visible(title, opt.pageWait)) return title;
  if (new URL(account.url()).hostname === 'login.live.com') {
    console.log('Microsoft wants you to sign in again in the management tab. Do that by hand.');
    if (await visible(title, opt.signInWait)) return title;
  }
  throw new Stop('Could not find Fortnite Crew on the Subscriptions page.');
}

// The date in "Next charge on 1/25/2027" (the page is opened in en-US).
// Null when the row has no such text, which is how a cancelled subscription looks.
async function readNextCharge(account, opt) {
  const title = await openServices(account, opt);
  const read = () => title.evaluate((el) => {
    // Climb while the box still belongs to this one subscription.
    for (let box = el; box && box.querySelectorAll('[id^="drawerHeaderTitle"]').length <= 1; box = box.parentElement) {
      const match = box.textContent.match(/Next charge on\s+(\d{1,2})\/(\d{1,2})\/(\d{4})/i);
      if (match) return match.slice(1).map(Number);
    }
    return null;
  });
  let found = await read();
  if (!found) {
    await sleep(2000); // the row may still be loading
    found = await read();
  }
  return found && new Date(Date.UTC(found[2], found[0] - 1, found[1]));
}

// Both the button and the check carry Fortnite's own id, so another subscription is never cancelled.
const cancelButton = (account) => account.locator('button[data-bi-id="Fortnite-billing-cancel"]').first();

// Opens the saved manage page directly. False if there is no saved link or it no longer works.
async function openSavedManagePage(account, opt) {
  if (!fs.existsSync(opt.manageUrlFile)) return false;
  const url = fs.readFileSync(opt.manageUrlFile, 'utf8').trim();
  if (!url.startsWith('https://account.microsoft.com/')) return false;
  await account.goto(url, { waitUntil: 'domcontentloaded' });
  if (await visible(cancelButton(account), opt.cancelWait)) {
    console.log('Opened the saved manage page directly.');
    return true;
  }
  console.log('The saved manage page has no Cancel button, so going through Subscriptions.');
  return false;
}

// Subscriptions -> Fortnite Crew -> Manage, and saves the link for next time.
async function openManagePage(account, opt) {
  const title = await openServices(account, opt);
  const toggle = account.locator(`[role=button][aria-labelledby="${await title.getAttribute('id')}"]`).first();
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click({ timeout: 10000 });

  const drawer = account.locator(`[id="${await toggle.getAttribute('aria-controls')}"]`);
  const inDrawer = drawer.locator('button, a').filter({ hasText: /^\s*Manage\s*$/ }).first();
  const inRow = account.locator('button[data-bi-id="Fortnite-billing"]').first();
  const manage = (await visible(inDrawer, 8000)) ? inDrawer : inRow;
  if (!(await manage.isVisible())) {
    console.log('No "Manage" button for Fortnite Crew, so it is probably cancelled already. Going back to the Crew page.');
    return false;
  }
  await manage.click({ timeout: 10000 });
  if (!(await visible(cancelButton(account), opt.cancelWait))) {
    console.log('No "Cancel subscription" button, so it is probably cancelled already. Going back to the Crew page.');
    return false;
  }
  if (account.url().startsWith('https://account.microsoft.com/') && account.url() !== SERVICES_URL) {
    fs.writeFileSync(opt.manageUrlFile, account.url() + '\n');
    console.log('Saved the manage page link for next time.');
  }
  return true;
}

// Returns true if it cancelled, false if there was nothing to cancel or Microsoft refused.
async function cancelCrew(account, opt) {
  if (!(await openSavedManagePage(account, opt)) && !(await openManagePage(account, opt))) return false;
  const cancel = cancelButton(account);
  await cancel.click({ timeout: 10000 });

  const confirm = account.locator('#cancel-select-cancel');
  if (!(await visible(confirm, opt.cancelWait))) {
    console.log('Microsoft did not offer the cancel pop-up, so it is probably cancelled already. Going back to the Crew page.');
    return false;
  }
  await confirm.click({ timeout: 10000 });
  const gone = await confirm.waitFor({ state: 'hidden', timeout: opt.pageWait }).then(() => true, () => false);
  if (!gone) throw new Stop('The cancel pop-up is still open. Check in Chrome whether it was cancelled.');
  console.log('Cancelled, so the Extend button should appear.');
  return true;
}

async function extendIsOffered(page, opt) {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await visible(page.locator(`${MANAGE}, ${EXTEND}`).first(), opt.extendWait);
  return visible(page.locator(EXTEND).first(), opt.offerWait);
}

async function waitForExtend(page, cancelled, opt) {
  for (let i = 0; i < opt.extendTries; i++) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    if (await visible(page.locator(EXTEND).first(), opt.extendWait)) return;
  }
  throw new Stop(cancelled
    ? 'The Extend button did not appear. The subscription is cancelled now and will not renew.'
    : 'The subscription could not be cancelled and the Extend button did not appear. Nothing was paid.');
}

async function pay(page, price, opt) {
  await page.bringToFront();
  const extend = page.locator(EXTEND).first();
  const offered = clean(await extend.innerText());
  if (!offered.includes(price)) throw new Stop(`The Extend price is not ${price}: "${offered}". Nothing was paid.`);
  await extend.click({ timeout: 10000 });
  console.log('Clicked:', offered);

  const { frame, subscribe } = await findSubscribe(page, opt);
  const prices = (await frame.locator('[itemprop=price]').allInnerTexts()).map(clean);
  if (!prices.length || !prices.every((p) => p.includes(price))) {
    throw new Stop(`The checkout price is not ${price}: "${prices.join(' / ')}". Nothing was paid.`);
  }
  await subscribe.click({ timeout: 10000 }).catch(() => {
    throw new Stop('Clicking Suscribirse had a problem. Check in Chrome whether you were charged.');
  });
  console.log('Clicked: Suscribirse. Type your CVV in Chrome now.');
}

async function findSubscribe(page, opt) {
  const deadline = Date.now() + opt.checkoutWait;
  while (Date.now() < deadline) {
    for (const frame of microsoftFrames(page)) {
      const subscribe = frame.getByRole('button', { name: 'Suscribirse', exact: true }).first();
      if (await subscribe.isVisible().catch(() => false)) return { frame, subscribe };
    }
    await sleep(500);
  }
  throw new Stop('The checkout with the Suscribirse button did not appear. Nothing was paid.');
}

// A cancelled subscription shows no "Next charge on" date, so seeing one again, later than
// the last one we know, is the proof that the purchase went through.
async function waitForActive(account, before, opt) {
  const deadline = Date.now() + opt.dateWait;
  while (Date.now() < deadline) {
    await sleep(opt.datePoll);
    const now = await readNextCharge(account, opt).catch((err) => {
      if (err instanceof Stop) return null; // the row is missing for now; look again
      throw err;
    });
    if (now && (!before || now > before)) return now;
  }
  throw new Stop('Could not confirm the purchase. Check in Chrome whether you were charged before running again.');
}

module.exports = { DEFAULTS, extendRounds, microsoftFrames, Stop, MANAGE, EXTEND };
