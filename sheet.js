// Talks to sheet-script.gs inside the Google Sheet. The link and key come from .env.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Returns null when no sheet is set up, so the emails come from .env.
function connectSheet(env) {
  const url = env.SHEET_APP_URL?.trim();
  const key = env.SHEET_KEY?.trim();
  if (!url) return null;
  if (!key) throw new Error('Fill in SHEET_KEY in the .env file.');
  if (/docs\.google\.com/.test(url)) throw new Error('SHEET_APP_URL in .env must be the web app link, which ends in /exec, not the link of the sheet.');

  // Both requests can be repeated safely, so a short internet problem does not matter.
  async function ask(body) {
    for (let i = 1; ; i++) {
      let problem;
      let offline = true;
      try {
        const res = await fetch(url, {
          method: 'POST',
          body: JSON.stringify({ key, ...body }),
          signal: AbortSignal.timeout(40000),
        });
        const text = await res.text();
        if (text.trimStart().startsWith('{')) {
          const answer = JSON.parse(text);
          if (!answer.error) return answer;
          problem = answer.error;
          offline = false;
        } else {
          problem = 'Google did not answer as expected. Check SHEET_APP_URL in .env, and that the web app is open to "Anyone".';
        }
      } catch (err) {
        problem = err.cause?.code || err.message;
      }
      if (i === 5) throw Object.assign(new Error(`Google Sheet: ${problem}`), { offline });
      await sleep(i * 1000);
    }
  }

  return {
    list: async () => (await ask({ action: 'list' })).rows,
    // change: { status, error, purchases }, each only when it should change
    write: ({ row, email }, change) => ask({ action: 'write', row, email, ...change }),
  };
}

module.exports = { connectSheet };
