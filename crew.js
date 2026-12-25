// Fortnite Crew helper: opens the store page in the months you choose,
// clicks the join button, and leaves the final purchase click to you.
//
//   node crew.js          run (only acts in months listed in config.json)
//   node crew.js --force  run now, whatever the month
//   node crew.js --check  test the page and button without your login
const { chromium } = require('playwright-core');

const config = require('./config.json');
const check = process.argv.includes('--check');
const force = process.argv.includes('--force');

const now = new Date();
const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

const onLogin = (url) => new URL(url).hostname === 'login.live.com';
const onStore = (url) => new URL(url).hostname === 'www.xbox.com' && url.includes('/games/store/');

async function clickJoin(page) {
  const button = page.locator('button').filter({ hasText: new RegExp(config.buttonText, 'i') }).first();
  await button.waitFor({ state: 'visible', timeout: 20000 });
  console.log('Button:', (await button.innerText()).replace(/\s+/g, ' ').trim());
  await button.click();
}

async function main() {
  if (!check && !force) {
    if (!config.months.includes(month)) {
      console.log(`${month} is not in config.json "months". Nothing to do.`);
      return;
    }
  }

  // Private session, like incognito: closing the window forgets the login.
  const browser = await chromium.launch({ channel: 'chrome', headless: check });
  const context = await browser.newContext(check ? {} : { viewport: null });
  const closed = new Promise((resolve) => {
    browser.once('disconnected', resolve);
    context.on('page', (p) => p.once('close', () => context.pages().length || resolve()));
  });

  try {
    const page = await context.newPage();
    await page.goto(config.url, { waitUntil: 'domcontentloaded' });
    await clickJoin(page);

    if (check) {
      await page.waitForURL((u) => onLogin(u.href), { timeout: 20000, waitUntil: 'commit' });
      console.log('CHECK OK: the button works and leads to the Microsoft sign-in page.');
      return;
    }

    const needsLogin = await page
      .waitForURL((u) => onLogin(u.href), { timeout: 10000, waitUntil: 'commit' })
      .then(() => true, () => false);
    if (needsLogin) {
      console.log('Sign in in the Chrome window. The script continues after that.');
      await page.waitForURL((u) => onStore(u.href), { timeout: 0, waitUntil: 'domcontentloaded' });
      await clickJoin(page).catch(() => console.log('Click the join button yourself if checkout is not open.'));
    }

    console.log('Check the price and card, then make the final click yourself.');
    console.log('Close the Chrome window when you are finished.');
    await closed;
    console.log('Chrome closed. The login from this session is gone.');
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('Failed:', err.message);
  process.exitCode = 1;
});
