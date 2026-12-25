// Runs inside the Google Sheet (Extensions -> Apps Script). It lets extend.js read the emails and
// write Status and Error. It never sends out the Password column.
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
  return { sheet, email: column('email'), status: column('status'), error: column('error') };
}

function list() {
  const { sheet, email, status } = open();
  const count = sheet.getLastRow() - 1;
  if (count < 1) return { rows: [] };
  const read = (column) => sheet.getRange(2, column, count, 1).getValues().map((r) => String(r[0]).trim());
  const statuses = read(status);
  return { rows: read(email).map((e, i) => ({ row: i + 2, email: e, status: statuses[i] })).filter((r) => r.email) };
}

function write(ask) {
  const { sheet, email, status, error } = open();
  // The rows may have been sorted or moved during the run, so never trust the number alone.
  if (String(sheet.getRange(ask.row, email).getValue()).trim() !== ask.email) {
    const found = list().rows.filter((r) => r.email === ask.email);
    if (found.length !== 1) throw new Error('The email of row ' + ask.row + ' was moved or changed.');
    ask.row = found[0].row;
  }
  sheet.getRange(ask.row, status).setValue(ask.status);
  sheet.getRange(ask.row, error).setValue(ask.error);
  SpreadsheetApp.flush();
  return { ok: true };
}
