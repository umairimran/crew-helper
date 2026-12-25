// Runs inside the Google Sheet (Extensions -> Apps Script). It lets extend.js read the emails and
// passwords, and write Status, Error and Purchases. Anyone with the link and the key can read them, so keep both private.
// After pasting it there, put your SHEET_KEY from .env between the quotes below. Not in this file.
const KEY = 'PUT-KEY-HERE';
const SHEET = 'Accounts';

function doPost(e) {
  let answer;
  const lock = LockService.getScriptLock();
  try {
    const ask = JSON.parse(e.postData.contents);
    if (KEY.length < 32 || ask.key !== KEY) throw new Error('Wrong key.');
    lock.waitLock(20000);
    answer = ask.action === 'write' ? write(ask) : list();
  } catch (err) {
    answer = { error: err.message };
  } finally {
    lock.releaseLock();
  }
  return ContentService.createTextOutput(JSON.stringify(answer)).setMimeType(ContentService.MimeType.JSON);
}

function open() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET);
  if (!sheet) throw new Error('There is no tab named ' + SHEET + '.');
  const titles = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map((t) => String(t).trim().toLowerCase());
  const column = (title) => {
    const at = titles.indexOf(title);
    if (at < 0) throw new Error('There is no column named ' + title + '.');
    return at + 1;
  };
  return { sheet, email: column('email'), password: column('password'), status: column('status'), error: column('error'), purchases: column('purchases') };
}

function list() {
  const { sheet, email, password, status, error, purchases } = open();
  const count = sheet.getLastRow() - 1;
  if (count < 1) return { rows: [] };
  const read = (column) => sheet.getRange(2, column, count, 1).getValues().map((r) => String(r[0]).trim());
  const statuses = read(status);
  const bought = read(purchases);
  const errors = read(error);
  // As shown in the sheet, so a password like 001234 keeps its zeros.
  const passwords = sheet.getRange(2, password, count, 1).getDisplayValues().map((r) => r[0]);
  return { rows: read(email).map((e, i) => ({ row: i + 2, email: e, password: passwords[i], status: statuses[i], error: errors[i], purchases: Number(bought[i]) || 0 })).filter((r) => r.email) };
}

function write(ask) {
  const { sheet, email, status, error, purchases } = open();
  // The rows may have been sorted or moved during the run, so never trust the number alone.
  if (String(sheet.getRange(ask.row, email).getValue()).trim() !== ask.email) {
    const found = list().rows.filter((r) => r.email === ask.email);
    if (found.length !== 1) throw new Error('The email of row ' + ask.row + ' was moved or changed.');
    ask.row = found[0].row;
  }
  // Only what was sent is changed.
  if (ask.purchases !== undefined) sheet.getRange(ask.row, purchases).setValue(ask.purchases);
  if (ask.status !== undefined) sheet.getRange(ask.row, status).setValue(ask.status);
  if (ask.error !== undefined) sheet.getRange(ask.row, error).setValue(ask.error);
  SpreadsheetApp.flush();
  return { ok: true };
}
