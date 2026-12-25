// The repeating part, written as a watcher instead of a list of steps. It keeps looking at
// the open pages and does whatever they call for:
//
//   Crew page:        checkout open -> Suscribirse (you type the CVV)
//                     Extender      -> click it
//                     UNIRSE        -> not subscribed any more, so click that instead
//                     only Administrar -> the subscription is active, so cancel it:
//   Cancel page:      pop-up -> confirm / "Cancel subscription" row -> click
//                     (opened by its link; Subscriptions -> Manage is only the backup)
//
// A click that fails or is covered by a pop-up is logged, the pop-up is closed, and the pages
// are looked at again. The one thing never repeated is Suscribirse: once per round, at most.
// Ways to reach the cancel button, tried in this order until one works.
const CANCEL_PAGES = [
  'https://account.microsoft.com/services/fortnite/details#billing', // has the "Cancel subscription" row
  'https://account.microsoft.com/services/fortnite/cancel?fref=billing-cancel', // where that row leads: the pop-up
  'https://account.microsoft.com/services?lang=en-US', // all subscriptions, with a Manage button
];
const MANAGE = '[data-m*=\'"id":"ManageButton"\']:visible';
const EXTEND = '[data-m*=\'"id":"ExtendButton"\']:visible';
const JOIN = '[data-m*=\'"id":"JoinButton"\']:visible';

const CONFIRM = '#cancel-select-cancel, [role=dialog] button[aria-label="Cancel subscription"]';

class Stop extends Error {}

const DEFAULTS = {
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
        await clickBuy(page, EXTEND, price, opt);
        checkoutUntil = Date.now() + opt.checkout;
        last = '';
      } else if (Date.now() - loadedAt > opt.settle && (await isVisible(page.locator(JOIN)))) {
        say('Crew page shows UNIRSE, so there is no subscription to extend. Buying it first.');
        await clickBuy(page, JOIN, price, opt);
        checkoutUntil = Date.now() + opt.checkout;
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

async function clickBuy(page, selector, price, opt) {
  const buy = page.locator(selector).first();
  const offered = clean(await buy.innerText({ timeout: opt.click }));
  if (!/\d/.test(offered)) throw new Error('the price is still loading');
  if (!offered.includes(price)) throw new Stop(`The price on the Crew page is not ${price}: "${offered}". Nothing was paid.`);
  await buy.click({ timeout: opt.click });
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
    this.manageClicks = 0;
    this.nextPage = 0;
  }

  async ensureOpen() {
    if (!this.tab || this.tab.isClosed()) {
      this.tab = await this.context.newPage();
      this.forget();
    }
    return this.tab;
  }

  async open() {
    const url = CANCEL_PAGES[this.nextPage++];
    console.log('Opening:', url);
    this.cancelClicks = 0;
    this.progressAt = Date.now();
    // Going to a #link that is already open does not load it again, so reload it then.
    if (this.tab.url() === url) await this.tab.reload({ waitUntil: 'domcontentloaded' });
    else await this.tab.goto(url, { waitUntil: 'domcontentloaded' });
  }

  // Returns true when there is nothing left to cancel and the Crew page should be looked at again.
  async workOnCancel() {
    const { opt } = this;
    const tab = await this.ensureOpen();
    try {
      if (!this.progressAt) {
        if (this.nextPage === CANCEL_PAGES.length) {
          console.log('There is nothing to cancel on any page. Checking the Crew page.');
          this.forget();
          return true;
        }
        await this.open();
      }
      const result = await this.act(tab);
      if (result === 'done') {
        this.forget();
        return true;
      }
      if (result === 'progress') this.progressAt = Date.now();
    } catch (err) {
      if (tab.isClosed()) return false; // opened again on the next look
      console.log('Something was in the way on the management page, trying again:', firstLine(err));
      // The cancel pop-up itself must stay open.
      if (!(await isVisible(tab.locator(CONFIRM)))) await dismissPopup(tab);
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
    // "Are you sure you want to cancel?" Only trusted on Fortnite's own pages or after our own
    // click on Fortnite's row, so another subscription is never cancelled.
    const onFortnite = tab.url().startsWith('https://account.microsoft.com/services/fortnite/');
    const confirm = tab.locator(CONFIRM).first();
    if ((onFortnite || this.cancelClicks) && (await isVisible(confirm))) {
      await confirm.click({ timeout: opt.click });
      console.log('Clicked: Cancel subscription in the "Are you sure" pop-up');
      await confirm.waitFor({ state: 'hidden', timeout: opt.stale });
      console.log('Cancelled. Going back to the Crew page for Extender.');
      return 'done';
    }

    // The whole row is the button. It carries Fortnite's own id, so another subscription is never cancelled.
    const cancel = tab.locator('[data-bi-id="Fortnite-billing-cancel"]').filter({ visible: true }).first();
    if (await isVisible(cancel)) {
      if (this.cancelClicks >= 3) {
        console.log('Microsoft does not let it cancel, so it is probably cancelled already. Checking the Crew page.');
        return 'done';
      }
      // A different way each time, in case the page ignores one: mouse, keyboard, then the button inside.
      const way = this.cancelClicks++;
      if (way === 0) await cancel.getByText('Cancel subscription', { exact: true }).last().click({ timeout: opt.click });
      else if (way === 1) await cancel.press('Enter', { timeout: opt.click });
      else await cancel.evaluate((el) => (el.querySelector('button') || el).click());
      console.log(`Clicked: Cancel subscription (Fortnite Crew)${way ? `, way ${way + 1}` : ''}`);
      await appears(confirm, opt.settle);
      return 'progress';
    }

    const title = tab.locator('[id^="drawerHeaderTitle"]').filter({ hasText: /^\s*Fortnite Crew\s*$/ }).first();
    if (!(await isVisible(title))) return 'nothing';

    // Found by its text, because the button's own labels change once the row is open.
    // The box is the smallest one around the title with a "Manage" in it, and it must hold
    // no other subscription's title.
    const card = title.locator('xpath=ancestor::*[.//*[normalize-space()="Manage"]][1]');
    const alone = (await card.count()) && (await card.locator('[id^="drawerHeaderTitle"]').count()) === 1;
    const manage = card.getByText('Manage', { exact: true }).filter({ visible: true }).first();
    if (alone && (await isVisible(manage))) return this.clickManage(tab, manage, cancel);

    // Not shown yet: open the row and look again next time.
    const toggle = tab.locator(`[role=button][aria-labelledby="${await title.getAttribute('id')}"]`).first();
    if ((await isVisible(toggle)) && (await toggle.getAttribute('aria-expanded')) === 'false') {
      await toggle.click({ timeout: opt.click });
      console.log('Opened the Fortnite Crew row.');
    } else if (!this.toldNoManage) {
      this.toldNoManage = true;
      console.log('Fortnite Crew is on the page, but there is no Manage button yet.');
    }
    return 'nothing';
  }

  async clickManage(tab, manage, cancel) {
    // The page can ignore a click while it is still loading, so take turns between three ways.
    const way = this.manageClicks++ % 3;
    const popup = tab.waitForEvent('popup', { timeout: this.opt.settle }).catch(() => null);
    if (way === 0) await manage.click({ timeout: this.opt.click });
    else if (way === 1) await manage.locator('xpath=ancestor-or-self::*[self::button or self::a or @role="button" or @role="link"][1]').press('Enter', { timeout: this.opt.click });
    else await manage.evaluate((el) => el.click());
    console.log(`Clicked: Manage (Fortnite Crew)${way ? `, way ${way + 1}` : ''}`);
    if (await appears(cancel, this.opt.settle)) return 'progress';
    const opened = await popup;
    if (opened) this.tab = opened; // it opened in a new tab, so go on there
    // Without a Cancel button this is no progress, so the page goes stale and is opened again.
    return 'nothing';
  }
}

module.exports = { DEFAULTS, extendRounds, microsoftFrames, dismissPopup, Stop, MANAGE, EXTEND };
