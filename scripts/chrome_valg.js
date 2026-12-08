// Hvilken Chrome lokale skript og tester starter (7.12.2026). Alt som starter
// Chrome bruker denne:
//
//   const {chromeValg} = require('./chrome_valg.js');
//   const browser = await puppeteer.launch({...chromeValg(), args: [...]});
//
// macOS: alltid chrome-headless-shell (hentet av tests/chrome_sti.sh, eller
// CHROME_PATH), aldri Google Chrome.app. Chrome.app er et macOS-program: under
// for_push nr. 4 la den seg fremst når testene åpnet sider, skrivefeltet i
// programmet brukeren jobbet i mistet markøren, og emojivelgeren åpnet seg av
// seg selv (årsaken er ikke kjent). chrome-headless-shell er et rent
// kommandolinjeprogram uten app-pakke, Dock-ikon eller menylinje. Den startes
// gjennom scripts/chrome_lav.sh med lav prioritet (nice 10), så programmene
// brukeren jobber i, går foran.
//
// Linux (CI): som før, CHROME_PATH eller Chrome på de vanlige stedene, i
// modusen 'new', uten innpakning.
const fs = require('fs'), path = require('path'), os = require('os');

const CHS_ROT = () => path.join(process.env.TABELLKALKULATOR_CHS || path.join(os.homedir(), '.local/share/tabellkalkulator/chs'), 'chrome-headless-shell');

// chrome-headless-shell i den faste mappa (nyeste versjon), eller null.
function chromeHeadlessShell() {
  const rot = CHS_ROT();
  if (process.platform !== 'darwin' || !fs.existsSync(rot)) return null;
  return fs.readdirSync(rot).sort().reverse()
    .map(d => path.join(rot, d, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'))
    .find(x => fs.existsSync(x)) || null;
}

// Stien til programmet som skal startes (uten innpakningen).
function chromeSti() {
  if (process.platform === 'darwin') {
    const f = process.env.CHROME_PATH || chromeHeadlessShell();
    if (!f || !fs.existsSync(f)) throw new Error('Fant ikke chrome-headless-shell. Hent den med: . tests/puppeteer_sti.sh && . tests/chrome_sti.sh');
    if (/\.app\//.test(f)) throw new Error(`Lokalt brukes ikke en app-pakke (${f}): den tar fokus. Bruk chrome-headless-shell (tests/chrome_sti.sh).`);
    return f;
  }
  const c = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean);
  const f = c.find(x => fs.existsSync(x));
  if (!f) throw new Error('Fant ikke Chrome. Sett CHROME_PATH.');
  return f;
}

// Valgene til puppeteer.launch: program, modus og (macOS) lav prioritet.
function chromeValg() {
  const sti = chromeSti();
  const headless = /chrome-headless-shell/.test(sti) ? 'shell' : 'new';
  if (process.platform !== 'darwin') return {executablePath: sti, headless};
  return {executablePath: path.join(__dirname, 'chrome_lav.sh'), headless, env: {...process.env, CHROME_LAV_BIN: sti}};
}

module.exports = {chromeValg, chromeSti, chromeHeadlessShell};
