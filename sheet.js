// Talks to sheet-script.gs inside the Google Sheet. sheet.json (private) holds { "url", "key" }.
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, 'sheet.json');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Returns null when no sheet is set up, so the emails come from account.json.
function connectSheet() {
  if (!fs.existsSync(file)) return null;
  let set;
  try {
    set = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('sheet.json has a typing mistake, probably a missing quote or comma.');
  }
  if (!set.url) throw new Error('Paste the web app link from Google into sheet.json, as "url".');

  // Both requests can be repeated safely, so a short internet problem does not matter.
  async function ask(body) {
    for (let i = 1; ; i++) {
      let problem;
      try {
        const res = await fetch(set.url, {
          method: 'POST',
          body: JSON.stringify({ key: set.key, ...body }),
          signal: AbortSignal.timeout(40000),
        });
        const text = await res.text();
        if (text.trimStart().startsWith('{')) {
          const answer = JSON.parse(text);
          if (!answer.error) return answer;
          problem = answer.error;
        } else {
          problem = 'Google did not answer as expected. Check the link in sheet.json, and that the web app is open to "Anyone".';
        }
      } catch (err) {
        problem = err.cause?.code || err.message;
      }
      if (i === 5) throw new Error(`Google Sheet: ${problem}`);
      await sleep(i * 1000);
    }
  }

  return {
    list: async () => (await ask({ action: 'list' })).rows,
    write: ({ row, email }, status, error = '') => ask({ action: 'write', row, email, status, error }),
  };
}

module.exports = { connectSheet };
