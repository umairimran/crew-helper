// Fortnite Crew extension helper.
//
// Opens the Crew page in a private Chrome session, like incognito: closing the window forgets
// the login. Until you are subscribed it keeps looking at the page and does whatever it calls for:
//   UNIRSE                        -> click it (again after the sign-in)
//   Microsoft's sign-in           -> enter the email, and the password from the sheet;
//                                    you type the code, or the password if the sheet has none
//   Xbox's first-time screens     -> "Save & continue", "Share additional data" + "Continue"
//   checkout without a saved card -> choose Visa/MasterCard; you fill in the card and address and
//                                    finish that first purchase
// Once you are subscribed, it runs the extension rounds (see rounds.js). In those it does click
// Suscribirse; you type the CVV.
//
//   node extend.js      buys 6 months in total; each one is a real charge
//   node extend.js 2    buys 2 (from 1 to 6)
//
// With SHEET_APP_URL in .env, the emails come from the Google Sheet, one after the other:
//   node extend.js      every row with an empty Status, 6 months each
//   node extend.js 3 5  only sheet row 5, 3 months, whatever its Status is
//   node extend.js test only the @example.com rows: goes to the password page, types the password
//                       without sending it, closes Chrome and writes "Done". Buys nothing.
//   node extend.js test 12  signs in with the email and password of sheet row 12 and stops there.
//                       Buys nothing and leaves the sheet as it is. Without a sheet, "test" does
//                       this with the first of EMAILS and PASSWORD in .env.
// Status:  Done      all its months are paid
//          Pending   being done now, or something went wrong. The next run tries it again and buys
//                    what is missing: 6 minus Purchases.
// If Error starts with CHECK, it is not sure whether the last payment went through. That row is
// skipped, so nothing is paid twice, until you check it, correct Purchases and empty the Error.
// Error says what went wrong. Purchases goes up after every confirmed payment. A problem with one
// email never stops the run. Closing Chrome skips to the next email; closing it for two emails in
// a row, or Ctrl+C in the terminal, stops the run.
//
// Without it, they come from EMAILS in .env, and "node extend.js 6 2" uses the 2nd one.
//
// A first purchase made in the same run counts as one of them. Months bought in earlier runs do not.
// Everything it prints also goes to run.log, with the time.
const fs = require('fs');
const path = require('path');
const { parseEnv } = require('util');
const { chromium } = require('playwright-core');
const config = require('./config.json');
const { AccountTab, dismissPopup, enterEmail, enterPassword, extendRounds, formOpen, microsoftFrames, NotPaid, onLogin, showPasswordBox, MANAGE, EXTEND, PASSWORD_BOX } = require('./rounds.js');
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

// Everything private is in .env, which never goes to GitHub:
//   SHEET_APP_URL, SHEET_KEY   the Google Sheet
//   EMAILS                     only used without a sheet; put a comma between them
//   PASSWORD                   only used without a sheet and with one email
function readSettings() {
  try {
    return parseEnv(fs.readFileSync(path.join(__dirname, '.env'), 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('There is no .env file in this folder.');
  }
}

const testing = process.argv[2] === 'test';
const total = testing ? 0 : Number(process.argv[2] ?? 6);
const isTestEmail = (email) => /@example\.com$/i.test(email);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits until the page shows that you are subscribed. Returns how many months were bought
// on the way (1 for a new subscription, else 0), or null if it never got there.
async function untilSubscribed(page, account, progress) {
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

  let deadline = Date.now() + (account.unattended ? account.opt.signInSheet : 30 * 60 * 1000); // time to sign in
  let formSince = 0;
  while (Date.now() < deadline && !page.isClosed()) {
    try {
      const host = new URL(page.url()).hostname;
      if (onLogin(page)) {
        needJoin = true; // the Crew page comes back with UNIRSE after the sign-in
        signedIn = true;
        activeAt = Date.now();
        if (await enterEmail(page, email)) say(account.password ? 'Email entered.' : 'Email entered. Type your password or code in Chrome.');
        await enterPassword(page, account.password);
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
                progress.paying = true;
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
      // You are adding a card: wait for that, up to an hour.
      if (!onLogin(page) && (await formOpen(page))) {
        formSince ||= Date.now();
        activeAt = Date.now();
        if (Date.now() - formSince < account.opt.paid) deadline = Math.max(deadline, Date.now() + 10 * 60 * 1000);
      } else {
        formSince = 0;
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
  if (!testing && (!Number.isInteger(total) || total < 1 || total > 6)) {
    throw new Error('Use a number of months from 1 to 6, for example: node extend.js 2');
  }
  const env = readSettings();
  const sheet = connectSheet(env);
  const emails = (env.EMAILS || '').split(',').map((e) => e.trim()).filter(Boolean);
  if (testing && (!sheet || process.argv[3] !== undefined)) {
    const entry = sheet
      ? (await sheet.list()).find((r) => r.row === Number(process.argv[3]))
      : { email: emails[0], password: env.PASSWORD };
    if (!entry?.email) throw new Error(sheet ? `There is no email in row ${process.argv[3]} of the sheet.` : 'Fill in EMAILS in the .env file.');
    if (!entry.password) throw new Error(sheet ? `There is no password in row ${process.argv[3]} of the sheet.` : 'Fill in PASSWORD in the .env file.');
    const result = await runAccount(entry.email, { password: entry.password, stayOpen: true, fullLogin: true });
    if (result.error) process.exitCode = 1;
    return;
  }
  await (sheet ? runSheet(sheet) : runList(emails, env.PASSWORD));
}

async function runList(emails, password) {
  if (!emails.length) throw new Error('Fill in SHEET_APP_URL (your Google Sheet) or EMAILS in the .env file.');
  const which = Number(process.argv[3] ?? 1); // counted from 1
  if (process.argv[3] === undefined ? emails.length > 1 : !(Number.isInteger(which) && which >= 1 && which <= emails.length)) {
    // Straight to the screen, so the addresses do not end up in run.log.
    process.stdout.write(emails.map((e, i) => `  ${i + 1}  ${e}\n`).join(''));
    throw new Error(`Say which email to use, from 1 to ${emails.length}. For example, for number 1: node extend.js ${total} 1`);
  }
  if (emails.length > 1) console.log(`Using email number ${which} of ${emails.length}.`);
  const result = await runAccount(emails[which - 1], { password: emails.length === 1 ? password : null, again: emails.length > 1 ? ` ${which}` : '', stayOpen: true });
  if (result.error) process.exitCode = 1;
}

// Without internet, or when Google does not answer, waits for it instead of giving up.
async function writeSurely(sheet, entry, change) {
  const last = Date.now() + 60 * 60 * 1000;
  for (;;) {
    try {
      return await sheet.write(entry, change);
    } catch (err) {
      if (!err.offline || Date.now() > last) throw err;
      console.error(`${err.message}. Trying again until it works.`);
      await sleep(10000);
    }
  }
}

async function runSheet(sheet) {
  // Test emails only in a test and real ones only in a real run, so neither marks the other as done.
  const rows = (await sheet.list()).filter((r) => isTestEmail(r.email) === testing);
  let todo;
  if (process.argv[3] !== undefined) {
    todo = rows.filter((r) => r.row === Number(process.argv[3]));
    if (!todo.length) throw new Error(`There is no email in row ${process.argv[3]} of the sheet.`);
  } else {
    // An email that is in the sheet twice is only done once.
    const first = (r) => rows.find((x) => x.email.toLowerCase() === r.email.toLowerCase()) === r;
    const ready = (status) => rows.filter((r) => r.status === status && first(r));
    todo = [...ready(''), ...ready('Pending').filter((r) => !/^CHECK/i.test(r.error))];
    const skipped = rows.filter((r) => !todo.includes(r) && r.status !== 'Done').map((r) => r.row);
    if (skipped.length) console.log(`Skipping row ${skipped.join(', ')}: check it by hand first (see Error), or the same email twice.`);
  }
  console.log(`${todo.length} email(s) to do from the Google Sheet, ${testing ? 'login test only' : `${total} month(s) each`}.`);

  const count = { Done: 0, Pending: 0 };
  let closedInARow = 0;
  for (const [i, entry] of todo.entries()) {
    console.log(`=== Email ${i + 1} of ${todo.length} (sheet row ${entry.row})`);
    // A row chosen by its number buys what you ask for, the others only what is still missing.
    const months = testing || process.argv[3] !== undefined ? total : total - entry.purchases;
    let result = { error: null };
    try {
      if (testing || months > 0) {
        // Before anything is bought: even if the PC turns off, this row is never started again by itself.
        await writeSurely(sheet, entry, { status: 'Pending', error: testing ? 'Test started' : 'CHECK if this was charged: started but not finished' });
        result = await runAccount(entry.email, {
          password: entry.password,
          months,
          again: ` ${entry.row}`,
          onBought: async (bought) => {
            const purchases = entry.purchases + bought;
            console.log(`Purchases in sheet row ${entry.row}: ${purchases}`);
            // Not fatal: the total is written once more at the end.
            await sheet.write(entry, { purchases }).catch((err) => console.error(err.message));
          },
        });
      }
      const change = { status: result.error ? 'Pending' : 'Done', error: result.error || '' };
      if (result.bought) change.purchases = entry.purchases + result.bought;
      await writeSurely(sheet, entry, change);
      console.log(`Sheet row ${entry.row}: ${change.status}`);
    } catch (err) {
      // Chrome did not start, or the sheet could not be reached. The row is not started again by itself.
      result = { ...result, error: result.error || err.message };
      console.error(`Problem with sheet row ${entry.row}, check it by hand: ${err.message.split('\n')[0]}`);
    }
    count[result.error ? 'Pending' : 'Done']++;
    if (result.error) process.exitCode = 1;
    closedInARow = result.closedEarly ? closedInARow + 1 : 0;
    if (closedInARow === 2) {
      console.log('You closed Chrome for two emails in a row, so the run ends here.');
      return;
    }
    if (closedInARow) console.log('Chrome was closed. Going on with the next email. Close it once more to stop the run.');
  }
  console.log(`No more emails to do. Done: ${count.Done}, Pending: ${count.Pending}.`);
}

// One account in its own private Chrome. With stayOpen, Chrome waits for you to close it at the end.
async function runAccount(email, { again, password, months = total, stayOpen = false, fullLogin = false, onBought }) {
  const result = { bought: 0, paying: false, error: null, closedEarly: false };
  let browser;
  for (let i = 1; !browser; i++) {
    try {
      browser = await chromium.launch({ channel: 'chrome', headless: false });
    } catch (err) {
      console.error('Chrome did not start:', err.message.split('\n')[0]);
      if (i === 3) return { ...result, error: 'Chrome did not start.' };
      await sleep(3000);
    }
  }
  result.onBought = () => onBought?.(result.bought);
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
      await (fullLogin ? testPassword(page, email, password) : testing ? testTyping(page, email, password) : run(page, email, password, { months, again, unattended: !stayOpen }, result));
    } catch (err) {
      result.error = err.message.split('\n')[0];
      result.closedEarly = isClosed || !browser.isConnected() || !context.pages().length;
      if (result.paying && !(err instanceof NotPaid)) result.error = `CHECK if this was charged: ${result.error}`;
      console.error('STOPPED:', result.error);
    }
    if (stayOpen) {
      if (!isClosed) console.log('Close the Chrome window when you are finished.');
      await closed;
    }
  } catch (err) {
    result.error ||= err.message.split('\n')[0];
  } finally {
    // A Chrome that hangs while closing must not hold up the next email.
    await Promise.race([browser.close().catch(() => {}), sleep(15000)]);
  }
  console.log('Chrome closed. The login from this session is gone.');
  return result;
}

// Gets to Microsoft's login page and types the email, without sending it.
async function testLogin(page, email) {
  const join = page.locator('button[data-m*=\'"id":"JoinButton"\']').first();
  const box = page.locator('#usernameEntry');
  for (let i = 1; i <= 3; i++) {
    try {
      await page.goto(config.url, { waitUntil: 'domcontentloaded' });
      await join.click({ timeout: 20000 });
      await box.waitFor({ timeout: 20000 });
      await box.fill(email, { timeout: 5000 });
      console.log('The login page is open and the email is typed in.');
      await sleep(1500); // long enough to see it
      return;
    } catch (err) {
      if (page.isClosed()) throw new Error('Chrome was closed.');
      console.log(`Try ${i} of 3 did not reach the login page: ${err.message.split('\n')[0]}`);
    }
  }
  throw new Error('The login page did not open.');
}

async function untilPasswordBox(page) {
  await page.locator('#usernameEntry').press('Enter', { timeout: 5000 });
  const deadline = Date.now() + 25000;
  while (!(await showPasswordBox(page).catch(() => false))) {
    if (page.isClosed()) throw new Error('Chrome was closed.');
    if (Date.now() > deadline) throw new Error(`The password box did not come up. ${await pageSays(page)}`);
    await sleep(500);
  }
}

async function pageSays(page) {
  const texts = await page.locator('h1, [role=heading], [role=alert]').filter({ visible: true }).allInnerTexts().catch(() => []);
  return `Microsoft's page says: "${texts.map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' / ') || 'nothing readable'}"`;
}

// For the test emails: up to the password page, where the password is typed but not sent.
async function testTyping(page, email, password) {
  await testLogin(page, email);
  if (!password) return;
  await untilPasswordBox(page);
  await page.locator(PASSWORD_BOX).first().fill(password, { timeout: 5000 });
  console.log('The password page is open and the password is typed in. Not sent.');
  await sleep(1500);
}

// Signs in for real and stops there: nothing is clicked after the password.
async function testPassword(page, email, password) {
  await testLogin(page, email);
  await untilPasswordBox(page);
  if (!(await enterPassword(page, password))) throw new Error(`The password could not be typed in. ${await pageSays(page)}`);
  await sleep(6000);
  if (page.isClosed()) throw new Error('Chrome was closed.');
  if (await page.locator(PASSWORD_BOX).first().isVisible().catch(() => false)) {
    throw new Error(`The password was sent, but the sign-in did not go on. ${await pageSays(page)}`);
  }
  console.log(onLogin(page) ? `TEST DONE: the password was entered. ${await pageSays(page)}` : 'TEST DONE: signed in. Nothing was bought.');
}

async function run(page, email, password, { months, again, unattended }, progress) {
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
  const account = new AccountTab(page.context(), email, password, unattended);
  const bought = await untilSubscribed(page, account, progress);
  if (bought === null) throw new Error(page.isClosed() ? 'Chrome was closed before you were subscribed.' : 'The sign-in or the first purchase was not finished in time.');
  if (bought) console.log(`The first month is bought. That is 1 of ${months}.`);
  progress.paying = false;
  progress.bought = bought;
  if (bought) await progress.onBought();
  try {
    await extendRounds(page, account, months - bought, config.price, config.url, progress);
    console.log(`Finished: ${months} of ${months} months bought. Auto-renewal may be on again, so check it on the management page.`);
  } catch (err) {
    const left = months - progress.bought;
    console.log(`Confirmed in this run: ${progress.bought} of ${months}. If the last payment did not go through, finish with: node extend.js ${left}${again}`);
    throw err;
  }
}

// A late error from a page that is already closed must not end the run.
process.on('unhandledRejection', (err) => console.error('Ignored:', String(err?.message || err).split('\n')[0]));

main().catch((err) => {
  console.error('Failed:', err.message);
  process.exitCode = 1;
});
