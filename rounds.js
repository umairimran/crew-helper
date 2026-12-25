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
// If that payment fails, you finish it by hand in Chrome and the script goes on by itself.

// Ways to reach the cancel button, tried in this order until one works.
const CANCEL_PAGES = [
  'https://account.microsoft.com/services/fortnite/details#billing', // has the "Cancel subscription" row
  'https://account.microsoft.com/services/fortnite/cancel?fref=billing-cancel', // where that row leads: the pop-up
  'https://account.microsoft.com/services?lang=en-US', // all subscriptions, with a Manage button
];
const MANAGE = '[data-m*=\'"id":"ManageButton"\']:visible';
const EXTEND = '[data-m*=\'"id":"ExtendButton"\']:visible';
const JOIN = '[data-m*=\'"id":"JoinButton"\']:visible';

const LOGIN = /^(login\.live\.com|account\.live\.com|login\.microsoftonline\.com)$/;
const CONFIRM = '#cancel-select-cancel, [role=dialog] button[aria-label="Cancel subscription"]';

class Stop extends Error {}
// Stopped while it is certain that nothing was charged in this round, so it can be tried again later.
class NotPaid extends Stop {}

const DEFAULTS = {
  look: 1000, // pause between looks
  click: 5000, // longest wait for one click
  settle: 5000, // Administrar can show up before Extender does
  stale: 20000, // reload a page after this long with nothing to do on it
  checkout: 30000, // for the checkout to open after Extender
  cancelRest: 60000, // after cancelling, give Extender this long before cancelling again
  signIn: 5 * 60 * 1000,
  signInSheet: 10 * 60 * 1000, // longest wait for you to sign in, when more emails are waiting
  round: 15 * 60 * 1000, // to get from the start of a round to Suscribirse
  paidPoll: 15000,
  paid: 60 * 60 * 1000, // to add a card, type the CVV and for the purchase to finish
  paidSheet: 10 * 60 * 1000, // with a Google Sheet, when no form is open that waits for you
  remind: 3 * 60 * 1000,
  checkoutTries: 5, // Extender clicked this often without a checkout: give up for now
};

const clean = (text) => text.replace(/\s+/g, ' ').trim();
const firstLine = (err) => err.message.split('\n')[0];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A frozen page never answers, so looking at it must have a limit too.
const soon = (promise, ms = 15000) => {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('The page is frozen.')), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
};
const isVisible = (locator) => soon(locator.first().isVisible()).catch(() => false);
const appears = (locator, timeout) =>
  locator.first().waitFor({ state: 'visible', timeout }).then(() => true, () => false);

const onLogin = (page) => URL.canParse(page.url()) && LOGIN.test(new URL(page.url()).hostname);

// Enters the email if Microsoft asks for it. Never over something already typed.
async function enterEmail(page, email) {
  const box = page.locator('#usernameEntry').first();
  if (!email || new URL(page.url()).hostname !== 'login.live.com' || !(await isVisible(box))) return false;
  if (await box.inputValue({ timeout: 2000 })) return false;
  await box.fill(email, { timeout: 5000 });
  await box.press('Enter', { timeout: 5000 });
  return true;
}

const PASSWORD_BOX = '#i0118, input[name="passwd"], input[type="password"]';

// Microsoft can offer to send a code first, with "Use your password" below it. Clicks that, never
// "Send code". Returns true when the password box is there.
async function showPasswordBox(page) {
  if (!onLogin(page)) return false;
  if (await isVisible(page.locator(PASSWORD_BOX))) return true;
  const usePassword = page.getByRole('button', { name: /^\s*(use (your|my) password( instead)?|us(a|ar|e) (la |tu |su |mi )?contraseña)\s*$/i }).first();
  if (await isVisible(usePassword)) {
    await usePassword.click({ timeout: 5000 });
    console.log('Clicked: Use your password');
    return appears(page.locator(PASSWORD_BOX), 5000);
  }
  return false;
}

// Enters the password once per tab, so a wrong one is never sent again and again.
const passwordAttempts = new WeakSet();

async function enterPassword(page, password) {
  if (!password || !onLogin(page)) return false;

  if (passwordAttempts.has(page)) return false;
  if (!(await showPasswordBox(page))) return false;

  const box = page.locator(PASSWORD_BOX).first();
  if (await box.inputValue()) return false;

  await box.fill(password, { timeout: 5000 });
  passwordAttempts.add(page);
  await box.press('Enter', { timeout: 5000 });
  console.log('Password submitted. If Microsoft wants a code or does not accept it, finish the sign-in in Chrome.');
  return true;
}

function microsoftFrames(page) {
  return page.frames().filter((f) => /^https:\/\/([\w-]+\.)*(xbox|microsoft)\.com\//.test(f.url()));
}

// True while the checkout has something for you to fill in, like a card, a CVV or the bank's own
// check. The page must not be refreshed then. Only looks, never types.
async function formOpen(page) {
  const fields = ['hidden', 'button', 'submit', 'checkbox', 'radio'].map((t) => `:not([type=${t}])`).join('');
  const wanted = `input${fields}, select, #displayId_credit_card_visa_mc, button:has-text("Agrega un método de pago")`;
  for (const frame of page.frames()) {
    // The Crew page itself has other fields, like the search box, so only its pop-ups count.
    const area = frame === page.mainFrame() ? frame.locator('[role=dialog], [aria-modal=true]') : frame.locator('body');
    if (await soon(area.locator(wanted).filter({ visible: true }).count(), 5000).catch(() => 0)) return true;
  }
  return false;
}

// Closes a pop-up that is in the way. Only presses buttons that say close or no.
async function dismissPopup(tab) {
  const close = tab
    .locator('[role=dialog], [role=alertdialog], [aria-modal=true]')
    .getByRole('button', { name: /^\s*(close|cerrar|dismiss|descartar|not now|ahora no|no,? thanks|no,? gracias)\s*$/i });
  if (await isVisible(close)) await close.first().click({ timeout: 2000 }).catch(() => {});
  else await tab.keyboard.press('Escape').catch(() => {});
}

// progress.bought is raised after each confirmed payment, so the caller knows where a run stopped.
async function extendRounds(page, account, rounds, price, crewUrl, progress) {
  const { opt } = account;
  const crew = { page };
  for (let n = 1; n <= rounds; n++) {
    console.log(`--- Round ${n} of ${rounds}`);
    await untilSubscribeClicked(crew, account, crewUrl, price, opt);
    progress.paying = true; // from here on a charge is possible until it is confirmed
    const date = await untilPaid(crew, account, crewUrl, opt);
    progress.paying = false;
    progress.bought++;
    await progress.onBought?.();
    console.log(`Round ${n} done: the payment went through.${date ? ` Next charge on ${date}.` : ''}`);
  }
}

// The Crew tab, opened again if it was closed or crashed while Chrome is still there.
async function crewTab(crew, context) {
  if (!crew.page.isClosed() && !crew.crashed) return false;
  if (!context.pages().length) throw new Stop('Chrome was closed.');
  const old = crew.page;
  crew.page = await context.newPage();
  crew.crashed = false;
  crew.watched = false;
  await old.close().catch(() => {});
  console.log('The Crew tab was closed, so it is opened again.');
  return true;
}

async function untilSubscribeClicked(crew, account, crewUrl, price, opt) {
  let deadline = Date.now() + opt.round;
  let loadedAt = 0; // 0 = the Crew page needs a (re)load
  let formSince = 0; // since when you have a form open in the checkout
  let signInUntil = 0; // how long to wait for you to sign in again
  const waitForSignIn = () => {
    signInUntil ||= Date.now() + (account.unattended ? opt.signInSheet : opt.paid);
    if (Date.now() > signInUntil) throw new NotPaid('Microsoft wanted a new sign-in and it was not finished in time. Nothing was paid in this round.');
    deadline = Date.now() + opt.round;
  };
  let refused = 0; // times the checkout did not open
  let checkoutUntil = 0; // while the checkout is opening, leave the Crew page alone
  let restUntil = 0; // while Extender is expected after cancelling
  let failures = 0; // clicks in a row that did not work
  let last = '';
  const say = (text) => {
    if (text !== last) console.log(text);
    last = text;
  };

  while (Date.now() < deadline) {
    if (await crewTab(crew, account.context)) loadedAt = 0;
    const { page } = crew;
    if (!crew.watched) {
      crew.watched = true;
      page.once('crash', () => {
        crew.crashed = true;
      });
    }
    try {
      if (!loadedAt) {
        await page.goto(crewUrl, { waitUntil: 'domcontentloaded' });
        loadedAt = Date.now();
        checkoutUntil = 0;
      }

      if (onLogin(page)) {
        // Signed out during the run. Leave the page alone while you type; this does not use up the round's time.
        say('Microsoft wants you to sign in again. Type your password or code in Chrome.');
        await enterEmail(page, account.email);
        await enterPassword(page, account.password);
        waitForSignIn();
        loadedAt = Date.now();
        checkoutUntil = 0;
        await sleep(opt.look);
        continue;
      }

      if (!account.signingIn) signInUntil = 0;

      if (await clickSubscribe(page, account, price, opt)) return;

      if (checkoutUntil && (await formOpen(page))) {
        formSince ||= Date.now();
        if (Date.now() - formSince > opt.paid) throw new NotPaid('The card was not added in time. Nothing was paid in this round.');
        say('Waiting for you: fill in the card in Chrome. I will not refresh the page, and go on when you are done.');
        checkoutUntil = Date.now() + opt.checkout;
        deadline = Date.now() + opt.round;
        await sleep(opt.look);
        continue;
      }
      formSince = 0;

      if (Date.now() < checkoutUntil) {
        // Still opening: only look for Suscribirse.
      } else if (checkoutUntil) {
        if (++refused >= opt.checkoutTries) {
          throw new NotPaid(`Microsoft did not open the purchase after ${refused} tries. Nothing was paid in this round.`);
        }
        console.log(`The purchase did not open (try ${refused} of ${opt.checkoutTries}). Refreshing the page.`);
        loadedAt = 0;
      } else if (await isVisible(page.locator(EXTEND))) {
        await clickBuy(page, EXTEND, price, opt);
        checkoutUntil = Date.now() + opt.checkout;
        failures = 0;
        last = '';
      } else if (Date.now() - loadedAt > opt.settle && (await isVisible(page.locator(JOIN)))) {
        say('Crew page shows UNIRSE: no subscription, or signed out. Clicking it.');
        await clickBuy(page, JOIN, price, opt);
        checkoutUntil = Date.now() + opt.checkout;
      } else if (Date.now() - loadedAt > opt.settle && Date.now() > restUntil && (await isVisible(page.locator(MANAGE)))) {
        say('Crew page shows only Administrar, so the subscription is active. Cancelling it.');
        if (await account.workOnCancel()) {
          restUntil = Date.now() + opt.cancelRest;
          loadedAt = 0;
          await page.bringToFront();
        } else if (account.signingIn) {
          waitForSignIn();
        } else if (Date.now() - loadedAt > opt.stale * 3) {
          loadedAt = 0; // have a fresh look at the Crew page now and then
        }
      } else if (Date.now() - loadedAt > Math.min(opt.stale, opt.settle * 2)) {
        say(Date.now() < restUntil ? 'Waiting for Extender. Reloading the Crew page.' : 'Nothing to click on the Crew page yet. Reloading it.');
        loadedAt = 0;
      }
    } catch (err) {
      if (err instanceof Stop) throw err;
      if (!page.isClosed() && !crew.crashed) {
        say(`Something was in the way, trying again: ${firstLine(err)}`);
        if (!checkoutUntil && !onLogin(page)) await dismissPopup(page);
        // Still in the way after two tries: a reload gets rid of most things.
        if (++failures >= 2) {
          failures = 0;
          loadedAt = 0;
        }
      }
    }
    await sleep(opt.look);
  }
  throw new NotPaid('Could not get to the payment in time. Nothing was paid in this round, but the subscription may be cancelled.');
}

async function clickBuy(page, selector, price, opt) {
  const buy = page.locator(selector).first();
  const offered = clean(await buy.innerText({ timeout: opt.click }));
  if (!/\d/.test(offered)) throw new Error('the price is still loading');
  if (!offered.includes(price)) throw new NotPaid(`The price on the Crew page is not ${price}: "${offered}". Nothing was paid.`);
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
      throw new NotPaid(`The checkout price is not ${price}: "${prices.join(' / ')}". Nothing was paid.`);
    }
    // Opening a tab later would take the focus while you type the CVV.
    await account.ensureOpen();
    await page.bringToFront();
    // A dry run first: if something covers the button this fails without clicking, so it is safe to retry.
    if (!(await subscribe.click({ trial: true, timeout: opt.click }).then(() => true, () => false))) return false;
    // Whatever happens to this click, it counts as clicked, so it can never be a second payment.
    await subscribe.click({ timeout: opt.click }).then(
      () => console.log('Clicked: Suscribirse. Type your CVV in Chrome now.'),
      () => console.log('Clicking Suscribirse had a problem. If Chrome still shows that button, click it yourself.'),
    );
    return true;
  }
  return false;
}

// Watches in the second tab, so the tab where you type the CVV is never touched. It never pays
// again by itself: a declined card or wrong CVV is yours to sort out in Chrome, and then it goes on.
async function untilPaid(crew, account, crewUrl, opt) {
  const last = Date.now() + opt.paid;
  const patience = Math.min(opt.paidSheet, opt.paid);
  let deadline = account.unattended ? Date.now() + patience : last;
  let remindAt = Date.now() + opt.remind;
  account.readings = 0;
  let offers = 0; // times in a row that Extender was still offered, which means not paid
  while (Date.now() < deadline) {
    await sleep(opt.paidPoll);
    const check = await account.checkPaid(crewUrl);
    if (check.paid) {
      account.forget();
      return check.date;
    }
    // You are still typing, so there is no hurry.
    if (!crew.page.isClosed() && (await formOpen(crew.page))) deadline = Math.min(last, Math.max(deadline, Date.now() + patience));
    offers = check.state === 'Extender' ? offers + 1 : 0;
    if (Date.now() > remindAt) {
      remindAt = Date.now() + opt.remind;
      console.log(`Not paid yet (the Crew page shows: ${check.state}). Finish the payment in Chrome. I will go on by myself after that.`);
    }
  }
  if (offers >= 3) throw new NotPaid('The payment did not go through. Extender is still offered.');
  throw new Stop('Could not confirm the payment. Check in Chrome whether you were charged before running again.');
}

// The second tab. Each call does one thing, picked from what the page shows at that moment.
class AccountTab {
  constructor(context, email, password, unattended = false, options = {}) {
    this.context = context;
    this.email = email;
    this.unattended = unattended; // more emails are waiting after this one
    this.password = password; // empty: you type it in Chrome
    this.opt = { ...DEFAULTS, ...options };
    this.tab = null;
    this.chargeDate = null; // last "Next charge on" date seen
    this.readings = 0;
    this.joinReadings = 0;
    this.signingIn = false;
    this.last = '';
    this.forget();
  }

  // Prints a line once, not on every look.
  say(text) {
    if (text !== this.last) console.log(text);
    this.last = text;
  }

  // The next cancel starts from a fresh page.
  forget() {
    this.progressAt = 0; // 0 = nothing useful open
    this.cancelClicks = 0;
    this.manageClicks = 0;
    this.nextPage = 0;
    this.failures = 0; // clicks in a row that did not work
    this.blocked = false; // something was in the way on one of the pages
  }

  async ensureOpen() {
    if (!this.tab || this.tab.isClosed() || this.crashed) {
      if (!this.context.pages().length) throw new Stop('Chrome was closed.');
      const old = this.tab;
      this.tab = await this.context.newPage();
      this.crashed = false;
      this.tab.once('crash', () => {
        this.crashed = true;
      });
      this.forget();
      await old?.close().catch(() => {});
    }
    return this.tab;
  }

  // Going to a #link that is already open does not load it again, so reload it then.
  async load(url) {
    if (this.tab.url() === url) await this.tab.reload({ waitUntil: 'domcontentloaded' });
    else await this.tab.goto(url, { waitUntil: 'domcontentloaded' });
  }

  async open() {
    const url = CANCEL_PAGES[this.nextPage];
    this.say(`Opening: ${url}`);
    this.cancelClicks = 0;
    await this.load(url);
    // Only now: a page that did not load, say without internet, has not had its turn.
    this.nextPage++;
    this.progressAt = Date.now();
  }

  // What the Crew page shows: 'Extender', 'UNIRSE', 'Administrar', or 'nothing' if it did not load.
  async readCrew(crewUrl) {
    const tab = await this.ensureOpen();
    await tab.goto(crewUrl, { waitUntil: 'domcontentloaded' });
    if (!(await appears(tab.locator(`${MANAGE}, ${EXTEND}, ${JOIN}`), this.opt.stale))) return 'nothing';
    if (await appears(tab.locator(EXTEND), this.opt.settle)) return 'Extender';
    return (await isVisible(tab.locator(JOIN))) ? 'UNIRSE' : 'Administrar';
  }

  // The date in "Next charge on 2/25/2027" on the open page, which only an active subscription has.
  async readChargeDate(wait) {
    const text = this.tab.getByText(/Next charge on\s+[\d/]+/i).first();
    if (!(await appears(text, wait))) return null;
    const match = (await text.innerText({ timeout: 2000 })).match(/Next charge on\s+([\d/]+)/i);
    return match && match[1];
  }

  // Paid = the Crew page has only Administrar left, and the subscription has a new charge date.
  // Without a readable date, three readings in a row, in case Extender was only slow to load.
  async checkPaid(crewUrl) {
    let state = 'nothing';
    try {
      const tab = await this.ensureOpen();
      if (onLogin(tab)) {
        // You are signing in here, so leave the page alone.
        await enterEmail(tab, this.email);
        await enterPassword(tab, this.password);
        return { paid: false, state: 'sign-in needed in the second tab' };
      }
      state = await this.readCrew(crewUrl);
      this.joinReadings = state === 'UNIRSE' ? this.joinReadings + 1 : 0;
      if (this.joinReadings >= 3) {
        // Signed out. UNIRSE leads to the sign-in; the payment button behind it is never clicked here.
        this.joinReadings = 0;
        console.log('Microsoft signed you out. Sign in again in the second tab, so the payment can be checked.');
        await tab.locator(JOIN).first().click({ timeout: this.opt.click });
        await tab.waitForURL((u) => LOGIN.test(u.hostname), { timeout: this.opt.stale, waitUntil: 'commit' });
        await tab.bringToFront();
        return { paid: false, state: 'sign-in needed in the second tab' };
      }
      if (state !== 'Administrar') {
        this.readings = 0;
        return { paid: false, state };
      }
      this.readings++;
      await this.load(CANCEL_PAGES[0]);
      const date = await this.readChargeDate(this.opt.settle);
      if (date && date !== this.chargeDate) {
        this.chargeDate = date;
        return { paid: true, date };
      }
    } catch (err) {
      if (err instanceof Stop) throw err;
      if (state !== 'Administrar') this.readings = 0; // a failed load says nothing; look again
    }
    return { paid: this.readings >= 3, state };
  }

  // Returns true when there is nothing left to cancel and the Crew page should be looked at again.
  async workOnCancel() {
    const { opt } = this;
    const tab = await this.ensureOpen();
    try {
      if (!this.progressAt) {
        if (this.nextPage === CANCEL_PAGES.length && this.blocked) {
          this.forget(); // no answer yet, only pop-ups: go through the pages again
          return false;
        }
        if (this.nextPage === CANCEL_PAGES.length) {
          console.log('There is nothing to cancel on any page. Checking the Crew page.');
          this.forget();
          return true;
        }
        await this.open();
      }
      await enterEmail(tab, this.email);
      await enterPassword(tab, this.password);
      const result = await this.act(tab);
      if (result === 'done') {
        this.forget();
        return true;
      }
      if (result === 'progress') {
        this.progressAt = Date.now();
        this.failures = 0;
      }
    } catch (err) {
      if (err instanceof Stop) throw err;
      if (tab.isClosed() || this.crashed) return false; // opened again on the next look
      this.say(`Something was in the way on the management page, trying again: ${firstLine(err)}`);
      // The cancel pop-up itself must stay open.
      if (!(await isVisible(tab.locator(CONFIRM)))) await dismissPopup(tab);
      // Still in the way after two tries: a reload gets rid of most things.
      if (this.progressAt) this.blocked = true;
      if (this.progressAt && ++this.failures >= 2) {
        this.failures = 0;
        this.cancelClicks = 0;
        await tab.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
      }
    }
    this.signingIn = !tab.isClosed() && onLogin(tab);
    if (this.signingIn && Date.now() - this.progressAt > opt.settle && !this.askedSignIn) {
      this.askedSignIn = true;
      console.log('Microsoft wants you to sign in again in the management tab. Do that by hand.');
      await tab.bringToFront().catch(() => {});
    }
    if (this.progressAt && Date.now() - this.progressAt > (this.signingIn ? opt.signIn : opt.stale)) this.progressAt = 0;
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
      this.chargeDate = (await this.readChargeDate(1000).catch(() => null)) || this.chargeDate;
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

module.exports = { AccountTab, DEFAULTS, dismissPopup, enterEmail, enterPassword, extendRounds, formOpen, microsoftFrames, NotPaid, onLogin, showPasswordBox, Stop, MANAGE, EXTEND, PASSWORD_BOX };
