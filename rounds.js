// The repeating part, written as a watcher instead of a list of steps. It keeps looking at
// the open pages and does whatever they call for:
//
//   Crew page:        checkout open -> Suscribirse (you type the CVV)
//                     Extender      -> click it
//                     only Administrar -> the subscription is active, so cancel it:
//   Management page:  confirm pop-up -> confirm / Cancel button -> click / Manage -> click
//
// A click that fails or is covered by a pop-up is logged, the pop-up is closed, and the pages
// are looked at again. The one thing never repeated is Suscribirse: once per round, at most.
const fs = require('fs');
const path = require('path');

const SERVICES_URL = 'https://account.microsoft.com/services?lang=en-US';
const MANAGE = '[data-m*=\'"id":"ManageButton"\']:visible';
const EXTEND = '[data-m*=\'"id":"ExtendButton"\']:visible';

class Stop extends Error {}

const DEFAULTS = {
  // Link of the page with the Cancel button, saved the first time. Kept out of Git: it may identify you.
  manageUrlFile: path.join(__dirname, 'manage-url.txt'),
  look: 1000, // pause between looks
  click: 5000, // longest wait for one click
  settle: 5000, // Administrar can show up before Extender does
  stale: 20000, // reload a page after this long with nothing to do on it
  checkout: 30000, // for the checkout to open after Extender
  cancelRest: 60000, // after cancelling, give Extender this long before cancelling again
  signIn: 5 * 60 * 1000,
  round: 15 * 60 * 1000, // to get from the start of a round to Suscribirse
  paidPoll: 15000,
  paid: 10 * 60 * 1000, // to type the CVV and for the purchase to finish
};

const clean = (text) => text.replace(/\s+/g, ' ').trim();
const firstLine = (err) => err.message.split('\n')[0];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isVisible = (locator) => locator.first().isVisible().catch(() => false);
const appears = (locator, timeout) =>
  locator.first().waitFor({ state: 'visible', timeout }).then(() => true, () => false);

function microsoftFrames(page) {
  return page.frames().filter((f) => /^https:\/\/([\w-]+\.)*(xbox|microsoft)\.com\//.test(f.url()));
}

// Closes a pop-up that is in the way. Only presses buttons that say close or no.
async function dismissPopup(tab) {
  const close = tab
    .locator('[role=dialog], [role=alertdialog], [aria-modal=true]')
    .getByRole('button', { name: /^\s*(close|cerrar|dismiss|descartar|not now|ahora no|no,? thanks|no,? gracias)\s*$/i });
  if (await isVisible(close)) await close.first().click({ timeout: 2000 }).catch(() => {});
  else await tab.keyboard.press('Escape').catch(() => {});
}

async function extendRounds(page, rounds, price, options = {}) {
  const opt = { ...DEFAULTS, ...options };
  const crewUrl = page.url();
  const account = new AccountTab(page.context(), opt);
  for (let n = 1; n <= rounds; n++) {
    console.log(`--- Round ${n} of ${rounds}`);
    await untilSubscribeClicked(page, account, crewUrl, price, opt);
    await untilPaid(page, account, crewUrl, opt);
    console.log(`Round ${n} done: the payment went through.`);
  }
  console.log(`All ${rounds} round(s) finished. Auto-renewal may be on again, so check it on the management page.`);
}

async function untilSubscribeClicked(page, account, crewUrl, price, opt) {
  const deadline = Date.now() + opt.round;
  let loadedAt = 0; // 0 = the Crew page needs a (re)load
  let checkoutUntil = 0; // while the checkout is opening, leave the Crew page alone
  let restUntil = 0; // while Extender is expected after cancelling
  let last = '';
  const say = (text) => {
    if (text !== last) console.log(text);
    last = text;
  };

  while (Date.now() < deadline) {
    if (page.isClosed()) throw new Stop('The Crew page was closed.');
    try {
      if (!loadedAt) {
        await page.goto(crewUrl, { waitUntil: 'domcontentloaded' });
        loadedAt = Date.now();
        checkoutUntil = 0;
      }

      if (await clickSubscribe(page, account, price, opt)) return;

      if (Date.now() < checkoutUntil) {
        // Still opening: only look for Suscribirse.
      } else if (checkoutUntil) {
        say('The checkout did not open. Reloading the Crew page.');
        loadedAt = 0;
      } else if (await isVisible(page.locator(EXTEND))) {
        await clickExtend(page, price, opt);
        checkoutUntil = Date.now() + opt.checkout;
        last = '';
      } else if (Date.now() - loadedAt > opt.settle && Date.now() > restUntil && (await isVisible(page.locator(MANAGE)))) {
        say('Crew page shows only Administrar, so the subscription is active. Cancelling it.');
        if (await account.workOnCancel()) {
          restUntil = Date.now() + opt.cancelRest;
          loadedAt = 0;
          await page.bringToFront();
        } else if (Date.now() - loadedAt > opt.stale * 3) {
          loadedAt = 0; // have a fresh look at the Crew page now and then
        }
      } else if (Date.now() - loadedAt > Math.min(opt.stale, opt.settle * 2)) {
        say('Waiting for Extender. Reloading the Crew page.');
        loadedAt = 0;
      }
    } catch (err) {
      if (err instanceof Stop) throw err;
      if (page.isClosed()) throw new Stop('The Crew page was closed.');
      say(`Something was in the way, trying again: ${firstLine(err)}`);
      if (!checkoutUntil) await dismissPopup(page);
      if (loadedAt && Date.now() - loadedAt > opt.stale) loadedAt = 0;
    }
    await sleep(opt.look);
  }
  throw new Stop('Could not get to the payment in time. Nothing was paid in this round, but the subscription may be cancelled.');
}

async function clickExtend(page, price, opt) {
  const extend = page.locator(EXTEND).first();
  const offered = clean(await extend.innerText({ timeout: opt.click }));
  if (!/\d/.test(offered)) throw new Error('the price is still loading');
  if (!offered.includes(price)) throw new Stop(`The Extend price is not ${price}: "${offered}". Nothing was paid.`);
  await extend.click({ timeout: opt.click });
  console.log('Clicked:', offered);
}

// Returns true once Suscribirse has been clicked. This is the click that can charge the card.
async function clickSubscribe(page, account, price, opt) {
  for (const frame of microsoftFrames(page)) {
    const subscribe = frame.getByRole('button', { name: 'Suscribirse', exact: true }).first();
    if (!(await isVisible(subscribe))) continue;

    const prices = (await frame.locator('[itemprop=price]').allInnerTexts()).map(clean).filter(Boolean);
    if (!prices.length) return false; // still loading
    if (!prices.every((p) => p.includes(price))) {
      throw new Stop(`The checkout price is not ${price}: "${prices.join(' / ')}". Nothing was paid.`);
    }
    // Opening a tab later would take the focus while you type the CVV.
    await account.ensureOpen();
    await page.bringToFront();
    // A dry run first: if something covers the button this fails without clicking, so it is safe to retry.
    if (!(await subscribe.click({ trial: true, timeout: opt.click }).then(() => true, () => false))) return false;
    await subscribe.click({ timeout: opt.click }).catch(() => {
      throw new Stop('Clicking Suscribirse had a problem. Check in Chrome whether you were charged.');
    });
    console.log('Clicked: Suscribirse. Type your CVV in Chrome now.');
    return true;
  }
  return false;
}

// Paid = Extender is gone from the Crew page and only Administrar is left. Checked in the second
// tab, so the tab where you type the CVV is never touched. Two readings in a row are needed, in
// case Extender was only slow to load once.
async function untilPaid(page, account, crewUrl, opt) {
  const deadline = Date.now() + opt.paid;
  let active = 0;
  while (Date.now() < deadline) {
    await sleep(opt.paidPoll);
    if (page.isClosed()) throw new Stop('Chrome was closed before the payment was confirmed. Check whether you were charged.');
    try {
      const tab = await account.ensureOpen();
      await tab.goto(crewUrl, { waitUntil: 'domcontentloaded' });
      const loaded = await appears(tab.locator(`${MANAGE}, ${EXTEND}`), opt.stale);
      active = loaded && !(await appears(tab.locator(EXTEND), opt.settle)) ? active + 1 : 0;
    } catch {
      active = 0; // a failed load says nothing; look again
    }
    if (active === 2) {
      account.forget();
      return;
    }
  }
  throw new Stop('Could not confirm the payment. Check in Chrome whether you were charged before running again.');
}

// The second tab. Each call does one thing, picked from what the page shows at that moment.
class AccountTab {
  constructor(context, opt) {
    this.context = context;
    this.opt = opt;
    this.tab = null;
    this.forget();
  }

  // The next cancel starts from a fresh page.
  forget() {
    this.progressAt = 0; // 0 = nothing useful open
    this.cancelClicks = 0;
    this.trySaved = true;
  }

  async ensureOpen() {
    if (!this.tab || this.tab.isClosed()) {
      this.tab = await this.context.newPage();
      this.forget();
    }
    return this.tab;
  }

  savedUrl() {
    if (!fs.existsSync(this.opt.manageUrlFile)) return null;
    const url = fs.readFileSync(this.opt.manageUrlFile, 'utf8').trim();
    return url.startsWith('https://account.microsoft.com/') ? url : null;
  }

  // Switches between the saved link and the Subscriptions page, so a dead link is no problem.
  async open() {
    const saved = this.trySaved && this.savedUrl();
    this.trySaved = !this.trySaved;
    this.cancelClicks = 0;
    this.progressAt = Date.now();
    console.log(saved ? 'Opening the saved manage page.' : 'Opening the Subscriptions page.');
    await this.tab.goto(saved || SERVICES_URL, { waitUntil: 'domcontentloaded' });
  }

  // Returns true when there is nothing left to cancel and the Crew page should be looked at again.
  async workOnCancel() {
    const { opt } = this;
    const tab = await this.ensureOpen();
    try {
      if (!this.progressAt) await this.open();
      const result = await this.act(tab);
      if (result === 'done') {
        this.forget();
        return true;
      }
      if (result === 'progress') this.progressAt = Date.now();
    } catch (err) {
      if (tab.isClosed()) return false; // opened again on the next look
      console.log('Something was in the way on the management page, trying again:', firstLine(err));
      await dismissPopup(tab);
    }
    const signingIn = !tab.isClosed() && /(^|\.)login\./.test(new URL(tab.url()).hostname);
    if (signingIn && Date.now() - this.progressAt > opt.settle && !this.askedSignIn) {
      this.askedSignIn = true;
      console.log('Microsoft wants you to sign in again in the management tab. Do that by hand.');
    }
    if (Date.now() - this.progressAt > (signingIn ? opt.signIn : opt.stale)) this.progressAt = 0;
    return false;
  }

  async act(tab) {
    const { opt } = this;
    // Only trusted after our own click on Fortnite's Cancel button, never for another subscription.
    const confirm = tab.locator('#cancel-select-cancel').first();
    if (this.cancelClicks && (await isVisible(confirm))) {
      await confirm.click({ timeout: opt.click });
      await confirm.waitFor({ state: 'hidden', timeout: opt.stale });
      console.log('Cancelled. Going back to the Crew page for Extender.');
      return 'done';
    }

    const cancel = tab.locator('button[data-bi-id="Fortnite-billing-cancel"]').first();
    if (await isVisible(cancel)) {
      if (this.cancelClicks >= 2) {
        console.log('Microsoft does not let it cancel, so it is probably cancelled already. Checking the Crew page.');
        return 'done';
      }
      this.saveUrl(tab.url());
      await cancel.click({ timeout: opt.click });
      this.cancelClicks++;
      console.log('Clicked: Cancel subscription (Fortnite Crew)');
      await appears(confirm, opt.settle);
      return 'progress';
    }

    const title = tab.locator('[id^="drawerHeaderTitle"]').filter({ hasText: /^\s*Fortnite Crew\s*$/ }).first();
    if (!(await isVisible(title))) return 'nothing';
    const toggle = tab.locator(`[role=button][aria-labelledby="${await title.getAttribute('id')}"]`).first();
    if (await isVisible(toggle)) {
      if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click({ timeout: opt.click });
      const drawer = tab.locator(`[id="${await toggle.getAttribute('aria-controls')}"]`);
      const inDrawer = drawer.locator('button, a').filter({ hasText: /^\s*Manage\s*$/ }).first();
      if (await appears(inDrawer, 3000)) return this.clickManage(inDrawer, cancel);
    }
    const inRow = tab.locator('button[data-bi-id="Fortnite-billing"]').first();
    if (await isVisible(inRow)) return this.clickManage(inRow, cancel);
    return 'nothing';
  }

  async clickManage(button, cancel) {
    await button.click({ timeout: this.opt.click });
    console.log('Clicked: Manage (Fortnite Crew)');
    // Without a Cancel button this is no progress, so the page goes stale and is opened again.
    return (await appears(cancel, this.opt.settle)) ? 'progress' : 'nothing';
  }

  saveUrl(url) {
    if (!url.startsWith('https://account.microsoft.com/') || url === SERVICES_URL || url === this.savedUrl()) return;
    fs.writeFileSync(this.opt.manageUrlFile, url + '\n');
    console.log('Saved the manage page link for next time.');
  }
}

module.exports = { DEFAULTS, extendRounds, microsoftFrames, dismissPopup, Stop, MANAGE, EXTEND };
