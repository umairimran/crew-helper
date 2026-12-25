// Fortnite Crew extension helper.
//
// Opens the Crew page in a private Chrome session, like incognito: closing the window forgets
// the login. Until you are subscribed it keeps looking at the page and does whatever it calls for:
//   UNIRSE                        -> click it (again after the sign-in)
//   Microsoft's sign-in           -> enter the email from account.json; you type the password or code
//   Xbox's first-time screens     -> "Save & continue", "Share additional data" + "Continue"
//   checkout without a saved card -> choose Visa/MasterCard; you fill in the card and address and
//                                    finish that first purchase
// Once you are subscribed, it runs the extension rounds (see rounds.js). In those it does click
// Suscribirse; you type the CVV.
//
//   node extend.js      buys 6 months in total; each one is a real charge
//   node extend.js 2    buys 2 (from 1 to 6)
//   node extend.js 6 2  buys 6 on the 2nd email in account.json
// account.json holds as many emails as you like: { "emails": ["first@...", "second@..."] }
// One run is one account. With more than one email you always say which.
//
// With a sheet.json, the emails come from the Google Sheet instead, one after the other:
//   node extend.js      every row with an empty Status, 6 months each
//   node extend.js 3 5  only sheet row 5, 3 months, whatever its Status is
// A row gets "Not done" when it starts and "Done" when all its months are paid. Error says why not.
// Rows that say "Not done" are skipped, because some of their months may be paid already.
//
// A first purchase made in the same run counts as one of them. Months bought in earlier runs do not.
// Everything it prints also goes to run.log, with the time.
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const config = require('./config.json');
const { AccountTab, dismissPopup, enterEmail, extendRounds, microsoftFrames, onLogin, MANAGE, EXTEND } = require('./rounds.js');
const { connectSheet } = require('./sheet.js');

for (const kind of ['log', 'error']) {
  const print = console[kind].bind(console);
  console[kind] = (...args) => {
    print(...args);
    try {
      fs.appendFileSync(path.join(__dirname, 'run.log'), `${new Date().toLocaleString('sv')} ${args.join(' ')}\n`);
    } catch {} // a full or locked disk must not stop a run
  };
}

function readEmails() {
  let account;
  try {
    account = require('./account.json');
  } catch (err) {
    console.error(err.code === 'MODULE_NOT_FOUND'
      ? 'There is no account.json in this folder. You can go on, but you type the email yourself.'
      : 'account.json has a typing mistake, probably a missing quote or comma. You can go on, but you type the email yourself.');
    return [];
  }
  // "email" is the older form, with one address.
  return [account.emails ?? account.email ?? []].flat().map((e) => String(e).trim()).filter(Boolean);
}
const total = Number(process.argv[2] ?? 6);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits until the page shows that you are subscribed. Returns how many months were bought
// on the way (1 for a new subscription, else 0), or null if it never got there.
async function untilSubscribed(page, account) {
  const { email } = account;
  const isVisible = (locator) => locator.first().isVisible().catch(() => false);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const shareData = page.getByRole('radio', { name: 'Share additional data' });
  // The button's id in Xbox's own data; steadier than its class names or language.
  const join = page.locator('button[data-m*=\'"id":"JoinButton"\']').first();

  let needJoin = true;
  let joinSeenAt = 0;
  let signedIn = false;
  let activeAt = Date.now(); // last time there was something to do
  let checkAt = 0;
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
      if (onLogin(page)) {
        needJoin = true; // the Crew page comes back with UNIRSE after the sign-in
        signedIn = true;
        activeAt = Date.now();
        if (await enterEmail(page, email)) say('Email entered. Type your password or code in Chrome.');
      } else if (/(^|\.)(xbox|xboxlive)\.com$/.test(host)) {
        // Only on Xbox's own pages, so a similar button elsewhere is never clicked.
        if (await isVisible(page.locator(`${MANAGE}, ${EXTEND}`))) return bought;

        // The page does not always change by itself after the first purchase, and reloading it
        // could interrupt you, so look in the second tab now and then.
        if (bought && Date.now() > checkAt) {
          checkAt = Date.now() + account.opt.paidPoll;
          if ((await account.checkPaid(config.url)).paid) {
            account.forget();
            return bought;
          }
        }

        if (await isVisible(button('Save & continue'))) {
          joinSeenAt = 0;
          activeAt = Date.now();
          await button('Save & continue').click({ timeout: 5000 });
          say('Done: Save & continue');
        } else if (await isVisible(shareData)) {
          joinSeenAt = 0;
          activeAt = Date.now();
          if ((await shareData.getAttribute('aria-checked')) !== 'true') await shareData.click({ timeout: 5000 });
          await page.locator('[role=radio][aria-checked=true]', { hasText: 'Share additional data' }).waitFor({ timeout: 5000 });
          await button('Continue').click({ timeout: 5000 });
          say('Done: Share additional data + Continue');
        } else {
          for (const step of checkout) {
            if (!(await doCheckoutStep(page, step))) continue;
            checkout = checkout.slice(checkout.indexOf(step) + 1);
            needJoin = false; // the checkout is already open
            activeAt = Date.now();
            if (!checkout.length) say('Now fill in the card and address in Chrome yourself.');
            break;
          }
          if (needJoin && (await isVisible(join))) {
            joinSeenAt ||= Date.now();
            // After the sign-in, wait a little in case a setup screen is still loading.
            if (Date.now() - joinSeenAt > (signedIn ? 4000 : 500)) {
              const text = (await join.innerText({ timeout: 5000 })).replace(/\s+/g, ' ').trim();
              if (signedIn) {
                // Opened before the checkout, so it does not take the focus while you type the card.
                await account.ensureOpen();
                await page.bringToFront();
              }
              await join.click({ timeout: 5000 });
              needJoin = false;
              activeAt = Date.now();
              if (signedIn) {
                bought = 1; // this one opens the checkout of a new subscription
                checkAt = Date.now() + account.opt.paidPoll;
              }
              say(`Clicked: ${text}`);
            }
          } else {
            joinSeenAt = 0;
          }
        }
      }
      // Nothing to do for a while, and no purchase going on: start over from the Crew page.
      if (!bought && Date.now() - activeAt > account.opt.stale * 2) {
        say('Nothing is happening, so the Crew page is opened again.');
        activeAt = Date.now();
        needJoin = true;
        await page.goto(config.url, { waitUntil: 'domcontentloaded' });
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

const CHECKOUT_STEPS = [
  { name: 'Agrega un método de pago', selector: 'button:has-text("Agrega un método de pago")' },
  { name: 'Tarjeta de crédito o de débito (Visa/MasterCard)', selector: '#displayId_credit_card_visa_mc' },
];

// The checkout can sit in a frame inside the Xbox page, so look in every Microsoft frame.
// Returns true once the step is done; a step that fails throws and is tried again later.
async function doCheckoutStep(page, { name, selector }) {
  for (const frame of microsoftFrames(page)) {
    const target = frame.locator(selector).first();
    if (!(await target.isVisible().catch(() => false))) continue;
    await target.click({ timeout: 5000 });
    console.log('Done:', name);
    return true;
  }
  return false;
}

async function main() {
  if (!Number.isInteger(total) || total < 1 || total > 6) {
    throw new Error('Use a number of months from 1 to 6, for example: node extend.js 2');
  }
  const sheet = connectSheet();
  await (sheet ? runSheet(sheet) : runAccountFile());
}

async function runAccountFile() {
  const emails = readEmails();
  const which = Number(process.argv[3] ?? 1); // counted from 1
  if (process.argv[3] === undefined ? emails.length > 1 : !(Number.isInteger(which) && which >= 1 && which <= emails.length)) {
    // Straight to the screen, so the addresses do not end up in run.log.
    process.stdout.write(emails.map((e, i) => `  ${i + 1}  ${e}\n`).join(''));
    throw new Error(`Say which email to use, from 1 to ${emails.length}. For example, for number 1: node extend.js ${total} 1`);
  }
  if (emails.length > 1) console.log(`Using email number ${which} of ${emails.length}.`);
  const result = await runAccount(emails[which - 1], { again: emails.length > 1 ? ` ${which}` : '', stayOpen: true });
  if (result.error) process.exitCode = 1;
}

async function runSheet(sheet) {
  const rows = await sheet.list();
  let todo;
  if (process.argv[3] !== undefined) {
    todo = rows.filter((r) => r.row === Number(process.argv[3]));
    if (!todo.length) throw new Error(`There is no email in row ${process.argv[3]} of the sheet.`);
  } else {
    // An email that is in the sheet twice is only done once.
    const first = (r) => rows.find((x) => x.email.toLowerCase() === r.email.toLowerCase()) === r;
    todo = rows.filter((r) => !r.status && first(r));
    const skipped = rows.filter((r) => !todo.includes(r) && r.status !== 'Done').map((r) => r.row);
    if (skipped.length) console.log(`Skipping row ${skipped.join(', ')}: "Not done" from before, or the same email twice.`);
  }
  console.log(`${todo.length} email(s) to do from the Google Sheet, ${total} month(s) each.`);

  for (const [i, entry] of todo.entries()) {
    console.log(`=== Email ${i + 1} of ${todo.length} (sheet row ${entry.row})`);
    // Before anything is bought: even if the PC turns off, this row is never started again by itself.
    await sheet.write(entry, 'Not done', 'Started but not finished');
    const result = await runAccount(entry.email, {
      again: ` ${entry.row}`,
      onResult: async ({ error, bought }) => {
        if (error) await sheet.write(entry, 'Not done', `${error} (${bought} of ${total} months confirmed)`);
        else await sheet.write(entry, 'Done');
        console.log(`Sheet row ${entry.row}: ${error ? 'Not done' : 'Done'}`);
      },
    });
    if (result.error) process.exitCode = 1;
    if (result.closedEarly) {
      console.log('You closed Chrome before this email was finished, so the run ends here.');
      return;
    }
  }
  console.log('No more emails to do.');
}

// One account in its own private Chrome. Chrome stays open after a problem, so you can see what
// happened, and with stayOpen also after success.
async function runAccount(email, { again, stayOpen = false, onResult = async () => {} }) {
  const browser = await chromium.launch({ channel: 'chrome', headless: false });
  const result = { bought: 0, error: null, closedEarly: false };
  try {
    const context = await browser.newContext({ viewport: null });
    let isClosed = false;
    // Finished when the last tab is closed, or Chrome itself goes away.
    const closed = new Promise((resolve) => {
      browser.once('disconnected', resolve);
      context.on('page', (p) => p.once('close', () => context.pages().length || resolve()));
    }).then(() => {
      isClosed = true;
    });
    const page = await context.newPage();
    try {
      await run(page, email, again, result);
    } catch (err) {
      result.error = err.message.split('\n')[0];
      result.closedEarly = isClosed || !browser.isConnected() || !context.pages().length;
      console.error('STOPPED:', result.error);
    }
    await onResult(result);
    if (result.error || stayOpen) {
      if (!isClosed) console.log(stayOpen ? 'Close the Chrome window when you are finished.' : 'Look at Chrome, then close it to go on with the next email.');
      await closed;
    }
  } finally {
    await browser.close();
  }
  console.log('Chrome closed. The login from this session is gone.');
  return result;
}

async function run(page, email, again, progress) {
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
  const account = new AccountTab(page.context(), email);
  const bought = await untilSubscribed(page, account);
  if (bought === null) throw new Error(page.isClosed() ? 'Chrome was closed before you were subscribed.' : 'Waited 30 minutes for the sign-in or the first purchase.');
  if (bought) console.log(`The first month is bought. That is 1 of ${total}.`);
  progress.bought = bought;
  try {
    await extendRounds(page, account, total - bought, config.price, config.url, progress);
    console.log(`Finished: ${total} of ${total} months bought. Auto-renewal may be on again, so check it on the management page.`);
  } catch (err) {
    const left = total - progress.bought;
    console.log(`Confirmed in this run: ${progress.bought} of ${total}. If the last payment did not go through, finish with: node extend.js ${left}${again}`);
    throw err;
  }
}

main().catch((err) => {
  console.error('Failed:', err.message);
  process.exitCode = 1;
});
