#!/usr/bin/env node
/* Regresjonstest for Tabellkalkulator. Kjøres med tests/run.sh.
 *
 * Alt testes mot den ekte siden i en headless Chrome, ikke mot kopier av
 * logikken: serveren under betjener repoet slik GitHub Pages gjør, og testene
 * klikker og leser det en bruker ville sett.
 *
 * Dekker det som har gått galt før, i denne rekkefølgen:
 *   1. lasting og JS-feil
 *   2. ingen sidelengs scroll på fire bredder
 *   3. "Spør om tabellen": hvert spørsmål må svare med DEN STØRRELSEN
 *      spørsmålet ber om (prosent, poeng, prosentpoeng, plass eller runde),
 *      i flere situasjoner: dagens tabell, delvis utfylt og ferdig sesong
 *   4. svar blir aldri stående fra et annet lag eller et annet scenario
 *   5. grå (simulerte) resultater: fylles, slettes aldri av seg selv,
 *      og forsvinner bare med Nullstill
 *   6. sortering: syklus, rekkefølge, merknad og skjulte sonestreker
 *   7. delingslenker: scenario ut og inn igjen gir samme tabell
 *   8. datafilene workflowen skriver (keymatch/lastmatch) vises i banneret
 *      og i lagboksen
 *   9. tabellen pa mobil: alle tallkolonnene synlige ved 390 px, ogsa med
 *      merke og det lengste lagnavnet, og merket forklares ved trykk
 *  10. bytte av lag scroller ikke siden; bare et trykk pa et sporsmal gjor det
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MIME = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json',
  '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.woff2': 'font/woff2'};

// Grunnlagsfilen (<liga>/data/grunnlag.json) svarer 404 som standard, så
// testene prøver sidens egen regning, som før filen fantes (den brukes fortsatt
// med et scenario). Gruppen
// «Grunnlagsfilen på siden» slår den på:
//   {}                          filen fra repoet
//   {innhold: {<liga>: tekst}}  dette innholdet i stedet
//   {forsinkelse: ms}           svaret kommer så mye senere
let GRUNNLAG_MODUS = null;
// Frosne data (tests/data/README.md): lokalt svarer testserveren datafilene
// sidene henter (/<liga>/data/*.json) fra
// øyeblikksbildet i tests/data/<DATA_DAG>/, ikke fra dagens filer, så testene
// som er skrevet mot en bestemt tabellstilling, gir samme svar i morgen.
// Filer som ikke er med i bildet, svarer 404. null: dagens filer (gruppen
// «Dagens data», og alltid med --live).
let DATA_DAG = '2026-10-01';
const DATA_RE = /^\/(?:eliteserien|obos)\/data\/[^/]+\.json$/;
// Stien til en datafil slik siden får den: i bildet, eller i repoet uten bilde.
function dataFil(...deler) {
  return DATA_DAG ? path.join(ROOT, 'tests', 'data', DATA_DAG, ...deler) : path.join(ROOT, ...deler);
}
// En kopi av arbeidstreet til en midlertidig mappe (for skriptene testene
// kjører der), med bildet lagt over dataene.
function kopierRepo(TMP) {
  const {execFileSync} = require('child_process');
  for (const f of execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {cwd: ROOT}).toString().split('\0').filter(Boolean)) {
    const fra = path.join(ROOT, f);
    if (!fs.existsSync(fra) || fs.statSync(fra).isDirectory()) continue;
    fs.mkdirSync(path.dirname(path.join(TMP, f)), {recursive: true});
    fs.copyFileSync(fra, path.join(TMP, f));
  }
  if (!DATA_DAG) return;
  const bilde = path.join(ROOT, 'tests', 'data', DATA_DAG);
  const legg = d => {
    for (const e of fs.readdirSync(path.join(bilde, d), {withFileTypes: true})) {
      const rel = path.join(d, e.name);
      if (e.isDirectory()) legg(rel);
      else { fs.mkdirSync(path.join(TMP, d), {recursive: true}); fs.copyFileSync(path.join(bilde, rel), path.join(TMP, rel)); }
    }
  };
  legg('');
}
// Sesongstart: med SESONGSTART = true svarer serveren som før første
// serierunde: matches.json er tom, og alle de spilte kampene står som uspilte i
// terminlisten (fixtures.json), i sin egen runde. Gjelder alle sidene
// (testsiden leser kampene fra eliteserien/data).
let SESONGSTART = false;
function sesongstartData(rot, liga, fil) {
  if (fil === 'matches') return '[]';
  const fil_ = f => rot === ROOT ? dataFil(liga, 'data', f) : path.join(rot, liga, 'data', f);
  const M = JSON.parse(fs.readFileSync(fil_('matches.json'), 'utf8'));
  const F = JSON.parse(fs.readFileSync(fil_('fixtures.json'), 'utf8'));
  for (const m of M) {
    let r = F.find(x => x.round === m.round);
    if (!r) { r = {round: m.round, when: '', matches: []}; F.push(r); }
    r.matches.push({home: m.home, away: m.away, date: m.date, time: m.time, played: false, hg: null, ag: null});
  }
  F.sort((a, b) => a.round - b.round);
  return JSON.stringify(F);
}
// Datafiler med nytt innhold etter at siden er lastet (gruppen «Nye data mens
// siden står åpen»): sti (/obos/data/matches.json) -> tekst. DATA_ETAG_SALT
// gir ny ETag med samme innhold, som en ny publisering hos GitHub Pages.
let DATA_ENDRET = {};
let DATA_ETAG_SALT = '';
const etagFor = innhold => '"' + require('crypto').createHash('sha1').update(DATA_ETAG_SALT).update(innhold).digest('hex').slice(0, 16) + '"';
function serve(rot = ROOT) {
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p.endsWith('/')) p += 'index.html';
    // JSON-filene får ETag, som hos GitHub Pages, og HEAD svarer uten innhold.
    const sendJson = innhold => { res.writeHead(200, {'Content-Type': 'application/json', 'ETag': etagFor(innhold)});
      res.end(req.method === 'HEAD' ? undefined : innhold); };
    if (DATA_ENDRET[p] != null) { sendJson(DATA_ENDRET[p]); return; }
    const f = rot === ROOT && DATA_DAG && DATA_RE.test(p) ? path.join(ROOT, 'tests', 'data', DATA_DAG, p) : path.join(rot, p);
    const sm = SESONGSTART && /^\/([^/]+)\/data\/(matches|fixtures)\.json$/.exec(p);
    if (sm) { res.writeHead(200, {'Content-Type': 'application/json'}); res.end(sesongstartData(rot, sm[1], sm[2])); return; }
    const gm = /^\/([^/]+)\/data\/grunnlag\.json$/.exec(p);
    if (gm) {
      const modus = GRUNNLAG_MODUS;
      const svar = () => {
        const inn = modus && modus.innhold && modus.innhold[gm[1]] != null ? modus.innhold[gm[1]]
          : modus && fs.existsSync(f) ? fs.readFileSync(f) : null;
        if (inn == null) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, {'Content-Type': 'application/json'}); res.end(inn);
      };
      if (modus && modus.forsinkelse) setTimeout(svar, modus.forsinkelse); else svar();
      return;
    }
    if (!f.startsWith(rot) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
    if (path.extname(f) === '.json') { sendJson(fs.readFileSync(f)); return; }
    res.writeHead(200, {'Content-Type': MIME[path.extname(f)] || 'application/octet-stream'});
    fs.createReadStream(f).pipe(res);
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

// Uavhengig kontroll av plass-spennet i lagboksen (3.12.2026): alle utfall
// av de gjenstående kampene, regnet her i Node og ikke med sidens kode.
// Alle 3^n utfall av de gjenstående kampene, bare poeng: verste plass (likt
// teller som foran) og beste plass (likt teller som bak) for noen lag.
function ytterBrute(pts, kamper, lagene) {
  const navn = Object.keys(pts), idx = Object.fromEntries(navn.map((n, i) => [n, i]));
  const p = navn.map(n => pts[n]), K = kamper.map(([h, a]) => [idx[h], idx[a]]);
  const mål = lagene.map(l => idx[l]), ut = lagene.map(() => ({verst: 0, best: 99}));
  const rek = i => {
    if (i === K.length) {
      for (let j = 0; j < mål.length; j++) {
        const t = mål[j], me = p[t]; let ge = 0, gt = 0;
        for (let k = 0; k < p.length; k++) if (k !== t) { if (p[k] >= me) ge++; if (p[k] > me) gt++; }
        if (1 + ge > ut[j].verst) ut[j].verst = 1 + ge;
        if (1 + gt < ut[j].best) ut[j].best = 1 + gt;
      }
      return;
    }
    const [h, a] = K[i];
    p[h] += 3; rek(i + 1); p[h] -= 3;
    p[h] += 1; p[a] += 1; rek(i + 1); p[h] -= 1; p[a] -= 1;
    p[a] += 3; rek(i + 1); p[a] -= 3;
  };
  rek(0);
  return Object.fromEntries(lagene.map((l, j) => [l, ut[j]]));
}

// Chrome for testene: scripts/chrome_valg.js (chrome-headless-shell lokalt, 7.12.2026).
const {chromeValg} = require('../scripts/chrome_valg.js');

// ---- liten testramme: samler feil i stedet for å stoppe ved første ----
const results = [];
let group = '';
const setGroup = g => { group = g; console.log(`\n${g}`); };
function check(name, ok, detail) {
  results.push({group, name, ok: !!ok, detail});
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : `\n      ${detail || ''}`}`);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- Størrelsen hvert spørsmål må svare med ----
// pat: svaret MÅ inneholde dette. alt: gyldige svar der tallet ikke finnes,
// fordi saken er avgjort, ingenting er i spill, eller sesongen er ferdig.
const PCT = String.raw`(?:\d+\s%|<1\s%|>99\s%|\d+ prosent)`;
const PP = String.raw`(?:[+−±]\d+|\d+ prosentpoeng|to prosentpoeng)`;
// Prosenttall med vanlig mellomrom, slik utfallslinjene i rundesvaret skriver dem.
const PCTL = String.raw`(?:\d+ %|<1 %|>99 %)`;
const SETTLED = /(sikret|kan ikke lenger|Sesongen er ferdig|så godt som|ingen gjenstående|Ingen kamper igjen|Ingen data|betydde lite|betyr lite|ingen spilte kamper|ingen runde|har ingen|Alle kampene|Ingen av de|Ingen kamp i|Ingenting er i spill|Det er matematisk avgjort|under 1 % av simuleringene|i noen av de [\d ]+ simuleringene|endret ingenting: .+ før kampen)/i;
const QA_EXPECT = {
  why:        {what: 'prosent',       pat: new RegExp(PCT)},
  // "Hvorfor" om den andre retningen (regel 1, under Flere spørsmål, 20.10.2026).
  whyandre:   {what: 'prosent',       pat: new RegExp(PCT)},
  howto:      {what: 'poeng',         pat: /\d+ (?:av \d+ mulige )?poeng|poengsummer/},
  keymatches: {what: 'prosentpoeng',  pat: new RegExp(PP)},
  runin:      {what: 'prosent',       pat: new RegExp(PCT)},
  // Svaret navngir kampen og viser hva den flytter; rundenummeret står i banneret.
  // Lagnavn kan ha æ, ø og å, som \w ikke dekker i JavaScript.
  keyround:   {what: 'kamp og prosent', pat: new RegExp(String.raw`\S+ mot \S+[\s\S]*${PCT}`)},
  lastmatch:  {what: 'prosent',       pat: new RegExp(PCT)},
  nextmatch:  {what: 'prosent',       pat: new RegExp(PCT)},
  // Vanskeligst/lettest: begge ytterpunktene skal ha et tall.
  hardest:    {what: 'prosent',       pat: new RegExp(PCT)},
  cheer:      {what: 'prosentpoeng',  pat: new RegExp(PP)},
  // "Hvilken plass ender X på?" (19.10.2026): det matematiske spennet, ikke
  // bare ordet "plass", som svaret nevner flere steder.
  range:      {what: 'plasseringsspenn', pat: /ende fra \d+\. til \d+\. plass|ender på \d+\. plass uansett/},
  decided:    {what: 'runde',         pat: /runde \d+/},
  rivals:     {what: 'prosent',       pat: new RegExp(PCT)},
  // Fortegnet er ute av ordlyden: tallet står nå som "9,3 poeng mer enn
  // modellen forventet" / "5,6 poeng under forventning".
  luck:       {what: 'poengavvik',    pat: /\d+,\d poeng (mer enn markedet ventet|under det markedet ventet)/},
  // «Har X tatt flere eller færre poeng enn ventet?» (23.10.2026, nytt navn
  // 24.10.): konklusjonen først, mot det
  // oddsene før kampene ga.
  teamluck:   {what: 'poeng mot markedet', pat: /(flere|færre) enn markedet ventet|like mange poeng som markedet ventet|ingen spilte kamper med sluttodds/},
};

async function main() {
  const puppeteer = require('puppeteer-core');
  // Uten argument testes filene i repoet, servert fra en lokal server. Med
  // --live testes den publiserte siden i stedet, så en lansering kan
  // kontrolleres slik publikum faktisk ser den:
  //   node tests/regression.js --live
  //   node tests/regression.js --live https://tabellkalkulator.no
  const liveArg = process.argv.indexOf('--live');
  const live = liveArg >= 0;
  if (live) DATA_DAG = null;
  const origin = live ? (process.argv[liveArg + 1] || '').replace(/^-.*/, '') || 'https://tabellkalkulator.no' : null;
  const server = live ? null : await serve();
  const base = live ? `${origin.replace(/\/$/, '')}/eliteserien/`
                    : `http://127.0.0.1:${server.address().port}/eliteserien/`;
  if (live) console.log(`Tester den publiserte siden: ${origin}`);
  const browser = await puppeteer.launch({...chromeValg(), args: ['--no-sandbox', '--disable-setuid-sandbox']});
  const errors = [];

  const open = async (w = 1400, h = 900, url = base) => {
    const page = await browser.newPage();
    page.on('pageerror', e => errors.push(`${url}: ${e.message}`));
    await page.setViewport({width: w, height: h});
    await page.goto(url, {waitUntil: 'networkidle0'});
    await page.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true && lastMC', {timeout: 120000});
    return page;
  };
  // Siden med kampdataene slik de var en bestemt dag, ikke dagens: matches.json
  // og fixtures.json bygges av fasiten som er lagret sammen med testdataene
  // (tests/kilder/testdata/fasit_<liga>_<dag>.json), og justeringer.json er
  // listen fotball.no viste samme dag (justeringer_<liga>_<dag>.json). Tester som sammenligner
  // med en lagret kopi (fotball.no-siden fra samme dag) eller med en bestemt
  // tabellstilling, skal bruke denne, så de ikke feiler eller blir tomme når
  // nye resultater kommer eller en kamp flyttes. Svarene byttes i nettleseren
  // (forespørselsavskjæring), så det virker også med --live. Grunnlagsfilen
  // svarer 404: den er regnet av dagens kamper.
  const dataFraDag = (liga, dag) => {
    const f = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'kilder', 'testdata', `fasit_${liga}_${dag}.json`), 'utf8')).kamper;
    const matches = f.filter(m => m.hg != null).map(m => ({date: m.date, time: m.time, round: m.round, home: m.home, away: m.away, hg: m.hg, ag: m.ag}));
    const runder = {};
    f.filter(m => m.hg == null).forEach(m => (runder[m.round] = runder[m.round] || []).push({home: m.home, away: m.away, date: m.date, time: m.time, played: false, hg: null, ag: null}));
    const fixtures = Object.keys(runder).map(Number).sort((a, b) => a - b).map(r => ({round: r, when: '', matches: runder[r]}));
    // Poengjusteringene slik fotball.no viste dem samme dag, ikke dagens fil.
    const jf = path.join(ROOT, 'tests', 'kilder', 'testdata', `justeringer_${liga}_${dag}.json`);
    const justeringer = fs.existsSync(jf) ? fs.readFileSync(jf, 'utf8') : JSON.stringify({justeringer: []});
    return {matches: JSON.stringify(matches), fixtures: JSON.stringify(fixtures), justeringer};
  };
  const openMedDag = async (w, h, url, liga, dag) => {
    const data = dataFraDag(liga, dag);
    const page = await browser.newPage();
    page.on('pageerror', e => errors.push(`${url} (data ${dag}): ${e.message}`));
    await page.setRequestInterception(true);
    page.on('request', req => {
      const m = /\/(?:eliteserien|obos)\/data\/(matches|fixtures|justeringer|grunnlag)\.json(?:\?|$)/.exec(req.url());
      if (!m) return req.continue();
      if (m[1] === 'grunnlag') return req.respond({status: 404, body: ''});
      req.respond({status: 200, contentType: 'application/json', body: data[m[1]]});
    });
    await page.setViewport({width: w, height: h});
    await page.goto(url, {waitUntil: 'networkidle0'});
    await page.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true && lastMC', {timeout: 120000});
    return page;
  };
  // Grunnlagsfilen for en side: den i repoet når siden godtar den (samme
  // data som da CI regnet den), ellers regnet på nytt med lag_grunnlag.js i
  // en kopi av arbeidstreet. Én gang per kjøring, delt av gruppen
  // «Grunnlagsfilen på siden» og Nullstill-testen.
  const grunnlagFilMinne = {};
  const grunnlagFilFor = async liga => {
    if (grunnlagFilMinne[liga]) return grunnlagFilMinne[liga];
    const {execFileSync, spawnSync} = require('child_process'), os = require('os');
    const utMappe = `${liga}/data`;
    const forrige = GRUNNLAG_MODUS;
    let st;
    GRUNNLAG_MODUS = {};
    try {
      const pr = await open(1400, 900, base.replace('/eliteserien/', `/${liga}/`));
      await pr.waitForFunction('typeof GRUNNLAG_STATUS!=="undefined" && GRUNNLAG_STATUS!=="venter"', {timeout: 120000});
      st = await pr.evaluate(() => GRUNNLAG_STATUS);
      await pr.close();
    } finally { GRUNNLAG_MODUS = forrige; }
    if (st === 'i bruk') return (grunnlagFilMinne[liga] = fs.readFileSync(dataFil(utMappe, 'grunnlag.json'), 'utf8'));
    const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grunnlag-side-'));
    try {
      kopierRepo(TMP);
      const pp = require.resolve('puppeteer-core');
      const r = spawnSync(process.execPath, [path.join(TMP, 'scripts', 'lag_grunnlag.js'), liga, '--ut', utMappe], {cwd: TMP, encoding: 'utf8', timeout: 900000,
        env: {...process.env, NODE_PATH: [pp.slice(0, pp.lastIndexOf(`${path.sep}puppeteer-core${path.sep}`)), process.env.NODE_PATH].filter(Boolean).join(path.delimiter)}});
      console.log(`    (${liga}: filen i repoet ble ikke godtatt (${st}); regnet på nytt: ${(r.stdout || '').trim().split('\n')[0]})`);
      return (grunnlagFilMinne[liga] = fs.readFileSync(path.join(TMP, utMappe, 'grunnlag.json'), 'utf8'));
    } finally { fs.rmSync(TMP, {recursive: true, force: true}); }
  };
  // Klikk som en bruker, men med elementet midt i vinduet. puppeteer ruller
  // bare når elementet er utenfor vinduet, og den faste menyen øverst dekker
  // et element som ligger rett under den (29.9.2026: Nullstill lå under menyen
  // når kortet "Neste kamp" var skjult, og klikket traff menyen).
  const klikk = async (pg, sel) => { await pg.$eval(sel, el => el.scrollIntoView({block: 'center'})); await pg.click(sel); };
  const settle = page => page.waitForFunction(
    'lastMCFinal===true && lastMCScenarioKey===qaScenarioKey()', {timeout: 120000});
  // Utfyllingsknappene er asynkrone, og scenarionøkkelen rekker ikke å endre
  // seg før settle() ville sagt "ferdig". Vent på at kampene faktisk er fylt.
  const filled = (page, n) => page.waitForFunction(
    `matches.filter(m=>m.hg!=null).length===${n}`, {timeout: 120000});

  // Treffsikkerhetsdelen: teksten uten kamper, med 1 kamp, 3 kamper samme dag
  // og over to dager, over månedsskiftet og med 50 kamper, på alle tre
  // sidene. Datoene skrives helt ut, med måneden bare én gang når den er lik.
  // Kjøres med resten av suiten, eller alene:
  //   node tests/regression.js --bare treffsikkerhet
  const treffsikkerhetTekst = async () => {
    setGroup('Treffsikkerhet og sluttoddsen: teksten i modellsjekken');
    const lite = 'og sier lite før det er flere.';
    // Ingen tall før minst 20 kamper er loggført denne sesongen (3.10.2026).
    // Fra 20 står én kort setning på ligasiden (andelen der utfallet siden ga
    // størst sjanse, skjedde), og tabellene på modellsjekk-siden
    // (<liga>/modellsjekk/, #accuracyTall). Testsiden har tabellene i loggen
    // som før, med samme terskel.
    // Tronds ordlyd (3.10.2026): "I år har siden tippet riktig i X % av
    // enkeltkampene. Tallene bygger på N kamper spilt mellom A og B, og er
    // fortsatt usikre." Fra 50 kamper uten "og er fortsatt usikre". Ordet
    // "utfallet" brukes ikke i treffsikkerheten.
    const kort = 'I år har siden tippet riktig i 50 % av enkeltkampene. ';
    const melding = 'Loggføringen er i gang. Tall vises når det er spilt minst 20 kamper.';
    const tilfeller = [
      {navn: 'ingen kamper', n: 0, fra: null, til: null, ventet: melding},
      {navn: '1 kamp', n: 1, fra: '2026-10-02', til: '2026-10-02', ventet: melding},
      {navn: '19 kamper', n: 19, fra: '2026-10-02', til: '2026-10-05', ventet: melding},
      {navn: '20 kamper samme dag', n: 20, fra: '2026-10-02', til: '2026-10-02', ventet: `${kort}Tallene bygger på 20 kamper spilt 2. oktober, og er fortsatt usikre.`},
      {navn: '20 kamper over to dager', n: 20, fra: '2026-10-02', til: '2026-10-03', ventet: `${kort}Tallene bygger på 20 kamper spilt mellom 2. og 3. oktober, og er fortsatt usikre.`},
      {navn: 'kamper over månedsskiftet', n: 20, fra: '2026-09-30', til: '2026-10-02', ventet: `${kort}Tallene bygger på 20 kamper spilt mellom 30. september og 2. oktober, og er fortsatt usikre.`},
      {navn: '49 kamper', n: 49, fra: '2026-10-02', til: '2026-11-07', ventet: `${kort}Tallene bygger på 49 kamper spilt mellom 2. oktober og 7. november, og er fortsatt usikre.`},
      {navn: '50 kamper', n: 50, fra: '2026-10-02', til: '2026-11-08', ventet: `${kort}Tallene bygger på 50 kamper spilt mellom 2. oktober og 8. november.`},
    ];
    const data = c => { const kilde = {n: c.n, treff: 0.5, logloss: 1.01};
      return {n: c.n, fra: c.fra, til: c.til, kilder: c.n ? {side: kilde, modell: kilde, odds: kilde} : {}, kalibrering: []}; };
    for (const sti of ['/eliteserien/', '/obos/']) {
      const feil0 = errors.length;
      const pg = await open(1400, 900, base.replace('/eliteserien/', sti));
      const r = await pg.evaluate(t => t.map(c => {
        renderAccuracy(c);
        const el = document.getElementById('accuracyLog'), ps = [...el.querySelectorAll(':scope > p.note')];
        return {tekst: ps.length ? ps[ps.length - 1].textContent.trim() : '', tabeller: el.querySelectorAll('table').length, utfallet: /utfallet/i.test(el.textContent),
                kamper: [...el.querySelectorAll('tbody tr td:nth-child(2)')].map(x => x.textContent),
                accuracyTall: !!document.getElementById('accuracyTall')};
      }), tilfeller.map(data));
      // "Vis detaljer" i modellsjekken på ligasiden: de fire overskriftene og
      // lenken til modellsjekk-siden, ingenting mer (3.10.2026).
      const vd = await pg.evaluate(() => {
        const d = [...document.querySelectorAll('.modelcheck details.details-tech')][0];
        if (!d) return null;
        const a = d.querySelector(':scope > p:last-child > a');
        return {h3: [...d.querySelectorAll('h3')].map(x => x.textContent), h4: d.querySelectorAll('h4').length,
                tabeller: d.querySelectorAll('table').length, lenke: a ? [a.textContent, a.getAttribute('href')] : null,
                note: [...document.querySelectorAll('.modelcheck .in > p.note')].map(x => x.textContent.trim())};
      });
      await pg.close();
      const side = sti.replace(/\//g, '');
      tilfeller.forEach((c, i) => check(`${side}: ${c.navn}: "${c.ventet}"`,
        r[i].tekst === c.ventet && !r[i].accuracyTall && !r[i].utfallet
          && r[i].tabeller === 0,
        JSON.stringify(r[i])));
      {
        check(`${side}: "Vis detaljer" har bare Hvordan testen er gjort, Med og uten odds, Sluttodds og Begrensninger, og lenken "Full dokumentasjon av testene" nederst`,
          !!vd && vd.h3.join('|') === 'Hvordan testen er gjort|Med og uten odds|Sluttodds|Begrensninger' && vd.h4 === 0 && vd.tabeller === 0
            && JSON.stringify(vd.lenke) === JSON.stringify(['Full dokumentasjon av testene', 'modellsjekk/']), JSON.stringify(vd));
        check(`${side}: avsnittet om lanseringen er borte, "Modellen ble justert igjen 30. september etter ny tilbaketesting." står`,
          !!vd && JSON.stringify(vd.note) === JSON.stringify(['Modellen ble justert igjen 30. september etter ny tilbaketesting.']), JSON.stringify(vd && vd.note));
        // Modellsjekk-siden: tabellene for sesongen, og avsnittet om
        // sluttoddsen med log loss-tallene og metoden.
        const dp = await browser.newPage();
        dp.on('pageerror', e => errors.push(`${sti}modellsjekk/: ${e.message}`));
        await dp.setViewport({width: 1400, height: 900});
        await dp.goto(base.replace('/eliteserien/', sti) + 'modellsjekk/', {waitUntil: 'networkidle0'});
        const m = await dp.evaluate(t => t.map(c => {
          tegnTreffsikkerhet(c);
          const el = document.getElementById('accuracyTall'), ps = [...el.querySelectorAll('p.note')];
          return {tekst: ps.length ? ps[0].textContent.trim() : '', forklaring: ps.length > 1 ? ps[1].textContent.trim() : '',
                  kamper: [...el.querySelectorAll('tbody tr td:nth-child(2)')].map(x => x.textContent),
                  kolonne: (el.querySelectorAll('thead th')[2] || {}).textContent || '', alt: el.closest('.doc').querySelector('#accuracyTall').parentElement.textContent};
        }), tilfeller.map(data));
        tilfeller.forEach((c, i) => check(`${side}/modellsjekk: ${c.navn}: ${c.n < 20 ? 'meldingen' : 'setningen og tabellen'}`,
          m[i].tekst === c.ventet && (c.n < 20 ? m[i].kamper.length === 0 : m[i].kamper.length === 3 && m[i].kamper.every(k => k === String(c.n))),
          JSON.stringify(m[i])));
        check(`${side}/modellsjekk: kolonnen heter "Tippet riktig", med forklaringen under, og "utfallet" står ikke i treffsikkerheten`,
          m.filter((x, i) => tilfeller[i].n >= 20).every(x => x.kolonne === 'Tippet riktig'
            && x.forklaring === 'Tippet riktig er hvor ofte kampen endte slik siden mente var mest sannsynlig: hjemmeseier, uavgjort eller borteseier.')
            && !m.some(x => /utfallet/i.test(x.alt)),
          JSON.stringify(m.map(x => [x.kolonne, x.forklaring])));
        const sl = await dp.evaluate(() => {
          const h = [...document.querySelectorAll('.doc h2')].find(x => x.textContent === 'Hvorfor oddsen hentes rett før avspark');
          if (!h) return null;
          const ps = [], notater = [];
          for (let e = h.nextElementSibling; e && e.tagName !== 'H2'; e = e.nextElementSibling)
            if (e.tagName === 'P') (e.classList.contains('note') ? notater : ps).push(e.textContent.trim());
          return {ps, notater, gaase: (document.querySelector('.doc').innerText.match(/.{0,30}[«»].{0,30}/g) || []).slice(0, 3)};
        });
        // Ingen tabell som må rulles sidelengs, og ingen sidelengs scroll, på
        // PC og telefon (Effekt-kolonnen i ablasjonstabellen brytes).
        const rull = [];
        for (const w of [1400, 390]) {
          await dp.setViewport({width: w, height: 900});
          await sleep(200);
          rull.push(await dp.evaluate(w => ({w, tabeller: [...document.querySelectorAll('.tblscroll')].filter(t => t.scrollWidth > t.clientWidth + 1)
            .map(t => t.querySelector('table').className), side: document.documentElement.scrollWidth - document.documentElement.clientWidth}), w));
        }
        await dp.close();
        check(`${side}/modellsjekk: ingen « » i teksten`, !!sl && !sl.gaase.length, JSON.stringify(sl && sl.gaase));
        check(`${side}/modellsjekk: ingen tabell rulles sidelengs, og ingen sidelengs scroll, på 1400 og 390 px`,
          rull.every(x => !x.tabeller.length && x.side <= 0), JSON.stringify(rull));
        const slVentet = [
          'Lagstyrken beregnes ut fra både resultatene og oddsen på kampene som er spilt. Dermed får modellen indirekte med seg ting som skader, suspensjoner og lagoppstillinger. På kommende kamper brukes markedsoddsen også direkte når den er tilgjengelig.',
          'Sluttoddsen er den siste oddsen vi henter mellom 60 og 15 minutter før avspark. Da er som regel også laguttaket kjent.',
          'Dette har faktisk betydning. I 351 kamper i Eliteserien og OBOS endret sannsynlighetene seg i snitt 2,9 prosentpoeng fra dagen før til rett før kamp. I 2–4 prosent av kampene skiftet også favoritten. I Eliteserien traff oddsen rett før kamp bedre enn oddsen fra dagen før; i OBOS var forskjellen innenfor støyen.',
          'Får vi ikke hentet odds i dette tidsrommet, står kampen uten sluttodds. Vi bruker aldri en eldre odds i stedet.'];
        const logloss = (sl && sl.notater[0]) || '';
        check(`${side}/modellsjekk: avsnittet om sluttoddsen, med log loss-tallene og metoden`,
          !!sl && JSON.stringify(sl.ps) === JSON.stringify(slVentet)
            && /0,0124 ± 0,0057 høyere log loss enn sluttoddsen i Eliteserien \(2,2 standardfeil\)/.test(logloss)
            && /0,0020 ± 0,0062 i OBOS \(0,3 standardfeil/.test(logloss)
            && /Med alle 351 kampene sammen er forskjellen 0,0070 ± 0,0042 \(1,6 standardfeil\)/.test(logloss)
            && /målt 22\. september 2026 \(Pinnacle\)/.test(logloss) && !/scripts\//.test(logloss),
          JSON.stringify(sl));
      }
      // Ingen « » i det brukeren ser: teksten på siden (også lukkede
      // seksjoner) og anførselstegnene banneret setter rundt spørsmålet.
      const gaase = await (async () => {
        const p2 = await open(1400, 900, base.replace('/eliteserien/', sti));
        const r2 = await p2.evaluate(async () => {
          // Tekstnodene utenfor <script> og <style>: det siden viser, også i
          // lukkede seksjoner.
          const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT,
            {acceptNode: n => ['SCRIPT', 'STYLE'].includes(n.parentNode.nodeName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT});
          const funn = [];
          for (let n = w.nextNode(); n; n = w.nextNode()) if (/[«»]/.test(n.nodeValue)) funn.push(n.nodeValue.trim().slice(0, 80));
          // Banneret med et valgt lag er et spørsmål i anførselstegn.
          const sel = document.getElementById('teamSelect'); sel.value = TEAMS[0]; sel.dispatchEvent(new Event('change'));
          await new Promise(r => setTimeout(r, 300));
          const el = document.getElementById('qaHighlight');
          return {tekst: funn.slice(0, 5), sporsmal: !el.classList.contains('plain'),
                  foer: getComputedStyle(el, '::before').content, etter: getComputedStyle(el, '::after').content};
        });
        await p2.close();
        return r2;
      })();
      check(`${side}: ingen « » i teksten på siden, og banneret bruker vanlige anførselstegn`,
        !gaase.tekst.length && gaase.sporsmal && gaase.foer === '"\\""' && gaase.etter.startsWith('"\\"') && !/[«»]/.test(gaase.foer + gaase.etter),
        JSON.stringify(gaase));
      check(`${side}: ingen JS-feil`, errors.length === feil0, errors.slice(feil0).join('; '));
    }
  };

  // ---- Sesongstart: siden uten spilte kamper ----
  // Før første serierunde er matches.json tom. Stempelet øverst leste da
  // datoen til siste resultat (last.date), og tabellteksten den siste kampen,
  // uten at noen fantes: oppstarten stoppet, og tabellen ble aldri regnet. På
  // alle tre sidene: tabellen regnes, stempelet og tabellteksten sier at ingen
  // kamper er spilt, alle spørsmålene svarer, et innfylt resultat regnes som
  // vanlig, og ingen JS-feil. Kjøres med resten av suiten, eller alene:
  //   node tests/regression.js --bare sesongstart
  // ---- "Del scenario": én knapp ----
  // På PC og Mac kopieres lenken, også når nettleseren har navigator.share. På
  // berøringsskjerm (ingen hover, grov peker) åpnes systemets delingsmeny, og
  // lenken kopieres når den ikke finnes, eller når menyen avviser delingen av
  // en annen grunn enn at brukeren avbrøt. Del-knappen øverst gjør det samme og
  // beholder ikonet. "Del …" (egen knapp for systemmenyen) finnes ikke lenger.
  // navigator.share og utklippstavlen byttes ut med opptakere, så testen ser
  // hva knappene gjør uten systemdialog. Kjøres med resten av suiten, eller alene:
  //   node tests/regression.js --bare del
  const delKnapp = async () => {
    setGroup('"Del scenario": én knapp, delingsmenyen bare på berøringsskjerm');
    const {KnownDevices} = require('puppeteer-core');
    const prov = async (side, {telefon = false, share = true, shareFeil = null} = {}) => {
      const url = base.replace('/eliteserien/', `/${side}/`);
      const pg = await browser.newPage();
      const feil0 = errors.length;
      pg.on('pageerror', e => errors.push(`${url} (del): ${e.message}`));
      if (telefon) await pg.emulate(KnownDevices['iPhone 13']); else await pg.setViewport({width: 1280, height: 900});
      await pg.goto(url, {waitUntil: 'networkidle0'});
      await pg.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true && lastMC', {timeout: 120000});
      await pg.evaluate(() => { matches.filter(x => x.hg == null).slice(0, 2).forEach(x => setMatch(x, 2, 1)); render(); });
      await pg.waitForFunction('lastMCFinal===true && lastMCScenarioKey===qaScenarioKey()', {timeout: 120000});
      const r = await pg.evaluate(async (share, shareFeil) => {
        const delt = [], kopiert = [];
        navigator.clipboard.writeText = async t => { kopiert.push(t); };
        if (share) navigator.share = async d => { delt.push(d.url); if (shareFeil) { const e = new Error(shareFeil); e.name = shareFeil; throw e; } };
        else { try { delete Navigator.prototype.share; } catch (_) {} try { delete navigator.share; } catch (_) {} }
        const vent = () => new Promise(ok => setTimeout(ok, 300));
        const knapper = [...document.querySelectorAll('.tools button.share')].filter(b => !b.hidden).map(b => b.textContent.trim());
        document.getElementById('share').click(); await vent();
        const bunn = {delt: delt.splice(0), kopiert: kopiert.splice(0), tekst: document.getElementById('share').textContent.trim()};
        document.getElementById('headShare').click(); await vent();
        const h = document.getElementById('headShare');
        const topp = {delt: delt.splice(0), kopiert: kopiert.splice(0), tekst: h.textContent.trim(), ikon: !!h.querySelector('svg')};
        return {knapper, finnesDelPrikker: !!document.getElementById('shareSystem'), beroring: matchMedia('(hover: none) and (pointer: coarse)').matches,
                url: scenarioUrl(), adresse: location.href, bunn, topp};
      }, share, shareFeil);
      r.jsFeil = errors.slice(feil0);
      errors.splice(feil0);
      await pg.close();
      return r;
    };
    for (const side of ['eliteserien', 'obos']) {
      const pc = await prov(side), tlf = await prov(side, {telefon: true});
      check(`${side}: én delingsknapp nederst ("Del scenario"), og "Del …" finnes ikke`,
        JSON.stringify(pc.knapper) === '["Del scenario"]' && !pc.finnesDelPrikker && JSON.stringify(tlf.knapper) === '["Del scenario"]', JSON.stringify([pc.knapper, tlf.knapper]));
      check(`${side}: på PC kopierer "Del scenario" og Del øverst lenken, også når navigator.share finnes, og ikonet øverst står`,
        !pc.beroring && pc.bunn.delt.length === 0 && JSON.stringify(pc.bunn.kopiert) === JSON.stringify([pc.url]) && pc.bunn.tekst === 'Lenke kopiert'
          && pc.topp.delt.length === 0 && JSON.stringify(pc.topp.kopiert) === JSON.stringify([pc.url]) && pc.topp.tekst === 'Lenke kopiert' && pc.topp.ikon
          && pc.adresse === pc.url && pc.jsFeil.length === 0, JSON.stringify(pc).slice(0, 500));
      check(`${side}: på telefon åpner begge knappene delingsmenyen med lenken, og ingenting kopieres`,
        tlf.beroring && JSON.stringify(tlf.bunn.delt) === JSON.stringify([tlf.url]) && tlf.bunn.kopiert.length === 0
          && JSON.stringify(tlf.topp.delt) === JSON.stringify([tlf.url]) && tlf.topp.kopiert.length === 0 && tlf.jsFeil.length === 0, JSON.stringify(tlf).slice(0, 500));
    }
    const uten = await prov('eliteserien', {telefon: true, share: false});
    check('telefon uten navigator.share: lenken kopieres', uten.bunn.delt.length === 0 && JSON.stringify(uten.bunn.kopiert) === JSON.stringify([uten.url])
      && JSON.stringify(uten.topp.kopiert) === JSON.stringify([uten.url]), JSON.stringify(uten).slice(0, 400));
    const avbrutt = await prov('eliteserien', {telefon: true, shareFeil: 'AbortError'});
    check('telefon, brukeren avbryter delingsmenyen: ingenting kopieres', avbrutt.bunn.delt.length === 1 && avbrutt.bunn.kopiert.length === 0
      && avbrutt.bunn.tekst === 'Del scenario', JSON.stringify(avbrutt).slice(0, 400));
    const avvist = await prov('eliteserien', {telefon: true, shareFeil: 'NotAllowedError'});
    check('telefon, delingsmenyen avviser av en annen grunn: lenken kopieres', avvist.bunn.delt.length === 1
      && JSON.stringify(avvist.bunn.kopiert) === JSON.stringify([avvist.url]), JSON.stringify(avvist).slice(0, 400));
  };
  const sesongstart = async () => {
    setGroup('Sesongstart: siden uten spilte kamper');
    if (live) { console.log('  (hoppes over med --live: trenger den lokale serveren)'); return; }
    SESONGSTART = true;
    try {
      for (const side of ['eliteserien', 'obos']) {
        const feil0 = errors.length, url = base.replace('/eliteserien/', `/${side}/`);
        const pg = await browser.newPage();
        pg.on('pageerror', e => errors.push(`${url} (uten spilte kamper): ${e.message}`));
        await pg.setViewport({width: 1400, height: 900});
        await pg.goto(url, {waitUntil: 'networkidle0'});
        const ferdig = await pg.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true && lastMC', {timeout: 60000})
          .then(() => true, () => false);
        const r = !ferdig ? null : await pg.evaluate(async () => {
          const vent = f => new Promise(ok => { const i = setInterval(() => { if (f()) { clearInterval(i); ok(); } }, 20); });
          const sum1 = () => TEAMS.every(t => Math.abs(lastMC[t].reduce((a, b) => a + b, 0) - 1) < 1e-9);
          const rader = [...document.querySelectorAll('#tbl tbody tr')];
          const tabell = {spilt: MATCHES.length, lag: TEAMS.length, sum: sum1(),
            celler: rader.length === TEAMS.length && rader.every(tr => tr.querySelector('td.gull') && tr.querySelector('td.gull').textContent.trim() !== '')};
          const tekst = {stempel: document.querySelector('.stamp').textContent, info: document.getElementById('tblInfo').textContent};
          const lag = TEAMS[0], sel = document.getElementById('teamSelect');
          sel.value = lag; sel.dispatchEvent(new Event('change'));
          await new Promise(ok => setTimeout(ok, 500));
          const svar = {};
          for (const q of QA_QUESTIONS) {
            try { svar[q.id] = String(await q.run(lag, () => {})); } catch (e) { svar[q.id] = `KASTET: ${e.message}`; }
          }
          // Alle lagene: plassen i tabellen er tilfeldig før første kamp og
          // nevnes ikke, og "altså 61 poeng til" gjentar bare tallet.
          const plassord = /(første|andre|tredje|fjerde|femte|sjette)plassen|\d+\. plass|serieleder/;
          const alle = {hvorfor: [], ende: [], hva: []};
          for (const t of TEAMS) {
            const hv = await qaWhy(t), en = qaRange(t), hm = await qaHowTo(t);
            if (plassord.test(hv)) alle.hvorfor.push(`${t}: ${hv.split('\n')[0]}`);
            if (/ligger på \d+\. plass nå/.test(en)) alle.ende.push(`${t}: ${en}`);
            if (/poeng til/.test(hm)) alle.hva.push(`${t}: ${hm.split('\n')[0]}`);
          }
          const m = matches.find(x => x.hg == null);
          m.hg = 1; m.ag = 0; mcStraks = true; render();
          await vent(() => lastMCFinal && lastMCScenarioKey === qaScenarioKey());
          const etter = {scenario: qaScenarioKey() !== '', sum: sum1()};
          m.hg = null; m.ag = null; render();
          return {tabell, tekst, svar, alle, etter};
        });
        await pg.close();
        check(`${side}: uten spilte kamper blir tabellen regnet (16 lag, fordelingen summerer til 1, prosentene vises)`,
          !!r && r.tabell.spilt === 0 && r.tabell.lag === 16 && r.tabell.sum && r.tabell.celler, JSON.stringify(r && r.tabell));
        check(`${side}: stempelet og tabellteksten sier at ingen kamper er spilt`,
          !!r && r.tekst.stempel.startsWith('Ingen kamper er spilt ennå.') && r.tekst.info === 'før første runde', JSON.stringify(r && r.tekst));
        const ids = r ? Object.keys(r.svar) : [];
        check(`${side}: alle ${ids.length} spørsmålene i "Spør om tabellen" svarer`,
          ids.length >= 12 && ids.every(k => r.svar[k].length > 10 && !r.svar[k].startsWith('KASTET') && r.svar[k] !== 'Ingen data å regne på ennå.'),
          JSON.stringify(r && r.svar).slice(0, 500));
        // Svarene som bygger på spilte kamper, sier at ingen er spilt, og
        // ingen svar oppgir et avvik på 0,0 poeng som om det var et funn.
        check(`${side}: svarene om spilte kamper sier at ingen er spilt ennå (forrige kamp${r && r.svar.luck ? ', slått oddsene eller skuffet' : ''}), og ingen oppgir 0,0 poeng`,
          !!r && /ingen spilte kamper ennå/.test(r.svar.lastmatch)
            && (!('luck' in r.svar) || r.svar.luck === 'Ingen kamper er spilt ennå, så ingen har tatt flere eller færre poeng enn markedet ventet.')
            && Object.values(r.svar).every(t => !/0,0 poeng/.test(t)),
          JSON.stringify(r && {lastmatch: r.svar.lastmatch, luck: r.svar.luck}));
        check(`${side}: for alle lagene nevner "Hvorfor har ...?" ikke tabellplassen, "Hvor kan ... ende?" ikke "ligger på X. plass nå", og "Hva må ... gjøre?" ikke "altså X poeng til"`,
          !!r && !r.alle.hvorfor.length && !r.alle.ende.length && !r.alle.hva.length,
          JSON.stringify(r && {hvorfor: r.alle.hvorfor.slice(0, 2), ende: r.alle.ende.slice(0, 2), hva: r.alle.hva.slice(0, 2)}));
        check(`${side}: et innfylt resultat regnes som vanlig`, !!r && r.etter.scenario && r.etter.sum, JSON.stringify(r && r.etter));
        check(`${side}: ingen JS-feil uten spilte kamper`, errors.length === feil0, errors.slice(feil0).join('; '));
        errors.splice(feil0);   // feilene er rapportert her, ikke igjen under "JS-feil"
      }
    } finally { SESONGSTART = false; }
  };

  // ---- "Hva må ... gjøre?": grensen, den betingede kjernen og variantene ----
  // Første del er deterministisk: tellingene er laget her (innsiktData byttes
  // ut), og sonen og sjansen settes direkte, så den ikke avhenger av dagens
  // tabell. Grensen er den LAVESTE sluttsummen laget kan ende på, med minst
  // QA_MIN_AT_PTS sesonger bak seg, der den glattede kurven er minst 50 %
  // (ingen interpolering). Kjernen i alle variantene: "må ta X av de Y
  // poengene som er igjen for å komme opp på T. Ender de på T poeng, er
  // sjansen for ... P." Andre del kjører svaret for alle lag og alle soner på
  // ekte tall, med dagens tabell og etter fem simulerte runder, og krever at
  // tallene i hvert svar henger sammen med kurven, tabellen og poengene som er
  // igjen. Den venter som siden (qaReady: lastMCFinal og riktig
  // lastMCScenarioKey), så tabellen og kurven er fra samme stilling.
  // Kjøres med resten av suiten, eller alene:
  //   node tests/regression.js --bare hvamaa
  const hvaMaaTekst = async () => {
    setGroup('"Hva må ... gjøre?": grensen, den betingede kjernen og alle variantene');
    for (const [url, liga] of [[base, 'Eliteserien'], [base.replace('/eliteserien/', '/obos/'), 'OBOS']]) {
      const sp = await open(1400, 900, url);
      const r = await sp.evaluate(async () => {
        const orig = {innsiktData, qaTargetZone, qaSettled};
        const t = TEAMS[0], R = TEAMS[1], ti = TI[t], n = TEAMS.length, PM = 200;
        const soner = innsiktSoner().map(z => z.key), Z = soner.length;
        const m = compute().rows.find(x => x.name === t).pts;
        const maxPts = 3 * buildQaOpen().open.filter(o => o[0] === ti || o[1] === ti).length;
        // Tellinger for laget i én sone: kurve {poeng: [sesonger, i mål]},
        // bLag {lag: andel av sesongene}, R ender alltid på rPoeng.
        const lagA = (sone, kurve, bLag, rPoeng) => {
          const N = Object.values(kurve).reduce((s, [a]) => s + a, 0), zi = soner.indexOf(sone);
          const A = {N, PM, soner, runder: [], P0: new Array(n).fill(0), pts: new Float64Array(n * PM), succ: new Float64Array(n * Z * PM),
            kteLag: new Float64Array(n * Z * n), dec: new Float64Array(n * Z), ahead: new Float64Array(n * n), behind: new Float64Array(n * n)};
          A.P0[ti] = m;
          for (const [p, [a, b]] of Object.entries(kurve)) { A.pts[ti * PM + +p] = a; A.succ[(ti * Z + zi) * PM + +p] = b; }
          let rest = N;
          for (const [l, andel] of Object.entries(bLag)) { const c = Math.round(andel * N); A.kteLag[(ti * Z + zi) * n + TI[l]] = c; rest -= c; }
          A.kteLag[(ti * Z + zi) * n + TI[TEAMS[2]]] += rest;
          A.pts[TI[R] * PM + rPoeng] = N;
          return A;
        };
        const svar = async (sone, pct, A) => {
          const z = {...qaZoneByKey(t, sone), pct};
          qaTargetZone = () => z; qaSettled = () => null; innsiktData = () => Promise.resolve(A);
          try { return await qaHowTo(t); } finally { innsiktData = orig.innsiktData; qaTargetZone = orig.qaTargetZone; qaSettled = orig.qaSettled; }
        };
        const T = m + 17, ut = {t, R, m, T, maxPts};
        const k = (...par) => Object.fromEntries(par.map(([p, a, b]) => [p, [a, b]]));
        const lagR = {[R]: 0.9}, plass = {[R]: 0.5};
        // Grensen: 49,9 % ved T holder ikke; T + 1 (70 %) er den laveste med minst 50 %.
        const kurve = k([T - 1, 1e4, 4000], [T, 1e4, 4990], [T + 1, 1e4, 7000], [T + 2, 1e4, 7500], [T + 3, 1e4, 8200], [T + 4, 1e4, 9000]);
        ut.gull = await svar('gull', 0.79, lagA('gull', kurve, lagR, T));
        ut.gull75 = await svar('gull', 0.79, lagA('gull', kurve, {[R]: 0.75}, T));
        ut.gull7499 = await svar('gull', 0.79, lagA('gull', kurve, {[R]: 0.7499}, T));
        ut.lang = await svar('gull', 0.2, lagA('gull', kurve, lagR, T));
        ut.langPlass = await svar('gull', 0.2, lagA('gull', kurve, plass, T));
        // Hopp over 50 % med en sum laget ikke kan ende på (Kongsvinger 30.9.2026):
        // 40,2 % ved m + 2, 67,9 % ved m + 3, ingen sesonger ved m + 5.
        const hopp = k([m, 1e4, 460], [m + 1, 1e4, 1740], [m + 2, 1e4, 4020], [m + 3, 1e4, 6790], [m + 4, 1e4, 6900], [m + 6, 1e4, 1e4]);
        const Ah = lagA('gull', hopp, plass, T), dh = innsiktFor(Ah, t, 'gull'), kh = qaGlattKurve(dh);
        ut.hopp = {tekst: await svar('gull', 0.5, Ah), T: qaGrense(kh, dh), paaKurven: kh.map(([p]) => p), ved: qaKurveVed(kh, qaGrense(kh, dh))};
        // Tynne data: 67 % ved m + 2, men bare 30 sesonger -- grensen er m + 3.
        const Atynn = lagA('gull', k([m + 1, 1e4, 3000], [m + 2, 30, 20], [m + 3, 1e4, 8000]), plass, T);
        ut.tynn = {tekst: await svar('gull', 0.5, Atynn), T: qaGrense(qaGlattKurve(innsiktFor(Atynn, t, 'gull')), innsiktFor(Atynn, t, 'gull'))};
        // Glattet: 55 % ved T og 45 % ved T + 1 blir 50 % begge, og grensen er T.
        ut.glatt = await svar('gull', 0.79, lagA('gull', k([T - 1, 1e4, 3000], [T, 1e4, 5500], [T + 1, 1e4, 4500], [T + 3, 1e4, 8500]), lagR, T));
        // Én seier over: tas med fra fem prosentpoeng (60 og 64 %: nei, 60 og 65 %: ja).
        ut.tett4 = await svar('gull', 0.79, lagA('gull', k([T - 1, 1e4, 3000], [T, 1e4, 6000], [T + 3, 1e4, 6400]), lagR, T));
        ut.tett5 = await svar('gull', 0.79, lagA('gull', k([T - 1, 1e4, 3000], [T, 1e4, 6000], [T + 3, 1e4, 6500]), lagR, T));
        // Høy sjanse alt ved grensen: 90 og 99 %; over 99 % alene; 90 % og over 99 %.
        ut.hoy = await svar('gull', 0.5, lagA('gull', k([m, 1e4, 4500], [m + 1, 1e4, 9000], [m + 4, 1e4, 9900]), lagR, T));
        ut.hoy99 = await svar('gull', 0.5, lagA('gull', k([m, 1e4, 4500], [m + 1, 1e4, 9960], [m + 4, 1e4, 9990]), lagR, T));
        ut.over99 = await svar('gull', 0.5, lagA('gull', k([m, 1e4, 4500], [m + 1, 1e4, 9000], [m + 4, 1e4, 9960]), lagR, T));
        // Under 40 sesonger bak summen én seier over: den tas ikke med.
        ut.faa = await svar('gull', 0.79, lagA('gull', k([T - 1, 1e4, 4000], [T, 1e4, 6000], [T + 3, 30, 29]), lagR, T));
        // Har allerede nok (60 % uten flere poeng), med og uten tallet over.
        ut.allerede = await svar('gull', 0.5, lagA('gull', k([m, 1e4, 6000], [m + 1, 1e4, 9000]), lagR, T));
        ut.allerede2 = await svar('gull', 0.5, lagA('gull', k([m, 1e4, 6000], [m + 1, 1e4, 9000], [m + 3, 1e4, 9500]), lagR, T));
        // Nesten sikkert: 95 %-summen er den laveste med minst 95 % (m + 5, ikke
        // m + 4 med 94,9 %); og når poengene laget har, alt holder.
        ut.sikker = await svar('gull', 0.97, lagA('gull', k([m + 3, 1e4, 8000], [m + 4, 1e4, 9490], [m + 5, 1e4, 9900]), lagR, T));
        ut.sikkerAlt = await svar('gull', 0.97, lagA('gull', k([m, 1e4, 9700], [m + 1, 1e4, 9900]), lagR, T));
        // Ingen sum når 50 %: laget kan ikke sikre målet med egne resultater
        // alene. Med nok sesonger bak maks poeng: sjansen der ("bare" under
        // 25 %); uten: uten tall.
        const utenMaks = k([m + 10, 1e4, 1000], [m + 16, 1e4, 3000], [m + maxPts - 1, 1e4, 4000]);
        ut.egen = await svar('gull', 0.4, lagA('gull', utenMaks, lagR, T));
        ut.egenPlass = await svar('gull', 0.4, lagA('gull', utenMaks, plass, T));
        ut.egenLang = await svar('gull', 0.1, lagA('gull', utenMaks, lagR, T));
        const medMaks = x => k([m + 10, 1e4, 1000], [m + maxPts, 1e4, x]);
        ut.egenAlle = await svar('gull', 0.4, lagA('gull', medMaks(4000), lagR, T));
        ut.egenAllePlass = await svar('gull', 0.4, lagA('gull', medMaks(4000), plass, T));
        ut.egenAlleLav = await svar('gull', 0.4, lagA('gull', medMaks(2000), lagR, T));
        ut.egenAlle50 = await svar('gull', 0.4, lagA('gull', medMaks(4990), lagR, T));
        ut.egenAlleLang = await svar('gull', 0.1, lagA('gull', medMaks(4000), lagR, T));
        ut.sjansenGull = `sjansen for ${LEAGUE.zones.gull.label}`;
        ut.maaletGull = LEAGUE.zones.gull.label === 'gull' ? 'gullet' : LEAGUE.zones.gull.label;
        ut.chanceGull = LEAGUE.zones.gull.chance;
        ut.plass = innsiktSoner().map(z => { const A = lagA(z.key, kurve, plass, T);
          return [z.key, z.dir === 'front' ? z.hi : z.boundary, qaHvorfor(A, innsiktFor(A, t, z.key), z).plass]; });
        ut.reach = QA_REACH_PHRASE.gull; ut.verb = QA_VERB.gull;
        // Kvalikavsnittet i nedrykksstriden: tabellens sjanser for laget settes
        // direkte (trygg 1.-13., kvalik 14., direkte nedrykk 15.-16.), og
        // tellingene har grensen for 13. plass ved T13 og for 14. plass ved T14
        // (20 % poengsummen før, 60 % ved grensen). Ingen dominerer.
        const kvalik = async (trygg, kval, direkte, T13, T14) => {
          const N = 72000, A = {N, PM, soner, runder: [], P0: new Array(n).fill(0), pts: new Float64Array(n * PM), succ: new Float64Array(n * Z * PM),
            kteLag: new Float64Array(n * Z * n), dec: new Float64Array(n * Z), ahead: new Float64Array(n * n), behind: new Float64Array(n * n)};
          A.P0[ti] = m;
          const andel = (p, G) => p < G - 1 ? 0.1 : p === G - 1 ? 0.2 : p === G ? 0.6 : 0.9;
          for (let p = m + 1; p <= m + 18; p++) {
            A.pts[ti * PM + p] = 4000;
            for (const [sone, G] of [['nedrykk', T13], ['kvalik', T13], ['direkte', T14]]) A.succ[(ti * Z + soner.indexOf(sone)) * PM + p] = 4000 * andel(p, G);
          }
          for (const sone of soner) { A.kteLag[(ti * Z + soner.indexOf(sone)) * n + TI[TEAMS[1]]] = N / 2; A.kteLag[(ti * Z + soner.indexOf(sone)) * n + TI[TEAMS[2]]] = N / 2; }
          const fordeling = new Array(n).fill(0); fordeling[0] = trygg; fordeling[13] = kval; fordeling[14] = direkte;
          const z = {...qaZoneByKey(t, 'nedrykk'), pct: direkte}, lmc = lastMC;
          qaTargetZone = () => z; qaSettled = () => null; innsiktData = () => Promise.resolve(A); lastMC = {...lmc, [t]: fordeling};
          try { return await qaHowTo(t); } finally { lastMC = lmc; innsiktData = orig.innsiktData; qaTargetZone = orig.qaTargetZone; qaSettled = orig.qaSettled; }
        };
        ut.kv = {
          vanlig: await kvalik(0.63, 0.18, 0.19, m + 7, m + 5),     // to poeng lavere: grensen for 14. plass med
          ettPoeng: await kvalik(0.63, 0.18, 0.19, m + 7, m + 6),   // ett poeng lavere: bare sjansene
          under15: await kvalik(0.70, 0.151, 0.149, m + 7, m + 5),  // direkte nedrykk under 15 %: ikke noe avsnitt
          akkurat15: await kvalik(0.70, 0.15, 0.15, m + 7, m + 5),  // akkurat 15 %: avsnittet
          lang: await kvalik(0.16, 0.13, 0.71, m + 14, m + 11),     // lang sjanse: første avsnitt har alt sjansen for å bli trygg
        };
        ut.reachNed = QA_REACH_PHRASE.nedrykk; ut.verbNed = QA_VERB.nedrykk;
        return ut;
      });
      const {t, R, T, m, maxPts: M} = r;
      const ant = x => `${x >= 0 && x < 10 ? ['null', 'ett', 'to', 'tre', 'fire', 'fem', 'seks', 'sju', 'åtte', 'ni'][x] : x}`;
      const pt = x => `${ant(x)} poeng`;
      const taAv = x => x >= M ? `alle de ${ant(M)} poengene som er igjen` : `${ant(x)} av de ${ant(M)} poengene som er igjen`;
      const SG = r.sjansenGull, hvorfor = ` Det er fordi ${R} vanligvis ender på ${pt(T)}.`;
      // Etter "Det skal mye til: ..." (hvem = "De") står det bare "er sjansen".
      const kjerne = (hvem, x, G, ord, P) => `${hvem} må ta ${taAv(x)} for å komme opp på ${ant(G)}. Ender de på ${pt(G)}, er ${hvem === 'De' ? 'sjansen' : SG} ${ord}${P}.`;
      const k18 = kjerne(t, 18, T + 1, 'rundt ', '70 %') + ` Med ${pt(T + 4)} er den 90 %.`;
      check(`${liga}: grensen er den laveste summen med minst 50 % (${T + 1} med 70 %, ikke ${T} med 49,9 %), og laget som avgjør nevnes`,
        r.gull === k18 + hvorfor, r.gull);
      check(`${liga}: laget nevnes fra 75 % av sesongene, under det ingen forklaring ("vanligvis kreves" er borte)`,
        r.gull75 === r.gull && r.gull7499 === k18, JSON.stringify([r.gull75, r.gull7499]));
      check(`${liga}: lang sjanse: lagets sjanse først, så kjernen med "De" og bare "er sjansen", "omtrent" etter "rundt"`,
        r.lang === `Det skal mye til: ${t} ${r.verb} i rundt 20 % av simuleringene. ${kjerne('De', 18, T + 1, 'omtrent ', '70 %')} Med ${pt(T + 4)} er den 90 %.${hvorfor}`
          && r.langPlass === `Det skal mye til: ${t} ${r.verb} i rundt 20 % av simuleringene. ${kjerne('De', 18, T + 1, 'omtrent ', '70 %')} Med ${pt(T + 4)} er den 90 %.`,
        JSON.stringify([r.lang, r.langPlass]));
      check(`${liga}: hopp over 50 % (40,2 % ved ${m + 2}, 67,9 % ved ${m + 3}): grensen er ${m + 3}, en sum laget kan ende på, med minst 50 %`,
        r.hopp.T === m + 3 && r.hopp.paaKurven.includes(r.hopp.T) && r.hopp.ved >= 0.5
          && r.hopp.tekst === `${kjerne(t, 3, m + 3, 'rundt ', '68 %')} Med ${pt(m + 6)} er den over 99 %.`, JSON.stringify(r.hopp));
      check(`${liga}: en sum med under 40 sesonger teller ikke som grense (67 % ved ${m + 2} med 30 sesonger; grensen er ${m + 3})`,
        r.tynn.T === m + 3 && r.tynn.tekst === kjerne(t, 3, m + 3, 'rundt ', '80 %'), JSON.stringify(r.tynn));
      check(`${liga}: sjansen ved grensen er den glattede kurven (50 %, ikke de rå 55 %)`,
        r.glatt === `${kjerne(t, 17, T, 'rundt ', '50 %')} Med ${pt(T + 3)} er den 85 %.${hvorfor}`, r.glatt);
      check(`${liga}: tallet én seier over tas med fra fem prosentpoeng (60 og 64 %: nei; 60 og 65 %: ja)`,
        r.tett4 === `${kjerne(t, 17, T, 'rundt ', '60 %')}${hvorfor}` && r.tett5 === `${kjerne(t, 17, T, 'rundt ', '60 %')} Med ${pt(T + 3)} er den 65 %.${hvorfor}`,
        JSON.stringify([r.tett4, r.tett5]));
      check(`${liga}: høy sjanse alt ved grensen: 90 og 99 %; over 99 % alene (uten "rundt"); 90 % og over 99 %`,
        r.hoy === `${kjerne(t, 1, m + 1, 'rundt ', '90 %')} Med ${pt(m + 4)} er den 99 %.${hvorfor}`
          && r.hoy99 === `${kjerne(t, 1, m + 1, '', 'over 99 %')}${hvorfor}`
          && r.over99 === `${kjerne(t, 1, m + 1, 'rundt ', '90 %')} Med ${pt(m + 4)} er den over 99 %.${hvorfor}`,
        JSON.stringify([r.hoy, r.hoy99, r.over99]));
      check(`${liga}: under 40 sesonger bak summen én seier over: den tas ikke med`,
        r.faa === `${kjerne(t, 17, T, 'rundt ', '60 %')}${hvorfor}`, r.faa);
      check(`${liga}: har allerede nok: "Tar de ikke flere poeng, er sjansen ...", med og uten tallet over`,
        r.allerede === `${t} har allerede ${pt(m)}. Tar de ikke flere poeng, er ${SG} rundt 60 %.`
          && r.allerede2 === `${t} har allerede ${pt(m)}. Tar de ikke flere poeng, er ${SG} rundt 60 %. Med ${pt(m + 3)} er den 95 %.`,
        JSON.stringify([r.allerede, r.allerede2]));
      check(`${liga}: nesten sikkert, i én setning: summen er den laveste med minst 95 % (${m + 5}, ikke ${m + 4} med 94,9 %); har laget den alt, står det`,
        r.sikker === `${t} ${r.verb} i nesten alle simuleringene. Tar de ${taAv(5)}, er sjansen rundt 99 %.`
          && r.sikkerAlt === `${t} ${r.verb} i nesten alle simuleringene. Tar de ikke flere poeng, er sjansen allerede rundt 97 %.`,
        JSON.stringify([r.sikker, r.sikkerAlt]));
      const hender = `kan ikke sikre ${r.maaletGull} med egne resultater alene.`, uten = '';
      const alle = (sj, pst) => ` Selv om de tar alle poengene som er igjen og ender på ${ant(m + M)}, er ${sj} ${pst}.`;
      check(`${liga}: ingen sum når 50 %: "kan ikke sikre ${r.maaletGull} med egne resultater alene", uten tall når det er for få sesonger bak maks poeng, med laget det avhenger av eller "lagene foran"`,
        r.egen === `${t} ${hender}${uten} De er avhengige av at ${R} taper poeng.`
          && r.egenPlass === `${t} ${hender}${uten} De er avhengige av at lagene foran taper poeng.`
          && r.egenLang === `Det skal mye til: ${t} ${r.verb} i rundt 10 % av simuleringene. De ${hender}${uten} De er avhengige av at ${R} taper poeng.`,
        JSON.stringify([r.egen, r.egenPlass, r.egenLang]));
      check(`${liga}: ingen sum når 50 %, nok sesonger bak maks poeng: sjansen der, "bare" bare under 25 %, "rundt 50 %" er ingen motsigelse`,
        r.egenAlle === `${t} ${hender}${alle(r.chanceGull, 'rundt 40 %')} Det avhenger også av at ${R} taper poeng.`
          && r.egenAllePlass === `${t} ${hender}${alle(r.chanceGull, 'rundt 40 %')}`
          && r.egenAlleLav === `${t} ${hender}${alle(r.chanceGull, 'bare rundt 20 %')} Det avhenger også av at ${R} taper poeng.`
          && r.egenAlle50 === `${t} ${hender}${alle(r.chanceGull, 'rundt 50 %')} Det avhenger også av at ${R} taper poeng.`
          && r.egenAlleLang === `Det skal mye til: ${t} ${r.verb} i rundt 10 % av simuleringene. De ${hender}${alle('sjansen', 'omtrent 40 %')} Det avhenger også av at ${R} taper poeng.`,
        JSON.stringify([r.egenAlle, r.egenAllePlass, r.egenAlleLav, r.egenAlle50, r.egenAlleLang]));
      const ord = {1: 'førsteplass', 2: 'andreplass', 4: 'fjerdeplass', 6: 'sjetteplass', 13: '13. plass', 14: '14. plass'};
      check(`${liga}: plassen er sonegrensen for hver sone (${r.plass.map(x => `${x[0]} ${x[2]}`).join(', ')})`,
        r.plass.every(([, b, p]) => p === ord[b]), JSON.stringify(r.plass));
      // Kvalikavsnittet
      const kv = r.kv, SN = `sjansen for å ${r.reachNed}`;
      const forsteNed = `${t} må ta ${taAv(7)} for å komme opp på ${ant(m + 7)}. Ender de på ${pt(m + 7)}, er ${SN} rundt 60 %. Med ${pt(m + 10)} er den 90 %.`;
      const k14 = (x, G, ordet) => `De må ta ${taAv(x)} for å komme opp på ${ant(G)}. Ender de på ${pt(G)}, er sjansen for minst kvalikplass ${ordet}60 %.`;
      check(`${liga}: kvalikavsnittet med minst 15 % direkte nedrykk: sjansen for minst kvalikplass, for å bli helt trygg, og grensen for 14. plass i samme betingede form`,
        kv.vanlig === `${forsteNed}\n\n${t} når minst kvalikplass i omtrent 81 % av simuleringene, men blir helt trygg i 63 %. ${k14(5, m + 5, '')}`, kv.vanlig);
      check(`${liga}: grensen for 14. plass bare ett poeng lavere: den tas ikke med`,
        kv.ettPoeng === `${forsteNed}\n\n${t} når minst kvalikplass i omtrent 81 % av simuleringene, men blir helt trygg i 63 %.`, kv.ettPoeng);
      check(`${liga}: under 15 % direkte nedrykk ikke noe kvalikavsnitt, fra 15 % avsnittet`,
        !kv.under15.includes('kvalikplass')
          && kv.akkurat15 === `${forsteNed}\n\n${t} når minst kvalikplass i omtrent 85 % av simuleringene, men blir helt trygg i 70 %. ${k14(5, m + 5, '')}`,
        JSON.stringify([kv.under15, kv.akkurat15]));
      check(`${liga}: står sjansen for å bli helt trygg alt i første avsnitt (lang sjanse), gjentas den ikke; kvalikavsnittet har sin egen grense`,
        kv.lang === `Det skal mye til: ${t} ${r.verbNed} i rundt 16 % av simuleringene. De må ta ${taAv(14)} for å komme opp på ${ant(m + 14)}. `
          + `Ender de på ${pt(m + 14)}, er sjansen omtrent 60 %. Med ${pt(m + 17)} er den 90 %.\n\n${t} når minst kvalikplass i 29 % av simuleringene. ${k14(11, m + 11, '')}`, kv.lang);

      // Ekte tall: alle lag og alle soner, med dagens tabell og etter fem
      // simulerte runder. Hvert svar skal henge sammen: grensen er den laveste
      // summen med nok sesonger og minst 50 %, poengene som er igjen stemmer,
      // sjansene er kurvens ved summene, lagets sjanse er tabellens, "kan ikke
      // klare det på egen hånd" står bare når ingen sum når 50 %, og "rundt" og
      // "omtrent" står høyst én gang hver.
      const ekte = await open(1400, 900, url);
      const sjekk = () => ekte.evaluate(async () => {
        const A = await innsiktData(), feil = [], typer = {};
        const ordTall = {null: 0, ett: 1, to: 2, tre: 3, fire: 4, fem: 5, seks: 6, sju: 7, 'åtte': 8, ni: 9};
        const tall = x => x in ordTall ? ordTall[x] : +x;
        const vis = x => x >= 0.995 ? 'over 99 %' : x < 0.005 ? 'under 1 %' : `${Math.round(x * 100)} %`;
        const PST = '(\\d+ %|over 99 %|under 1 %)', TA = '(?:alle de (\\S+)|(\\S+) av de (\\S+)) poengene som er igjen';
        const taOk = (mm, i, x, M) => mm[i] ? tall(mm[i]) === M && x >= M : tall(mm[i + 1]) === x && tall(mm[i + 2]) === M;
        const o = qaTargetZone;
        for (const lag of TEAMS) for (const z0 of innsiktSoner()) {
          const z = qaZoneByKey(lag, z0.key); if (!z) continue;
          qaTargetZone = () => z; let tekst;
          try { tekst = await qaHowTo(lag); } finally { qaTargetZone = o; }
          const [f1, f2] = tekst.split('\n\n');
          const data = innsiktFor(A, lag, z.key), k = qaGlattKurve(data), my = compute().rows.find(x => x.name === lag).pts;
          const M = 3 * buildQaOpen().open.filter(x => x[0] === TI[lag] || x[1] === TI[lag]).length;
          const G = qaGrense(k, data), v = p => qaKurveVed(k, p), nok = p => data.totalAtPts[p] >= QA_MIN_AT_PTS;
          const galt = hva => feil.push(`${lag} [${z.key}] ${hva}: ${tekst.replace(/\n\n/g, ' ¶ ')}`);
          const tell = (x, n) => { typer[x] = (typer[x] || 0) + (n ? 1 : 0); };
          if ((tekst.match(/rundt /g) || []).length > 1 || (tekst.match(/omtrent /g) || []).length > 1) galt('gjentatt "rundt" eller "omtrent"');
          if (/mer enn de har nå|i snitt|vanligvis kreves/.test(tekst)) galt('gammel form');
          if (G != null && (!nok(G) || !(v(G) >= 0.5) || G > my + M || k.some(([p, s]) => p < G && nok(p) && s >= 0.5))) galt(`grensen ${G}`);
          let mm;
          if ((mm = f1.match(new RegExp(`må ta ${TA} for å komme opp på (\\S+)\\. Ender de på (\\S+) poeng, er sjansen(?: for .*?)? (?:rundt |omtrent )?${PST}\\.(?: Med (\\S+) poeng er den ${PST}\\.)?`)))) {
            tell('kjerne', 1);
            if (G == null || tall(mm[4]) !== G || tall(mm[5]) !== G) galt('grensen i teksten');
            else {
              if (!taOk(mm, 1, G - my, M)) galt('poengene som er igjen');
              if (mm[6] !== vis(v(G))) galt('sjansen ved grensen');
              if (mm[7]) { tell('medOver', 1); const o3 = G + 3;
                if (tall(mm[7]) !== o3 || mm[8] !== vis(v(o3)) || !nok(o3) || vistPp(v(G), v(o3)) < 5) galt('tallet én seier over'); }
            }
          } else if (/kan ikke sikre .* med egne resultater alene\./.test(f1)) {
            tell('egneResultater', 1);
            if (G != null) galt('"med egne resultater alene" selv om en sum når 50 %');
            const maalet = z.dir === 'back' ? 'trygg plass' : z.key === 'gull' && LEAGUE.zones.gull.label === 'gull' ? 'gullet'
              : z.key === 'cl' ? 'Champions League-plassen' : LEAGUE.zones[z.key].label;
            if (!f1.includes(`kan ikke sikre ${maalet} med egne resultater alene.`)) galt('målet i "kan ikke sikre"');
            const hvl = qaHvorfor(A, data, z).lag, avh = f1.match(/(?:Det avhenger også av at|De er avhengige av at) (.+?) taper poeng\.$/);
            if (hvl ? !(avh && avh[1] === hvl) : (avh && avh[1] !== 'lagene foran')) galt('laget det avhenger av');
            const maks = my + M, e = f1.match(/og ender på (\S+), er .*?sjansen (bare )?(?:rundt |omtrent )?(\d+ %|under 1 %)\./);
            if (e) { const p = tall(e[1]);
              if (p !== maks || !nok(p) || !(v(p) < 0.5) || e[3] !== vis(v(p)) || !!e[2] !== (v(p) < 0.25 && v(p) >= 0.005)) galt('sjansen ved maks poeng'); }
            else if (!/De er avhengige av at .* taper poeng\.$/.test(f1) || nok(maks)) galt('"med egne resultater alene" uten tall');
          } else if ((mm = f1.match(new RegExp(`har allerede (\\S+) poeng\\. Tar de ikke flere poeng, er sjansen for .*? (?:rundt |omtrent )?${PST}\\.`)))) {
            tell('harAllerede', 1);
            if (tall(mm[1]) !== my || G !== my || mm[2] !== vis(v(my))) galt('har allerede');
          } else if (/i (nesten )?alle simuleringene/.test(f1)) {
            tell('nestenSikkert', 1);
            const S = qaPoenggrense(k, 0.95, data);
            const s1 = f1.match(new RegExp(`Tar de ${TA}, er sjansen (?:rundt |omtrent )?${PST}\\.`));
            if (s1 && (!taOk(s1, 1, S - my, M) || s1[4] !== vis(v(S)))) galt('nesten sikkert');
          } else if (/må ta|Ender de/.test(f1)) galt('ukjent form');
          if (G == null && /må ta .* for å komme opp på/.test(f1)) galt('kjerne uten grense');
          const l = f1.match(/^Det skal mye til: .*? i rundt (\d+ %|under 1 %) av simuleringene\./);
          if (l) { const andel = z.dir === 'front' ? z.pct : lastMC[lag].slice(0, z.boundary).reduce((a, b) => a + b, 0);
            if (l[1] !== vis(andel)) galt('lagets sjanse'); }
          if (f2) {
            tell('kvalikavsnitt', 1);
            const kd = innsiktFor(A, lag, 'direkte'), kk = qaGlattKurve(kd), T14 = qaGrense(kk, kd);
            const mk = f2.match(new RegExp(`De må ta ${TA} for å komme opp på (\\S+)\\. Ender de på (\\S+) poeng, er sjansen for minst kvalikplass (?:rundt |omtrent )?${PST}\\.`));
            if (mk && (tall(mk[4]) !== T14 || tall(mk[5]) !== T14 || !taOk(mk, 1, T14 - my, M) || mk[6] !== vis(qaKurveVed(kk, T14)))) galt('kvalikavsnittet');
          }
        }
        return {feil, typer};
      });
      await ekte.waitForFunction('lastMCFinal===true && lastMCScenarioKey===qaScenarioKey()', {timeout: 120000});
      const e0 = await sjekk();
      for (let i = 0; i < 5; i++) {
        // Den tidligste runden med egne kamper igjen: en flyttet kamp har ingen
        // "Simuler runden"-knapp (den står i egen gruppe, 4.10.2026).
        const rr = await ekte.evaluate(() => { const u = matches.filter(m => m.hg == null && m.round && !m.moved).sort((a, b) => a.date.localeCompare(b.date)); return u.length ? u[0].round : null; });
        if (rr == null) break;
        await klikk(ekte, `.round-sim[data-round="${rr}"]`);
        await ekte.waitForFunction(x => matches.filter(m => m.round === x && !m.moved).every(m => m.hg != null), {timeout: 60000}, rr);
        await ekte.waitForFunction('lastMCFinal===true && lastMCScenarioKey===qaScenarioKey()', {timeout: 120000});
      }
      const e5 = await sjekk();
      await ekte.close();
      const typerTxt = x => Object.entries(x.typer).map(([a, b]) => `${a} ${b}`).join(', ');
      check(`${liga}: ekte tall, dagens tabell: tallene i hvert svar henger sammen (${typerTxt(e0)})`,
        e0.feil.length === 0 && e0.typer.kjerne > 0, JSON.stringify(e0.feil.slice(0, 3)));
      check(`${liga}: ekte tall, fem runder simulert: tallene i hvert svar henger sammen (${typerTxt(e5)})`,
        e5.feil.length === 0 && (e5.typer.kjerne || 0) + (e5.typer.harAllerede || 0) + (e5.typer.egneResultater || 0) > 0,
        JSON.stringify(e5.feil.slice(0, 3)));
    }
  };
  // Tabellen på telefon. Under 760 px står kortnavnene fra LEAGUE.shortNames
  // i tabellen (Strømmen og Sandefjord står fullt ut), og Gull (Opprykk i
  // OBOS) vises ved siden av Styrke. Under 340 px viker Gull. Ingen bredde
  // skal gi sidelengs scroll, og lagnavn, merke og pil står på én linje. Med
  // merke og plasspil (▼15) på hver rad (verste scenario) gjelder det samme på
  // 390 og 430 px; på 360 px godtas noen få piksler (målt 29.9.2026: 1-2 px,
  // før 14-16). Alle tre sidene. Kjøres med
  // resten av suiten, eller alene:
  //   node tests/regression.js --bare telefon
  const telefonTabell = async () => {
    setGroup('Tabellen på telefon: kortnavn, Gull og Styrke');
    for (const [sti, korte, fulle] of [
      ['/eliteserien/', ['S08', 'Glimt', 'FFK', 'KBK'], ['Sandefjord']],
      ['/obos/', ['KIL', 'Godset', 'FKH'], ['Strømmen']],
    ]) {
      const liga = sti.slice(1, -1);
      const pg = await open(800, 900, base.replace('/eliteserien/', sti));
      // Verste scenario: hvert merke i LEAGUE.badges på alle radene etter tur
      // (tegnet av applyBadgesToDom, som på siden), med plasspil på hver rad.
      // Det dårligste tallet for hvert mål teller.
      const verst = () => pg.evaluate(() => {
        const ekte = badgeFor, res = [];
        try {
          for (const cfg of LEAGUE.badges) {
            badgeFor = () => cfg;
            applyBadgesToDom();
            res.push(maalTabell(true));
          }
        } finally { badgeFor = ekte; applyBadgesToDom(); }
        return {overflow: Math.max(...res.map(r => r.overflow)), sideways: Math.max(...res.map(r => r.sideways)),
          inside: res.every(r => r.inside), tolinjer: [...new Set(res.flatMap(r => r.tolinjer))],
          merke: Math.max(...res.map(r => r.merke)), merker: LEAGUE.badges.length};
      });
      const maal = () => pg.evaluate(() => maalTabell(false));
      await pg.evaluate(() => { window.maalTabell = medPil => {
        const vis = el => !!el && getComputedStyle(el).display !== 'none';
        document.querySelectorAll('#tbl td.team .diff').forEach(e => e.remove());
        if (medPil) document.querySelectorAll('#tbl td.team').forEach(td =>
          td.insertAdjacentHTML('beforeend', '<span class="diff down">▼15</span>'));
        // Siden måler sonekolonnene på nytt etter at render() har tegnet
        // pilene (Eliteserien, 7.12.2026); OBOS har ikke tilpassKolonner i bruk.
        if (typeof tilpassKolonner === 'function') tilpassKolonner();
        const wrap = document.querySelector('.tblwrap'), wr = wrap.getBoundingClientRect();
        const cells = [...document.querySelectorAll('#tbl tbody td')].filter(vis);
        // Én linje: alle bitene i lagcellen overlapper i høyden.
        const tolinjer = [...document.querySelectorAll('#tbl td.team')].filter(td => {
          const r = [...td.children].filter(vis).flatMap(e => [...e.getClientRects()]);
          return Math.max(...r.map(x => x.top)) >= Math.min(...r.map(x => x.bottom));
        }).map(td => td.querySelector('.teamname').innerText.trim());
        const gull = document.getElementById('gullHeader');
        const merker = [...document.querySelectorAll('#tbl tbody .badge')].filter(b => b.className !== 'badge');
        const r = {
          overflow: wrap.scrollWidth - wrap.clientWidth,
          sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          inside: cells.every(c => c.getBoundingClientRect().right <= wr.right + 0.5),
          tolinjer,
          names: [...document.querySelectorAll('#tbl .teamname')].map(e => e.innerText.trim()),
          gull: vis(gull) ? gull.innerText.trim() : null,
          gullCeller: [...document.querySelectorAll('#tbl tbody td.gull')].filter(vis).length,
          styrke: vis(document.getElementById('formHeader')),
          soner: ['gullHeader', 'europaHeader', 'kvalikHeader', 'nedHeader'].map(id => document.getElementById(id)).filter(vis).length,
          merke: merker.length ? Math.max(...merker.map(b => Math.round(b.getBoundingClientRect().width * 10) / 10)) : null,
          // K (kamper spilt): kolonnene som vises, i rekkefølge, K mot antall
          // spilte kamper per lag, og skriften i K mot P.
          kolonner: [...document.querySelectorAll('#tbl thead th')].filter(vis).map(th => th.innerText.trim()),
          spilt: (() => {
            const rader = [...document.querySelectorAll('#tbl tbody tr')];
            const kamper = t => MATCHES.filter(m => m.home === t || m.away === t).length;
            return {vist: rader.filter(tr => vis(tr.querySelector('td.spilt'))).length,
              feil: rader.filter(tr => tr.querySelector('td.spilt').textContent.trim() !== String(kamper(tr.dataset.team))).map(tr => tr.dataset.team)};
          })(),
          stil: (() => {
            const k = document.querySelector('#tbl tbody td.spilt'), p = document.querySelector('#tbl tbody td.pts'), m = document.createElement('span');
            m.style.color = 'var(--muted)'; document.body.appendChild(m); const dempet = getComputedStyle(m).color; m.remove();
            return {k: parseFloat(getComputedStyle(k).fontSize), p: parseFloat(getComputedStyle(p).fontSize), dempet: getComputedStyle(k).color === dempet};
          })(),
        };
        document.querySelectorAll('#tbl td.team .diff').forEach(e => e.remove());
        if (typeof tilpassKolonner === 'function') tilpassKolonner();
        return r;
      }; });
      for (const w of [800, 760, 430, 390, 360, 339, 320]) {
        await pg.setViewport({width: w, height: 900});
        await sleep(400);
        const n = await maal();
        const kort = w <= 760;
        check(`${liga} ${w} px: ingen sidelengs scroll, alle kolonnene innenfor`,
          n.overflow === 0 && n.sideways === 0 && n.inside,
          `tabell ${n.overflow}, side ${n.sideways}, innenfor ${n.inside}`);
        check(`${liga} ${w} px: ${kort ? `kortnavn (${korte.join(', ')}), ${fulle.join(', ')} fullt ut` : 'fulle lagnavn'}, aldri "SIF"`,
          (kort ? korte.every(k => n.names.includes(k)) : !korte.some(k => n.names.includes(k)))
            && fulle.every(k => n.names.includes(k)) && !n.names.includes('SIF') && n.tolinjer.length === 0,
          `${n.names.join(', ')}${n.tolinjer.length ? ` | på to linjer: ${n.tolinjer.join(', ')}` : ''}`);
        // Eliteserien (7.12.2026): sonekolonnene viker etter rekkefølgen
        // (tests: kvalikkol), minst tre står. OBOS: Gull viker under 340 px.
        if (liga === 'eliteserien') check(`${liga} ${w} px: Styrke vises, ${w > 640 ? 'alle fire' : 'minst tre'} sonekolonner (${n.soner})`,
          n.styrke && (w > 640 ? n.soner === 4 : n.soner >= 3), `Styrke ${n.styrke}, ${n.soner} sonekolonner`);
        else check(`${liga} ${w} px: Styrke vises, ${w < 340 ? 'Gull viker' : 'Gull vises'}`,
          n.styrke && (w < 340 ? n.gull === null && n.gullCeller === 0 : !!n.gull && n.gullCeller === 16),
          `Styrke ${n.styrke}, Gull-overskrift ${JSON.stringify(n.gull)}, ${n.gullCeller} Gull-celler`);
        // K (kamper spilt) vises på alle bredder (2.10.2026): på telefon rett
        // mellom Lag og P, mindre og dempet.
        const kI = n.kolonner.indexOf('K');
        check(`${liga} ${w} px: K står ${w <= 640 ? 'mellom Lag og P' : 'etter Lag'}, med antall spilte kamper for alle 16 lagene`,
          kI > 0 && n.kolonner[kI - 1] === 'Lag' && (w > 640 || n.kolonner[kI + 1] === 'P') && n.spilt.vist === 16 && n.spilt.feil.length === 0,
          `${n.kolonner.join(' | ')}; ${n.spilt.vist} vist, feil hos ${n.spilt.feil.join(', ') || 'ingen'}`);
        if (w <= 640) check(`${liga} ${w} px: K er mindre og dempet (${n.stil.k} px, P ${n.stil.p} px)`,
          n.stil.k < n.stil.p && n.stil.k >= 11 && n.stil.dempet, JSON.stringify(n.stil));
        if (w === 360 || w === 390) {
          // Rundetabellen (forrige runde): #, Lag, K, P, med kampene til og
          // med den runden.
          const rt = await pg.evaluate(() => {
            const vis = el => !!el && getComputedStyle(el).display !== 'none', wrap = document.querySelector('.tblwrap');
            stepRound(-1);
            const fasit = Object.fromEntries(computeAt(viewRoundIdx()).map(r => [r.name, r.p]));
            const rader = [...document.querySelectorAll('#tbl tbody tr')];
            const r = {asof: document.getElementById('tbl').classList.contains('asof'), n: rader.length,
              kolonner: [...document.querySelectorAll('#tbl thead th')].filter(vis).map(th => th.innerText.trim()),
              feil: rader.filter(tr => !vis(tr.querySelector('td.spilt')) || tr.querySelector('td.spilt').textContent.trim() !== String(fasit[tr.dataset.team])).map(tr => tr.dataset.team),
              overflow: wrap.scrollWidth - wrap.clientWidth, sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth};
            selRoundIdx = null; render();
            return r;
          });
          check(`${liga} ${w} px: rundetabellen har K mellom Lag og P, med kampene til og med den runden, uten sidelengs scroll`,
            rt.asof && rt.n === 16 && rt.kolonner.slice(1).join(' ') === 'Lag K P' && rt.feil.length === 0 && rt.overflow === 0 && rt.sideways === 0,
            JSON.stringify(rt));
        }
        if (w <= 430 && w >= 360) {
          const p = await verst(), tol = w === 360 ? 3 : 0;
          check(`${liga} ${w} px: merke og plasspil på hver rad gir ${tol ? `høyst ${tol} px` : 'ingen'} sidelengs scroll`,
            p.merker > 0 && p.overflow <= tol && p.sideways === 0 && (tol > 0 || p.inside) && p.tolinjer.length === 0,
            `${p.merker} merker prøvd, tabell ${p.overflow}, side ${p.sideways}, innenfor ${p.inside}, på to linjer: ${p.tolinjer.join(', ') || 'ingen'}`);
          // Kompakt merke: pillen var 20 px bred før 29.9.2026, nå 15.
          if (w === 390) check(`${liga} 390 px: merket er kompakt (under 17 px bredt)`, p.merke > 0 && p.merke < 17, `bredeste ${p.merke} px`);
          // Med K-kolonnen er det verste tilfellet innenfor også på 360 px
          // (tol over gjelder fortsatt som øvre grense).
          if (w === 360 || w === 390) check(`${liga} ${w} px: med K-kolonnen gir merke og plasspil på hver rad ingen sidelengs scroll`,
            p.merker > 0 && p.overflow === 0 && p.sideways === 0 && p.inside, `tabell ${p.overflow}, side ${p.sideways}, innenfor ${p.inside}`);
        }
      }
      await pg.close();
    }
  };
  // "Forrige kamp" i lagboksen og svaret på "Hva betydde forrige kamp?" (29.9.2026).
  // Boksen sier bare resultatet og hva det gjorde med lagets sjanse: "Forrige
  // kamp: 2-1 mot Bodø/Glimt. Seieren økte Branns sjanse for topp 4 med 6
  // prosentpoeng." Under 2 prosentpoeng: "Resultatet endret lite på ...". Er
  // lagets siste kamp simulert eller fylt inn: "Simulert forrige kamp: ...",
  // og "Det simulerte tapet ..." i svaret. Svaret starter med samme kamp, sone
  // og endring, med tallet nå og før kampen.
  // Sonen er en av dem kortet over viser, tallet nå er kortets, og "økte" /
  // "senket" følger fortegnet, ikke resultatet: uavgjort skal kunne gå begge
  // veier. Meldt samme dag: med runde 23 simulert og Vålerenga 4-0 borte mot
  // KFUM viste boksen og svaret fortsatt Fredrikstad-kampen og 6 %, mens
  // tabellen viste 1 %. Alle tre sidene. Kjøres med resten av suiten, eller
  // alene:
  //   node tests/regression.js --bare forrige
  const forrigeKampScenario = async () => {
    setGroup('Forrige kamp: boksen, svaret og kortet');
    const tall = x => x === '<1' ? 0 : x === '>99' ? 100 : +x;
    // "Forrige kamp" er alltid en spilt kamp; en simulert eller innfylt kamp
    // heter "Simulert forrige kamp", og svaret starter med "Det simulerte
    // tapet", "Den simulerte seieren" eller "Simulert uavgjort".
    const SIM = {'Den simulerte seieren': 'Seieren', 'Simulert uavgjort': 'Uavgjort', 'Det simulerte tapet': 'Tapet'};
    const boksRe = /^(?<pre>Simulert forrige kamp|Forrige kamp): (?<res>\d+-\d+) mot (?<opp>[^.]+)\.(?: (?<ord>Seieren|Uavgjort|Tapet) (?<verb>økte|senket) (?<sone>.+) med (?<n>\d+) prosentpoeng\.| Resultatet endret lite på (?<liteSone>.+)\.| Resultatet endret ingenting\.)?$/;
    const PC = '(?:<1|>99|\\d+)';
    const svarRe = new RegExp(`^(?<ord>Seieren|Uavgjort|Tapet|${Object.keys(SIM).join('|')}) (?<res>\\d+-\\d+) mot (?<opp>.+?) (?:(?<verb>økte|senket) (?<sone>.+) med (?<n>\\d+) prosentpoeng, til (?<naa>${PC}) %\\. Før kampen var den (?<foer>${PC}) %\\.|endret lite på (?<liteSone>.+)\\. Den er (?<liteNaa>${PC}) %(?:, det samme som før kampen|, og før kampen var den (?<liteFoer>${PC}) %)\\.)$`);
    // Leser boksen, første avsnitt i svaret, kortets tall for sonen og
    // spørsmålsknappen.
    const les = (pg, lag) => pg.evaluate(async t => {
      const el = document.querySelector('#odds .lastmatch'), z = qaTargetZone(t);
      const knapp = z && document.querySelector(`#odds .odds-jump[data-zone="${z.key}"] strong`);
      const svar = await qaLastMatch(t);
      return {boks: el ? el.textContent.trim() : '', svar: svar.split('\n\n')[0], helt: svar,
        kort: knapp ? knapp.textContent.trim() : null, flat: !!document.querySelector('#odds .odds-row.flat'),
        frase: z && typeof lagSone === 'function' ? lagSone(t, z.key) : null,
        lag: t, spm: (b => b ? b.textContent.trim() : null)(document.querySelector('#qaButtons button[data-id="lastmatch"]'))};
    }, lag);
    // Feilene for ett lag (tom liste = alt stemmer), og hva boksen sa.
    // 0 av N (23.11.2026): "...: før kampen var den 2 %, og nå havner X ikke på
    // kvalikplass i noen av de 100 000 simuleringene." leses som "<1 %" nå, så
    // resten av sjekkene gjelder som før.
    const ingenRe = /: før kampen var den ((?:<1|>99|\d+) %), og nå .+ ikke .+ i noen av de [\d\s\u00a0\u202f]+ simuleringene\.$/;
    const somFoer = svar => svar.replace(ingenRe, (_, fo) => / prosentpoeng: før kampen/.test(svar)
      ? `, til <1 %. Før kampen var den ${fo}.` : `. Den er <1 %, og før kampen var den ${fo}.`);
    // Avgjort sone (2.12.2026): «… endret ingenting: …» (alt avgjort før
    // kampen), «… sikret X topp 6. Før kampen var sjansen 77 %.», «… gjorde at
    // …» og «Etter … har/er/kan …». Svaret sier ikke tall nå; det samme spørsmål
    // og kamp sjekkes, og at boksen ikke viser en endring når svaret sier at
    // ingenting ble endret. Selve ordlyden sjekkes i gruppen «nedkort».
    const AVGJORT_SVAR = /endret ingenting: |^\S.* (sikret .+|gjorde(, sammen med de andre resultatene i runden,)? at .+)\. Før kampen var \S+ (<1|>99|\d+) %\.$|^Etter .+ (har .+ sikret .+|er det klart at .+|er .+ rykket ned|kan .+ ikke .+)\.$/;
    // Tallet etter kampen i et «avgjort i kampen»-svar: 100 % når sonen ble
    // sikret (også «… at Sogndal havner på kvalikplass.»), 0 % når laget ikke
    // lenger kan nå den.
    const naaFraSvar = svar => !/ikke lenger kan /.test(svar) && / sikret | det nå er klart at | rykket ned\.| havner på kvalikplass\./.test(svar) ? 100 : 0;
    check('«forrige kamp»: «sammen med»-formen med kvalik sikret leses som 100 %',
      naaFraSvar('Uavgjort 0-0 mot Hødd gjorde, sammen med de andre resultatene i runden, at Sogndal havner på kvalikplass. Før kampen var kvalikfaren 11 %.') === 100);
    check('«forrige kamp»: «ikke lenger kan havne på kvalikplass» leses som 0 %',
      naaFraSvar('Seieren 3-1 mot Ranheim gjorde, sammen med de andre resultatene i runden, at Moss ikke lenger kan havne på kvalikplass. Før kampen var kvalikfaren 79 %.') === 0
      && naaFraSvar('Seieren 3-1 mot Kongsvinger sikret Bryne topp 6. Før kampen var sjansen 77 %.') === 100);
    const vurderAvgjort = (r, simulert, bm) => {
      const f = [], b = bm.groups;
      if (/scenari/i.test(r.boks + r.helt)) f.push('"scenario" i boksen eller svaret');
      if (/simulert/i.test(r.svar) !== simulert) f.push(`svaret skulle ${simulert ? '' : 'ikke '}sagt "simulert": "${r.svar}"`);
      if ((b.pre === 'Simulert forrige kamp') !== simulert) f.push(`boksen skulle ${simulert ? '' : 'ikke '}sagt "Simulert forrige kamp"`);
      if (r.spm !== `Hva betydde ${simulert ? 'simulert forrige kamp' : 'forrige kamp'} for ${r.lag}?`) f.push(`spørsmålet: "${r.spm}"`);
      // Samme kamp i boksen og svaret.
      if (!r.svar.includes(` ${b.res} mot ${b.opp}`)) f.push(`ulik kamp: boksen ${b.res} mot ${b.opp}, svaret «${r.svar}»`);
      if (/endret ingenting/.test(r.svar) && b.verb) f.push(`boksen har en endring («${r.boks}»), svaret «${r.svar}»`);
      // Avgjort i kampen: endringen i boksen går fra tallet før kampen til 100 %
      // (sikret) eller 0 % (umulig), i riktig retning.
      const fo = r.svar.match(/Før kampen var \S+ (\d+) %\.$/);
      if (fo && b.verb) {
        const naa = naaFraSvar(r.svar), N = +b.n * (b.verb === 'økte' ? 1 : -1);
        if (N !== naa - +fo[1]) f.push(`boksen ${b.verb} ${b.n}, men svaret går fra ${fo[1]} % til ${naa} %`);
      }
      return {f, ord: null, verb: null, n: 0};
    };
    const vurder = (r, simulert) => {
      const bm0 = r.boks.match(boksRe);
      if (bm0 && AVGJORT_SVAR.test(r.svar)) return vurderAvgjort(r, simulert, bm0);
      const bm = bm0, sm = somFoer(r.svar).match(svarRe), f = [];
      if (!bm) return {f: [`boksen: "${r.boks}"`]};
      if (!sm) return {f: [`svaret: "${r.svar}"`]};
      const b = bm.groups, s = sm.groups;
      if (/scenari/i.test(r.boks + r.helt)) f.push('"scenario" i boksen eller svaret');
      if ((b.pre === 'Simulert forrige kamp') !== simulert) f.push(`boksen skulle ${simulert ? '' : 'ikke '}sagt "Simulert forrige kamp"`);
      if ((s.ord in SIM) !== simulert) f.push(`svaret skulle ${simulert ? '' : 'ikke '}sagt "simulert"`);
      if (r.spm !== `Hva betydde ${simulert ? 'simulert forrige kamp' : 'forrige kamp'} for ${r.lag}?`) f.push(`spørsmålet: "${r.spm}"`);
      if (b.res !== s.res || b.opp !== s.opp) f.push(`ulik kamp: ${b.res} mot ${b.opp} / ${s.res} mot ${s.opp}`);
      const naa = s.verb ? s.naa : s.liteNaa, foer = s.verb ? s.foer : (s.liteFoer || s.liteNaa);
      const n = tall(naa) - tall(foer);
      if (!r.flat && r.kort !== `${naa} %`) f.push(`kortet viser ${r.kort}, svaret ${naa} %`);
      if (b.verb) {
        const N = +b.n * (b.verb === 'økte' ? 1 : -1);
        if (!s.verb) f.push('boksen har en endring, svaret "endret lite"');
        else if (b.ord !== (SIM[s.ord] || s.ord) || b.verb !== s.verb || b.sone !== s.sone || b.n !== s.n) f.push(`ulik endring: ${b.ord} ${b.verb} ${b.sone} ${b.n} / ${s.ord} ${s.verb} ${s.sone} ${s.n}`);
        if (N !== n) f.push(`${b.verb} ${b.n}, men ${naa} % nå og ${foer} % før`);
        if (Math.abs(N) < 2) f.push(`endring ${N} under 2, skulle vært "endret lite"`);
        if (b.sone !== r.frase) f.push(`sonen "${b.sone}", kortet og svaret bruker "${r.frase}"`);
        if (!r.flat && (tall(naa) - N < 0 || tall(naa) - N > 100)) f.push(`motsier kortet: ${b.verb} ${b.n} og ${r.kort}`);
      } else if (b.liteSone) {
        if (s.verb) f.push('boksen "endret lite", svaret har en endring');
        if (Math.abs(n) >= 2) f.push(`"endret lite", men ${naa} % nå og ${foer} % før`);
        if (b.liteSone !== r.frase || s.liteSone !== r.frase) f.push(`sonen "${b.liteSone}"/"${s.liteSone}", kortet "${r.frase}"`);
      } else f.push('boksen har bare resultatet, svaret har tall');
      return {f, ord: b.ord, verb: b.verb, n};
    };
    const velg = async (pg, lag) => {
      await pg.select('#teamSelect', lag);
      await settle(pg);
      await pg.waitForFunction(() => { const el = document.querySelector('#odds .lastmatch');
        return !!el && /prosentpoeng\.$|endret lite på .+\.$|endret ingenting\.$/.test(el.textContent.trim()); }, {timeout: 30000}).catch(() => {});
    };
    // Alle lagene, som valgt lag i boksen.
    const alleLag = async (pg, iScen) => {
      const lagene = await pg.evaluate(() => TEAMS.slice()), feil = [], uavgjort = {økte: [], senket: []};
      for (const t of lagene) {
        await velg(pg, t);
        const v = vurder(await les(pg, t), iScen);
        if (v.f.length) feil.push(`${t}: ${v.f.join('; ')}`);
        if (v.ord === 'Uavgjort') uavgjort[v.verb].push(`${t} ${v.n > 0 ? '+' : ''}${v.n}`);
      }
      return {feil, uavgjort, n: lagene.length};
    };
    for (const [sti, lag, alle] of [['/eliteserien/', 'Vålerenga', true], ['/obos/', 'Moss', true]]) {
      const liga = sti.slice(1, -1);
      const pg = await open(1400, 900, base.replace('/eliteserien/', sti));
      // Grunnlagsfilen behandles etter at siden har regnet selv. Tallene (og
      // dermed sonen for et lag nær en grense) kan skifte når den tas i bruk,
      // så gruppen venter på den.
      await pg.waitForFunction('GRUNNLAG_STATUS!=="venter"', {timeout: 60000});
      await settle(pg);
      // 1) Uten scenario: lagets siste spilte kamp.
      await velg(pg, lag);
      const k = await pg.evaluate(t => {
        const f = lastPlayedFor(t);
        const m = matches.filter(x => x.hg == null && (x.home === t || x.away === t)).sort((a, b) => a.date.localeCompare(b.date))[0];
        return {forrige: f.home === t ? f.away : f.home, opp: m.home === t ? m.away : m.home, runde: m.round};
      }, lag);
      const u = await les(pg, lag), vu = vurder(u, false);
      check(`${liga}: uten scenario handler boksen og svaret om ${k.forrige}, med samme sone og endring som kortet`,
        vu.f.length === 0 && u.boks.includes(`mot ${k.forrige}.`), `${u.boks} | ${u.svar} | kortet ${u.kort} | ${vu.f.join('; ')}`);
      // Eliteserien og OBOS: svaret slutter med at alternativene er et anslag.
      // Testsiden har sin egen setning ("Ratingen er regnet om ...").
      check(`${liga}: svaret sier "Hva de andre resultatene ville gitt, er et anslag."`,
        u.helt.trim().endsWith('Hva de andre resultatene ville gitt, er et anslag.') && !u.helt.includes('Lagstyrkene holdes'), u.helt.slice(-160));
      // 2) Runden simulert, laget vinner 4-0.
      await pg.evaluate(t => {
        const m = matches.filter(x => x.hg == null && (x.home === t || x.away === t)).sort((a, b) => a.date.localeCompare(b.date))[0];
        const hjemme = m.home === t;
        matches.filter(x => x.round === m.round && x.hg == null).forEach(x =>
          x === m ? setMatch(x, hjemme ? 4 : 0, hjemme ? 0 : 4, true, true) : setMatch(x, 1, 1, true, true));
        render();
      }, lag);
      await velg(pg, lag);
      const m = await les(pg, lag), vm = vurder(m, true);
      check(`${liga}: med runde ${k.runde} simulert: "Simulert forrige kamp: 4-0 mot ${k.opp}", "Den simulerte seieren 4-0 ..." i svaret, samme sone og endring`,
        vm.f.length === 0 && m.boks.startsWith(`Simulert forrige kamp: 4-0 mot ${k.opp}.`) && m.svar.startsWith(`Den simulerte seieren 4-0 mot ${k.opp} `) && !m.svar.includes(k.forrige),
        `${m.boks} | ${m.svar} | kortet ${m.kort} | ${vm.f.join('; ')}`);
      await pg.click('#odds .lastmatch');
      await pg.waitForFunction(`(()=>{const a=document.getElementById('qaAnswer');return a&&!a.classList.contains('loading')&&a.textContent.length>20})()`, {timeout: 60000});
      // Selve svarteksten, uten merkelappen "Simulert" og kopiknappene.
      // Svarteksten slik "Kopier tekst" gir den (svaret vises som avsnitt, 5.10.2026).
      const klikk = await pg.evaluate(() => document.querySelector('#qaAnswer .qt') && qaKopi ? qaKopi.svar : '');
      check(`${liga}: trykk på boksen viser svaret om samme kamp`, klikk.startsWith(m.svar), klikk.slice(0, 120));
      // 3) Et scenario uten lagets egne kamper: forrige kamp er fortsatt den
      // spilte, men tallene er scenarioets.
      await pg.evaluate(() => { matches.forEach(x => setMatch(x, null, null)); render(); });
      await settle(pg);
      await pg.evaluate(t => { const x = matches.find(y => y.hg == null && y.home !== t && y.away !== t); setMatch(x, 3, 0); render(); }, lag);
      await velg(pg, lag);
      const a = await les(pg, lag), va = vurder(a, false);
      check(`${liga}: scenario uten lagets kamper: "Forrige kamp: ... mot ${k.forrige}", regnet for scenarioet`,
        va.f.length === 0 && a.boks.includes(`mot ${k.forrige}.`), `${a.boks} | ${a.svar} | kortet ${a.kort} | ${va.f.join('; ')}`);
      await pg.evaluate(() => { matches.forEach(x => setMatch(x, null, null)); render(); });
      await velg(pg, lag);
      // 4) Den lagrede forventningen brukes både i boksen og i svaret, også
      // når siden ville regnet et annet tall (odds endret siden filen ble
      // regnet). Og en lagret rad med en annen sone enn kortet brukes ikke:
      // da regnes linja på siden, som svaret.
      const lagret = await pg.evaluate(async t => {
        const e = LASTMATCH.teams[t], gml = JSON.stringify(e), z = qaTargetZone(t);
        const d = await qaLastMatchData(t);
        const ny = Math.min(1, Math.max(0, (d.expected || 0) + (z.pct > 0.5 ? -0.07 : 0.07)));
        // Raden gjelder sonen kortet viser nå. Uten grunnlagsfilen (som
        // testserveren bare leverer når en gruppe ber om den) regner siden
        // tabellen selv, og for et lag nær en grense (Moss, nedrykk rundt 5 %)
        // kan sonen da være en annen enn den workflowen lagret.
        LASTMATCH.teams[t] = {...e, zone: z.key, expected: +ny.toFixed(4)};
        forrigeLinje = null; fillOdds();
        return {gml, ny: Math.round(ny * 100)};
      }, lag);
      const l1 = await les(pg, lag), vl1 = vurder(l1, false);
      check(`${liga}: lagret forventning brukes både i boksen og i svaret (${lagret.ny} % før kampen)`,
        vl1.f.length === 0 && (l1.svar.toLowerCase().includes(`før kampen var den ${lagret.ny} %`) || l1.svar.includes(`Den er ${lagret.ny} %, det samme`)),
        `${l1.boks} | ${l1.svar} | ${vl1.f.join('; ')}`);
      await pg.evaluate((t, gml) => {
        const e = JSON.parse(gml), z = qaTargetZone(t);
        LASTMATCH.teams[t] = {...e, zone: Object.keys(LEAGUE.zones).find(k => k !== z.key && LEAGUE.zones[k].lagSone), expected: 0.5};
        forrigeLinje = null; fillOdds();
      }, lag, lagret.gml);
      await velg(pg, lag);
      const l2 = await les(pg, lag), vl2 = vurder(l2, false);
      check(`${liga}: lagret rad med en annen sone enn kortet brukes ikke; boksen regnes som svaret`,
        vl2.f.length === 0, `${l2.boks} | ${l2.svar} | ${vl2.f.join('; ')}`);
      await pg.evaluate((t, gml) => { LASTMATCH.teams[t] = JSON.parse(gml); forrigeLinje = null; fillOdds(); }, lag, lagret.gml);
      // 5) Alle lagene, uten scenario og med neste runde simulert som 1-1 i
      // alle kampene: boksen og svaret like, og uavgjort både øker og senker.
      if (alle) {
        const r0 = await alleLag(pg, false);
        check(`${liga}: uten scenario stemmer boksen, svaret og kortet for alle ${r0.n} lagene`,
          r0.feil.length === 0, r0.feil.slice(0, 3).join(' | '));
        await pg.evaluate(() => { const R = Math.min(...matches.map(x => x.round));
          matches.filter(x => x.round === R).forEach(x => setMatch(x, 1, 1, true, true)); render(); });
        await settle(pg);
        const r1 = await alleLag(pg, true);
        check(`${liga}: runden simulert som 1-1: boksen, svaret og kortet stemmer for alle ${r1.n} lagene`,
          r1.feil.length === 0, r1.feil.slice(0, 3).join(' | '));
        check(`${liga}: uavgjort som øker (${r1.uavgjort.økte.join(', ') || 'ingen'}) og som senker (${r1.uavgjort.senket.join(', ') || 'ingen'}), ordet følger fortegnet`,
          r1.uavgjort.økte.length > 0 && r1.uavgjort.senket.length > 0 && r1.feil.length === 0,
          `økte ${r1.uavgjort.økte.length}, senket ${r1.uavgjort.senket.length}`);
      }
      await pg.close();
    }
  };
  // Kortet "Neste kamp" viser bare kamper uten resultat (29.9.2026). Før tok
  // det lagets første gjenstående kamp uansett resultat: med runde 23
  // simulert, eller KFUM Oslo-Vålerenga skrevet inn, sto den kampen der med
  // dato og H/U/B-prosenter, som om den var uspilt. Nå: lagets tidligste kamp
  // uten resultat (uten valgt lag: seriens), og kortet skjules når laget ikke
  // har flere. Etter et trykk på H/U/B står "Simulert: ..." øverst, og neste
  // kamp uten resultat under; et nytt trykk gjelder den. Formtipsene sier
  // "simulert" også om resultater som er fylt inn. Kjøres med resten av
  // suiten, eller alene:
  //   node tests/regression.js --bare neste
  const nesteKampKort = async () => {
    setGroup('Neste kamp: bare kamper uten resultat');
    // Kortet slik brukeren ser det, og hvilken kamp det burde vist (regnet
    // her, uten sidens egen hjelper).
    const kort = (pg, lag) => pg.evaluate(t => {
      const nm = document.getElementById('nextMatch'), m = matches.find(x => x.id === nm.dataset.id);
      const ventet = matches.filter(x => (x.hg == null || x.ag == null) && (!t || x.home === t || x.away === t))
        .sort((a, b) => a.date.localeCompare(b.date) || (a.time || '').localeCompare(b.time || ''))[0];
      const res = document.getElementById('nmRes');
      return {skjult: nm.hidden, kamp: m && !nm.hidden ? `${m.home}-${m.away}` : null, harResultat: !!m && m.hg != null,
        ventet: ventet ? `${ventet.home}-${ventet.away}` : null, tekst: nm.innerText.replace(/\s+/g, ' ').trim(),
        bekreftelse: res && !res.hidden ? res.textContent.replace(/\s+/g, ' ').trim() : null};
    }, lag);
    const ferdig = async pg => { await settle(pg); await new Promise(r => setTimeout(r, 400)); };
    const boksen = pg => pg.evaluate(() => { const el = document.querySelector('#odds .lastmatch'); return el ? el.textContent.trim() : ''; });
    for (const [sti, lag] of [['/eliteserien/', 'Vålerenga'], ['/obos/', 'Moss']]) {
      const liga = sti.slice(1, -1), url = base.replace('/eliteserien/', sti);
      const pg = await open(1400, 1000, url + '#team=' + encodeURIComponent(lag));
      await ferdig(pg);
      const r0 = await kort(pg, lag);
      const runde = await pg.evaluate(t => matches.filter(x => x.home === t || x.away === t).sort((a, b) => a.date.localeCompare(b.date))[0].round, lag);
      check(`${liga}: uten scenario viser kortet lagets neste kamp (${r0.ventet})`,
        !r0.skjult && r0.kamp === r0.ventet && !r0.harResultat && !r0.bekreftelse, JSON.stringify(r0));
      // 1) Runden simulert med sidens egen knapp.
      await pg.evaluate(R => document.querySelector(`.round-sim[data-round="${R}"]`).scrollIntoView({block: 'center'}), runde);
      await new Promise(r => setTimeout(r, 300));
      await pg.click(`.round-sim[data-round="${runde}"]`);
      // Rundens egne kamper: "Simuler runden" fyller gruppen i kamplisten, ikke en
      // flyttet kamp med samme rundenummer (Sogndal-Raufoss, 4.10.2026).
      await pg.waitForFunction(R => matches.filter(m => m.round === R && !m.moved).every(m => m.hg != null), {timeout: 60000}, runde);
      await ferdig(pg);
      const r1 = await kort(pg, lag), b1 = await boksen(pg);
      check(`${liga}: runde ${runde} simulert: kortet viser ${r1.ventet}, ikke den simulerte kampen`,
        !r1.skjult && r1.kamp === r1.ventet && !r1.harResultat && !r1.bekreftelse, JSON.stringify(r1));
      check(`${liga}: runde ${runde} simulert: lagboksen sier "Simulert forrige kamp"`, /^Simulert forrige kamp: \d+-\d+ mot /.test(b1), b1);
      // 2) Nullstilt, og lagets kamp skrevet inn med tastaturet: hjemmelaget
      // vinner 2-0.
      await klikk(pg, '#reset');
      await ferdig(pg);
      const id = await pg.evaluate(t => matches.filter(x => x.home === t || x.away === t).sort((a, b) => a.date.localeCompare(b.date))[0].id, lag);
      const rad = `.match[data-id="${id}"]`;
      await pg.evaluate(r => document.querySelector(r).scrollIntoView({block: 'center'}), rad);
      await new Promise(r => setTimeout(r, 300));
      await pg.click(`${rad} [data-side=h]`); await pg.keyboard.type('2');
      await pg.click(`${rad} [data-side=a]`); await pg.keyboard.type('0');
      await pg.keyboard.press('Tab');
      await pg.waitForFunction(i => { const m = matches.find(x => x.id === i); return m.hg === 2 && m.ag === 0; }, {timeout: 20000}, id);
      await ferdig(pg);
      const r2 = await kort(pg, lag);
      // Siste kamp med resultat for laget, regnet her. "Tabell på samme
      // tidspunkt" kan ha fylt inn flere av lagets kamper etter den som ble
      // skrevet inn (OBOS: Moss); da er det den seneste som er "simulert
      // forrige kamp".
      const k2 = await pg.evaluate((i, t) => {
        const m = matches.filter(x => x.hg != null && (x.home === t || x.away === t)).sort((a, b) => b.date.localeCompare(a.date))[0];
        const h = m.home === t;
        return {home: m.home, away: m.away, skrevet: m.id === i, opp: h ? m.away : m.home, res: `${h ? m.hg : m.ag}-${h ? m.ag : m.hg}`,
          ord: m.hg === m.ag ? 'Simulert uavgjort' : (m.hg > m.ag) === h ? 'Den simulerte seieren' : 'Det simulerte tapet'};
      }, id, lag);
      await pg.waitForFunction(() => { const el = document.querySelector('#odds .lastmatch'); return !!el && /prosentpoeng\.$|endret lite på .+\.$|endret ingenting\.$/.test(el.textContent.trim()); }, {timeout: 30000}).catch(() => {});
      const b2 = await boksen(pg);
      const svar2 = await pg.evaluate(async t => (await qaLastMatch(t)).split('\n')[0], lag);
      check(`${liga}: kamp skrevet inn: kortet viser ${r2.ventet}, ikke den innfylte kampen`,
        !r2.skjult && r2.kamp === r2.ventet && !r2.harResultat && (lag !== 'Vålerenga' || k2.skrevet), JSON.stringify({r2, k2}));
      check(`${liga}: skrevet inn: "Simulert forrige kamp: ${k2.res} mot ${k2.opp}" og "${k2.ord} ${k2.res} mot ${k2.opp}" i svaret${k2.skrevet ? ' (kampen som ble skrevet inn)' : ' (fylt inn av "Tabell på samme tidspunkt")'}`,
        b2.startsWith(`Simulert forrige kamp: ${k2.res} mot ${k2.opp}.`) && svar2.startsWith(`${k2.ord} ${k2.res} mot ${k2.opp} `) && !/scenari/i.test(b2 + svar2),
        `${b2} | ${svar2}`);
      // 3) H i kortet: kampen får resultat, "Simulert: ..." står øverst, og
      // kortet går videre. Så B, som gjelder den nye kampen.
      for (const q of ['H', 'B']) {
        const foer = await kort(pg, lag);
        await pg.evaluate(() => document.getElementById('nextMatch').scrollIntoView({block: 'center'}));
        await pg.click(`#nmHub button[data-q="${q}"]`);
        await pg.waitForFunction(k => { const m = matches.find(x => `${x.home}-${x.away}` === k && x.hg != null); return !!m; }, {timeout: 20000}, foer.kamp);
        await ferdig(pg);
        const etter = await kort(pg, lag);
        const trukket = await pg.evaluate(k => { const m = matches.find(x => `${x.home}-${x.away}` === k); return {hg: m.hg, ag: m.ag, home: m.home, away: m.away}; }, foer.kamp);
        const ok = q === 'H' ? trukket.hg > trukket.ag : trukket.hg < trukket.ag;
        check(`${liga}: ${q} i kortet for ${foer.kamp}: "Simulert: ${trukket.home} ${trukket.hg}-${trukket.ag} ${trukket.away}" øverst, og kortet viser ${etter.ventet}`,
          ok && etter.bekreftelse === `Simulert: ${trukket.home} ${trukket.hg}-${trukket.ag} ${trukket.away}` && etter.kamp === etter.ventet && etter.kamp !== foer.kamp && !etter.harResultat
            && etter.tekst.indexOf('Simulert:') < etter.tekst.indexOf(etter.kamp.split('-')[0]),
          JSON.stringify({foer: foer.kamp, etter}));
      }
      // 4) Formtipset: minst tre av lagets fem siste er fylt inn eller
      // trukket (skrevet inn, H og B i kortet, og det "Tabell på samme
      // tidspunkt" fylte), og alle heter "simulert": tallet i tipset er det
      // samme som rutene merket "(simulert)".
      const tips = await pg.evaluate(t => {
        const rad = document.querySelector(`#tbl tr[data-team="${t}"]`);
        return {tips: (rad.querySelector('.form5') || {}).title || '', ruter: [...rad.querySelectorAll('.form b')].map(b => b.title)};
      }, lag);
      const nSim = tips.ruter.filter(x => /\(simulert\)$/.test(x)).length;
      check(`${liga}: formtipset: "${['', 'én', 'to', 'tre', 'fire', 'fem'][nSim]} av dem simulert", like mange som rutene merket "(simulert)", ingen "lagt inn" eller "scenario"`,
        nSim >= 3 && tips.tips.endsWith(`, ${['', 'én', 'to', 'tre', 'fire', 'fem'][nSim]} av dem simulert`) && !/lagt inn|scenari/.test(tips.tips + tips.ruter.join()),
        `${tips.tips} | ${tips.ruter.join(', ')}`);
      // 5) Alle lagets kamper fylt: kortet skjules, og "Hva betyr neste
      // kamp?" sier at laget ikke har flere. Resultatene velges så sonen ikke
      // er avgjort (da svarer spørsmålet med det i stedet): uavgjort i alle,
      // ellers annenhver seier og tap, fra dagens tabell.
      let r5 = null, nesteSvar = null, moenster = null;
      for (const mo of ['uavgjort', 'seier og tap']) {
        await klikk(pg, '#reset');
        await ferdig(pg);
        await pg.evaluate((t, mo) => {
          matches.filter(x => x.hg == null && (x.home === t || x.away === t)).forEach((x, i) => {
            const vinn = mo === 'uavgjort' ? null : i % 2 === 0;
            if (vinn === null) setMatch(x, 1, 1);
            else if ((x.home === t) === vinn) setMatch(x, 2, 0); else setMatch(x, 0, 2);
          });
          render();
        }, lag, mo);
        await ferdig(pg);
        r5 = await kort(pg, lag);
        nesteSvar = await pg.evaluate(async t => { const z = qaTargetZone(t); return {svar: await qaNextMatch(t), avgjort: !!qaSettled(t, z)}; }, lag);
        moenster = mo;
        if (!nesteSvar.avgjort) break;
      }
      check(`${liga}: alle lagets kamper fylt (${moenster}): kortet er skjult, og "Hva betyr neste kamp?" sier "${lag} har ingen kamper uten resultat igjen."`,
        r5.skjult && !nesteSvar.avgjort && nesteSvar.svar === `${lag} har ingen kamper uten resultat igjen.`, `${JSON.stringify(r5)} | ${JSON.stringify(nesteSvar)}`);
      await pg.close();
      // 6) Uten valgt lag: seriens neste kamp uten resultat, også når den
      // første er fylt inn.
      const u = await open(1400, 1000, url + '#team=');
      await ferdig(u);
      const u0 = await kort(u, null);
      await u.evaluate(() => { const m = matches.filter(x => x.hg == null).sort((a, b) => a.date.localeCompare(b.date) || (a.time || '').localeCompare(b.time || ''))[0]; setMatch(m, 3, 1); render(); });
      await ferdig(u);
      const u1 = await kort(u, null);
      check(`${liga}: uten valgt lag: kortet viser seriens neste kamp uten resultat (${u0.ventet}, så ${u1.ventet})`,
        !u0.skjult && u0.kamp === u0.ventet && !u1.skjult && u1.kamp === u1.ventet && u1.kamp !== u0.kamp && !u1.harResultat,
        JSON.stringify({u0, u1}));
      // Ingen "scenariet" i sidens kilde: bøyningen er "scenarioet".
      const kilde = await u.evaluate(async () => (await fetch(location.pathname)).text());
      check(`${liga}: sidens kilde har ikke "scenariet"`, !kilde.includes('scenariet'), `${(kilde.match(/scenariet/g) || []).length} treff`);
      await u.close();
    }
  };
  // Linja under "Neste kamp" ("Nedrykksfaren for Vålerenga: 3 % med seier,
  // 10 % med uavgjort, 18 % med tap.") skal ha nøyaktig tallene i svaret på
  // "Hva betyr neste kamp?", også rett etter "Simuler runden". Før ble linja
  // regnet før tabellen var ferdig med det nye scenarioet, med det gamle
  // scenarioets tall som utgangspunkt, og ble ikke regnet om (29.9.2026,
  // Vålerenga: 0/5/13 i linja, 3/10/18 i svaret). Uten scenario skal ingenting
  // endre seg. Kjøres med resten av suiten, eller alene:
  //   node tests/regression.js --bare nestelinje
  const nesteKampLinje = async () => {
    setGroup('Neste kamp: linja og svaret fra samme ferdige tabell');
    const linjeRe = /^(.+) for (.+): (\S+ %) med seier, (\S+ %) med uavgjort, (\S+ %) med tap\.$/;
    // Venter til linja er regnet for tabellen slik den er nå (eller skjult
    // fordi sonen er avgjort), og leser linja, kortet og svaret.
    const les = async (pg, lag) => {
      await pg.waitForFunction(t => {
        const el = document.getElementById('nmImpact'), z = qaTargetZone(t);
        if (z && qaSettled(t, z)) return true;
        return !!el && !el.hidden && !el.classList.contains('venter') && el.textContent.trim().length > 10
          && !!nmImpactKey && nmImpactKey.startsWith(`${t}|`) && nmImpactKey.split('|')[3] === qaScenarioKey();
      }, {timeout: 60000}, lag).catch(() => {});
      return pg.evaluate(async t => {
        const el = document.getElementById('nmImpact'), nm = document.getElementById('nextMatch');
        const m = matches.find(x => x.id === nm.dataset.id), z = qaTargetZone(t);
        const v = matches.filter(x => x.hg == null && (x.home === t || x.away === t))
          .sort((a, b) => a.date.localeCompare(b.date) || (a.time || '').localeCompare(b.time || ''))[0];
        return {lag: t, linje: el.hidden ? null : el.textContent.trim(), svar: await qaNextMatch(t),
          avgjort: !!(z && qaSettled(t, z)), kort: m && !nm.hidden ? `${m.home}-${m.away}` : null,
          kortRunde: m ? m.round : null, ventet: v ? `${v.home}-${v.away}` : null};
      }, lag);
    };
    // Tallene i svaret, der det har dem ("endrer lite" og "betyr lite" har
    // ikke alle), mot tallene i linja.
    const sammenlign = r => {
      if (r.avgjort) return {f: r.linje ? [`sonen er avgjort, men linja vises: ${r.linje}`] : [], n: 0, avgjort: true};
      const l = r.linje && r.linje.match(linjeRe);
      if (!l) return {f: [`linja: "${r.linje}"`], n: 0};
      const s = r.svar, seier = s.match(/^Seier mot .+? (?:endrer .+? lite \((\S+ %)\)|(?:øker|senker) .+? til (\S+ %) \()/) || [];
      const svar = {seier: seier[1] || seier[2] || null, uavgjort: (s.match(/Uavgjort gir (\S+ %),/) || [])[1] || null,
        tap: (s.match(/mens tap (?:senker|øker) den til (\S+ %)\./) || [])[1] || null};
      const linje = {seier: l[3], uavgjort: l[4], tap: l[5]}, f = [];
      let n = 0;
      for (const k of ['seier', 'uavgjort', 'tap']) if (svar[k] !== null) { n++; if (svar[k] !== linje[k]) f.push(`${k}: linja ${linje[k]}, svaret ${svar[k]}`); }
      if (l[2] !== r.lag) f.push(`linja gjelder ${l[2]}`);
      if (!s.toLowerCase().includes(l[1].toLowerCase())) f.push(`sonen "${l[1]}" står ikke i svaret`);
      return {f, n, linje: `${linje.seier}/${linje.uavgjort}/${linje.tap}`, svar: `${svar.seier}/${svar.uavgjort}/${svar.tap}`};
    };
    // Alle lagene, som valgt lag: feil, og hvor mange som hadde alle tre tall.
    const alleLag = async pg => {
      const lagene = await pg.evaluate(() => TEAMS.slice()), feil = [];
      let tre = 0, sjekket = 0;
      for (const t of lagene) {
        await pg.select('#teamSelect', t);
        await settle(pg);
        const v = sammenlign(await les(pg, t));
        if (v.f.length) feil.push(`${t}: ${v.f.join('; ')}`);
        if (v.n === 3) tre++;
        if (v.n > 0) sjekket++;
      }
      return {feil, tre, sjekket, n: lagene.length};
    };
    for (const [sti, lag, alle] of [['/eliteserien/', 'Vålerenga', true], ['/obos/', 'Moss', true]]) {
      const liga = sti.slice(1, -1), url = base.replace('/eliteserien/', sti);
      const pg = await open(1400, 1000, url + '#team=' + encodeURIComponent(lag));
      await settle(pg);
      // 1) Uten scenario.
      const u = await les(pg, lag), vu = sammenlign(u);
      check(`${liga}: uten scenario: kortet viser ${u.ventet}, og linja har svarets tall (${vu.linje || '-'})`,
        u.kort === u.ventet && vu.f.length === 0 && vu.n >= 1, `${vu.f.join('; ')} | linja ${u.linje} | svaret ${u.svar}`);
      if (alle) {
        const a0 = await alleLag(pg);
        check(`${liga}: uten scenario: linja har svarets tall for alle lagene (${a0.sjekket} sammenlignet, ${a0.tre} med alle tre tall)`,
          a0.feil.length === 0 && a0.tre >= 3, a0.feil.slice(0, 3).join(' | '));
        await pg.select('#teamSelect', lag);
        await settle(pg);
      }
      // 2) Lagets neste runde simulert med sidens egen knapp, mens laget er
      // valgt. Vent til tabellen er ferdig, så på linja.
      const R = await pg.evaluate(t => matches.filter(x => x.hg == null && (x.home === t || x.away === t)).sort((a, b) => a.date.localeCompare(b.date))[0].round, lag);
      await klikk(pg, `.round-sim[data-round="${R}"]`);
      await pg.waitForFunction(r => matches.filter(m => m.round === r && !m.moved).every(m => m.hg != null), {timeout: 60000}, R);
      await settle(pg);
      const s = await les(pg, lag), vs = sammenlign(s);
      check(`${liga}: runde ${R} simulert: "Neste kamp" har flyttet til ${s.ventet}`,
        s.kort === s.ventet && s.kortRunde !== R, JSON.stringify({kort: s.kort, runde: s.kortRunde}));
      check(`${liga}: runde ${R} simulert: seier, uavgjort og tap i linja er svarets tall (linja ${vs.linje || '-'}, svaret ${vs.svar || '-'})`,
        vs.f.length === 0 && vs.n >= 1, `${vs.f.join('; ')} | linja ${s.linje} | svaret ${s.svar}`);
      if (alle) {
        const a1 = await alleLag(pg);
        check(`${liga}: runde ${R} simulert: linja har svarets tall for alle lagene (${a1.sjekket} sammenlignet, ${a1.tre} med alle tre tall)`,
          a1.feil.length === 0 && a1.tre >= 3, a1.feil.slice(0, 3).join(' | '));
      }
      await pg.close();
    }
  };
  // KORTET OG SVARENE: SAMME TALL, FRA FILEN ELLER TABELLENS SIMULERING.
  // 2.10.2026 viste kortet "Neste kamp" 91/80/66 % for Haugesund og 25/10/5 %
  // for Stabæk, svaret på "Hva betyr neste kamp?" 92/80/67 og 24/10/4: kortet
  // var regnet uten grunnlagsfilen (2 500 sesonger oppå tabellens 10 000),
  // svaret fra filen. Nå kommer alle betingede tall fra filens 100 000
  // sesonger når den er i bruk, og fra tabellens egen simulering (samme
  // antall sesonger og frø, QA_N_BETINGET) ellers. For alle lag i begge
  // ligaene, med filen og med en simulert runde: kortet og svaret har samme
  // tall, med filen er de regnet rett fra filens fordelinger, og linja om
  // forrige kamp i lagboksen er svarets (fra filen, ikke lastmatch.json).
  // Hver kjøring i poolen logges (runZoneTasks), så testen ser hvor mange
  // sesonger tallene bygger på, og at utgangspunktet er tabellens, telt for
  // telt. Kjøres med resten av suiten, eller alene:
  //   node tests/regression.js --bare betinget
  const betingetLike = async () => {
    setGroup('Kortet og svarene: samme tall, fra grunnlagsfilen eller tabellens simulering');
    const linjeRe = /^(.+) for (.+): (\S+ %) med seier, (\S+ %) med uavgjort, (\S+ %) med tap\.$/;
    // Laget valgt i menyen: vent på tabellen, på kortet regnet for laget,
    // kampen og scenarioet (nøkkelen sier også om filen er i bruk), og på tall
    // i linja om forrige kamp.
    const velg = async (pg, t) => {
      await pg.select('#teamSelect', t);
      await settle(pg);
      await pg.waitForFunction(t => {
        const el = document.getElementById('nmImpact'), z = qaTargetZone(t);
        if (z && qaSettled(t, z)) return true;
        return !!el && !el.hidden && !el.classList.contains('venter')
          && nmImpactKey === `${t}|${z.key}|${document.getElementById('nextMatch').dataset.id}|${qaScenarioKey()}|${GRUNNLAG ? 'fil' : ''}`;
      }, {timeout: 60000}, t).catch(() => {});
      await pg.waitForFunction(() => { const el = document.querySelector('#odds .lastmatch');
        return !!el && /prosentpoeng\.$|endret lite på .+\.$|endret ingenting\.$/.test(el.textContent.trim()); }, {timeout: 30000}).catch(() => {});
    };
    // Kortet, svaret, boksen og linja svarets tall gir, filens tall for
    // kortets kamp, og kjøringene i poolen siden laget ble valgt (fra).
    const les = (pg, t, fra) => pg.evaluate(async (t, fra) => {
      const z = qaTargetZone(t), el = document.getElementById('nmImpact'), nm = document.getElementById('nextMatch');
      const m = matches.find(x => x.id === nm.dataset.id), avgjort = !!(z && qaSettled(t, z));
      const svar = await qaNextMatch(t), d = await qaLastMatchData(t), forrigeSvar = await qaLastMatch(t);
      const bx = document.querySelector('#odds .lastmatch'), boks = bx ? bx.textContent.replace(/\s+/g, ' ').trim() : '';
      // Linja svarets tall gir, med de samme feltene som boksen (forrigeLinjeOppdater):
      // tallet fra før kampen (foer) og forventningen UAVRUNDET, og sonens tall
      // fra utregningen. forrigeKampRad
      // alene runder forventningen til fire desimaler (for lastmatch.json), og
      // ved en kant ga det 3 mot boksens 4 prosentpoeng (Moss, 3.10.2026).
      // Gjelder lastmatch.json, bruker boksen og svaret den.
      const lagretRad = d && !d.noMatch && z && lagretForrige(t, d.m, z.key);
      const l = !d || d.noMatch ? null : lagretRad ? qaLastMatchLine(t, lastMatchEntry(t))
        : qaLastMatchLine(t, {...forrigeKampRad(d), expected: d.expected, foer: d.foer, naa: d.tableP, iScen: matches.includes(d.m)});
      const tmp = document.createElement('div');
      if (l) tmp.innerHTML = l.html;
      let fil = null;
      if (GRUNNLAG && !qaScenarioKey() && m && z) {
        const {openMatches} = buildQaOpen(), idx = openMatches.indexOf(m), n = TEAMS.length, ti = TI[t];
        const p = id => { const u = GRUNNLAG.fil.utfall[id]; if (!u) return null;
          let s = 0; for (let k = z.lo - 1; k <= z.hi - 1; k++) s += u[ti * n + k]; return s / GRUNNLAG.N; };
        const H = m.home === t, base = p('base');
        const vis = x => x == null ? null : pctTxt(Math.min(1, Math.max(0, z.pct + (x - base))), z.mat);
        const raa = [p(`${idx}:${H ? 'H' : 'B'}`), p(`${idx}:U`), p(`${idx}:${H ? 'B' : 'H'}`)];
        fil = {seier: vis(raa[0]), uavgjort: vis(raa[1]), tap: vis(raa[2]), tabellErFil: Math.abs(z.pct - base) < 1e-9,   // sum av c/N mot (sum c)/N: bare avrunding
               prosent: raa.map(x => x == null ? null : +(x * 100).toFixed(2))};
      }
      return {lag: t, avgjort, linje: el.hidden ? null : el.textContent.trim(), svar, boks, forrigeSvar,
        fraSvar: l ? tmp.textContent.replace(/\s+/g, ' ').trim() : null, kamp: m ? `${m.home}-${m.away}` : null,
        lagret: !!(d && d.m && z && lagretForrige(t, d.m, z.key)), fil, kjor: __kjor.slice(fra)};
    }, t, fra);
    const tallFra = r => {
      const l = r.linje && r.linje.match(linjeRe), s = r.svar;
      const seier = s.match(/^Seier mot .+? (?:endrer .+? lite \((\S+ %)\)|(?:øker|senker) .+? til (\S+ %) \()/) || [];
      return {kort: l ? {seier: l[3], uavgjort: l[4], tap: l[5]} : null,
        svar: {seier: seier[1] || seier[2] || null, uavgjort: (s.match(/Uavgjort gir (\S+ %),/) || [])[1] || null,
               tap: (s.match(/mens tap (?:senker|øker) den til (\S+ %)\./) || [])[1] || null}};
    };
    // Feilene for ett lag. medFil: tallene skal være filens; ellers skal hver
    // kjøring ha tabellens antall sesonger og tabellens utgangspunkt.
    const vurder = (r, medFil, N) => {
      const f = [], {kort, svar} = tallFra(r);
      let tre = false;
      if (r.avgjort) { if (r.linje) f.push(`sonen er avgjort, men kortet har tall: ${r.linje}`); }
      else if (!kort) f.push(`kortet: "${r.linje}"`);
      else {
        for (const k of ['seier', 'uavgjort', 'tap']) {
          if (svar[k] !== null && svar[k] !== kort[k]) f.push(`${k}: kortet ${kort[k]}, svaret ${svar[k]}`);
          if (medFil && (!r.fil || r.fil[k] !== kort[k])) f.push(`${k}: kortet ${kort[k]}, filen ${r.fil && r.fil[k]}`);
        }
        tre = ['seier', 'uavgjort', 'tap'].every(k => svar[k] !== null);
        if (medFil && r.fil && !r.fil.tabellErFil) f.push('tabellens tall for sonen er ikke filens');
      }
      if (r.fraSvar === null || r.boks !== r.fraSvar) f.push(`forrige kamp: boksen "${r.boks}", svaret gir "${r.fraSvar}"`);
      // Og tallet i boksen står i selve svaret (qaLastMatch).
      const pp = r.boks.match(/med (\d+) prosentpoeng\.$/);
      // Avgjort sone (2.12.2026): svaret sier ikke prosentpoeng; «endret
      // ingenting» i svaret krever at boksen ikke viser en endring.
      const avgjortSvar = /endret ingenting: |^\S.* (sikret .+|gjorde(, sammen med de andre resultatene i runden,)? at .+)\. Før kampen var \S+ (<1|>99|\d+) %\.$|^Etter .+ (har .+ sikret|er det klart at|er .+ rykket ned|kan .+ ikke )/.test((r.forrigeSvar || '').split('\n\n')[0]);
      if (avgjortSvar ? (/endret ingenting/.test(r.forrigeSvar) && pp)
          : (pp ? !new RegExp(`med ${pp[1]} prosentpoeng`).test(r.forrigeSvar) : !/endret lite på/.test(r.forrigeSvar)))
        f.push(`forrige kamp: boksen "${r.boks}", svaret "${r.forrigeSvar}"`);
      if (medFil && r.lagret) f.push('boksen bygger på lastmatch.json, ikke filen');
      const grupper = new Set(r.kjor.map(x => x.gruppe));
      for (const g of [...(r.avgjort ? [] : ['kort', 'impact']), 'forrige']) if (!grupper.has(g)) f.push(`ingen kjøring i gruppen ${g}`);
      for (const x of r.kjor) {
        if (x.sesonger !== N) f.push(`${x.gruppe}: ${x.sesonger} sesonger, ikke ${N}`);
        if (!medFil && x.N !== N) f.push(`${x.gruppe}: sendt med N = ${x.N}`);
        if (x.base !== null && x.tabell !== null && Math.round(x.base * N) !== Math.round(x.tabell * N))
          f.push(`${x.gruppe}: utgangspunktet ${x.base}, tabellen ${x.tabell}`);
        if (x.base !== null && x.tabell === null) f.push(`${x.gruppe}: tabellen var ikke ferdig`);
      }
      return {f, tre, sammenlignet: !!kort, kjoringer: r.kjor.length};
    };
    const alleLag = async (pg, medFil, N) => {
      const lagene = await pg.evaluate(() => TEAMS.slice()), feil = [], eks = {};
      let tre = 0, sammenlignet = 0, kjoringer = 0;
      for (const t of lagene) {
        const fra = await pg.evaluate(() => __kjor.length);
        await velg(pg, t);
        const r = await les(pg, t, fra), v = vurder(r, medFil, N);
        if (v.f.length) feil.push(`${t}: ${v.f.slice(0, 3).join('; ')}`);
        if (v.tre) tre++;
        if (v.sammenlignet) sammenlignet++;
        kjoringer += v.kjoringer;
        if (r.fil) eks[t] = {kamp: r.kamp, prosent: r.fil.prosent};
      }
      return {feil, tre, sammenlignet, kjoringer, n: lagene.length, eks};
    };
    for (const liga of ['eliteserien', 'obos']) {
      const url = base.replace('/eliteserien/', `/${liga}/`);
      if (!live) GRUNNLAG_MODUS = {innhold: {[liga]: await grunnlagFilFor(liga)}};
      try {
        const pg = await open(1400, 1000, url);
        await pg.waitForFunction('typeof GRUNNLAG_STATUS!=="undefined" && GRUNNLAG_STATUS!=="venter"', {timeout: 120000});
        await settle(pg);
        // Logg hver kjøring: gruppe, N, sesongene svaret bygger på,
        // utgangspunktet og tabellens tall for samme lag og sone.
        const N = await pg.evaluate(() => {
          window.__kjor = [];
          const ekte = runZoneTasks;
          runZoneTasks = (payload, tasks, onTask, gruppe) => ekte(payload, tasks, onTask, gruppe).then(res => {
            const d = lastMC && lastMCFinal && lastMCScenarioKey === qaScenarioKey() ? lastMC[TEAMS[payload.ti]] : null;
            let tabell = null;
            if (d) { tabell = 0; for (let k = payload.zone.lo - 1; k <= payload.zone.hi - 1; k++) tabell += d[k]; }
            __kjor.push({gruppe: gruppe.split(':')[0], N: payload.N, sesonger: res.sesonger, base: res.base ? res.base.prob : null, tabell});
            return res; });
          return {status: GRUNNLAG_STATUS, fil: GRUNNLAG ? GRUNNLAG.N : null, tabell: MC_N, betinget: QA_N_BETINGET};
        });
        // Lokalt leverer testserveren filen siden godtar (grunnlagFilFor); på
        // den publiserte siden kan den være under ny regning.
        const medFil = !live || N.status === 'i bruk';
        if (!medFil) console.log(`    (${liga}: grunnlagsfilen er ikke i bruk på den publiserte siden (${N.status}); bare scenariodelen)`);
        else check(`${liga}: grunnlagsfilen er i bruk (${N.fil} sesonger), og siden regner betingede tall med tabellens ${N.tabell}`,
          N.status === 'i bruk' && N.fil === 100000 && N.betinget === N.tabell, JSON.stringify(N));
        // 1) Med filen, uten scenario.
        const a = medFil ? await alleLag(pg, true, N.fil) : null;
        if (a) check(`${liga}: med filen har kortet og svaret filens tall for alle ${a.n} lagene (${a.sammenlignet} kort, ${a.tre} med alle tre tall i svaret, ${a.kjoringer} kjøringer, alle fra filen), og linja om forrige kamp er svarets`,
          a.feil.length === 0 && a.sammenlignet >= 10 && a.tre >= 3, a.feil.slice(0, 3).join(' | '));
        if (a && !live && liga === 'obos') {
          // Lagene fra 2.10.2026 (runde 24 i OBOS-ligaen), slik filen for
          // bildet (DATA_DAG) har dem: seier / uavgjort / tap i prosent.
          const vist = ['Haugesund', 'Stabæk', 'Strømsgodset', 'Kongsvinger'].map(t => a.eks[t] ? `${t} (${a.eks[t].kamp}): ${a.eks[t].prosent.join(' / ')}` : `${t}: -`);
          console.log(`    Filens tall i bildet fra ${DATA_DAG}, seier / uavgjort / tap: ${vist.join('; ')}`);
        }
        // 2) Lagets neste runde simulert: siden regner selv, alt fra
        // tabellens simulering.
        const R = await pg.evaluate(() => Math.min(...matches.filter(x => x.hg == null).map(x => x.round)));
        await klikk(pg, `.round-sim[data-round="${R}"]`);
        await pg.waitForFunction(r => matches.filter(m => m.round === r && !m.moved).every(m => m.hg != null), {timeout: 60000}, R);
        await settle(pg);
        const s = await alleLag(pg, false, N.tabell);
        check(`${liga}: runde ${R} simulert: kortet og svaret har samme tall for alle ${s.n} lagene (${s.sammenlignet} kort, ${s.tre} med alle tre), og alle ${s.kjoringer} kjøringene har tabellens ${N.tabell} sesonger og nøyaktig tabellens utgangspunkt`,
          s.feil.length === 0 && s.sammenlignet >= 10 && s.tre >= 3 && s.kjoringer >= 3 * s.n, s.feil.slice(0, 3).join(' | '));
        await pg.close();
        // 3) Filen kommer sent (6 s): kortet regnes først uten filen, og
        // byttes til filens tall når den er tatt i bruk.
        if (!live) {
          const lag = liga === 'obos' ? 'Haugesund' : 'Vålerenga';
          GRUNNLAG_MODUS = {innhold: {[liga]: await grunnlagFilFor(liga)}, forsinkelse: 6000};
          // Ikke open(): den venter til nettverket er stille, altså på filen.
          const sp = await browser.newPage();
          sp.on('pageerror', e => errors.push(`${url}: ${e.message}`));
          await sp.setViewport({width: 1400, height: 1000});
          await sp.goto(url + '#team=' + encodeURIComponent(lag), {waitUntil: 'domcontentloaded'});
          const regnet = (t, fil) => !!nmImpactKey && nmImpactKey.startsWith(`${t}|`) && nmImpactKey.endsWith(fil ? '|fil' : '|')
            && !document.getElementById('nmImpact').classList.contains('venter') && !document.getElementById('nmImpact').hidden;
          await sp.waitForFunction(regnet, {timeout: 60000}, lag, false).catch(() => {});
          const foer = await sp.evaluate(() => ({status: GRUNNLAG_STATUS, kort: document.getElementById('nmImpact').textContent.trim()}));
          await sp.waitForFunction('GRUNNLAG_STATUS==="i bruk"', {timeout: 60000}).catch(() => {});
          await sp.waitForFunction(regnet, {timeout: 60000}, lag, true).catch(() => {});
          await sp.evaluate(() => { window.__kjor = []; });
          const r = await les(sp, lag, 0), {kort, svar} = tallFra(r);
          check(`${liga}: filen kommer sent: kortet for ${lag} regnes først uten filen og viser filens tall når den er i bruk ("${foer.kort}" → "${r.linje}")`,
            foer.status === 'venter' && linjeRe.test(foer.kort) && !!kort && !!r.fil
              && ['seier', 'uavgjort', 'tap'].every(k => kort[k] === r.fil[k] && (svar[k] === null || svar[k] === kort[k])),
            JSON.stringify({foer, linje: r.linje, fil: r.fil, svar: r.svar}));
          await sp.close();
        }
      } finally { if (!live) GRUNNLAG_MODUS = null; }
    }
  };
  // Nullstill skal gi nøyaktig samme tabell og svar som en ny lasting, fra
  // grunnlagsfilen, uten ny tabellsimulering. Før ble filen avvist ("feil
  // avtrykk") når den kom mens et scenario var fylt inn (vanlig på mobil) eller
  // siden ble åpnet med et scenario i adressen: lagstyrkene var fortsatt
  // scenarioets da avtrykket ble regnet. Da ga Nullstill sidens egen tabell
  // (10 000 sesonger: Glimt 80 %) i stedet for filens (79 %) (29.9.2026).
  // Testen trykker på selve Nullstill-knappen etter en simulert runde, et
  // resultat skrevet med tastaturet og "Simuler tomme kamper", med filen
  // lastet først og med filen holdt tilbake til scenarioet er fylt inn, og
  // etter å ha åpnet siden med et scenario i adressen. Kjøres med resten av
  // suiten, eller alene:
  //   node tests/regression.js --bare nullstill
  const nullstillGrunnlag = async () => {
    setGroup('Nullstill gir grunnlagsfilens tabell og svar');
    // Testserveren svarer 404 på grunnlagsfilen som standard; her leveres
    // Eliteseriens fil (lokalt: den siden godtar, se grunnlagFilFor).
    if (!live) GRUNNLAG_MODUS = {innhold: {eliteserien: await grunnlagFilFor('eliteserien')}};
    try {
      const lag = 'Vålerenga', url = base + '#team=' + encodeURIComponent(lag);
      const SPM = ['why', 'nextmatch', 'keyround'];
      // Tabellen og svarene slik siden viser dem, og hvor tabellen kommer fra.
      // Venter på merkene for tilstanden som vises (siste svar fra merke-
      // Workeren gjelder gjeldende badgeRunId), så leses tabellen.
      const tilstand = async pg => { await pg.waitForFunction(() => window.__merkeRun === badgeRunId, {timeout: 60000}); return pg.evaluate(async (t, spm) => {
        const svar = {};
        for (const id of spm) svar[id] = await QA_QUESTIONS.find(q => q.id === id).run(t, () => {});
        return {status: GRUNNLAG_STATUS, N: lastMCN, filN: GRUNNLAG ? GRUNNLAG.N : null, key: lastMCScenarioKey, final: lastMCFinal,
          mc: JSON.stringify(lastMC), tabell: document.querySelector('#tbl tbody').innerText, svar,
          gull: TEAMS.filter(x => lastMC[x][0] > 0.001).map(x => `${x} ${(lastMC[x][0] * 100).toFixed(2)}`).join(', ')};
      }, lag, SPM); };
      // Siden, med tabellsimuleringene talt (Worker-meldinger uten mode) og
      // grunnlagsfilen eventuelt holdt tilbake til slipp() kalles.
      const aapne = async (adresse, holdTilbake) => {
        const pg = await browser.newPage();
        pg.on('pageerror', e => errors.push(`${adresse}: ${e.message}`));
        await pg.evaluateOnNewDocument(() => {
          window.__tabellsim = 0; window.__merkeRun = null;
          const W = window.Worker;
          window.Worker = function (u, o) { const w = new W(u, o), post = w.postMessage.bind(w);
            w.postMessage = m => { if (m && !m.mode) window.__tabellsim++; return post(m); };
            // Merkene ("Sikret plass") kommer fra sin egen Worker etter tabellen.
            w.addEventListener('message', e => { if (e.data && e.data.mode === 'badges') window.__merkeRun = e.data.runId; });
            return w; };
        });
        let holdt = null, slipp = () => {};
        if (holdTilbake) {
          await pg.setRequestInterception(true);
          pg.on('request', r => { if (/grunnlag\.json/.test(r.url()) && !holdt) holdt = r; else r.continue(); });
          slipp = () => { if (holdt) holdt.continue(); };
        }
        await pg.setViewport({width: 1400, height: 1000});
        await pg.goto(adresse, {waitUntil: 'domcontentloaded'});
        await pg.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true && lastMC', {timeout: 120000});
        if (!holdTilbake) await pg.waitForFunction('GRUNNLAG_STATUS!=="venter"', {timeout: 60000});
        return {pg, slipp: () => slipp()};
      };
      // Referansen: en vanlig lasting.
      const ref0 = await aapne(url, false);
      await settle(ref0.pg);
      const ref = await tilstand(ref0.pg);
      check(`referansen: filen er i bruk ved sidelasting (${ref.gull})`, ref.status === 'i bruk' && ref.N === ref.filN, `${ref.status}, N ${ref.N}`);
      // Et scenario til adressen i tilfelle 7: runden simulert.
      const R = await ref0.pg.evaluate(() => Math.min(...matches.filter(m => m.round).map(m => m.round)));
      await ref0.pg.close();
      const lagScenario = {
        runde: async pg => { const r = await pg.evaluate(t => matches.filter(x => (x.home === t || x.away === t) && !x.moved).sort((a, b) => a.date.localeCompare(b.date))[0].round, lag);
          await klikk(pg, `.round-sim[data-round="${r}"]`);
          await pg.waitForFunction(rr => matches.filter(m => m.round === rr && !m.moved).every(m => m.hg != null), {timeout: 60000}, r); },
        tastatur: async pg => { const id = await pg.evaluate(() => matches[0].id), rad = `.match[data-id="${id}"]`;
          await pg.$eval(rad, el => el.scrollIntoView({block: 'center'}));
          await pg.click(`${rad} [data-side=h]`); await pg.keyboard.type('2');
          await pg.click(`${rad} [data-side=a]`); await pg.keyboard.type('1'); await pg.keyboard.press('Tab');
          await pg.waitForFunction(i => { const m = matches.find(x => x.id === i); return m.hg === 2 && m.ag === 1; }, {timeout: 20000}, id); },
        tomme: async pg => { await klikk(pg, '#simRest'); await pg.waitForFunction('matches.every(m=>m.hg!=null)', {timeout: 60000}); },
      };
      const vurder = async (pg, navn) => {
        const foer = await pg.evaluate(() => window.__tabellsim);
        await klikk(pg, '#reset');
        await settle(pg);
        await new Promise(r => setTimeout(r, 800));
        const e = await tilstand(pg), nye = await pg.evaluate(() => window.__tabellsim) - foer;
        const ulikeSvar = SPM.filter(id => e.svar[id] !== ref.svar[id]);
        check(`${navn}: Nullstill bruker grunnlagsfilen (${e.gull}), uten ny tabellsimulering`,
          e.status === 'i bruk' && e.N === e.filN && e.key === '' && e.final && nye === 0,
          `status ${e.status}, N ${e.N}, nye tabellsimuleringer ${nye}`);
        check(`${navn}: tabellen og svarene (${SPM.join(', ')}) er identiske med sidelastingen`,
          e.mc === ref.mc && e.tabell === ref.tabell && ulikeSvar.length === 0,
          `tabelltall ${e.mc === ref.mc ? 'like' : 'ulike'}, visning ${e.tabell === ref.tabell ? 'lik' : `ulik (${(() => { const a = e.tabell.split('\n'), b = ref.tabell.split('\n'); const i = a.findIndex((x, k) => x !== b[k]); return `nå «${(a[i] || '').replace(/\t/g, ' | ')}», ved lasting «${(b[i] || '').replace(/\t/g, ' | ')}»`; })()})`}, ulike svar: ${ulikeSvar.join(', ') || 'ingen'}${ulikeSvar.length ? ` (${e.svar[ulikeSvar[0]].slice(0, 80)} / ${ref.svar[ulikeSvar[0]].slice(0, 80)})` : ''}`);
      };
      for (const [hva, tekst] of [['runde', 'runden simulert'], ['tastatur', 'resultat skrevet med tastaturet'], ['tomme', '"Simuler tomme kamper"']]) {
        for (const sent of [false, true]) {
          const {pg, slipp} = await aapne(url, sent);
          await lagScenario[hva](pg);
          await settle(pg);
          if (sent) { slipp(); await pg.waitForFunction('GRUNNLAG_STATUS!=="venter"', {timeout: 60000}); await settle(pg); }
          await vurder(pg, `${tekst}, filen ${sent ? 'kom etter scenarioet (som på mobil)' : 'lastet først'}`);
          await pg.close();
        }
      }
      // Åpnet med et scenario i adressen (delt lenke).
      const {pg: p0} = await aapne(url, false);
      await lagScenario.runde(p0);
      const kode = await p0.evaluate(() => encodeScenario());
      await p0.close();
      const {pg} = await aapne(`${base}#s=${kode}&team=${encodeURIComponent(lag)}`, false);
      await settle(pg);
      const aapnet = await pg.evaluate(() => ({fylt: matches.filter(m => m.hg != null).length, status: GRUNNLAG_STATUS}));
      check(`åpnet med et scenario i adressen: filen godtas (${aapnet.fylt} kamper fylt)`, aapnet.fylt > 0 && aapnet.status === 'i bruk', JSON.stringify(aapnet));
      await vurder(pg, 'åpnet med scenario i adressen');
      await pg.close();
    } finally { if (!live) GRUNNLAG_MODUS = null; }
  };
  // ---- Poengjusteringer fra NFF (data/justeringer.json) ----
  // Åsane ble trukket ett poeng i 2026 (vedtak 3.3., registrert 4.3. på
  // fotball.no). Siden viste 20 poeng, fotball.no 19. Trekket skal gjelde
  // tabellen, rangeringen, rundetabellen, simuleringen, "Hva må ... gjøre?"
  // og grunnlagsfilen, og ikke Eliteserien.
  //   node tests/regression.js --bare justering
  const poengjusteringer = async () => {
    setGroup('Poengjusteringer: Åsane trukket et poeng');
    // Den offisielle tabellen og justeringene fra fotball.no-siden lagret
    // 25.9.2026 (tests/kilder/testdata), lest med den samme parseren som den
    // daglige kontrollen. Sammenlignes med siden når den får kampene fra
    // samme dag (openMedDag), ikke dagens: da gjelder sammenligningen like
    // godt etter neste runde. Den daglige kontrollen tar dagens tabell.
    const {execFileSync} = require('child_process');
    const offisiell = JSON.parse(execFileSync('python3', ['-c', `
import json, sys
sys.path.insert(0, 'scripts')
import nff_source as n
side = open('tests/kilder/testdata/nff_obos_2026-09-25.html', encoding='utf-8').read()
print(json.dumps({'tabell': n.parse_tabell(side, 'obos'), 'justeringer': n.parse_justeringer(side, 'obos')}))`], {cwd: ROOT}).toString());
    const dag = await openMedDag(1400, 900, base.replace('/eliteserien/', '/obos/'), 'obos', '2026-09-25');
    const rd = await dag.evaluate(() => [...document.querySelectorAll('#tbl tbody tr')].map(tr => ({lag: tr.dataset.team,
      plass: +tr.querySelector('.pos').textContent, k: +tr.children[2].textContent, p: tr.querySelector('.pts').textContent.trim()})));
    await dag.close();
    const ob = await open(1400, 900, base.replace('/eliteserien/', '/obos/'));
    const r = await ob.evaluate(async () => {
      const rader = [...document.querySelectorAll('#tbl tbody tr')].map(tr => ({lag: tr.dataset.team,
        plass: +tr.querySelector('.pos').textContent, p: tr.querySelector('.pts').textContent.trim(), tittel: tr.querySelector('.pts').title}));
      const kamp = {}; BASE.forEach(b => { kamp[b[0]] = {k: b[1], poeng: b[2] * 3 + b[3]}; });
      const q = buildQaOpen(), aa = TI['Åsane'];
      // Simuleringen med og uten trekket: samme frø, samme kamper, samme
      // modell, bare Åsanes utgangspoeng ulikt. Med trekket skal det gi
      // nøyaktig sidens egne tall (lastMC).
      const kjor = P0 => new Promise(res => {
        const w = new Worker(URL.createObjectURL(new Blob([WORKER_SRC], {type: 'application/javascript'})));
        w.onmessage = e => { const d = e.data; if (d.mode !== 'prob' || d.done < d.total) return; w.terminate(); res(d.out); };
        w.postMessage({runId: 1, seed: hashStr(q.scenarioKey + '|impact'), mu: MODEL.mu, H: MODEL.H, k: FORM_K,
          ...simStilling(q.open),
          P0: Array.from(P0), G0: Array.from(q.G0), F0: Array.from(q.F0), open: q.open.map(o => [o[0], o[1]]),
          oddsOverride: q.oddsOverride, N: MC_N});
      });
      const utenP0 = Float64Array.from(q.P0); utenP0[aa] += 1;
      const [med, uten] = await Promise.all([kjor(q.P0), kjor(utenP0)]);
      const avvikMotSiden = Math.max(...TEAMS.map((t, i) => Math.max(...med[i].map((x, j) => Math.abs(x - lastMC[t][j])))));
      const ned = (out, l) => zoneSum(out[TI[l]], 'ned');
      const A = await innsiktData();
      const howto = String(await qaHowTo('Åsane')).replace(/<[^>]+>/g, '');
      const sisteRunde = computeAt(ROUND_SEQ.length - 1).find(x => x.name === 'Åsane');
      const runde1 = computeAt(0).find(x => x.name === 'Åsane');
      return {rader, kamp, P0: q.P0[aa], grunnlagIBruk: GRUNNLAG_STATUS === 'i bruk', just: JUSTERINGER.map(j => [j.dato, j.lag, j.poeng, j.maal || 0]), grunnlagP0: grunnlagInndata(GRUNNLAG_N).P0[aa], innsiktP0: A && A.P0 ? A.P0[aa] : null,
        basePos: basePos['Åsane'], avvikMotSiden, howto, sisteRunde: [sisteRunde.pts, sisteRunde.just], runde1: [runde1.pts, runde1.just, runde1.w * 3 + runde1.d],
        ned: {med: {Åsane: ned(med, 'Åsane'), Raufoss: ned(med, 'Raufoss')}, uten: {Åsane: ned(uten, 'Åsane'), Raufoss: ned(uten, 'Raufoss')}},
        sum: [med[aa].reduce((a, b) => a + b, 0), uten[aa].reduce((a, b) => a + b, 0)],
        jnote: [...document.querySelectorAll('#legend .jnote')].map(e => ({tekst: e.textContent, href: e.querySelector('a') ? e.querySelector('a').href : null})),
        // Avsnittet om opprykkskvalifiseringen under fargeforklaringen er
      // fjernet (1.10.2026); at opprykksspillet ikke er modellert, står under
      // "Begrensninger" i modellsjekken.
      lnoteOBOS: document.querySelectorAll('#legend .lnote').length,
      begrensning: /Opprykksspillet mellom 3\. og 6\. plass og kvalikkampen for 14\. plass er ikke modellert/.test(document.body.textContent),
      jnoteForLnote: (() => { const j = document.querySelector('#legend .jnote'), l = document.querySelector('#legend .lnote');
          return !!j && (!l || !!(j.compareDocumentPosition(l) & Node.DOCUMENT_POSITION_FOLLOWING)); })()};
    });
    const aa = r.rader.find(x => x.lag === 'Åsane'), kp = r.kamp['Åsane'].poeng;
    check('Åsane: poengsummen i tabellen er kampenes poeng minus 1, med stjerne foran ("*19")', aa.p === `*${kp - 1}`, JSON.stringify(aa));
    check('og forklaringen i title sier trekk på et poeng fra NFF',
      aa.tittel.startsWith(`${kp - 1} poeng, etter trekk på et poeng fra NFF.`), aa.tittel);
    const andre = r.rader.filter(x => x.lag !== 'Åsane');
    check('de andre lagene: kampenes poeng, uten stjerne', andre.every(x => x.p === String(r.kamp[x.lag].poeng)),
      JSON.stringify(andre.filter(x => x.p !== String(r.kamp[x.lag].poeng))));
    // Mot den offisielle tabellen fra samme dag, alle 16 lag.
    const off = Object.fromEntries(offisiell.tabell.map(x => [x.lag, x]));
    const ulike = rd.filter(x => !off[x.lag] || x.k !== off[x.lag].k || x.p.replace('*', '') !== String(off[x.lag].poeng)
      || x.plass !== off[x.lag].plass || x.p.startsWith('*') !== off[x.lag].merket);
    check('med kampene fra 25.9: kamper, poeng, plass og stjerne som fotball.no samme dag, alle 16 lag',
      rd.length === 16 && ulike.length === 0, JSON.stringify(ulike.map(x => [x, off[x.lag]])));
    const dA = rd.find(x => x.lag === 'Åsane'), dR = rd.find(x => x.lag === 'Raufoss');
    check('med kampene fra 25.9: Åsane *19 på 15. plass, Raufoss 19 på 16.',
      dA.p === '*19' && dA.plass === 15 && dR.p === '19' && dR.plass === 16, JSON.stringify([dA, dR]));
    check('justeringene på siden er de samme som fotball.no sine', JSON.stringify(offisiell.justeringer.map(j => [j.dato, j.lag, j.poeng, j.maal]))
      === JSON.stringify(r.just) && r.just.length === 1, `${JSON.stringify(offisiell.justeringer)} mot ${JSON.stringify(r.just)}`);
    check('rangeringen før scenarioet (basePos) bruker trekket', r.basePos === aa.plass, `${r.basePos} mot ${aa.plass}`);
    check('simuleringen (P0), "Hva må ... gjøre?" og grunnlagsfilen starter Åsane på samme poengsum',
      r.P0 === kp - 1 && r.innsiktP0 === kp - 1 && r.grunnlagP0 === kp - 1, `${r.P0} ${r.innsiktP0} ${r.grunnlagP0}`);
    const mH = /ta (\d+) av de \d+ poengene som er igjen for å komme opp på (\d+)/.exec(r.howto);
    check('"Hva må Åsane gjøre?" regner fra poengsummen med trekket', !!mH && +mH[2] - +mH[1] === kp - 1, r.howto);
    check('rundetabellen: trekket gjelder fra 4. mars, altså alle runder',
      r.sisteRunde[0] === kp - 1 && r.sisteRunde[1] === -1 && r.runde1[0] === r.runde1[2] - 1 && r.runde1[1] === -1,
      JSON.stringify([r.sisteRunde, r.runde1]));
    // Regner siden selv (lokalt, der grunnlagsfilen svarer 404), er tallene
    // nøyaktig de samme. Er grunnlagsfilen i bruk (den publiserte siden),
    // kommer sidens tall fra den: 100 000 sesonger regnet med oppgaveformen,
    // så de kan bare være like innenfor støyen. At filen bruker trekket, viser
    // P0-sjekken over.
    check(r.grunnlagIBruk ? 'simuleringen med trekket gir grunnlagsfilens tall innenfor 3 prosentpoeng'
                          : 'simuleringen med trekket gir nøyaktig sidens tall',
      r.grunnlagIBruk ? r.avvikMotSiden < 0.03 : r.avvikMotSiden === 0, String(r.avvikMotSiden));
    check('med trekket: høyere nedrykkssjanse for Åsane og lavere for Raufoss enn uten',
      r.ned.med.Åsane > r.ned.uten.Åsane + 0.01 && r.ned.med.Raufoss < r.ned.uten.Raufoss, JSON.stringify(r.ned));
    check('fordelingen summerer til 1 med og uten', r.sum.every(x => Math.abs(x - 1) < 1e-9), JSON.stringify(r.sum));
    check('under tabellen: "* Åsane trukket et poeng." med lenke til vedtaket',
      r.jnote.length === 1 && r.jnote[0].tekst === '* Åsane trukket et poeng.'
      && r.jnote[0].href === 'https://www.fotball.no/lov-og-reglement/beslutninger-fra-utvalg/2026/poengtrekk-for-asane/' && r.jnoteForLnote,
      JSON.stringify(r.jnote));
    // Stjernen står foran tallet, utenfor til venstre i cellen: tallet står på
    // linje med poengene til de andre lagene, i tabellen og rundetabellen, på
    // stor skjerm og mobil.
    const linje = () => ob.evaluate(() => {
      const rader = [...document.querySelectorAll('#tbl tbody tr')].map(tr => {
        const td = tr.querySelector('td.pts'), r = document.createRange();
        const tall = [...td.querySelectorAll('*'), td].flatMap(e => [...e.childNodes]).find(n => n.nodeType === 3 && /\d/.test(n.textContent));
        r.selectNodeContents(tall);
        const t = r.getBoundingClientRect(), c = td.getBoundingClientRect(), st = td.querySelector('.just');
        return {lag: tr.dataset.team, tekst: td.textContent, hoyre: Math.round(t.right * 10) / 10, tallV: t.left, celle: [c.left, c.right],
          stjerne: st ? [st.getBoundingClientRect().left, st.getBoundingClientRect().right] : null};
      });
      return {kanter: [...new Set(rader.map(x => x.hoyre))], aa: rader.find(x => x.lag === 'Åsane'), stjerner: rader.filter(x => x.stjerne).length};
    });
    for (const [w, h] of [[1400, 900], [390, 800]]) {
      await ob.setViewport({width: w, height: h});
      await sleep(400);
      for (const visning of ['tabellen', 'rundetabellen']) {
        if (visning === 'rundetabellen') { await ob.$eval('#roundPrev', e => e.click()); await sleep(500); }
        const l = await linje();
        check(`${w} px, ${visning}: "*" foran tallet, utenfor til venstre i cellen, og alle poengtall står på linje`,
          l.kanter.length === 1 && l.stjerner === 1 && l.aa.tekst.startsWith('*') && l.aa.stjerne[1] <= l.aa.tallV + 0.5
          && l.aa.stjerne[0] >= l.aa.celle[0], JSON.stringify(l));
        if (visning === 'rundetabellen') { await ob.$eval('#roundNext', e => e.click()); await sleep(500); }
      }
    }
    check('OBOS: ingen merknad om opprykkskvalifiseringen under fargeforklaringen, men setningen under "Begrensninger" står',
      r.lnoteOBOS === 0 && r.begrensning, JSON.stringify({lnote: r.lnoteOBOS, begrensning: r.begrensning}));
    console.log(`    (nedrykk med trekket: Åsane ${(100 * r.ned.med.Åsane).toFixed(1)} %, Raufoss ${(100 * r.ned.med.Raufoss).toFixed(1)} %;`
      + ` uten: ${(100 * r.ned.uten.Åsane).toFixed(1)} %, ${(100 * r.ned.uten.Raufoss).toFixed(1)} %)`);
    await ob.close();
    // Eliteserien har ingen justeringer: ingen stjerne, ingen merknad, poeng = 3V + U.
    const es = await open();
    const e = await es.evaluate(() => ({J: JUSTERINGER.length, stjerner: document.querySelectorAll('#tbl td.pts .just').length,
      jnote: document.querySelectorAll('#legend .jnote').length,
      likt: compute().rows.every(x => x.pts === x.w * 3 + x.d && x.just === 0)}));
    check('Eliteserien: ingen justeringer, ingen stjerne eller merknad, poeng = 3V + U', e.J === 0 && e.stjerner === 0 && e.jnote === 0 && e.likt, JSON.stringify(e));
    await es.close();
  };
  // Overskriftene står over tallene sine (3.10.2026). "P" sto 7 px til høyre
  // for poengtallene mellom 401 og 640 px (vanlige telefoner, 412-430 px) og
  // 5 px over 640 px: poengcellene har 12 px luft til høyre, overskriften
  // hadde 5 eller 7. Måler høyrekanten på teksten i overskriften og på
  // innholdet i hver celle (tekst, eller Styrke-boksen), for P og K og de
  // andre synlige kolonnene, i begge ligaene og i rundetabellen. Kjøres med
  // resten av suiten, eller alene:
  //   node tests/regression.js --bare kanter
  const overskriftKanter = async () => {
    setGroup('Tabellen: overskriftene står over tallene sine');
    const maal = pg => pg.evaluate(() => {
      const vis = el => el.offsetParent !== null && getComputedStyle(el).display !== 'none';
      // Høyrekanten på det som vises: Styrke-boksen som boks, ellers teksten
      // (uten posisjonerte merker som stjernen ved Åsane).
      const hoyre = el => { const boks = el.querySelector('.formbox'); if (boks) return boks.getBoundingClientRect().right;
        const rs = []; const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let n = w.nextNode(); n; n = w.nextNode()) { const pe = n.parentElement;
          if (!n.nodeValue.trim() || !vis(pe) || getComputedStyle(pe).position === 'absolute') continue;
          const r = document.createRange(); r.selectNodeContents(n); rs.push(...r.getClientRects()); }
        return rs.length ? Math.max(...rs.map(x => x.right)) : null; };
      const ut = {};
      [...document.querySelectorAll('#tbl thead th')].forEach((th, i) => {
        if (i < 2 || !vis(th)) return;
        const h = hoyre(th), d = [...document.querySelectorAll('#tbl tbody tr')].map(tr => tr.children[i])
          .filter(td => td && vis(td)).map(hoyre).filter(x => x != null);
        if (h != null && d.length) ut[th.innerText.trim()] = Math.max(...d.map(x => Math.abs(x - h)));
      });
      return ut;
    });
    for (const [sti, liga] of [['/eliteserien/', 'Eliteserien'], ['/obos/', 'OBOS']]) {
      const pg = await open(1400, 900, base.replace('/eliteserien/', sti));
      await settle(pg);
      for (const w of [360, 390, 430, 1400]) {
        await pg.setViewport({width: w, height: 900});
        await sleep(300);
        for (const runde of [false, true]) {
          await pg.evaluate(r => { selRoundIdx = r ? currentRoundIdx() - 1 : null; render(); }, runde);
          await sleep(200);
          const m = await maal(pg), skjev = Object.entries(m).filter(([, v]) => v > 0.5);
          check(`${liga} ${w} px, ${runde ? 'rundetabellen' : 'dagens tabell'}: P og K står over tallene sine (høyrekant ±0,5 px), og ${Object.keys(m).length - 2} andre kolonner`,
            m.P != null && m.K != null && m.P <= 0.5 && m.K <= 0.5 && !skjev.length && (runde || Object.keys(m).length >= 6),
            JSON.stringify(m));
        }
      }
      await pg.evaluate(() => { selRoundIdx = null; render(); });
      await pg.close();
    }
  };
  // Tidsrekkefølge (3.10.2026): sannsynligheten for en kamp regnes med
  // lagstyrkene etter de innfylte resultatene med TIDLIGERE dato, aldri med
  // kampens eget resultat eller kamper samme dag eller senere. Før endret
  // prosentene ved FKH-Stabæk seg med kampens eget resultat (0-2: H 48 %,
  // 2-0: H 51 %). For et lag i hver liga, med lagets tre første uspilte
  // kamper A, B og C i samme rolle (hjemme eller borte), C etter B:
  // (1) A med ulike resultater gir samme prosenter ved A;
  // (2) et resultat i A endrer B; (3) et resultat i C endrer ikke B, verken i
  // kamplisten, på kortet "Neste kamp" eller i det simuleringen får
  // (oddsOverride og forskyvningen i simStilling); (4) to kamper samme dag
  // påvirker ikke hverandre (B flyttet til As dag). Uten scenario får
  // Workeren nøyaktig lagstyrkene uten scenario og ingen forskyvning.
  // Kjøres med resten av suiten, eller alene:
  //   node tests/regression.js --bare tidsrekkefolge
  const tidsrekkefolge = async () => {
    setGroup('Tidsrekkefølge: en kamps sannsynlighet bygger bare på tidligere resultater');
    for (const [sti, liga, lag] of [['/obos/', 'OBOS', 'Haugesund'], ['/eliteserien/', 'Eliteserien', 'Brann']]) {
      const pg = await open(1400, 900, base.replace('/eliteserien/', sti) + '#team=' + encodeURIComponent(lag));
      await settle(pg);
      const r = await pg.evaluate(lag => {
        // B og C har laget i samme rolle som i A (hjemme eller borte): et
        // hjemmeresultat flytter angrep og hjemmefordel like mye, så bortestyrken
        // (att - ha) og dermed bortekampene endres ikke av det, og omvendt.
        // Ellers ville (2) og (3) ikke kunne skille ny og gammel regel.
        const egne = matches.filter(m => m.hg == null && (m.home === lag || m.away === lag)).sort((x, y) => x.date.localeCompare(y.date));
        const A = egne[0], hjemmeA = A.home === lag;
        const B = egne.find(m => m.date > A.date && (m.home === lag) === hjemmeA);
        const C = egne.find(m => m.date > B.date && (m.home === lag) === hjemmeA);   // samme rolle, ellers endrer den ikke B uansett
        const les = m => { const el = document.querySelector(`.match[data-id="${m.id}"] .quick`);
          return JSON.stringify({dom: [...el.querySelectorAll('.pct[data-o]')].map(x => x.textContent), r: rateFor(m.home, m.away).map(x => +x.toFixed(12))}); };
        const kort = () => [...document.querySelectorAll('#nmHub button[data-q]')].map(b => b.textContent).join(' ');
        const sim = m => { const {open} = buildQaOpen(), j = open.findIndex(o => o[0] === TI[m.home] && o[1] === TI[m.away]), S = simStilling(open);
          const O = S.forskyvningIdx && S.forskyvningIdx[j] != null ? S.forskyvning[S.forskyvningIdx[j]] : null;
          return JSON.stringify({O: O && Object.fromEntries(Object.entries(O).map(([k, v]) => [k, v.map(x => +x.toFixed(12))])), odds: oddsOverrideFor(m.home, m.away)}); };
        const sett = (m, hg, ag) => { setMatch(m, hg, ag); render(); };
        const tom = () => { matches.forEach(m => setMatch(m, null, null)); render(); };
        const ut = {lag, A: `${A.home}-${A.away} ${A.date}`, B: `${B.home}-${B.away} ${B.date}`, C: `${C.home}-${C.away} ${C.date}`};
        // Uten scenario: ingen forskyvning, lagstyrkene uten scenario.
        tom();
        const S0 = simStilling(buildQaOpen().open), b0 = baseStilling();
        ut.utenScenario = !S0.forskyvning && ['att', 'con', 'ha', 'hc'].every(k => S0[k].every((v, i) => v === b0[k][i] && v === LIVE[k][i]));
        // (1) A tom, 0-2 og 2-0.
        const a0 = les(A); sett(A, 0, 2); const a1 = les(A); sett(A, 2, 0); const a2 = les(A);
        ut.en = {likt: a0 === a1 && a1 === a2, a0, a1, a2};
        // (2) et resultat i A endrer B.
        tom(); const b0r = les(B); sett(A, 5, 0); const b1r = les(B);
        ut.to = {endret: b0r !== b1r, b0r, b1r};
        // (3) et resultat i C endrer ikke B: kamplisten, kortet, simuleringen.
        tom(); const bL = les(B), bS = sim(B), k0 = kort(); sett(C, 5, 0); const bL2 = les(B), bS2 = sim(B), k1 = kort();
        ut.tre = {likt: bL === bL2 && bS === bS2 && k0 === k1 && k0.length > 0, bL, bL2, bS: bS.slice(0, 120), bS2: bS2.slice(0, 120), k0, k1};
        // Simuleringen bruker det samme som kamplisten for B, med et resultat i A.
        tom(); sett(A, 5, 0);
        { const {open} = buildQaOpen(), j = open.findIndex(o => o[0] === TI[B.home] && o[1] === TI[B.away]), S = simStilling(open);
          const O = S.forskyvning[S.forskyvningIdx[j]], st = {att: S.att.map((v, i) => v + O.att[i]), con: S.con.map((v, i) => v + O.con[i]), ha: S.ha.map((v, i) => v + O.ha[i]), hc: S.hc.map((v, i) => v + O.hc[i])};
          const sr = stateRate(st, B.home, B.away), lr = stateRate(stillingForKamp(B.home, B.away), B.home, B.away), od = oddsOverrideFor(B.home, B.away);
          ut.samme = {modell: Math.abs(sr[0] - lr[0]) < 1e-9 && Math.abs(sr[1] - lr[1]) < 1e-9, odds: !od || JSON.stringify(od) === JSON.stringify(rateFor(B.home, B.away))}; }
        // (4) samme dag: B flyttes til As dag.
        tom(); const dB = B.date; B.date = A.date; refreshLiveState(); render();
        const s0 = les(B); sett(A, 5, 0); const s1 = les(B);
        ut.fire = {likt: s0 === s1, s0, s1};
        tom(); B.date = dB; refreshLiveState(); render();
        return ut;
      }, lag);
      check(`${liga}: uten scenario får Workeren lagstyrkene uten scenario og ingen forskyvning (tallene uendret)`, r.utenScenario, JSON.stringify(r));
      check(`${liga} (1): ${r.A} med 0-2 og 2-0 gir samme prosenter ved kampen som uten resultat`, r.en.likt, JSON.stringify(r.en));
      check(`${liga} (2): et resultat i ${r.A} endrer prosentene i ${r.B}`, r.to.endret, JSON.stringify(r.to));
      check(`${liga} (3): et resultat i ${r.C} endrer ikke ${r.B} i kamplisten, på kortet eller i simuleringen`, r.tre.likt, JSON.stringify(r.tre));
      check(`${liga}: simuleringen får samme målrater for ${r.B} som kamplisten (lagstyrker og odds)`, r.samme.modell && r.samme.odds, JSON.stringify(r.samme));
      check(`${liga} (4): to kamper samme dag påvirker ikke hverandre (${r.B} flyttet til samme dag som ${r.A})`, r.fire.likt, JSON.stringify(r.fire));
      await pg.close();
    }
  };
  // "Fyll ut runden når jeg legger inn et resultat" (3.10.2026): fyller bare
  // de tomme kampene i SAMME GRUPPE som kampen du endret, slik kamplisten
  // viser den (4.10.2026): rundens egne kamper, eller en flyttet kamp med
  // gruppen den spilles i (Sogndal-Raufoss står for seg etter runde 27). Er
  // gruppen allerede fylt ut, endres bare den ene kampen. Før fylte den alle tomme
  // kamper til og med rundens siste dato: "Simuler runden" på OBOS runde 24
  // og så H på Strømmen-Sandnes Ulf fylte i tillegg rundene 25, 26 og 27 (24
  // kamper), fordi Sogndal-Raufoss i runde 24 er flyttet til 21. oktober.
  // Med en runde som har en flyttet kamp i begge ligaene: OBOS runde 24
  // (Sogndal-Raufoss) og Eliteserien runde 12 (hele runden flyttet til
  // 24.-25. oktober, mellom runde 24 og 25). Klikkene går gjennom kamplisten
  // som for en bruker. Også "Simuler runden", "Simuler tomme kamper",
  // avkryssingsboksen og rundetabellen. Kjøres med resten av suiten, eller alene:
  //   node tests/regression.js --bare fyllrunden
  // LAGBOKSEN (1.12.2026): en sone laget ikke kan nå, vises ikke. «Trygg
  // plass» står først når ingen sone foran kan nås og kvalik eller nedrykk er
  // 1 % eller mer, og da summerer tallene til 100. «Ingenting er i spill»
  // står bare når alle sonene laget kan nå er avgjort (3.12.2026), med lagets
  // faktiske verste og beste plass. Alle lag i begge ligaene, i bildet, og det
  // ekte tilfellet med Vålerenga fra 2.12.2026.
  //   node tests/regression.js --bare lagboks
  const lagboks = async () => {
    setGroup('Lagboksen: ingen soner laget ikke kan nå, «Trygg plass» for lag i bunnen');
    for (const [sti, liga] of [['/eliteserien/', 'Eliteserien'], ['/obos/', 'OBOS']]) {
      const pg = await open(1400, 900, base.replace('/eliteserien/', sti) + '#team=');
      await settle(pg);
      if (await pg.evaluate(() => !matches.some(isEmpty))) {
        check(`${liga}: sesongen er ferdigspilt, lagboksen har ingen soner å vise (hoppet over)`, true, ''); await pg.close(); continue;
      }
      // Alt unntatt de tre siste rundene fylt (frø 1): da kan lag i bunnen ikke
      // lenger nå topp 4/topp 6, og noen lag har ingenting i spill.
      await pg.evaluate(async () => {
        document.getElementById('autoFillToggle').checked = false;
        const maxR = Math.max(...matches.map(m => m.round));
        await simulateTypicalAsync(matches.filter(m => isEmpty(m) && m.round <= maxR - 3), 1);
        render();
      });
      await pg.waitForFunction(() => lastMCFinal === true && lastMCScenarioKey === qaScenarioKey(), {timeout: 120000});
      const lagene = await pg.evaluate(() => TEAMS.slice());
      const feil = [], sett = {trygg: 0, ingenting: 0, umulig: 0, summer: 0, kopi: 0, klikk: 0};
      for (const lag of lagene) {
        await pg.select('#teamSelect', lag);
        // Også merke-Workeren: spennet og om sonene er avgjort kommer fra ytterNaa (reviewer 3.12.).
        await pg.waitForFunction(lag => SELECTED_TEAM === lag && lastMCFinal && lastMCScenarioKey === qaScenarioKey() && document.querySelector('#odds .odds-row') && lastYtterSig === badgeSignatureOf(compute().rows, matches.filter(isEmpty).map(m => [m.home, m.away])), {timeout: 60000}, lag).catch(() => feil.push(`${lag}: lagboksen ble ikke tegnet`));
        const r = await pg.evaluate(lag => {
          const d = lastMC[lag], soner = lagboksSoner(d, lag);
          const knapper = [...document.querySelectorAll('#odds .odds-jump')].map(b => ({tall: b.querySelector('strong').textContent, tekst: b.textContent.replace(b.querySelector('strong').textContent, '')}));
          const flat = document.querySelector('#odds .odds-row.flat');
          const umulige = ZONE_KEYS.filter(k => LEAGUE.zones[k] && LEAGUE.zones[k].boxLabel && soneStatus(lag, k) === -1);
          const foran = ZONE_KEYS.some(k => LEAGUE.zones[k] && LEAGUE.zones[k].lo === 1 && soneStatus(lag, k) !== -1);
          const bakP = ['kvalik', 'nedrykk'].filter(k => LEAGUE.zones[k]).map(k => sonesjanse(d, k));
          const soneAttr = [...document.querySelectorAll('#odds .odds-jump')].map(b => b.dataset.zone);
          const tryggMulig = matStatus(lag, 1, (LEAGUE.zones.kvalik || {}).boundary || 13) !== -1;
          const aapne = ZONE_KEYS.filter(k => LEAGUE.zones[k] && LEAGUE.zones[k].boxLabel && soneStatus(lag, k) === 0).map(k => LEAGUE.zones[k].boxLabel);
          const bakAapen = ['kvalik', 'nedrykk'].some(k => LEAGUE.zones[k] && soneStatus(lag, k) === 0);
          const y = ytterNaa()[lag];
          return {soner, knapper, flat: flat ? flat.textContent : null, umulige: umulige.map(k => LEAGUE.zones[k].boxLabel), foran, bakMaks: Math.max(...bakP), soneAttr, tryggMulig, aapne, bakAapen, y};
        }, lag);
        // Hver knapp har sin egen sone: tester og kode som slår opp
        // .odds-jump[data-zone="kvalik"], skal treffe kvalik-tallet (reviewer 1.12.).
        if (new Set(r.soneAttr).size !== r.soneAttr.length) feil.push(`${lag}: to knapper har samme data-zone (${r.soneAttr.join(', ')})`);
        const etiketter = r.knapper.map(k => k.tekst);
        if (r.umulige.some(e => etiketter.includes(e))) feil.push(`${lag}: viser en sone laget ikke kan nå (${r.umulige.join(', ')})`);
        if (r.umulige.length) sett.umulig++;
        const trygg = etiketter.includes('Trygg plass');
        // Også når kvalik eller nedrykk er mulig, men under 1 % (Vålerenga 2.12.:
        // «Trygg plass >99 %, Kvalik <1 %»), ikke «Ingenting er i spill».
        const skal = !r.foran && (r.bakMaks >= 0.01 || r.bakAapen) && r.tryggMulig;
        if (trygg !== skal) feil.push(`${lag}: «Trygg plass» ${trygg ? 'vises' : 'mangler'} (foran ${r.foran}, kvalik/nedrykk ${r.bakMaks})`);
        if (trygg) {
          sett.trygg++;
          if (etiketter[0] !== 'Trygg plass') feil.push(`${lag}: «Trygg plass» står ikke først`);
          const hele = r.knapper.map(k => /^\d+ %$/.test(k.tall) ? +k.tall.slice(0, -2) : null);
          if (hele.every(v => v != null)) {
            sett.summer++;
            if (hele.reduce((x, y) => x + y, 0) !== 100) feil.push(`${lag}: summen er ${hele.reduce((x, y) => x + y, 0)} (${r.knapper.map(k => k.tall).join(' + ')})`);
          }
          // «Kopier tekst» følger boksen, og klikk på Trygg plass åpner «Hvorfor» for kvalik.
          const kk = await pg.evaluate(async lag => {
            const kopi = await kopiTekstLagboks(lag);
            const ekte = qaJumpToWhy; let sone = null;
            qaJumpToWhy = z => { sone = z; };
            try { [...document.querySelectorAll('#odds .odds-jump')].find(b => /Trygg plass/.test(b.textContent)).click(); } finally { qaJumpToWhy = ekte; }
            const tall = document.querySelector('#odds .odds-jump strong').textContent;
            return {kopi, sone, tall};
          }, lag);
          if (kk.kopi.includes(`Trygg plass ${kk.tall}`)) sett.kopi++; else feil.push(`${lag}: «Kopier tekst» uten «Trygg plass ${kk.tall}»: ${kk.kopi.split('\n').slice(0, 3).join(' / ')}`);
          if (kk.sone === 'kvalik') sett.klikk++; else feil.push(`${lag}: klikk på Trygg plass åpnet sonen ${kk.sone}`);
        }
        if (r.flat) {
          sett.ingenting++;
          // «Ingenting er i spill» bare når alle sonene laget kan nå er avgjort,
          // spennet er lagets faktiske verste og beste plass, og ingen «N av 100
          // simuleringer» laget av en prosent (3.12.2026).
          if (r.aapne.length) feil.push(`${lag}: «Ingenting er i spill», men ${r.aapne.join(', ')} er mulig: ${r.flat}`);
          if (/ av 100 simuleringer/.test(r.flat)) feil.push(`${lag}: «N av 100 simuleringer»: ${r.flat}`);
          const spenn = r.y.verst === r.y.best ? `ender på ${r.y.best}. plass` : `ender mellom ${r.y.best}. og ${r.y.verst}. plass`;
          if (!r.flat.includes(spenn)) feil.push(`${lag}: spennet er ikke ${r.y.best}.-${r.y.verst}. plass: ${r.flat}`);
        }
        // «Kopier tekst» viser det samme som boksen, med samme grense (1 %), for
        // alle lag (1.12.2026). Før tok kopien bort soner under 0,5 % som boksen viste.
        const kopiLinje = await pg.evaluate(async lag => { const l = (await kopiTekstLagboks(lag)).split('\n'); return l[l.indexOf(lag) + 1]; }, lag);
        const boksLinje = r.flat || r.knapper.map(k => `${k.tekst} ${k.tall}`).join(', ');
        if (kopiLinje !== boksLinje) feil.push(`${lag}: kopien «${kopiLinje}», boksen «${boksLinje}»`);
        if (r.flat && trygg) feil.push(`${lag}: både «Ingenting er i spill» og «Trygg plass»`);
      }
      check(`${liga}: lagboksen viser ingen soner laget ikke kan nå, og «Trygg plass» bare i bunnen når kvalik eller nedrykk er i spill, med sum 100 (${sett.trygg} med Trygg plass, ${sett.ingenting} med «Ingenting er i spill», ${sett.umulig} med en umulig sone)`,
        !feil.length && sett.trygg > 0 && sett.umulig > 0 && sett.summer > 0 && sett.kopi === sett.trygg && sett.klikk === sett.trygg, feil.slice(0, 4).join(' | '));
      // Summen når Trygg plass ville blitt 0 % (reviewer 1.12.): 0,8 % trygg,
      // 9,6 % kvalik og 89,6 % nedrykk. «0 %» betyr umulig, så Trygg plass står
      // som «<1 %».
      const sum0 = await pg.evaluate(() => {
        // Et lag der både kvalik og nedrykk er mulige, så alle tre sonene gjelder.
        const lag = TEAMS.find(t => lagboksSoner(lastMC[t], t).includes(LAGBOKS_TRYGG) && soneStatus(t, 'kvalik') !== -1 && soneStatus(t, 'nedrykk') !== -1);
        if (!lag) return null;
        const g = lagboksTryggGrense(), d = new Array(TEAMS.length).fill(0);
        d[g - 1] = 0.008; d[g] = 0.096; d[g + 1] = 0.448; d[g + 2] = 0.448;
        return {lag, tekster: lagboksTekster(lag, d, [LAGBOKS_TRYGG, 'kvalik', 'nedrykk'])};
      });
      check(`${liga}: Trygg plass 0,8 %, kvalik 9,6 % og nedrykk 89,6 % gir «<1 %», ikke «1 %» eller «0 %»`,
        sum0 && sum0.tekster.trygg === '<1 %', JSON.stringify(sum0));
      await pg.close();
    }
    // Det ekte tilfellet (tests/data/2026-12-02, før runde 29): boksen sa
    // «Ingenting er i spill: Vålerenga ender mellom 5. og 13. plass i 100 av 100
    // simuleringer.», men Vålerenga (32 poeng) kan ende på kvalikplass:
    // brukerens lenke under gir 14. plass. Kvalik skjedde i 0,3 % av
    // simuleringene. Boksen skal vise «Trygg plass >99 %» og «Kvalik <1 %», og
    // for Brann og Fredrikstad (alt avgjort) lagets faktiske spenn, ikke 5.-13.
    const bilde = DATA_DAG;
    DATA_DAG = '2026-12-02';
    try {
      const VIF_LENKE = '#s=7.13.2.0s_15.0.2.3s_14.8.0.3_10.1.4.1s_4.2.2.1_5.6.2.0_12.11.2.0s_3.9.1.0_0.10.2.1s_1.15.2.2s_2.7.2.3s_6.12.2.0s_8.4.5.2_9.14.3.1_11.5.2.5_13.3.7.1s&team=V%C3%A5lerenga';
      const lesBoks = async hash => {
        const lag = decodeURIComponent(hash.split('team=')[1]);
        const pg = await open(1400, 900, base + hash);
        await pg.waitForFunction(lag => SELECTED_TEAM === lag && lastMCFinal && lastMCScenarioKey === qaScenarioKey() && document.querySelector('#odds .odds-row') && lastYtterSig === badgeSignatureOf(compute().rows, matches.filter(isEmpty).map(m => [m.home, m.away])), {timeout: 60000}, lag);
        const r = await pg.evaluate(async lag => {
          const row = document.querySelector('#odds .odds-row');
          const kopi = (await kopiTekstLagboks(lag)).split('\n');
          return {plass: compute().rows.findIndex(x => x.name === lag) + 1, tomme: matches.filter(isEmpty).length,
            flat: row.classList.contains('flat') ? row.textContent.trim() : null,
            knapper: [...row.querySelectorAll('.odds-jump')].map(b => `${b.textContent.replace(b.querySelector('strong').textContent, '')} ${b.querySelector('strong').textContent}`),
            kopi: kopi[kopi.indexOf(lag) + 1], kvalik: sonesjanse(lastMC[lag], 'kvalik'), y: ytterNaa()[lag],
            pts: Object.fromEntries(compute().rows.map(x => [x.name, x.pts])), igjen: matches.filter(isEmpty).map(m => [m.home, m.away])};
        }, lag);
        await pg.close(); return r;
      };
      const lenke = await lesBoks(VIF_LENKE);
      check('eliteserien 2.12.: brukerens lenke gir Vålerenga 14. plass (kvalik er mulig)', lenke.tomme === 0 && lenke.plass === 14, JSON.stringify(lenke));
      const vif = await lesBoks('#team=V%C3%A5lerenga');
      // Spennet er lagets faktiske verste og beste plass: det samme som alle
      // 3^16 utfall av de 16 kampene gir, regnet her uten sidens kode (likt på
      // poeng teller som foran for verste og bak for beste plass).
      const fasit = ytterBrute(vif.pts, vif.igjen, ['Vålerenga', 'Brann', 'Fredrikstad']);
      check('eliteserien 2.12.: alle 3^16 utfall gir Vålerenga 8.-14., Brann 5.-8. og Fredrikstad 7.-13.',
        vif.igjen.length === 16 && JSON.stringify(fasit) === JSON.stringify({'Vålerenga': {verst: 14, best: 8}, 'Brann': {verst: 8, best: 5}, 'Fredrikstad': {verst: 13, best: 7}}), JSON.stringify(fasit));
      check('eliteserien 2.12.: Vålerenga (kvalik mulig, under 1 %) får «Trygg plass >99 %» og «Kvalik <1 %», ikke «Ingenting er i spill»',
        vif.tomme === 16 && vif.kvalik > 0 && vif.kvalik < 0.01 && !vif.flat && vif.knapper.join(', ') === 'Trygg plass >99 %, Kvalik <1 %'
        && vif.kopi === 'Trygg plass >99 %, Kvalik <1 %', JSON.stringify(vif));
      for (const [lag, best, verst] of [['Brann', 5, 8], ['Fredrikstad', 7, 13]]) {
        const r = await lesBoks('#team=' + encodeURIComponent(lag));
        check(`eliteserien 2.12.: ${lag} (alt avgjort) får «Ingenting er i spill» med lagets eget spenn (${best}.-${verst}.), uten «N av 100 simuleringer», og samme i «Kopier tekst»`,
          r.y.best === best && r.y.verst === verst && !!r.flat && r.flat.includes(`ender mellom ${best}. og ${verst}. plass`)
          && !/simuleringer/.test(r.flat) && r.kopi === r.flat, JSON.stringify(r));
      }
      // Etter siste runde (reviewer 3.12., funn 1): to lag som står helt likt,
      // teller begge veier i ytterpunktene (innbyrdes er ikke regnet inn), så
      // kvalik står som åpen (0) for laget på 13. plass. Boksen skal likevel
      // ikke vise «Trygg plass» og «Kvalik <1 %» når sesongen er ferdig, men
      // ingen rad, som før. Statusen er satt for hånd: et ekte helt likt
      // tilfelle ved grensen finnes ikke i bildet.
      const ferdig = await (async () => {
        const pg = await open(1400, 900, base + '#team=V%C3%A5lerenga');
        await pg.evaluate(async () => {
          document.getElementById('autoFillToggle').checked = false;
          await simulateTypicalAsync(matches.filter(isEmpty), 1);
          render();
        });
        await pg.waitForFunction(() => lastMCFinal && lastMCScenarioKey === qaScenarioKey() && lastYtterSig === badgeSignatureOf(compute().rows, []), {timeout: 120000});
        const r = await pg.evaluate(() => {
          const lag = compute().rows[12].name, ekte = soneStatus;
          soneStatus = (t, k) => t === lag && k === 'kvalik' ? 0 : ekte(t, k);
          try {
            const d = lastMC[lag], soner = lagboksSoner(d, lag);
            return {lag, tomme: matches.filter(isEmpty).length, soner, flat: lagboksFlat(lag, d, soner)};
          } finally { soneStatus = ekte; }
        });
        await pg.close(); return r;
      })();
      check('eliteserien 2.12.: ferdig sesong, helt likt ved kvalikgrensen: ingen «Trygg plass»/«Kvalik <1 %» i boksen',
        ferdig.tomme === 0 && ferdig.flat && !ferdig.soner.includes('trygg'), JSON.stringify(ferdig));
      // Låst plass: «ender på 8. plass», ikke «mellom 8. og 8. plass».
      const laast = await (async () => {
        const pg = await open(1400, 900, base + '#team=Brann');
        const t = await pg.evaluate(() => {
          const ekte = ytterNaa;
          ytterNaa = () => ({Brann: {verst: 8, best: 8}});
          try { return ingentingISpill('Brann'); } finally { ytterNaa = ekte; }
        });
        await pg.close(); return t;
      })();
      check('lagboksen: låst plass gir «Brann ender på 8. plass, uansett …»',
        laast === 'Ingenting er i spill: Brann ender på 8. plass, uansett hvordan resten av kampene går.', laast);
    } finally { DATA_DAG = bilde; }
  };
  // KVALIK-KOLONNEN (7.12.2026, bare Eliteserien): Kvalik (14. plass) mellom
  // Topp 4 og Nedrykk, med samme regler som de andre («–» når umulig, «<1 %»,
  // «>99 %», «100 %» bare sikret, sortering). På PC står alle kolonnene. Der
  // de ikke får plass uten sidelengs rulling, viker de i rekkefølgen: avgjort
  // for alle lagene først, så (med lag) soner laget ikke kan nå, så Kvalik,
  // Nedrykk, Topp 4, Gull; den oppdateres ved lagbytte og nye resultater.
  // Den statiske tabellen følger regelen uten lag. OBOS er uendret. Bildet
  // tests/data/2026-12-02 (to runder igjen).
  //   node tests/regression.js --bare kvalikkol
  const kvalikkol = async () => {
    setGroup('Kvalik-kolonnen i Eliteserien og kolonner som viker på smale skjermer');
    const SONE_ID = ['gullHeader', 'europaHeader', 'kvalikHeader', 'nedHeader'];
    const FAST = ['kvalik', 'ned', 'europa', 'gull'];
    const lagSide = async (w, lag, sti = base, js = true) => {
      const pg = await browser.newPage();
      pg.on('pageerror', e => errors.push(`kvalikkol ${w}: ${e.message}`));
      await pg.setJavaScriptEnabled(js);
      await pg.setViewport({width: w, height: 800, isMobile: w < 700, hasTouch: w < 700});
      await pg.goto(sti + '#team=' + encodeURIComponent(lag), {waitUntil: 'networkidle0'});
      if (js) await pg.waitForFunction(() => typeof lastMCFinal !== 'undefined' && lastMCFinal && lastMCScenarioKey === qaScenarioKey()
        && lastYtterSig === badgeSignatureOf(compute().rows, matches.filter(isEmpty).map(m => [m.home, m.away])), {timeout: 120000});
      return pg;
    };
    // Tabellen slik den står: viste sonekolonner, rulling, tekstene i hver
    // kolonne og lagets status, til en uavhengig utregning av rekkefølgen.
    const lesTabell = pg => pg.evaluate(() => {
      const tbl = document.getElementById('tbl'), wrap = tbl.closest('.tblwrap');
      const kol = [['gull', 'gullHeader'], ['europa', 'europaHeader'], ['kvalik', 'kvalikHeader'], ['ned', 'nedHeader']].filter(([, id]) => document.getElementById(id));
      const cls = {gull: 'gull', europa: 'p3', kvalik: 'kv', ned: 'ned'};
      const tekster = Object.fromEntries(kol.map(([k]) => [k, [...tbl.querySelectorAll(`tbody td.odds.${cls[k]}`)].map(td => td.textContent.trim())]));
      const lag = typeof SELECTED_TEAM !== 'undefined' ? SELECTED_TEAM : '';
      return {ider: [...tbl.tHead.rows[0].cells].map(c => c.id).filter(id => /^(gull|europa|kvalik|ned)Header$/.test(id)),
        vis: kol.filter(([, id]) => getComputedStyle(document.getElementById(id)).display !== 'none').map(([k]) => k),
        // Overskrift og celler skal stå eller vike sammen (reviewer 7.12.).
        skjev: kol.filter(([k, id]) => { const h = getComputedStyle(document.getElementById(id)).display !== 'none';
          const c = [...tbl.querySelectorAll(`tbody td.odds.${cls[k]}`)].map(td => getComputedStyle(td).display !== 'none');
          return !c.length || c.some(x => x !== h); }).map(([k]) => k),
        over: Math.round(wrap.scrollWidth - wrap.clientWidth), side: Math.round(document.documentElement.scrollWidth - innerWidth),
        tekster, lag, kan: lag && typeof soneStatus === 'function' ? kol.map(([k]) => k).filter(k => soneStatus(lag, k) !== -1) : null,
        klasse: tbl.className};
    });
    // Rekkefølgen etter regelen, regnet her (ikke med sidens kode).
    const ventetOrden = r => {
      const nok = FAST.filter(k => r.tekster[k]);
      const avgjort = nok.filter(k => r.tekster[k].length && r.tekster[k].every(t => t === '100 %' || t === '–'));
      const rest = nok.filter(k => !avgjort.includes(k));
      return r.kan ? avgjort.concat(rest.filter(k => !r.kan.includes(k)), rest.filter(k => r.kan.includes(k))) : avgjort.concat(rest);
    };
    const bilde = DATA_DAG;
    DATA_DAG = '2026-12-02';
    try {
      // 1) PC: kolonnen, tallene, overskriften og sorteringen.
      const pc = await lagSide(1400, '');
      const a = await pc.evaluate(() => {
        const h = document.getElementById('kvalikHeader');
        const rader = [...document.querySelectorAll('#tbl tbody tr')].map(tr => {
          const t = tr.dataset.team, el = tr.querySelector('td.odds.kv');
          return {t, vist: el ? el.textContent.trim() : null, ventet: sjanseCelle(zoneSum(lastMC[t], 'kvalik'), soneStatus(t, 'kvalik')).tekst, s: soneStatus(t, 'kvalik')};
        });
        return {tittel: h ? h.title : null, tekst: h ? h.textContent.trim() : null, rader};
      });
      const ta = await lesTabell(pc);
      check('eliteserien: Kvalik står mellom Topp 4 og Nedrykk med hjelpeteksten «Sannsynlighet for 14. plass og kvalik.»',
        JSON.stringify(ta.ider) === JSON.stringify(SONE_ID) && a.tekst === 'Kvalik' && a.tittel === 'Sannsynlighet for 14. plass og kvalik. Klikk for å sortere.', JSON.stringify({ider: ta.ider, a: [a.tekst, a.tittel]}));
      check('eliteserien: Kvalik-cellene har sjansen for 14. plass med samme regler som de andre («–» når umulig, «100 %» bare sikret)',
        a.rader.length === 16 && a.rader.every(x => x.vist === x.ventet && (x.vist === '–') === (x.s === -1) && (x.vist !== '100 %' || x.s === 1))
        && a.rader.some(x => x.vist === '–') && a.rader.some(x => /\d+ %|<1 %|>99 %/.test(x.vist) && x.vist !== '100 %'), JSON.stringify(a.rader.filter(x => x.vist !== x.ventet).slice(0, 3)));
      await pc.click('#kvalikHeader');
      const sortert = await pc.evaluate(() => ({key: tableSort && tableSort.key, pil: document.getElementById('kvalikHeader').textContent,
        v: [...document.querySelectorAll('#tbl tbody tr')].map(tr => Math.round(probOf(tr.dataset.team, 'kvalik') * 100))}));
      check('eliteserien: klikk på Kvalik sorterer etter kvaliksjansen, lavest først som Nedrykk (▲)',
        sortert.key === 'kvalik' && /▲/.test(sortert.pil) && sortert.v.every((x, i) => i === 0 || sortert.v[i - 1] <= x), JSON.stringify(sortert));
      await pc.close();
      for (const lag of ['', 'Kristiansund', 'Bodø/Glimt']) {
        const pg = await lagSide(1400, lag), r = await lesTabell(pg); await pg.close();
        check(`eliteserien PC 1400 px ${lag || 'uten lag'}: alle fire sonekolonnene står, uten sidelengs rulling`,
          r.vis.join(',') === 'gull,europa,kvalik,ned' && r.over <= 0 && !r.skjev.length, JSON.stringify({vis: r.vis, over: r.over, skjev: r.skjev}));
      }
      // 1b) PC i verste fall (reviewer 7.12.): plasspil og hvert merke på alle
      // radene, som render() tegner dem før fillOdds måler, og et fast
      // rullefelt på 17 px (Windows; her som marg til høyre, så
      // mediespørringene teller hele bredden som i nettleseren). Alle fire
      // sonekolonnene står, uten sidelengs rulling.
      // Hvert 5. px fra 641 til 1099 (nettbrett og smale vinduer, reviewer
      // runde 2) og PC-breddene rundt båndet med mindre luft (til 1279 px).
      const pcBredder = [];
      for (let w = 641; w < 1100; w += 5) pcBredder.push(w);
      pcBredder.push(1100, 1160, 1220, 1240, 1260, 1279, 1280, 1300, 1440);
      const pcSide = await lagSide(1100, 'Kristiansund'), pcFeil = [];
      for (const w of pcBredder) {
        const pg = pcSide;
        await pg.setViewport({width: w, height: 800});
        for (const rull of [0, 17]) {
          const r = await pg.evaluate(rull => {
            const ekte = badgeFor, res = [], wrap = document.querySelector('.tblwrap');
            document.documentElement.style.marginRight = rull ? rull + 'px' : '';
            try {
              for (const cfg of LEAGUE.badges) {
                badgeFor = () => cfg; applyBadgesToDom();
                document.querySelectorAll('#tbl td.team .diff').forEach(e => e.remove());
                document.querySelectorAll('#tbl td.team').forEach(td => td.insertAdjacentHTML('beforeend', '<span class="diff down">▼15</span>'));
                tilpassKolonner();
                res.push({merke: cfg.text, vis: ['gullHeader', 'europaHeader', 'kvalikHeader', 'nedHeader'].filter(id => getComputedStyle(document.getElementById(id)).display !== 'none').length,
                  over: Math.round(wrap.scrollWidth - wrap.clientWidth), side: Math.round(document.documentElement.scrollWidth - document.documentElement.clientWidth)});
              }
            } finally {
              badgeFor = ekte; document.querySelectorAll('#tbl td.team .diff').forEach(e => e.remove());
              document.documentElement.style.marginRight = ''; applyBadgesToDom(); tilpassKolonner();
            }
            return res;
          }, rull);
          if (!(r.length > 0 && r.every(x => x.vis === 4 && x.over <= 0 && x.side <= 0)))
            pcFeil.push(`${w}${rull ? '+17' : ''}: ${JSON.stringify(r.filter(x => x.vis !== 4 || x.over > 0 || x.side > 0))}`);
        }
      }
      await pcSide.close();
      check(`eliteserien 641-1440 px (${pcBredder.length} bredder, uten og med 17 px rullefelt): med plasspil og merke på hver rad står alle fire sonekolonnene, uten sidelengs rulling`,
        !pcFeil.length, pcFeil.slice(0, 6).join(' | '));
      // 2) Smale skjermer: ingen rulling, minst tre, og de skjulte er de første i
      // rekkefølgen, og ikke flere enn nødvendig.
      const feil = [], sett = {skjult: 0, kristiansundTopp4: false, glimtKvalik: false};
      for (const w of [320, 340, 360, 375, 390, 414]) for (const lag of ['', 'Kristiansund', 'Bodø/Glimt']) {
        const pg = await lagSide(w, lag), r = await lesTabell(pg);
        const orden = ventetOrden(r), skjult = orden.filter(k => !r.vis.includes(k)), n = skjult.length;
        if (r.over > 0 || r.side > 0) feil.push(`${w} ${lag}: rulles sidelengs (${r.over}, ${r.side})`);
        if (r.vis.length < 3) feil.push(`${w} ${lag}: bare ${r.vis.join(',')}`);
        if (r.skjev.length) feil.push(`${w} ${lag}: overskrift og celler ulike i ${r.skjev.join(',')}`);
        if (skjult.join(',') !== orden.slice(0, n).join(',')) feil.push(`${w} ${lag}: skjult ${skjult.join(',')}, rekkefølgen er ${orden.join(',')}`);
        if (n) {
          sett.skjult++;
          if (lag === 'Kristiansund' && skjult[0] === 'europa') sett.kristiansundTopp4 = true;
          if (lag === 'Bodø/Glimt' && skjult[0] === 'kvalik') sett.glimtKvalik = true;
          // Én kolonne færre skjult ville gitt rulling, eller (med fire) et
          // lagnavn over to linjer.
          const enMindre = await pg.evaluate(n => { const t = document.getElementById('tbl'), w = t.closest('.tblwrap'); t.classList.remove(`skjul-${n}`); if (n > 1) t.classList.add(`skjul-${n - 1}`);
            const o = w.scrollWidth - w.clientWidth, to = [...t.querySelectorAll('tbody td.team')].some(td => { const r = [...td.children].flatMap(e => [...e.getClientRects()]);
              return r.length > 1 && Math.max(...r.map(x => x.top)) >= Math.min(...r.map(x => x.bottom)); });
            t.classList.remove(`skjul-${n - 1}`); t.classList.add(`skjul-${n}`); return {o, to}; }, n);
          if (enMindre.o <= 0 && !(n === 1 && enMindre.to)) feil.push(`${w} ${lag}: ${n} skjult, men ${n - 1} hadde fått plass`);
        }
        await pg.close();
      }
      check(`eliteserien 320-414 px: ingen sidelengs rulling, minst tre sonekolonner, og de som viker er de første i rekkefølgen (${sett.skjult} tilfeller med skjult kolonne; Kristiansund mister Topp 4, Bodø/Glimt Kvalik)`,
        !feil.length && sett.skjult > 0 && sett.kristiansundTopp4 && sett.glimtKvalik, feil.slice(0, 4).join(' | '));
      // 2b) Ingen bredde får færre kolonner enn en smalere (brukeren 7.12.):
      // før sluttet det kompakte oppsettet ved 400 px, og 401 til 422 px fikk
      // tre mens 360 til 400 fikk fire. Fra 353 til 460 px står alle fire, og
      // mellom 401 og 440 px har cellene samme luft og skrift som ved 400 px.
      const stilAv = pg => pg.evaluate(() => {
        const t = document.getElementById('tbl'), celler = [...t.tHead.rows[0].cells, ...t.tBodies[0].rows[0].cells];
        return celler.map(c => { const s = getComputedStyle(c); return [c.className.replace(/\s*\b(vik-\d|active)\b/g, ''), s.paddingLeft, s.paddingRight, s.fontSize, s.minWidth, s.left,
          c.classList.contains('pos') ? s.width : ''].join(' '); }).join(' | ')
          + ' | ' + (s => [s.minWidth, s.padding].join(' '))(getComputedStyle(document.querySelector('#tbl .formbox')));
      });
      const bfeil = [];
      for (const lag of ['', 'Kristiansund', 'Bodø/Glimt']) {
        const pg = await lagSide(400, lag);
        const stil400 = await stilAv(pg);
        for (let w = 353; w <= 460; w++) {
          await pg.setViewport({width: w, height: 800, isMobile: true, hasTouch: true});
          const r = await pg.evaluate(() => { tilpassKolonner(); const t = document.getElementById('tbl'), wr = t.closest('.tblwrap');
            return {n: ['gullHeader', 'europaHeader', 'kvalikHeader', 'nedHeader'].filter(id => getComputedStyle(document.getElementById(id)).display !== 'none').length,
              over: Math.round(wr.scrollWidth - wr.clientWidth)}; });
          if (r.n !== 4 || r.over > 0) bfeil.push(`${lag || 'uten lag'} ${w}: ${r.n} kolonner, rulling ${r.over}`);
          if (w > 400 && w <= 440 && w % 10 === 0) { const st = await stilAv(pg); if (st !== stil400) bfeil.push(`${lag || 'uten lag'} ${w}: stilen er ikke som ved 400 px`); }
        }
        await pg.close();
      }
      check('eliteserien 353-460 px: alle fire sonekolonnene står uten rulling (412, 414 og 430 px med), og 401-440 px har samme luft og skrift som 400 px',
        !bfeil.length, bfeil.slice(0, 6).join(' | '));
      // 3) Rekkefølgen oppdateres ved lagbytte og når et resultat legges inn.
      const dyn = await lagSide(340, '');
      const d0 = await lesTabell(dyn);
      await dyn.select('#teamSelect', 'Kristiansund');
      await dyn.waitForFunction(() => SELECTED_TEAM === 'Kristiansund' && lastMCFinal && lastMCScenarioKey === qaScenarioKey(), {timeout: 60000});
      const d1 = await lesTabell(dyn);
      // Bodø/Glimt vinner og Viking taper resten: Gull er avgjort for alle og viker først.
      await dyn.evaluate(() => {
        document.getElementById('autoFillToggle').checked = false;
        matches.filter(isEmpty).forEach(m => {
          if (m.home === 'Bodø/Glimt') { m.hg = 3; m.ag = 0; } else if (m.away === 'Bodø/Glimt') { m.hg = 0; m.ag = 3; }
          else if (m.home === 'Viking') { m.hg = 0; m.ag = 2; } else if (m.away === 'Viking') { m.hg = 2; m.ag = 0; }
        });
        render();
      });
      await dyn.waitForFunction(() => lastMCFinal && lastMCScenarioKey === qaScenarioKey() && lastYtterSig === badgeSignatureOf(compute().rows, matches.filter(isEmpty).map(m => [m.home, m.away])), {timeout: 120000});
      const d2 = await lesTabell(dyn);
      await dyn.close();
      const skj = r => FAST.filter(k => !r.vis.includes(k));
      check('eliteserien 340 px: uten lag viker Kvalik, med Kristiansund valgt Topp 4, og med Bodø/Glimt som mester (Gull avgjort for alle) Gull',
        skj(d0).join(',') === 'kvalik' && skj(d1).join(',') === 'europa' && d2.tekster.gull.every(t => t === '100 %' || t === '–') && skj(d2).join(',') === 'gull',
        JSON.stringify([skj(d0), skj(d1), skj(d2), d2.tekster.gull]));
      // 4) Den statiske tabellen (uten JS) slik lag_grunnlag.js tar den fra siden
      // uten lag: overskriftene og radene satt inn i HTML-en.
      const kilde = await lagSide(1400, '');
      const fanget = await kilde.evaluate(() => ({kol: LEAGUE.cols.map(c => document.getElementById(kolHeaderId(c.key)).outerHTML).join('\n          '),
        rader: document.querySelector('#tbl tbody').innerHTML}));
      await kilde.close();
      const html = fs.readFileSync(path.join(ROOT, 'eliteserien', 'index.html'), 'utf8')
        .replace(/(<!-- STATISK-KOLONNER -->)[\s\S]*?(<!-- \/STATISK-KOLONNER -->)/, (_, a, b) => a + fanget.kol + b)
        .replace(/(<!-- STATISK-TABELL -->)[\s\S]*?(<!-- \/STATISK-TABELL -->)/, (_, a, b) => a + fanget.rader + b);
      const sfeil = [];
      for (const [w, vent] of [[320, 'gull,europa,ned'], [340, 'gull,europa,ned'], [360, 'gull,europa,ned'], [374, 'gull,europa,ned'], [375, 'gull,europa,kvalik,ned'], [390, 'gull,europa,kvalik,ned'], [410, 'gull,europa,kvalik,ned'], [412, 'gull,europa,kvalik,ned'], [414, 'gull,europa,kvalik,ned'], [440, 'gull,europa,kvalik,ned'], [1260, 'gull,europa,kvalik,ned'], [430, 'gull,europa,kvalik,ned'], [1100, 'gull,europa,kvalik,ned'], [1220, 'gull,europa,kvalik,ned'], [1400, 'gull,europa,kvalik,ned']]) {
        const pg = await browser.newPage();
        await pg.setJavaScriptEnabled(false);
        await pg.setViewport({width: w, height: 800, isMobile: w < 700, hasTouch: w < 700});
        await pg.setRequestInterception(true);
        pg.on('request', q => new URL(q.url()).pathname === '/eliteserien/' ? q.respond({status: 200, contentType: 'text/html; charset=utf-8', body: html}) : q.continue());
        await pg.goto(base, {waitUntil: 'networkidle0'});
        const r = await lesTabell(pg); await pg.close();
        if (r.vis.join(',') !== vent || r.over > 0 || r.skjev.length) sfeil.push(`${w}: ${r.vis.join(',')} (rulling ${r.over}), ventet ${vent}`);
      }
      check('eliteserien uten JS: den statiske tabellen har Kvalik og følger regelen uten lag (Kvalik viker til og med 374 px, alle fire fra 375 px, også på PC)',
        !sfeil.length, sfeil.join(' | '));
    } finally { DATA_DAG = bilde; }
    // 5) OBOS er uendret: tre sonekolonner, Opprykk viker under 340 px som før,
    // ingen Kvalik og ingen vikeklasser.
    const ofeil = [];
    for (const w of [320, 340, 390, 1100, 1400]) {
      const pg = await lagSide(w, '', base.replace('/eliteserien/', '/obos/'));
      const r = await lesTabell(pg);
      const td = await pg.evaluate(() => [...document.querySelector('#tbl tbody tr').querySelectorAll('td.odds')].map(t => t.className.replace(/ ?pc-(zero|mid|hi)/, '')));
      const vikes = await pg.evaluate(() => document.querySelectorAll('#tbl .vik-1, #tbl .vik-2, #tbl .vik-3, #tbl .vik-4').length);
      await pg.close();
      const vent = w < 340 ? 'europa,ned' : 'gull,europa,ned';
      if (r.ider.join(',') !== 'gullHeader,europaHeader,nedHeader' || td.join('|') !== 'odds gull hide-xs|odds p3|odds ned' || vikes || /tilpasset|skjul/.test(r.klasse) || r.vis.join(',') !== vent)
        ofeil.push(`${w}: ${JSON.stringify({ider: r.ider, td, vikes, klasse: r.klasse, vis: r.vis})}`);
    }
    check('OBOS: tabellen er uendret (Opprykk, Topp 6, Nedrykk; Opprykk viker under 340 px; ingen Kvalik og ingen vikeklasser)', !ofeil.length, ofeil.join(' | '));
  };
  // NEDRYKKSKORTET (1.12.2026): et lag som ikke kan rykke ned, står ikke i
  // kortet. Med hele sesongen fylt står bare de to som rykket ned (100 %), ikke
  // et tredje lag med 0 % (OBOS 2026: Bryne). Begge ligaene, i bildet.
  //   node tests/regression.js --bare nedkort
  const nedkort = async () => {
    setGroup('Nedrykkskortet: bare lag som kan rykke ned');
    const avrundetProvd = [];
    for (const [sti, liga] of [['/eliteserien/', 'Eliteserien'], ['/obos/', 'OBOS']]) {
      const pg = await open(1400, 900, base.replace('/eliteserien/', sti) + '#team=');
      await settle(pg);
      const les = () => pg.evaluate(() => ({
        kort: [...document.querySelectorAll('[data-card="ned"] .card-list li')].map(li => li.classList.contains('empty') ? li.textContent.trim()
          : `${li.querySelector('.card-team').textContent} ${li.querySelector('.card-pct').textContent}`),
        umulige: TEAMS.filter(t => soneStatus(t, 'ned') === -1)}));
      const naa = await les();
      const umuligNaa = naa.kort.filter(x => naa.umulige.some(t => x.startsWith(t + ' ')));
      check(`${liga}, bildet: nedrykkskortet har ingen lag som ikke kan rykke ned (${naa.kort.join(' | ')})`, naa.kort.some(x => x !== '–' && / (\d+|<1|>99) %$/.test(x)) && !umuligNaa.length, umuligNaa.join(', '));
      await pg.evaluate(async () => {
        document.getElementById('autoFillToggle').checked = false;
        await simulateTypicalAsync(matches.filter(m => isEmpty(m)), 1);
        render();
      });
      await pg.waitForFunction(() => !matches.some(isEmpty) && lastMCFinal === true && lastMCScenarioKey === qaScenarioKey(), {timeout: 120000});
      await pg.waitForFunction(() => typeof lastYtterSig !== 'undefined' && lastYtterSig === badgeSignatureOf(compute().rows, []), {timeout: 60000}).catch(() => {});
      await new Promise(r => setTimeout(r, 500));
      const slutt = await les();
      // «Hva betydde forrige kamp» sier ikke «0 %» om en sone laget ikke kan nå
      // (1.12.2026: Hødd «Den er 0 %, det samme som før kampen»).
      const nuller = await pg.evaluate(async () => {
        const ut = [];
        for (const t of TEAMS) { const sv = String(await qaLastMatch(t)).split('\n\n')[0]; if (/(^|[^\d,<])0 %/.test(sv)) ut.push(`${t}: ${sv}`); }
        return ut;
      });
      check(`${liga}, hele sesongen fylt: «Hva betydde forrige kamp» sier ikke «0 %» om en sone laget ikke kan nå`, !nuller.length, nuller.slice(0, 3).join(' | '));
      // Avgjort før kampen eller i kampen (1.12.2026): statusen ved avspark
      // regnes her for seg (tabellen fra kampene før avspark og de enkle
      // ytterpunktene). Alt avgjort: «kunne ikke … før kampen heller» eller
      // «var alt … før kampen», ikke «endret lite» eller «Den er 100 %».
      // Avgjort i kampen: «nå er … sikret» eller «nå kan … ikke lenger».
      const avgj = await pg.evaluate(async () => {
        const ut = {feil: [], foerUmulig: 0, foerSikret: 0, iKampen: 0, iRunden: 0, noytral: 0, linjer: 0};
        const nokkel = x => `${x.date} ${x.time || '00:00'}`;
        for (const t of TEAMS) {
          const z = qaTargetZone(t), m = sisteKampFor(t);
          if (!z || !m) continue;
          const naa = soneStatus(t, z.key);
          if (naa === 0) continue;
          const alle = MATCHES.concat(matches), t0 = nokkel(m), sone = LEAGUE.zones[z.key];
          // Statusen fra de enkle ytterpunktene på tabellen ved avspark, og rett
          // etter kampen (bare kampen selv lagt til, ikke samtidige eller senere).
          const status = (medKampen, medSamtidige = false) => {
            const tab = {}; TEAMS.forEach(n => tab[n] = {name: n, pts: poengJust(n, m.date), gd: 0, gf: 0, left: 0});
            alle.forEach(x => {
              const spilt = x.hg != null && x.ag != null && (nokkel(x) < t0 || (medKampen && x === m) || (medSamtidige && nokkel(x) === t0 && x !== m));
              if (!spilt) { tab[x.home].left++; tab[x.away].left++; return; }
              const h = tab[x.home], a = tab[x.away];
              h.gf += x.hg; a.gf += x.ag; h.gd += x.hg - x.ag; a.gd += x.ag - x.hg;
              if (x.hg > x.ag) h.pts += 3; else if (x.hg < x.ag) a.pts += 3; else { h.pts++; a.pts++; }
            });
            Object.values(tab).forEach(r => r.max = r.pts + 3 * r.left);
            const y = enkleYtterpunkter(tab, false, t);
            return y.verst <= sone.hi && y.best >= sone.lo ? 1 : (y.verst < sone.lo || y.best > sone.hi) ? -1 : 0;
          };
          // etterAndre: bare de samtidige kampene, uten egen kamp. Avgjorde de det
          // alene, var egen kamp ikke med på det (gjennomgang 2.12.).
          const foer = status(false), etter = status(true), etterRunde = status(true, true), etterAndre = status(false, true);
          const sv = String(await qaLastMatch(t)).split('\n\n')[0];
          // Tallet før kampen (2.12.2026): mellom 0 og 100 % betyr at sonen var
          // åpen, og da er «gjorde at … ikke lenger» og «sikret» riktig. Var det
          // 0 eller 100 % (eller ukjent) og grensene ikke viser det, står det uten.
          const data = await qaLastMatchData(t), lg = lagretForrige(t, data.m, data.zone.key);
          // Gjennomgang 2.12.: tall innenfor 0,001 fra 0 eller 1 er avrundet, ikke
          // åpent; og «sikret»/«gjorde at» bare når kampen selv avgjorde det
          // (statusen rett etter kampen er avgjort), ikke en senere kamp.
          const foerTall = lg ? lagretFoer(lg) : data.foer, aapen = foerTall != null && foerTall > 0.001 && foerTall < 0.999;
          const linje = (qaLastMatchLine(t, lastMatchEntry(t)) || {}).html || '';
          const galt = /Den er (100|0) %|til 0 %|sikker på kvalikplass|: nå (er|kan) /.test(sv);
          if (foer === -1) { ut.foerUmulig++; if (galt || !/kunne ikke .* før kampen heller\./.test(sv)) ut.feil.push(`${t} (umulig før): ${sv}`); }
          else if (foer === 1) {
            ut.foerSikret++;
            const ok = z.key === 'kvalik' ? /endret ingenting: det var alt klart før kampen at .+ havner på kvalikplass\./.test(sv) : /endret ingenting: .+ alt .+ før kampen\./.test(sv);
            if (galt || !ok) ut.feil.push(`${t} (sikret før): ${sv}`);
          } else if (aapen && etter !== naa && etterRunde === naa && etterAndre !== naa) {
            // Avgjort når de samtidige kampene er tatt med, og egen kamp var med
            // på det (2.12.2026).
            ut.iRunden++;
            const navn = sone.boundary != null ? `${sone.lagSone}n` : 'sjansen';
            const at = naa === -1 ? `at ${t} ikke lenger kan ` : z.key === 'kvalik' ? `at ${t} havner på kvalikplass.`
              : z.key === 'nedrykk' ? `at ${t} rykket ned.` : `at ${t} sikret `;
            if (galt || !sv.includes(`, sammen med de andre resultatene i runden, ${at}`) || !sv.includes(`Før kampen var ${navn} `)) ut.feil.push(`${t} (avgjort i runden, ${Math.round(foerTall * 100)} % før): ${sv}`);
          } else if (aapen && etter === naa) {
            ut.iKampen++;
            if (sv.includes('sammen med')) ut.feil.push(`${t} (egen kamp avgjorde): ${sv}`);
            const navn = sone.boundary != null ? `${sone.lagSone}n` : 'sjansen';
            const ok = (naa === 1
              ? (z.key === 'kvalik' ? /gjorde at det nå er klart at .+ havner på kvalikplass\./ : z.key === 'nedrykk' ? /gjorde at .+ rykket ned\./ : new RegExp(` sikret ${t} .+\\.`)).test(sv)
              : sv.includes(`gjorde at ${t} ikke lenger kan `)) && sv.includes(`Før kampen var ${navn} `);
            if (galt || !ok) ut.feil.push(`${t} (avgjort i kampen, ${Math.round(foerTall * 100)} % før): ${sv}`);
          } else {
            ut.noytral++;
            if (galt || / nå er |ikke lenger/.test(sv) || !/^Etter /.test(sv)) ut.feil.push(`${t} (avgjort, ${aapen ? 'ikke i kampen' : 'ukjent før'}, tallet ${foerTall}, etter kampen ${etter}): ${sv}`);
          }
          // Et avrundet tall før kampen (0,9999) gir ikke «sikret i kampen».
          if (foer === 0 && (etter === naa || (etterRunde === naa && etterAndre !== naa)) && !ut.avrundet) {
            const sv2 = qaForrigeAvgjort(t, m, Object.assign({}, z, {mat: naa}), 'Seieren 1-0 mot X', 'seieren 1-0 mot X', 0.9999);
            ut.avrundet = sv2;
            if (!/^Etter /.test(sv2)) ut.feil.push(`${t} med tallet 0,9999 før kampen: ${sv2}`);
          }
          // Linja i lagboksen sier det samme når sonen alt var avgjort, også når
          // tallet før kampen (fra et eldre bilde) sier noe annet (2.12.2026).
          if (foer !== 0 && foer === naa) {
            const e2 = Object.assign({}, lastMatchEntry(t), {zone: z.key, naa: z.pct, foer: naa === 1 ? 0.9 : 0.1});
            const l2 = ((qaLastMatchLine(t, e2) || {}).html || '').replace(/<[^>]+>/g, '');
            if (!/Resultatet endret ingenting\.$/.test(l2)) ut.feil.push(`${t}: linja med tall før kampen «${l2}», svaret «${sv}»`);
            ut.linjer++;
          }
          if (/endret ingenting/.test(sv) && /prosentpoeng|endret lite/.test(linje)) ut.feil.push(`${t}: linja i lagboksen «${linje.replace(/<[^>]+>/g, '')}» mot svaret «${sv}»`);
        }
        return ut;
      });
      check(`${liga}, hele sesongen fylt: «forrige kamp» sier om sonen var avgjort før kampen eller ble avgjort i den (${avgj.foerUmulig} umulig før, ${avgj.foerSikret} sikret før, ${avgj.iKampen} avgjort i kampen, ${avgj.iRunden} i runden, ${avgj.noytral} nøytrale)`,
        !avgj.feil.length && avgj.foerUmulig + avgj.foerSikret > 0 && avgj.linjer > 0, avgj.feil.slice(0, 3).join(' | '));
      if (avgj.avrundet) avrundetProvd.push(liga);
      const ned = (await pg.evaluate(() => LEAGUE.zones.nedrykk.hi - LEAGUE.zones.nedrykk.lo + 1));
      check(`${liga}, hele sesongen fylt: nedrykkskortet viser bare de ${ned} som rykker ned, med 100 % (${slutt.kort.join(' | ')})`,
        slutt.kort.length === ned && slutt.kort.every(x => / 100 %$/.test(x)), slutt.kort.join(' | '));
      await pg.close();
    }
    check(`«forrige kamp»: et avrundet tall før kampen (0,9999) gir ikke «sikret i kampen» (prøvd i ${avrundetProvd.join(', ') || 'ingen liga'})`, avrundetProvd.length > 0, '');
    // Valget i qaForrigeAvgjort med statusene satt direkte (gjennomgang 2.12.):
    // avgjorde de samtidige kampene det alene, var egen kamp ikke med, og da
    // står den nøytrale formen, ikke «sammen med de andre resultatene i runden».
    // Kvalik sikret i «sammen med»-formen: «at Sogndal havner på kvalikplass».
    {
      const pg = await open(1400, 900, base + '#team=');
      await settle(pg);
      const r = await pg.evaluate(() => {
        const ekte = sonestatusFoerKamp, ut = {};
        const z = Object.assign({}, qaZoneByKey(TEAMS[0], 'kvalik'), {key: 'kvalik', mat: 1});
        const prov = (alene, runden, andre) => {
          sonestatusFoerKamp = (t, m, k, medKampen = false, medSamtidige = false) =>
            !medKampen && !medSamtidige ? 0 : medKampen && !medSamtidige ? alene : medKampen ? runden : andre;
          try { return qaForrigeAvgjort('Sogndal', {date: '2026-12-13', time: '17:00'}, z, 'Uavgjort 0-0 mot Hødd', 'uavgjort 0-0 mot Hødd', 0.11); }
          finally { sonestatusFoerKamp = ekte; }
        };
        ut.andreAlene = prov(0, 1, 1);
        ut.sammen = prov(0, 1, 0);
        ut.alene = prov(1, 1, 1);
        return ut;
      });
      check('«forrige kamp»: avgjort av de samtidige kampene alene gir den nøytrale formen', /^Etter uavgjort 0-0 mot Hødd /.test(r.andreAlene) && !/sammen med/.test(r.andreAlene), r.andreAlene);
      check('«forrige kamp»: egen kamp sammen med de samtidige gir «… gjorde, sammen med de andre resultatene i runden, at Sogndal havner på kvalikplass»',
        r.sammen === 'Uavgjort 0-0 mot Hødd gjorde, sammen med de andre resultatene i runden, at Sogndal havner på kvalikplass. Før kampen var kvalikfaren 11 %.', r.sammen);
      check('«forrige kamp»: egen kamp alene gir «gjorde at det nå er klart at …»', r.alene.startsWith('Uavgjort 0-0 mot Hødd gjorde at det nå er klart at Sogndal havner på kvalikplass.'), r.alene);
      await pg.close();
    }
  };
  const fyllrunden = async () => {
    setGroup('Fyll ut runden: bare kampene i samme runde, også med flyttede kamper');
    for (const [sti, liga] of [['/obos/', 'OBOS'], ['/eliteserien/', 'Eliteserien']]) {
      const pg = await open(1400, 900, base.replace('/eliteserien/', sti) + '#team=');
      await settle(pg);
      await pg.evaluate(() => { const b = document.getElementById('showAllRounds'); if (!b.hidden) b.click(); });
      // Ferdig: ingen utfylling underveis, og tabellen regnet for scenarioet.
      const rolig = async () => { await new Promise(r => setTimeout(r, 150));
        await pg.waitForFunction(() => typicalResolvers.size === 0 && lastMCFinal === true && lastMCScenarioKey === qaScenarioKey(), {timeout: 120000}); };
      const tom = async (paa = true) => { await pg.evaluate(paa => { matches.forEach(m => setMatch(m, null, null));
        document.getElementById('autoFillToggle').checked = paa; selRoundIdx = null; render(); }, paa); await rolig(); };
      const fylt = () => pg.evaluate(() => matches.filter(m => m.hg != null && m.ag != null)
        .map(m => ({id: m.id, r: m.round, k: `${m.home}-${m.away}`, hg: m.hg, ag: m.ag, sim: !!m.sim})).sort((x, y) => x.id.localeCompare(y.id)));
      const klikkH = async id => { await klikk(pg, `.match[data-id="${id}"] .quick button[data-q="H"]`); await rolig(); };
      const simRunde = async r => { await klikk(pg, `.round-sim[data-round="${r}"]`); await rolig(); };
      const runder = a => [...new Set(a.map(x => x.r))].sort((x, y) => x - y).join(',');
      const ids = a => a.map(x => x.id).sort().join(' ');
      // Runden med den flyttede kampen (OBOS) eller den flyttede runden
      // (Eliteserien), og runden etter den i tidsrekkefølge.
      const I = await pg.evaluate(() => {
        const f = matches.find(m => m.moved);
        const R = f ? f.round : Object.keys(LEAGUE.movedRounds || {}).map(Number).find(r => matches.some(m => m.round === r));
        const iR = ROUND_SEQ.findIndex(x => x.round === R), neste = ROUND_SEQ[iR + 1].round;
        const iRunden = matches.filter(m => m.round === R), siste = iRunden.reduce((x, m) => m.date > x ? m.date : x, iRunden[0].date);
        // Rundens egne kamper: gruppen i kamplisten, uten den flyttede kampen.
        const id = r => matches.filter(m => m.round === r && !m.moved).map(m => m.id).sort().join(' ');
        // Runden som spilles rett etter den flyttede kampen (OBOS: runde 28).
        const etter = f ? ROUND_SEQ.find(x => x.start > f.date).round : null;
        const vanlig = matches.find(m => m.round === R && !m.moved && m.home === 'Strømmen') || matches.find(m => m.round === R && !m.moved);
        return {R, neste, iR, flyttet: f ? {id: f.id, k: `${f.home}-${f.away}`, d: f.date} : null, siste, etter, idEtter: etter ? id(etter) : '',
                idR: id(R), idNeste: id(neste), idAlle: matches.map(m => m.id).sort().join(' '),
                vanlig: {id: vanlig.id, k: `${vanlig.home}-${vanlig.away}`},
                annen: (x => ({id: x.id, k: `${x.home}-${x.away}`}))(matches.find(m => m.round === R && !m.moved && m.id !== vanlig.id)),
                nesteK: (x => ({id: x.id, k: `${x.home}-${x.away}`}))(matches.find(m => m.round === neste)),
                // Kamper i andre runder til og med rundens siste dato: dem fylte den gamle regelen også.
                mellom: matches.filter(m => m.round !== R && m.date <= siste).length};
      });
      const navnR = I.flyttet ? `runde ${I.R} (${I.flyttet.k} flyttet til ${I.flyttet.d})` : `runde ${I.R} (flyttet til ${I.siste.slice(8, 10)}.10.)`;
      check(`${liga}: ${navnR} har kamper i andre runder før rundens siste dato (${I.mellom}), så testen skiller regelen fra den gamle`, I.mellom > 0, JSON.stringify(I));

      // 1. Brukerens tilfelle: "Simuler runden", så H på en kamp i runden.
      await tom(); await simRunde(I.R);
      const s1 = await fylt();
      await klikkH(I.vanlig.id);
      const s2 = await fylt();
      const klikket = s2.find(x => x.id === I.vanlig.id), andre = (a) => JSON.stringify(a.filter(x => x.id !== I.vanlig.id));
      check(`${liga}: "Simuler runden" på ${navnR} fyller nøyaktig rundens egne kamper${I.flyttet ? `, ikke ${I.flyttet.k}` : ''}`, ids(s1) === I.idR && s1.every(x => x.sim), `runder ${runder(s1)}, ${s1.length} kamper`);
      check(`${liga}: deretter H på ${I.vanlig.k}: bare den kampen endres, ingen andre runder fylles`,
        ids(s2) === I.idR && andre(s1) === andre(s2) && klikket && !klikket.sim && klikket.hg > klikket.ag,
        `runder ${runder(s2)}, ${s2.length} kamper (runden har ${I.idR.split(' ').length}), klikket ${JSON.stringify(klikket)}`);

      // 2. H i runden fra tom: hele runden fylles, ingenting annet.
      await tom(); await klikkH(I.annen.id);
      let s = await fylt();
      check(`${liga}: H på ${I.annen.k} fra tom: hele ${navnR} fylles, ingen andre runder`, ids(s) === I.idR, `runder ${runder(s)}, ${s.length} kamper`);

      // 3. OBOS: H på den flyttede kampen selv: bare gruppen den står i (den
      // selv), ikke runde 24 og ikke rundene som spilles før den. Og "Simuler
      // runden" på runden rett etter den i kamplisten tar den ikke med.
      if (I.flyttet) {
        await tom(); await klikkH(I.flyttet.id);
        s = await fylt();
        check(`${liga}: H på ${I.flyttet.k} (flyttet til ${I.flyttet.d}): bare den kampen, gruppen den står i, fylles`, ids(s) === I.flyttet.id, `runder ${runder(s)}, ${s.length} kamper`);
        await tom(); await simRunde(I.etter);
        s = await fylt();
        check(`${liga}: "Simuler runden" på runde ${I.etter} (rett etter ${I.flyttet.k} i kamplisten) fyller rundens egne kamper, ikke ${I.flyttet.k}`,
          ids(s) === I.idEtter && !s.some(x => x.id === I.flyttet.id), `runder ${runder(s)}, ${s.length} kamper`);
      }

      // 4. H i neste runde: bare den runden, ikke runde ${I.R} eller den flyttede kampen.
      await tom(); await klikkH(I.nesteK.id);
      s = await fylt();
      check(`${liga}: H på ${I.nesteK.k} (runde ${I.neste}): bare runde ${I.neste} fylles`, ids(s) === I.idNeste, `runder ${runder(s)}, ${s.length} kamper`);

      // 5. "Simuler runden" for neste runde, og "Simuler tomme kamper".
      await tom(); await simRunde(I.neste);
      s = await fylt();
      check(`${liga}: "Simuler runden" på runde ${I.neste} fyller bare den runden`, ids(s) === I.idNeste, `runder ${runder(s)}, ${s.length} kamper`);
      await tom(); await klikkH(I.vanlig.id);
      const egen = (await fylt()).find(x => x.id === I.vanlig.id);
      await klikk(pg, '#simRest'); await rolig();
      s = await fylt();
      const egenEtter = s.find(x => x.id === I.vanlig.id);
      check(`${liga}: "Simuler tomme kamper" fyller alle tomme kamper, også den flyttede, og lar ditt eget resultat stå`,
        ids(s) === I.idAlle && JSON.stringify(egen) === JSON.stringify(egenEtter), `${s.length} kamper, eget før ${JSON.stringify(egen)}, etter ${JSON.stringify(egenEtter)}`);

      // 6. Avkryssingsboksen: av gir bare kampen du endret. Slått på etterpå
      // fylles rundene til resultatene du har lagt inn selv.
      await tom(false); await klikkH(I.vanlig.id); await klikkH(I.nesteK.id);
      s = await fylt();
      check(`${liga}: "Fyll ut runden" av: bare de to kampene du endret`, ids(s) === [I.vanlig.id, I.nesteK.id].sort().join(' '), `runder ${runder(s)}, ${s.length} kamper`);
      await pg.evaluate(() => document.getElementById('autoFillToggle').click()); await rolig();
      s = await fylt();
      check(`${liga}: slått på etterpå: rundene ${I.R} og ${I.neste} fylles, ingen andre`,
        ids(s) === [...I.idR.split(' '), ...I.idNeste.split(' ')].sort().join(' '), `runder ${runder(s)}, ${s.length} kamper`);

      // 6b. "<lag> vinner/taper resten" (23.11.2026): med boksen av fylles
      // bare lagets egne kamper, og sjansene regnes over simuleringene. Med
      // boksen på fylles de andre kampene som før.
      for (const [paa, knapp] of [[false, 'followLose'], [false, 'followWin'], [true, 'followLose']]) {
        await tom(paa);
        const lag = await pg.evaluate(() => TEAMS.find(t => matches.some(m => m.hg == null && (m.home === t || m.away === t))));
        await pg.select('#teamSelect', lag); await rolig();
        await klikk(pg, `#${knapp}`); await rolig();
        const r = await pg.evaluate(lag => {
          const egen = m => m.home === lag || m.away === lag, f = m => m.hg != null && m.ag != null;
          return {egne: matches.filter(egen).length, egneFylt: matches.filter(m => egen(m) && f(m)).length,
            andre: matches.filter(m => !egen(m)).length, andreFylt: matches.filter(m => !egen(m) && f(m)).length,
            linje: document.getElementById('scenarioLine').textContent, tittel: document.querySelector('#followLose').title};
        }, lag);
        const vinner = knapp === 'followWin' ? 'vinner' : 'taper';
        check(`${liga}: "${lag} ${vinner} resten" med "Fyll ut runden" ${paa ? 'på: de andre kampene fylles som før' : 'av: bare lagets egne kamper, de andre simuleres'}`,
          r.egneFylt === r.egne && r.egne > 0 && (paa ? r.andreFylt === r.andre : r.andreFylt === 0)
            && r.linje.startsWith(`Scenario: ${lag} ${vinner} resten.`) && /Andre kamper er simulert/.test(r.linje) === paa
            && (paa ? /plausibelt scenario/.test(r.tittel) : /De andre kampene simuleres/.test(r.tittel)), JSON.stringify(r));
        await pg.select('#teamSelect', ''); await rolig();
      }

      // 7. Rundetabellen: tabellen etter runde R er tabellen på rundens
      // sluttdato (alle kamper spilt eller fylt inn til og med den), og endres
      // ikke av resultater i neste runde.
      await tom();
      const rt = await pg.evaluate((R, neste, iR) => {
        matches.filter(m => m.round === R && !m.moved).forEach(m => setMatch(m, 2, 1));
        refreshLiveState();
        const end = ROUND_SEQ[iR].end;
        const ventet = 2 * (MATCHES.filter(m => m.date <= end).length + matches.filter(m => m.date <= end && m.hg != null).length);
        const sumK = rows => rows.reduce((x, r) => x + r.p, 0);
        const foer = computeAt(iR);
        matches.filter(m => m.round === neste).forEach(m => setMatch(m, 0, 3));
        const etter = computeAt(iR);
        matches.forEach(m => setMatch(m, null, null)); render();
        const rekke = ROUND_SEQ.map(x => x.round);
        return {sumK: sumK(foer), ventet, likt: JSON.stringify(foer) === JSON.stringify(etter), foranNeste: rekke.indexOf(R) < rekke.indexOf(neste), rekke: rekke.slice(Math.max(0, iR - 2), iR + 3)};
      }, I.R, I.neste, I.iR);
      check(`${liga}: rundetabellen etter runde ${I.R} har kampene til og med rundens sluttdato (${rt.sumK / 2} kamper), ikke runde ${I.neste} (rekkefølge ${rt.rekke.join(', ')})`,
        rt.sumK === rt.ventet && rt.likt && rt.foranNeste, JSON.stringify(rt));
      await pg.close();
    }
  };
  // Rundens sluttdato (3.10.2026): datoen runden ble spilt ferdig, regnet av
  // kampene som ligger samlet rundt mediandatoen (samme utgangspunkt som når
  // rundene sorteres), ikke av en enkelt kamp flyttet langt ut. Før sto
  // "etter runde 24 (21. oktober)" i OBOS (Sogndal-Raufoss flyttet til 21.
  // oktober) og "etter runde 2 (22. juli)" i Eliteserien (Bodø/Glimt-HamKam
  // spilt 22. juli), og poengjusteringene i rundetabellen ble talt til den
  // datoen. Overskriften med et eget resultat i runden og i rundetabellen
  // (rundevelgeren), og justeringene med to testtrekk: ett på rundens dato
  // (telles) og ett mellom den og den flyttede kampen (telles ikke før neste
  // runde). Kjøres med resten av suiten, eller alene:
  //   node tests/regression.js --bare rundeslutt
  // Del bilde av tabellen (3.10.2026): et eget eksportformat tegnet på canvas
  // (tabellVisning gir verdiene, tegnTabellBilde tegner). Bildet lages uten
  // feil, er BILDE_BREDDE x BILDE_SKALA bredt og likt uansett skjermbredde og
  // tema (lyst, fargene er stilarkets lyse). Verdiene i eksporten er de samme
  // som dataene tabellen tegnes fra (compute/computeAt, LIVE, femSiste,
  // lastMC, badgeFor) og cellene på siden, rad for rad, og tegningen bruker
  // nettopp dem (fillText fanges, bildet leses ikke). Dagens tabell, et
  // scenario med fulgt lag og en eldre runde, i begge ligaene. Knappen: PC
  // kopierer (Kopiert, Last ned), berøringsskjerm åpner delingsarket, og uten
  // noen av delene lastes bildet ned. Kjøres med resten av suiten, eller alene:
  //   node tests/regression.js --bare tabellbilde
  const tabellbilde = async () => {
    setGroup('Del bilde av tabellen: eget eksportformat, samme tall som tabellen');
    const {KnownDevices} = require('puppeteer-core');
    // Verdiene: eksporten mot dataene og mot cellene på siden, og det som tegnes.
    const kontroller = pg => pg.evaluate(async () => {
      const vis = tabellVisning(), idx = viewRoundIdx(), naa = idx === currentRoundIdx(), feil = [];
      // Bildet har sonekolonnene uten bilde:false (Kvalik står bare i tabellen, 7.12.2026).
      const BILDEKOL = LEAGUE.cols.filter(c => c.bilde !== false);
      const f1_ = x => x.toFixed(1).replace('.', ',');
      // (a) Dataene tabellen tegnes fra.
      let data;
      if (naa) {
        const {rows} = compute(), form = formScores(Array.from(LIVE.att), Array.from(LIVE.con));
        data = rows.map((r, i) => { const liste = femSiste(r.name), f5 = form5AvListe(liste), d = lastMC[r.name], b = badgeFor(r.name);
          return {pos: i + 1, lag: r.name, k: r.p, v: r.w, u: r.d, t: r.l, maal: `${r.gf}-${r.ga}`, diff: `${r.gd > 0 ? '+' : ''}${r.gd}`, p: r.pts, just: !!r.just,
            styrke: f1_(form[TI[r.name]]), ruter: liste.slice(-5).map(x => x.res + (x.scen ? 's' : '')).join(''), f5: f5 == null ? '' : f1_(f5),
            sjanser: BILDEKOL.map(c => { const v = zoneSum(d, c.key), s = soneStatus(r.name, c.key); return s === -1 ? '–' : pctTxt(v, s); }).join(' '),
            merke: b ? b.text : '', flytt: basePos[r.name] - (i + 1)}; });
      } else {
        data = computeAt(idx).map(r => { const liste = somListe(r.results), f5 = form5AvListe(liste);
          return {pos: r.pos, lag: r.name, k: r.p, v: r.w, u: r.d, t: r.l, maal: `${r.gf}-${r.ga}`, diff: `${r.gd > 0 ? '+' : ''}${r.gd}`, p: r.pts, just: !!r.just,
            styrke: '', ruter: liste.slice(-5).map(x => x.res).join(''), f5: f5 == null ? '' : f1_(f5), sjanser: '', merke: '', flytt: 0}; });
      }
      const fraVis = r => ({pos: r.pos, lag: r.lag, k: r.k, v: r.v, u: r.u, t: r.t, maal: r.maal, diff: r.diff, p: r.p, just: r.just,
        styrke: r.styrke ? r.styrke.tekst : '', ruter: r.form.ruter.map(x => x.res + (x.scen ? 's' : '')).join(''), f5: r.form.tall,
        sjanser: r.sjanser ? r.sjanser.map(s => s.tekst).join(' ') : '', merke: r.merke ? r.merke.tekst : '', flytt: r.flytt});
      vis.rader.forEach((r, i) => { const a = JSON.stringify(fraVis(r)), b = JSON.stringify(data[i]); if (a !== b) feil.push(`data rad ${i + 1}: ${a} mot ${b}`); });
      // (b) Cellene på siden (tabellen i vanlig rekkefølge).
      const txt = el => el ? el.textContent.trim() : '';
      const dom = [...document.querySelectorAll('#tbl tbody tr')].map(tr => { const td = tr.children, fb = tr.querySelector('.formbox');
        return {pos: +txt(tr.querySelector('td.pos')), lag: txt(tr.querySelector('.teamname .lg')), k: +txt(tr.querySelector('td.spilt')),
          v: +txt(td[3]), u: +txt(td[4]), t: +txt(td[5]), maal: txt(td[6]), diff: txt(tr.querySelector('td.gd')),
          p: +txt(tr.querySelector('td.pts')).replace('*', ''), just: !!tr.querySelector('td.pts .just'),
          styrke: txt(fb), ruter: [...tr.querySelectorAll('.form b')].map(b => b.classList[0] + (b.classList.contains('scen') ? 's' : '')).join(''),
          f5: txt(tr.querySelector('.form5')), sjanser: naa ? BILDEKOL.map(c => txt(tr.querySelector('td.odds.' + c.cls))).join(' ') : '',
          merke: (bd => bd && getComputedStyle(bd).display !== 'none' ? txt(bd.querySelector('.bt')) : '')(tr.querySelector('.badge')), flytt: (t => t ? (t[0] === '▲' ? 1 : -1) * +t.slice(1) : 0)(txt(tr.querySelector('.diff'))),
          ekstra: {styrkeCls: fb ? ['red', 'yellow', 'lightgreen', 'green'].find(c => fb.classList.contains(c)) : null,
            sjanseCls: naa ? BILDEKOL.map(k => ['pc-zero', 'pc-hi', 'pc-mid'].find(c => tr.querySelector('td.odds.' + k.cls).classList.contains(c))).join(' ') : '',
            cut: tr.classList.contains('cut'), sone: ['cl', 'eu', 'playoff', 'ned'].find(c => tr.classList.contains(c)) || '', fulgt: tr.classList.contains('followed')}}; });
      if (dom.length !== vis.rader.length) feil.push(`siden har ${dom.length} rader, bildet ${vis.rader.length}`);
      // Alle sonekolonnene på siden, også de som ikke står i bildet (Kvalik),
      // har sjansen fra dataene.
      if (naa) { const {rows} = compute(); rows.forEach(r => { const tr = document.querySelector(`#tbl tbody tr[data-team="${CSS.escape(r.name)}"]`);
        LEAGUE.cols.forEach(c => { const s = soneStatus(r.name, c.key), vent = s === -1 ? '–' : pctTxt(zoneSum(lastMC[r.name], c.key), s);
          const fakt = tr ? txt(tr.querySelector('td.odds.' + c.cls)) : null; if (fakt !== vent) feil.push(`siden ${r.name} ${c.key}: "${fakt}", dataene "${vent}"`); }); }); }
      vis.rader.forEach((r, i) => { const d = dom[i] || {}, e = d.ekstra || {}; const {ekstra, ...uten} = d;
        const a = JSON.stringify(fraVis(r)), b = JSON.stringify(uten);
        if (a !== b) feil.push(`siden rad ${i + 1}: ${a} mot ${b}`);
        const x = JSON.stringify({styrkeCls: r.styrke ? r.styrke.cls : null, sjanseCls: r.sjanser ? r.sjanser.map(s => s.cls).join(' ') : '', cut: r.cut, sone: r.sone, fulgt: r.fulgt});
        if (x !== JSON.stringify(e)) feil.push(`siden rad ${i + 1} (farger): ${x} mot ${JSON.stringify(e)}`); });
      // (c) Det som tegnes: hver rads verdier i rekkefølge, tittelen, scenariolinja og merknadene.
      // Teksten fanges med plassering, så den også kan sjekkes mot kantene.
      const fang = async v => { const tekster = [], utenfor = [], o = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (t, x, ...a) { t = String(t); tekster.push(t);
          const w = this.measureText(t).width, v0 = this.textAlign === 'right' ? x - w : this.textAlign === 'center' ? x - w / 2 : x;
          if (v0 < 24 - 0.5 || v0 + w > BILDE_BREDDE - 24 + 0.5) utenfor.push(`${t} (${Math.round(v0)}-${Math.round(v0 + w)})`);
          return o.call(this, t, x, ...a); };
        let cv; try { cv = await tegnTabellBilde(v); } finally { CanvasRenderingContext2D.prototype.fillText = o; }
        return {cv, tekster, utenfor}; };
      const {cv, tekster, utenfor} = await fang(vis);
      if (utenfor.length) feil.push(`tekst utenfor kantene: ${utenfor.join(', ')}`);
      // Fargeforklaringen brytes når den er for lang (her dobbelt så lang).
      const lang = await fang({...vis, forklaring: [...vis.forklaring, ...vis.forklaring]});
      if (lang.utenfor.length || lang.cv.height <= cv.height) feil.push(`lang fargeforklaring: ${lang.cv.height} mot ${cv.height}, utenfor: ${lang.utenfor.join(', ')}`);
      let j = tekster.indexOf('Lag');
      vis.rader.forEach((r, i) => {
        const forvent = [r.pos, r.lag, ...(r.merke ? [r.merke.tekst] : []), ...(r.flytt ? [`${r.flytt > 0 ? '▲' : '▼'}${Math.abs(r.flytt)}`] : []),
          r.k, r.v, r.u, r.t, r.maal, r.diff, r.p, ...(r.just ? ['*'] : []), ...(r.styrke ? [r.styrke.tekst] : []), ...(r.form.tall ? [r.form.tall] : []),
          ...(r.sjanser ? r.sjanser.map(s => s.tekst) : [])].map(String);
        const tegnet = [];
        forvent.forEach(f => { const k = tekster.indexOf(f, j + 1); if (k < 0) tegnet.push(`mangler ${f}`); else j = k; });
        if (tegnet.length) feil.push(`tegnet rad ${i + 1}: ${tegnet.join(', ')}`); });
      const tittel = tekster.slice(0, 2).join('');
      // Et scenario: "Scenario" i stedet for datoen (bak runden for en eldre
      // runde), og merkelappen "8 kamper lagt inn etter 4. oktober" (5.10.2026).
      const inc = new Set(ROUND_SEQ.slice(0, idx + 1).map(x => x.round));
      const lagtInn = matches.filter(m => (naa || inc.has(m.round)) && m.hg != null && m.ag != null).length;
      const ventetTittel = naa ? `Tabellkalkulator.no · ${LEAGUE.name} · ${lagtInn ? 'Scenario' : `per ${kopiDato()}`}`
        : `Tabellkalkulator.no · ${LEAGUE.name} · ${document.getElementById('tblInfo').textContent}${lagtInn ? ' · Scenario' : ''}`;
      const ventetMerkelapp = lagtInn ? `${lagtInn} ${lagtInn === 1 ? 'kamp' : 'kamper'} lagt inn etter ${kopiDato()}` : null;
      const notater = vis.notater.every(n => tekster.join(' ').includes(n.split(' ').slice(0, 3).join(' ')));
      const blob = await tabellBildeBlob(), bm = await createImageBitmap(blob);
      return {feil, n: vis.rader.length, tittel, ventetTittel, scenario: vis.scenario, merkelapp: vis.merkelapp, ventetMerkelapp, lagtInn,
        scenarioTegnet: !!vis.merkelapp && tekster.includes(vis.merkelapp), gammelMerkelapp: tekster.includes('Scenario, ikke dagens tabell'),
        harScenario: matches.some(m => m.hg != null && m.ag != null), naa, notater, notatTekst: vis.notater, just: vis.rader.filter(r => r.just).map(r => r.lag),
        w: cv.width, h: cv.height, blobW: bm.width, blobH: bm.height, type: blob.type, forventetW: BILDE_BREDDE * BILDE_SKALA};
    });
    // Fargene: stilarkets lyse farger.
    {
      const pg = await open(1400, 900, base + '#team=');
      const f = await pg.evaluate(() => { const el = document.documentElement, for0 = el.dataset.theme; el.dataset.theme = 'light';
        const cs = getComputedStyle(el), ulike = Object.entries(BILDE_FARGER).filter(([k, v]) => cs.getPropertyValue(k).trim().toLowerCase() !== v);
        const css = [...document.querySelectorAll('style')].map(s => s.textContent).join('');
        const mangler = Object.values(BILDE_FASTE).filter(v => !css.includes(v));
        if (for0) el.dataset.theme = for0; else delete el.dataset.theme;
        return {n: Object.keys(BILDE_FARGER).length, ulike, mangler}; });
      check(`fargene i bildet er stilarkets lyse (${f.n} variabler og de faste fargene)`, f.n >= 20 && !f.ulike.length && !f.mangler.length, JSON.stringify(f));
      await pg.close();
    }
    for (const [sti, liga, lag] of [['/obos/', 'OBOS', 'Haugesund'], ['/eliteserien/', 'Eliteserien', 'Brann']]) {
      const url = base.replace('/eliteserien/', sti);
      const pg = await open(1400, 900, url + '#team=');
      await settle(pg);
      const rolig = async () => { await new Promise(r => setTimeout(r, 200));
        await pg.waitForFunction(() => typicalResolvers.size === 0 && lastMCFinal === true && lastMCScenarioKey === qaScenarioKey(), {timeout: 120000});
        await new Promise(r => setTimeout(r, 1200)); };   // merkene kommer fra en egen Worker
      const sjekkAlt = async navn => {
        const r = await kontroller(pg);
        check(`${liga}, ${navn}: bildet lages uten feil, ${r.forventetW} px bredt (${r.w}x${r.h}), PNG med samme størrelse`,
          r.w === r.forventetW && r.blobW === r.w && r.blobH === r.h && r.h > 1000 && r.h < 1800 && r.type === 'image/png', JSON.stringify({w: r.w, h: r.h, blobW: r.blobW, blobH: r.blobH, type: r.type}));
        check(`${liga}, ${navn}: alle ${r.n} rader har de samme verdiene som dataene og cellene på siden, og tegnes`, r.n === 16 && !r.feil.length, r.feil.slice(0, 4).join(' | '));
        check(`${liga}, ${navn}: tittelen "${r.tittel}"`, r.tittel === r.ventetTittel, JSON.stringify({tittel: r.tittel, ventet: r.ventetTittel}));
        check(`${liga}, ${navn}: ${r.lagtInn ? `merkelappen "${r.ventetMerkelapp}" står under tittelen` : 'ingen merkelapp uten scenario'}`,
          r.scenario === (r.lagtInn > 0) && r.merkelapp === r.ventetMerkelapp && r.scenarioTegnet === (r.lagtInn > 0) && !r.gammelMerkelapp,
          JSON.stringify({merkelapp: r.merkelapp, ventet: r.ventetMerkelapp, tegnet: r.scenarioTegnet, lagtInn: r.lagtInn}));
        check(`${liga}, ${navn}: fargeforklaringen og merknadene (${r.notatTekst.join(' ') || 'ingen'}) er med`, r.notater, JSON.stringify(r.notatTekst));
        return r;
      };
      // Dagens tabell.
      const r0 = await sjekkAlt('dagens tabell');
      if (liga === 'OBOS') check('OBOS: poengtrekket (Åsane) er med i bildet, med stjerne og merknad', r0.just.includes('Åsane') && r0.notatTekst.includes('* Åsane trukket et poeng.'), JSON.stringify(r0.just));
      // Et scenario med fulgt lag: "Simuler runden" og H på lagets kamp.
      await pg.select('#teamSelect', lag); await rolig();
      await pg.evaluate(() => { const b = document.getElementById('showAllRounds'); if (!b.hidden) b.click(); });
      const R = await pg.evaluate(lag => matches.find(m => m.hg == null && !m.moved && (m.home === lag || m.away === lag)).round, lag);
      await klikk(pg, `.round-sim[data-round="${R}"]`); await rolig();
      const id = await pg.evaluate((lag, R) => matches.find(m => m.round === R && !m.moved && (m.home === lag || m.away === lag)).id, lag, R);
      await klikk(pg, `.match[data-id="${id}"] .quick button[data-q="H"]`); await rolig();
      await sjekkAlt(`scenario med ${lag} fulgt`);
      // Fast bredde og lyst tema uansett skjerm og tema: samme bilde, piksel for piksel.
      const a = await pg.evaluate(async () => (await tegnTabellBilde(tabellVisning())).toDataURL());
      await pg.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await pg.setViewport({width: 390, height: 844}); await new Promise(r => setTimeout(r, 400));
      const b = await pg.evaluate(async () => { const u = (await tegnTabellBilde(tabellVisning())).toDataURL(); delete document.documentElement.dataset.theme; return u; });
      await pg.setViewport({width: 1400, height: 900}); await new Promise(r => setTimeout(r, 400));
      check(`${liga}: bildet er det samme på 1400 px i lyst tema og 390 px i mørkt tema`, a === b && a.length > 10000, `${a.length} mot ${b.length}`);
      // En eldre runde: bildet gjelder den runden, med runden i tittelen.
      await pg.evaluate(() => { matches.forEach(m => setMatch(m, null, null)); selRoundIdx = null; render(); }); await rolig();
      for (let i = 0; i < 3; i++) await klikk(pg, '#roundPrev');
      await new Promise(r => setTimeout(r, 300));
      const r2 = await sjekkAlt('eldre runde');
      check(`${liga}: en eldre runde har runden i tittelen og ingen modellkolonner`, !r2.naa && /etter runde \d+ \(/.test(r2.tittel), r2.tittel);
      // Form-overskriften står over rutene i rundetabellen.
      const fh = await pg.evaluate(() => { const th = document.getElementById('form5Header'); return {vist: getComputedStyle(th).display !== 'none', tekst: th.textContent.trim()}; });
      check(`${liga}: rundetabellen viser overskriften Form over rutene`, fh.vist && fh.tekst === 'Form', JSON.stringify(fh));
      await pg.close();
    }
    // Knappen. PC: kopierer bildet, viser "Kopiert" og "Last ned" ved siden av.
    for (const [sti, liga] of [['/obos/', 'OBOS'], ['/eliteserien/', 'Eliteserien']]) {
      const url = base.replace('/eliteserien/', sti);
      const ny = async (telefon, oppsett) => { const pg = await browser.newPage();
        pg.on('pageerror', e => errors.push(`${url} (bilde): ${e.message}`));
        if (telefon) await pg.emulate(KnownDevices['iPhone 13']); else await pg.setViewport({width: 1280, height: 900});
        await pg.evaluateOnNewDocument(oppsett);
        await pg.goto(url + '#team=', {waitUntil: 'networkidle0'});
        await pg.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true && lastMC', {timeout: 120000});
        await pg.evaluate(() => { window.__lastet = []; const o = HTMLAnchorElement.prototype.click;
          HTMLAnchorElement.prototype.click = function () { if (this.download) { window.__lastet.push({navn: this.download, blob: this.href.startsWith('blob:')}); return; } return o.call(this); }; });
        return pg; };
      const navn = async pg => pg.evaluate(() => `tabell-${LEAGUE.id}-runde-${ROUND_SEQ[viewRoundIdx()].round}.png`);
      // PC.
      let pg = await ny(false, () => { window.__kopiert = [];
        Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {write: async items => { for (const it of items) window.__kopiert.push({typer: it.types, blob: await it.getType('image/png')}); }}}); });
      const knapp = await pg.evaluate(() => { const b = document.getElementById('headImage'), r = b.getBoundingClientRect(), nav = document.getElementById('roundNav').getBoundingClientRect();
        return {label: b.getAttribute('aria-label'), tekst: b.textContent.trim(), synlig: r.width > 0 && getComputedStyle(b).visibility === 'visible', vedRunde: Math.abs(r.top - nav.top) < 20 && nav.left - r.right < 140}; });
      // Knappene og rundevelgeren på én linje også på smale telefoner, med og uten scenario.
      for (const w of [320, 360, 390]) {
        await pg.setViewport({width: w, height: 800}); await new Promise(r => setTimeout(r, 300));
        const linje = await pg.evaluate(async () => { const les = () => [...document.querySelectorAll('#tabell .head-tools > *')]
          .filter(e => getComputedStyle(e).display !== 'none' && !e.hidden || e.classList.contains('head-reset')).map(e => Math.round(e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2));
          const uten = les(); setMatch(matches[0], 2, 1); render(); await new Promise(r => setTimeout(r, 300)); const med = les();
          setMatch(matches[0], null, null); render();
          return {uten, med, scroll: document.documentElement.scrollWidth - document.documentElement.clientWidth}; });
        check(`${liga}, ${w} px: Nullstill, Del, Del bilde og rundevelgeren står på én linje, uten og med scenario`,
          new Set(linje.uten).size === 1 && new Set(linje.med).size === 1 && linje.uten.length >= 4 && linje.scroll <= 0, JSON.stringify(linje));
      }
      await pg.setViewport({width: 1280, height: 900}); await new Promise(r => setTimeout(r, 300));
      check(`${liga}, PC: "Del bilde" står ved rundevelgeren, også uten scenario (aria-label "Del bilde av tabellen")`,
        knapp.label === 'Del bilde av tabellen' && knapp.tekst === 'Del bilde' && knapp.synlig && knapp.vedRunde, JSON.stringify(knapp));
      await klikk(pg, '#headImage');
      await pg.waitForFunction(() => window.__kopiert.length > 0 && !document.getElementById('imageDownload').hidden, {timeout: 30000});
      const k = await pg.evaluate(async () => { const it = window.__kopiert[0], bm = await createImageBitmap(it.blob);
        return {typer: it.typer, w: bm.width, tekst: document.querySelector('#headImage span').textContent, lastNed: !document.getElementById('imageDownload').hidden, lastet: window.__lastet.length}; });
      check(`${liga}, PC: knappen kopierer bildet (image/png, ${k.w} px) og viser "Kopiert" med "Last ned" ved siden av`,
        k.typer.join() === 'image/png' && k.w === 1800 && k.tekst === 'Kopiert' && k.lastNed && k.lastet === 0, JSON.stringify(k));
      await klikk(pg, '#imageDownload');
      const ln = await pg.evaluate(() => window.__lastet);
      const forventetNavn = await navn(pg);
      check(`${liga}, PC: "Last ned" laster ned ${forventetNavn}`, ln.length === 1 && ln[0].navn === forventetNavn && ln[0].blob, JSON.stringify(ln));
      await pg.close();
      // Telefon: delingsarket, ingen kopiering.
      pg = await ny(true, () => { window.__delt = []; window.__kopiert = [];
        navigator.canShare = d => !!(d && d.files && d.files.length);
        navigator.share = async d => { window.__delt.push((d.files || []).map(f => ({navn: f.name, type: f.type, str: f.size}))); };
        Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {write: async () => { window.__kopiert.push(1); }}}); });
      await pg.$eval('#headImage', el => el.scrollIntoView({block: 'center'})); await pg.tap('#headImage');
      await pg.waitForFunction(() => window.__delt.length > 0, {timeout: 30000});
      const d = await pg.evaluate(() => ({delt: window.__delt, kopiert: window.__kopiert.length, lastet: window.__lastet.length}));
      const tn = await navn(pg);
      check(`${liga}, telefon: knappen åpner delingsarket med bildet (${tn}), uten å kopiere`,
        d.delt.length === 1 && d.delt[0].length === 1 && d.delt[0][0].type === 'image/png' && d.delt[0][0].navn === tn && d.delt[0][0].str > 10000 && !d.kopiert && !d.lastet, JSON.stringify(d));
      await pg.close();
      // Verken kopiering eller deling: bildet lastes ned.
      pg = await ny(false, () => { Object.defineProperty(navigator, 'clipboard', {configurable: true, value: undefined}); });
      await klikk(pg, '#headImage');
      await pg.waitForFunction(() => window.__lastet.length > 0, {timeout: 30000});
      const l = await pg.evaluate(() => window.__lastet);
      check(`${liga}: uten kopiering og deling lastes bildet ned`, l.length === 1 && l[0].navn === await navn(pg) && l[0].blob, JSON.stringify(l));
      await pg.close();
    }
  };
  // Nye data mens siden står åpen (3.10.2026). En bruker så tabellen uten
  // Haugesund-Stabæk og Hødd-Odd lenge etter at de var publisert, fordi siden
  // var lastet før og aldri hentet på nytt. A: alle datafilene hentes med
  // cache: 'no-cache' (GitHub Pages sender max-age=600). B: sjekkNyeData ser
  // på versjonen (HEAD, ETag) og innholdet til kampene og terminlisten:
  // samme innhold med ny ETag gir ingenting; nye resultater med fanen synlig
  // gir linja "Nye resultater er publisert: ..." med "Oppdater"; med fanen
  // skjult og uten scenario laster siden seg selv på nytt med samme lag og
  // runde; med scenario aldri av seg selv, heller ikke når fanen blir synlig
  // igjen, og "Oppdater og behold scenarioet" beholder det egne resultatet og
  // de simulerte. Testserveren bytter datafilene etter at siden er lastet
  // (DATA_ENDRET). OBOS, Eliteserien og testsiden (som leser
  // ../eliteserien/data/). Kjøres med resten av suiten, eller alene:
  //   node tests/regression.js --bare nyedata
  const nyedata = async () => {
    setGroup('Nye data mens siden står åpen: ferske filer, linja og omlastingen');
    for (const [sti, liga, mappe, lag] of [['/obos/', 'OBOS', 'obos', 'Moss'], ['/eliteserien/', 'Eliteserien', 'eliteserien', 'Molde']]) {
      const url = base.replace('/eliteserien/', sti);
      // De nye dataene: de to første uspilte kampene er spilt, 2-0 og 1-3.
      const M = JSON.parse(fs.readFileSync(dataFil(mappe, 'data', 'matches.json'), 'utf8'));
      const F = JSON.parse(fs.readFileSync(dataFil(mappe, 'data', 'fixtures.json'), 'utf8'));
      const apne = F.flatMap(r => r.matches.filter(m => !m.played).map(m => ({...m, round: r.round})))
        .sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')) || a.home.localeCompare(b.home)).slice(0, 2);
      const res = [[2, 0], [1, 3]];
      const M2 = [...M, ...apne.map((m, i) => ({date: m.date, time: m.time, round: m.round, home: m.home, away: m.away, hg: res[i][0], ag: res[i][1]}))];
      const F2 = JSON.parse(JSON.stringify(F));
      F2.forEach(r => r.matches.forEach(m => { const i = apne.findIndex(x => x.home === m.home && x.away === m.away);
        if (i >= 0) Object.assign(m, {played: true, hg: res[i][0], ag: res[i][1]}); }));
      const nye = () => { DATA_ENDRET = {[`/${mappe}/data/matches.json`]: JSON.stringify(M2), [`/${mappe}/data/fixtures.json`]: JSON.stringify(F2)}; };
      const nullstill = () => { DATA_ENDRET = {}; DATA_ETAG_SALT = ''; };
      const kampA = `${apne[0].home}-${apne[0].away}`, kampB = `${apne[1].home}-${apne[1].away}`;
      const forventet = `Nye resultater er publisert: ${kampA} 2-0 og ${kampB} 1-3.`;
      const lastet = async pg => { await pg.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true && lastMC', {timeout: 120000}); await settle(pg); };
      nullstill();
      const pg = await browser.newPage();
      pg.on('pageerror', e => errors.push(`${url} (nye data): ${e.message}`));
      await pg.setViewport({width: 1280, height: 900});
      await pg.evaluateOnNewDocument(() => { window.__hentet = []; const o = window.fetch;
        window.fetch = function (u, init) { window.__hentet.push({u: String(u), cache: init && init.cache, metode: (init && init.method) || 'GET'}); return o.apply(this, arguments); }; });
      try {
        await pg.goto(url + '#team=', {waitUntil: 'networkidle0'});
        await lastet(pg);
        // A: datafilene hentes uten gammel kopi.
        const a = await pg.evaluate(() => { const d = window.__hentet.filter(x => /\.json(\?|$)/.test(x.u));
          return {n: d.length, uten: d.filter(x => x.cache !== 'no-cache' && x.cache !== 'no-store').map(x => x.u),
                  sporet: Object.keys(DATA_SPORET)}; });
        check(`${liga}: alle ${a.n} datafilene hentes uten gammel kopi (cache: 'no-cache'), og kampene og terminlisten huskes (${a.sporet.join(', ')})`,
          a.n >= 8 && !a.uten.length && a.sporet.length === 2 && a.sporet.every(u => u.startsWith('data/')), JSON.stringify(a));
        // Ny publisering med samme innhold (ny ETag): innholdet hentes og sammenlignes, ingen linje.
        DATA_ETAG_SALT = 'ny publisering';
        let r = await pg.evaluate(async () => { sisteDataSjekk = 0; window.__hentet = []; const i = await sjekkNyeData(false);
          return {i, vist: !document.getElementById('nyeData').hidden, kall: window.__hentet.map(x => `${x.metode} ${x.cache}`)}; });
        check(`${liga}: ny ETag med samme innhold: innholdet sjekkes, ingen linje`,
          r.i === null && !r.vist && r.kall.filter(k => k === 'HEAD no-store').length === 2 && r.kall.filter(k => k === 'GET no-store').length === 2, JSON.stringify(r));
        r = await pg.evaluate(async () => { sisteDataSjekk = 0; window.__hentet = []; const i = await sjekkNyeData(false);
          return {i, kall: window.__hentet.map(x => `${x.metode} ${x.cache}`)}; });
        check(`${liga}: uendret ETag: bare HEAD, innholdet hentes ikke`, r.i === null && JSON.stringify(r.kall) === '["HEAD no-store","HEAD no-store"]', JSON.stringify(r));
        // Nye resultater med fanen synlig og uten scenario: linja, tabellen urørt.
        nye();
        r = await pg.evaluate(async () => { sisteDataSjekk = 0; const n0 = MATCHES.length; await sjekkNyeData(false); const el = document.getElementById('nyeData');
          return {vist: !el.hidden, tekst: el.querySelector('.nd-tekst').textContent, knapp: el.querySelector('button').textContent, n0, n: MATCHES.length}; });
        check(`${liga}: nye resultater, fanen synlig, uten scenario: "${forventet}" med "Oppdater", og tabellen er urørt`,
          r.vist && r.tekst === forventet && r.knapp === 'Oppdater' && r.n === r.n0, JSON.stringify(r));
        // Fanen skjult, uten scenario: siden laster seg selv på nytt, med lag og runde.
        await pg.select('#teamSelect', lag);
        const foer = await pg.evaluate(() => { stepRound(-2); return {runde: ROUND_SEQ[viewRoundIdx()].round, lag: SELECTED_TEAM, n: MATCHES.length}; });
        await Promise.all([pg.waitForNavigation({waitUntil: 'networkidle0', timeout: 60000}),
          pg.evaluate(() => { Object.defineProperty(document, 'hidden', {configurable: true, get: () => true}); sisteDataSjekk = 0; sjekkNyeData(false); })]);
        await lastet(pg);
        r = await pg.evaluate(() => { const el = document.getElementById('nyeData');
          return {n: MATCHES.length, runde: ROUND_SEQ[viewRoundIdx()].round, lag: SELECTED_TEAM, vist: !el.hidden, tekst: el.querySelector('.nd-tekst').textContent,
                  knapp: el.querySelector('button').textContent}; });
        check(`${liga}: fanen skjult, uten scenario: siden laster seg selv på nytt med ${kampA} og ${kampB}, samme lag (${lag}) og runde (${foer.runde})`,
          r.n === foer.n + 2 && r.lag === foer.lag && r.runde === foer.runde, JSON.stringify(r));
        check(`${liga}: etterpå: "Oppdatert kl. ... med nye resultater: ${kampA} 2-0 og ${kampB} 1-3." med "Lukk"`,
          r.vist && /^Oppdatert kl\. \d\d\.\d\d med nye resultater: /.test(r.tekst) && r.tekst.endsWith(`${kampA} 2-0 og ${kampB} 1-3.`) && r.knapp === 'Lukk', JSON.stringify(r));
        await klikk(pg, '#nyeDataKnapp');
        check(`${liga}: "Lukk" skjuler linja`, await pg.evaluate(() => document.getElementById('nyeData').hidden));
        // Med scenario: aldri av seg selv.
        // Ny lasting med de gamle dataene (via about:blank: samme adresse med
        // bare ny #team= ville ikke lastet siden på nytt).
        nullstill();
        await pg.goto('about:blank');
        await pg.goto(url + '#team=', {waitUntil: 'networkidle0'});
        await lastet(pg);
        const sc = await pg.evaluate(async (apne) => {
          const ny = matches.find(m => m.home === apne[0].home && m.away === apne[0].away);
          const egen = matches.find(m => !apne.some(x => x.home === m.home && x.away === m.away) && m.round !== ny.round);
          setMatch(ny, 1, 1); setMatch(egen, 3, 2);
          const R = [...new Set(matches.map(m => m.round))].find(r => r !== egen.round && r !== ny.round && !apne.some(x => x.round === r));
          await simulateRound(R, false); render();
          return {egen: `${egen.home}-${egen.away}`, R, n: MATCHES.length,
                  sim: matches.filter(m => m.round === R && m.sim).map(m => `${m.home}-${m.away} ${m.hg}-${m.ag}`).sort()};
        }, apne);
        await settle(pg);
        nye();
        // Fanen blir synlig igjen: med scenario ingen omlasting, bare linja.
        await pg.evaluate(() => { Object.defineProperty(document, 'hidden', {configurable: true, get: () => false}); sisteDataSjekk = 0;
          document.dispatchEvent(new Event('visibilitychange')); });
        await pg.waitForFunction(() => !dataSjekkPagar && NYE_DATA, {timeout: 30000});
        r = await pg.evaluate(() => { const el = document.getElementById('nyeData');
          return {vist: !el.hidden, tekst: el.querySelector('.nd-tekst').textContent, knapp: el.querySelector('button').textContent, n: MATCHES.length}; });
        check(`${liga}: med scenario lastes siden ikke på nytt når fanen blir synlig igjen; linja sier at ${kampA} er fylt inn, knappen er "Oppdater og behold scenarioet"`,
          r.vist && r.n === sc.n && r.knapp === 'Oppdater og behold scenarioet'
          && r.tekst === `${forventet} ${kampA} er fylt inn i scenarioet; det ekte resultatet erstatter det.`, JSON.stringify(r));
        await Promise.all([pg.waitForNavigation({waitUntil: 'networkidle0', timeout: 60000}), klikk(pg, '#nyeDataKnapp')]);
        await lastet(pg);
        r = await pg.evaluate((egen, R, kampA) => { const e = matches.find(m => `${m.home}-${m.away}` === egen);
          const a = MATCHES.find(m => `${m.home}-${m.away}` === kampA);
          return {n: MATCHES.length, egen: e && [e.hg, e.ag, !!e.sim], a: a && [a.hg, a.ag],
                  sim: matches.filter(m => m.round === R && m.sim).map(m => `${m.home}-${m.away} ${m.hg}-${m.ag}`).sort()}; }, sc.egen, sc.R, kampA);
        check(`${liga}: "Oppdater og behold scenarioet": ${kampA} har det ekte resultatet 2-0, ${sc.egen} 3-2 og de simulerte i runde ${sc.R} står som før`,
          r.n === sc.n + 2 && JSON.stringify(r.a) === '[2,0]' && JSON.stringify(r.egen) === '[3,2,false]'
          && r.sim.length > 0 && JSON.stringify(r.sim) === JSON.stringify(sc.sim), JSON.stringify({r, sc}));
      } finally {
        nullstill();
        await pg.close();
      }
    }
  };
  // Forrige kamp: boksen og svaret deler én utregning (3.10.2026). De regnet
  // hver sin gang (forrigeLinjeOppdater og qaLastMatch), og i en kjøring ga
  // de 8 og 7 prosentpoeng for Raufoss: svaret kunne regnes før tabellens
  // simulering var ferdig. Her bes svaret om rett etter "Simuler runden",
  // før tabellen er ferdig, og laget følges så boksen regner sin linje.
  // qaLastMatchData skal da kalles nøyaktig én gang per lag, og boksen og
  // svaret si det samme tallet. Kjøres med resten av suiten, eller alene:
  //   node tests/regression.js --bare forrigedelt
  const forrigedelt = async () => {
    setGroup('Forrige kamp: boksen og svaret deler én utregning');
    for (const [sti, liga] of [['/obos/', 'OBOS'], ['/eliteserien/', 'Eliteserien']]) {
      const pg = await open(1400, 1000, base.replace('/eliteserien/', sti) + '#team=');
      await settle(pg);
      const R = await pg.evaluate(() => Math.min(...matches.filter(x => x.hg == null).map(x => x.round)));
      const lagene = await pg.evaluate(R => [...new Set(matches.filter(m => m.round === R).flatMap(m => [m.home, m.away]))].slice(0, 4), R);
      for (const lag of lagene) {
        const r = await pg.evaluate(async (R, lag) => {
          window.__kall = window.__kall || {};
          if (!window.__ekteData) { window.__ekteData = qaLastMatchData;
            qaLastMatchData = (team, ...a) => { __kall[team] = (__kall[team] || 0) + 1; return __ekteData(team, ...a); }; }
          matches.forEach(m => setMatch(m, null, null)); render();
          const t0 = Date.now(); while (!(lastMCFinal && lastMCScenarioKey === qaScenarioKey()) && Date.now() - t0 < 60000) await new Promise(x => setTimeout(x, 50));
          __kall[lag] = 0;
          await simulateRound(R, false); render();
          const ferdigFoer = lastMCFinal && lastMCScenarioKey === qaScenarioKey();
          const svarP = qaLastMatch(lag);           // før tabellen er ferdig
          SELECTED_TEAM = lag; render();            // boksen regner sin linje når tabellen er ferdig
          const svar = String(await svarP);
          const t1 = Date.now();
          while (!(forrigeLinje && forrigeLinje.key === forrigeLinjeKey(lag, qaScenarioKey(), (qaTargetZone(lag) || {}).key)) && Date.now() - t1 < 30000)
            await new Promise(x => setTimeout(x, 50));
          await new Promise(x => setTimeout(x, 200));
          const boks = (document.querySelector('#odds .lastmatch') || {}).textContent || '';
          const tall = t => { const m = t.match(/med (\d+) prosentpoeng/); return m ? +m[1] : /endret lite/.test(t) ? 'lite' : null; };
          // Tabellens tall flyttes 5 prosentpoeng uten ny tabellversjon: linja
          // skal stå som før (sonens tall fra utregningen, som svaret), ikke
          // regnes om med tabellen slik den er når den tegnes (16 mot 17 for
          // Molde 3.10.2026).
          const z = qaTargetZone(lag), d = lastMC[lag], gml = d.slice();
          d[z.lo - 1] = Math.max(0, d[z.lo - 1] + (d[z.lo - 1] > 0.5 ? -0.05 : 0.05));
          const l = qaLastMatchLine(lag, lastMatchEntry(lag)), etter = l ? l.html.replace(/<[^>]+>/g, '') : '';
          gml.forEach((v, i) => { d[i] = v; });
          return {ferdigFoer, kall: __kall[lag], svar: svar.slice(0, 200), boks: boks.slice(0, 200), svarTall: tall(svar), boksTall: tall(boks), etterTall: tall(etter)};
        }, R, lag);
        check(`${liga}, ${lag}: svaret bedt om før tabellen var ferdig; én utregning, og boksen og svaret sier det samme (${r.boksTall})`,
          !r.ferdigFoer && r.kall === 1 && r.boksTall !== null && r.boksTall === r.svarTall && r.etterTall === r.boksTall, JSON.stringify(r));
      }
      await pg.close();
    }
  };
  const rundeslutt = async () => {
    setGroup('Rundens sluttdato: datoen runden ble spilt, ikke en kamp flyttet langt ut');
    for (const [sti, liga, R, dato, tekst, trekk, mellom] of [
      ['/obos/', 'OBOS', 24, '2026-10-05', '5. oktober', 'Bryne', ['Moss', '2026-10-10']],
      ['/eliteserien/', 'Eliteserien', 2, '2026-03-22', '22. mars', 'Molde', ['Brann', '2026-04-01']]]) {
      const pg = await open(1400, 900, base.replace('/eliteserien/', sti) + '#team=');
      await settle(pg);
      const info = () => pg.evaluate(() => ({info: document.getElementById('tblInfo').textContent, runde: document.getElementById('roundLabel').textContent}));
      const r = await pg.evaluate(R => { const x = ROUND_SEQ.find(y => y.round === R), alle = [...MATCHES, ...matches].filter(m => m.round === R).map(m => m.date).sort();
        return {end: x.end, sisteKamp: alle[alle.length - 1]}; }, R);
      check(`${liga}: runde ${R} er spilt ferdig ${tekst}, ikke ${r.sisteKamp} (siste kamp i runden)`, r.end === dato && r.sisteKamp > dato, JSON.stringify(r));
      // Overskriften med et eget resultat i runden (OBOS: kampen er uspilt).
      if (sti === '/obos/') {
        await pg.evaluate(() => { const b = document.getElementById('showAllRounds'); if (!b.hidden) b.click(); });
        const id = await pg.evaluate(R => matches.find(m => m.round === R && !m.moved).id, R);
        await klikk(pg, `.match[data-id="${id}"] .quick button[data-q="H"]`);
        await settle(pg);
        const a = await info();
        check(`${liga}: med et eget resultat i runde ${R}: "etter runde ${R} (${tekst})"`, a.info === `etter runde ${R} (${tekst})`, JSON.stringify(a));
        await pg.evaluate(R => { matches.filter(m => m.round === R + 1).forEach(m => setMatch(m, 1, 0)); render(); }, R);
        await settle(pg);
      }
      // Rundetabellen for runden, valgt med rundevelgeren.
      for (let i = 0; i < 40; i++) {
        const a = await info();
        if (a.runde.startsWith(`Runde ${R} `)) break;
        await klikk(pg, '#roundPrev');
      }
      const b = await info();
      check(`${liga}: rundetabellen for runde ${R}: "etter runde ${R} (${tekst})"`, b.runde.startsWith(`Runde ${R} `) && b.info === `etter runde ${R} (${tekst})`, JSON.stringify(b));
      // Poengjusteringene: testtrekk på rundens dato og etter den.
      const j = await pg.evaluate((R, dato, trekk, mellom) => {
        const lagret = JUSTERINGER;
        JUSTERINGER = [...lagret, {lag: trekk, poeng: -1, dato}, {lag: mellom[0], poeng: -2, dato: mellom[1]}];
        const iR = ROUND_SEQ.findIndex(x => x.round === R);
        const just = (i, lag) => computeAt(i).find(x => x.name === lag).just;
        const ut = {paaDato: just(iR, trekk), etter: just(iR, mellom[0]), nesteRunde: just(iR + 1, mellom[0])};
        render();
        const celle = [...document.querySelectorAll('#tbl tbody tr')].find(tr => tr.dataset.team === trekk).querySelector('td.pts').textContent;
        ut.celle = celle; ut.pts = computeAt(iR).find(x => x.name === trekk).pts;
        JUSTERINGER = lagret; render();
        return ut;
      }, R, dato, trekk, mellom);
      check(`${liga}: rundetabellen for runde ${R} teller et trekk ${dato} (${trekk}), ikke et ${mellom[1]} (${mellom[0]}); det kommer med i neste runde`,
        j.paaDato === -1 && j.etter === 0 && j.nesteRunde === -2 && j.celle === `*${j.pts}`, JSON.stringify(j));
      await pg.close();
    }
  };
  // Rundemerknaden over tabellen (3.10.2026): aldri i dagens tabell (en runde
  // som er i gang er normalt, og K-kolonnen viser kampene), bare i
  // rundetabellen for en TIDLIGERE runde der kamper mangler, og da med hvilke
  // kamper: "Sogndal-Raufoss er utsatt til 21. oktober." Aldri "lagt inn".
  // Før sto "Runde 24 har resultater for bare 1 av 8 kamper. Tabellen bygger
  // bare på resultatene som er lagt inn." i dagens tabell, med ekte
  // resultater. Kjøres med resten av suiten, eller alene:
  //   node tests/regression.js --bare rundemerknad
  const rundemerknad = async () => {
    setGroup('Rundemerknaden: bare i en eldre rundetabell, med kampene');
    const les = pg => pg.evaluate(() => { const el = document.getElementById('roundNote');
      return {vist: !el.hidden && el.textContent.trim().length > 0, tekst: el.textContent.trim(),
              asof: document.getElementById('tbl').classList.contains('asof'), runde: ROUND_SEQ[viewRoundIdx()].round}; });
    // Fyll inn (eller tøm) kampene som passer, som et scenario, og tegn på nytt.
    const sett = (pg, kode) => pg.evaluate(k => { const velg = eval(k); matches.forEach(m => { const v = velg(m);
      if (v === null) setMatch(m, null, null); else if (v) setMatch(m, v[0], v[1]); }); selRoundIdx = null; render(); }, kode);
    const tom = pg => pg.evaluate(() => { matches.forEach(m => setMatch(m, null, null)); selRoundIdx = null; render(); });
    const tilbake = async pg => { await klikk(pg, '#roundPrev'); await pg.waitForFunction(() => document.getElementById('tbl').classList.contains('asof')); };
    // Datoen i norsk tid, som siden regner "spilles" eller "mangler resultat" fra.
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit'})
      .formatToParts(new Date()).map(x => [x.type, x.value]));
    const idag = `${p.year}-${p.month}-${p.day}`;
    const ventet = (kamp, dato, dag) => dato > idag ? `${kamp} spilles ${dag}.` : `${kamp} mangler resultat.`;

    // ---- OBOS: runde 24 (Sogndal-Raufoss flyttet til 21.10.), runde 25 ----
    const ob = await open(390, 900, base.replace('/eliteserien/', '/obos/'));
    await settle(ob);
    await sett(ob, `m => m.round===24 && m.home==='Ranheim' ? [5,0] : false`);
    await settle(ob);
    let r = await les(ob);
    check('OBOS: runde 24 i gang (1 av 8 spilt): ingen merknad i dagens tabell', !r.vist && !r.asof && r.runde === 24, JSON.stringify(r));
    await sett(ob, `m => (m.round===24 && m.home!=='Sogndal') ? [1,1] : (m.round===25 ? (m === matches.filter(x=>x.round===25)[0] ? [2,0] : false) : false)`);
    await settle(ob);
    r = await les(ob);
    check('OBOS: runde 25 i gang: ingen merknad i dagens tabell', !r.vist && !r.asof && r.runde === 25, JSON.stringify(r));
    await tilbake(ob);
    r = await les(ob);
    check('OBOS: rundetabellen for runde 24 der bare Sogndal-Raufoss mangler: "Sogndal-Raufoss er utsatt til 21. oktober."',
      r.asof && r.runde === 24 && r.tekst === 'Sogndal-Raufoss er utsatt til 21. oktober.', JSON.stringify(r));
    await sett(ob, `m => m.round===24 && m.home==='Bryne' ? null : false`);
    await settle(ob);
    await tilbake(ob);
    r = await les(ob);
    const forvent2 = `${ventet('Bryne-Lyn', '2026-10-04', '4. oktober')} Sogndal-Raufoss er utsatt til 21. oktober.`;
    check(`OBOS: to kamper mangler: begge nevnt, i datorekkefølge ("${forvent2}")`, r.asof && r.tekst === forvent2, JSON.stringify(r));
    await sett(ob, `m => m.round===24 ? null : false`);
    await settle(ob);
    await tilbake(ob);
    r = await les(ob);
    // Sogndal-Raufoss (21.10.) er utsatt ut av runden og nevnes for seg (4.10.2026).
    check('OBOS: alle åtte i runde 24 mangler: antallet, ikke åtte setninger, og den utsatte kampen for seg',
      r.asof && r.tekst === 'I runde 24 er 7 kamper uten resultat. Sogndal-Raufoss er utsatt til 21. oktober.', JSON.stringify(r));
    await tom(ob);
    await settle(ob);
    r = await les(ob);
    check('OBOS: uten scenario: ingen merknad', !r.vist && !r.asof, JSON.stringify(r));
    await ob.close();

    // ---- Eliteserien: runde 23 (Brann-Viking 9.10.) og 24 ----
    const es = await open(390, 900, base);
    await settle(es);
    await sett(es, `m => m.round===23 && m.home!=='Brann' ? [1,0] : false`);
    await settle(es);
    r = await les(es);
    check('Eliteserien: runde 23 i gang (7 av 8): ingen merknad i dagens tabell', !r.vist && !r.asof && r.runde === 23, JSON.stringify(r));
    await sett(es, `m => m.round===24 && m === matches.filter(x=>x.round===24)[0] ? [0,0] : false`);
    await settle(es);
    await tilbake(es);
    r = await les(es);
    const forventEs = ventet('Brann-Viking', '2026-10-09', '9. oktober');
    check(`Eliteserien: rundetabellen for runde 23 der Brann-Viking mangler: "${forventEs}"`, r.asof && r.runde === 23 && r.tekst === forventEs, JSON.stringify(r));
    const alle = await es.evaluate(() => document.body.innerText);
    check('Eliteserien og OBOS: "lagt inn" og "har resultater for bare" står ikke i merknaden', !/lagt inn|har resultater for bare/.test(r.tekst) && !/har resultater for bare/.test(alle), r.tekst);
    await tom(es);
    await es.close();
  };
  // Nederst på siden (22b): tre felt og to nivåer. Kjøres med resten av
  // suiten, eller alene:
  //   node tests/regression.js --bare nederst
  const nederstPaaSiden = async () => {
    const obosUrl = base.replace('/eliteserien/', '/obos/');
    // ---- 22b. Nederst på siden: tre felt under hverandre, og to nivåer ----
    // "Slik fungerer det", "Hvordan vet vi at modellen virker?" og "Ofte spurt"
    // står under hverandre over hele bredden, og brødteksten er høyst rundt 80
    // tegn per linje. Det synlige nivået er kort og folkelig: fagstoffet
    // (Brier, standardfeil, kalibrering, ablasjon, kuttpunkter, log loss,
    // oddshentingen og regnestykket for form) står under "Vis detaljer".
    setGroup('Nederst på siden: tre felt og to nivåer');
    for (const [url, liga] of [[base, 'Eliteserien'], [obosUrl, 'OBOS']]) {
      const bp = await open(1400, 900, url);
      await settle(bp);
      await bp.waitForFunction('!document.getElementById("faq").hidden', {timeout: 30000});
      const r = await bp.evaluate(() => {
        const felt = [...document.querySelectorAll('#omModellen > details.howitworks, #omModellen > #faq')];
        felt.forEach(d => { if (d.tagName === 'DETAILS') d.open = true; });
        const boks = felt.map(d => { const b = d.getBoundingClientRect();
          return {x: Math.round(b.left), w: Math.round(b.width), y: Math.round(b.top), h: Math.round(b.height)}; });
        const bredde = Math.round(document.getElementById('omModellen').getBoundingClientRect().width);
        // Det synlige nivået: alt i feltene utenom "Vis detaljer".
        const synlig = felt.map(d => { const c = d.cloneNode(true);
          c.querySelectorAll('details.details-tech').forEach(x => x.remove()); return c.textContent.replace(/\s+/g, ' '); }).join(' ');
        // Linjelengden: bredden på hvert synlige avsnitt, målt i tegn ("0" i avsnittets egen skrift).
        const ctx = document.createElement('canvas').getContext('2d');
        const tegn = [...document.querySelectorAll('#omModellen p, #omModellen li')]
          .filter(x => x.offsetParent && !x.closest('table') && x.textContent.trim()).map(x => {
            const cs = getComputedStyle(x); ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
            return x.getBoundingClientRect().width / ctx.measureText('0').width; });
        const iDetaljer = t => [...document.querySelectorAll('#omModellen details.details-tech')].some(d => d.textContent.includes(t));
        const ex = document.getElementById('modelExample');
        return {boks, bredde, synlig, maksTegn: Math.max(...tegn), antallAvsnitt: tegn.length,
                eksempel: ex ? !ex.hidden && ex.textContent.trim().length > 0 && !ex.closest('details.details-tech') : null,
                // Modellsjekken under "Vis detaljer" er kortet ned (3.10.2026);
                // resten står på modellsjekk-siden, med lenken nederst.
                form: iDetaljer('delt på de 15 som var mulige'), privat: iDetaljer('ikke offentlig'),
                // Ligasiden nevner ikke repoet, GitHub, filstier eller skript
                // (det står på modellsjekk-siden), og tabellen brukes ikke som
                // sammenligning i modellsjekken, verken synlig eller under
                // "Vis detaljer" (3.10.2026).
                // Eliteserien: det historiske treffet i avsnittet om testen
                // (p.plain-lead), rett etter testbeskrivelsen; OBOS har ingen.
                historisk: (() => { const lead = document.querySelector('.modelcheck .in > p.plain-lead');
                  const alle = [...document.querySelectorAll('.modelcheck p')].filter(x => x.textContent.includes('2268'));
                  if (!alle.length) return 'mangler';
                  const slutt = 'Testene viser at prosentene stort sett holder godt over tid. I 2268 enkeltkamper i sesongene 2016–2025 tippet modellen riktig H, U eller B i 51 % av kampene. Med like sterke lag ville den tippet riktig i 46 %, og med tilfeldig gjetting i 33 %.';
                  return alle.length === 1 && alle[0] === lead && lead.textContent.trim().endsWith(slutt) ? 'i-avsnittet' : `feil: ${alle.map(x => x.textContent.trim().slice(-200)).join(' | ')}`; })(),
                underOverskrift: (() => { const h = [...document.querySelectorAll('.modelcheck h3')].find(x => x.textContent === 'Treffsikkerhet denne sesongen');
                  const e = h && h.nextElementSibling; return e ? (e.id || e.tagName) : null; })(),
                repo: (document.body.innerText.match(/[^.\n]*(repo|github|scripts\/|\.py\b|\.csv\b|\.json\b)[^.\n]*/gi) || []).slice(0, 3),
                tabell: (() => { const m = document.querySelector('.modelcheck'); if (!m) return ['ingen modellsjekk'];
                  return (m.textContent.replace(/\s+/g, ' ').match(/[^.]*\b(tabellen|tabell alene|sier poengene)\b[^.]*\./gi) || []).slice(0, 3); })(),
                oddshenting: iDetaljer('Oddsen hentes mellom 60 og 15 minutter før avspark'), brier: iDetaljer('Brier-feilen'),
                lenke: iDetaljer('Full dokumentasjon av testene')};
      });
      await bp.close();
      const [a, b, c] = r.boks;
      check(`${liga}: de tre feltene står under hverandre over hele bredden`,
        r.boks.length === 3 && r.boks.every(x => Math.abs(x.x - a.x) <= 1 && Math.abs(x.w - a.w) <= 1)
          && a.w >= r.bredde - 60 && a.y + a.h <= b.y && b.y + b.h <= c.y,
        JSON.stringify(r.boks) + ' beholder ' + r.bredde);
      check(`${liga}: brødteksten er høyst rundt 80 tegn per linje`, r.antallAvsnitt > 5 && r.maksTegn <= 82,
        `${r.antallAvsnitt} avsnitt, lengst ${r.maksTegn.toFixed(1)} tegn`);
      const fag = r.synlig.match(/Brier|standardfeil|kalibrering|ablasjon|kuttpunkt|log loss|walk-forward|l1\/l2|halveringstid|Pinnacle|OddsPapi|60 og 15 minutter|delt på de 15|privat oddshistorikk/gi);
      check(`${liga}: ingen fagord i det synlige nivået (de står under "Vis detaljer")`, !fag, (fag || []).join(', '));
      check(`${liga}: synlig: testen forklart enkelt, med konklusjonen`,
        r.synlig.includes('Før hver kampdag lot vi den spå resten av sesongen med bare kampene som var spilt til da')
          && r.synlig.includes('Testene viser at prosentene stort sett holder godt over tid.'), r.synlig.slice(0, 500));
      check(`${liga}: synlig: "Treffsikkerhet denne sesongen" med bare loggen for i år under`,
        r.synlig.includes('Treffsikkerhet denne sesongen') && r.underOverskrift === 'accuracyLog', `${r.underOverskrift} | ${r.synlig.slice(0, 300)}`);
      if (liga === 'Eliteserien') check(`${liga}: synlig: eksempelet med tabellen mot modellen`, r.eksempel === true, String(r.eksempel));
      check(`${liga}: synlig: lagstyrken og oddsen, uten sammenligning med tabellen`,
        r.synlig.includes('Modellen tar hensyn til hvor sterke lagene har vært, og det betyr mest tidlig i sesongen. Den bruker også oddsen, som fanger opp ting som skader og laguttak.')
          && !r.tabell.length, `${r.synlig.slice(0, 500)} | ${JSON.stringify(r.tabell)}`);
      check(`${liga}: siden nevner ikke repoet, GitHub, filstier eller skript`, !r.repo.length, JSON.stringify(r.repo));
      // Det historiske treffet fra enkeltkamptesten står alltid synlig i
      // avsnittet om testen i Eliteserien; under "Treffsikkerhet denne
      // sesongen" står bare loggen for i år (3.10.2026). OBOS har ingen
      // tilsvarende test: bare loggen.
      check(liga === 'Eliteserien' ? `${liga}: synlig: det historiske treffet (51 %, 46 % med like sterke lag, 33 % ved gjetting) i avsnittet om testen`
                                   : `${liga}: ingen historisk treffprosent (ingen enkeltkamptest for OBOS), bare loggen`,
        liga === 'Eliteserien' ? r.historisk === 'i-avsnittet' : r.historisk === 'mangler', r.historisk);
      // Om oddshistorikken er offentlig, står på modellsjekk-siden, ikke her.
      check(`${liga}: under "Vis detaljer": regnestykket for form, oddshentingen, Brier-tallene og lenken til modellsjekk-siden, ingen omtale av oddshistorikken`,
        r.form && r.oddshenting && r.brier && r.lenke && !r.privat,
        JSON.stringify({form: r.form, oddshenting: r.oddshenting, brier: r.brier, privat: r.privat, lenke: r.lenke}));
    }
  };
  // "100 %" bare når det er matematisk sikret, "–" bare når det er umulig
  // (4.10.2026). Brukerens funn i OBOS etter fem kamper i runde 24 (3.10.):
  // Haugesund hadde merket «Sikret topp 6», men sto med ">99 %"; Strømsgodset
  // og Kongsvinger sto med "100 %" uten å være sikret (Hødd kunne nå 52); og
  // Åsane med "–" selv om 37 poeng fortsatt var mulig. Prosentene bruker nå
  // samme utregning som merkene (ytterpunkter i Workeren, matStatus på
  // hovedtråden). Søket for «ender bak eller likt» ("atmost") brukte en
  // grense som ikke gjaldt den retningen ('lte' mot 'atmost'), og ga for få
  // lag; det er rettet. Kjøres med resten av suiten, eller alene:
  //   node tests/regression.js --bare matstatus
  const matstatus = async () => {
    setGroup('Matematisk sikret og umulig: prosentene følger merkene');
    // Runde 24 i OBOS slik den sto 3.10.2026 (bildet er fra 1.10.).
    const R24 = [['Ranheim', 'Egersund', 5, 0], ['Strømmen', 'Sandnes Ulf', 3, 3], ['Haugesund', 'Stabæk', 2, 0],
                 ['Hødd', 'Odd', 2, 3], ['Strømsgodset', 'Åsane', 1, 0]];
    for (const liga of ['obos', 'eliteserien']) {
      const pg = await open(1400, 1000, base.replace('/eliteserien/', `/${liga}/`) + '#team=');
      await settle(pg);
      // 1) Søket mot uttømmende opptelling på små tilfeldige ligaer, med
      // alle plassintervaller som soner. Varianten med den gamle grensen
      // skal feile, ellers beviser testen ingenting.
      const sok = await pg.evaluate(() => {
        const lag = src => { const W = {}; (new Function('W', 'var postMessage=function(){}; var self={};' + src + '; W.y=ytterpunkter;'))(W); return W.y; };
        const fra = "if(direction==='atmost') return successCount();";
        const treff = WORKER_SRC.split(fra).length - 1;
        const ny = lag(WORKER_SRC), gml = lag(WORKER_SRC.replace(fra, "if(direction==='lte') return successCount();"));
        const sann = (byname, rem, name) => {
          const navn = Object.keys(byname), pts = {}; navn.forEach(k => pts[k] = byname[k].pts);
          let verst = 0, best = 99;
          (function rek(i) {
            if (i === rem.length) { let o = 0, f = 0; for (const k of navn) { if (k === name) continue; if (pts[k] >= pts[name]) o++; if (pts[k] > pts[name]) f++; }
              verst = Math.max(verst, 1 + o); best = Math.min(best, 1 + f); return; }
            const [a, b] = rem[i];
            pts[a] += 3; rek(i + 1); pts[a] -= 3; pts[b] += 3; rek(i + 1); pts[b] -= 3; pts[a]++; pts[b]++; rek(i + 1); pts[a]--; pts[b]--;
          })(0);
          return {verst, best};
        };
        const st = (y, lo, hi) => y.verst <= hi && y.best >= lo ? 1 : (y.verst < lo || y.best > hi) ? -1 : 0;
        let frø = 4242; const tilf = () => { frø = (frø * 1103515245 + 12345) % 2147483648; return frø / 2147483648; };
        const ut = {treff, lag: 0, statuser: 0, ulike: [], ugyldige: 0, gmlUgyldige: 0, avgjort: 0};
        for (let t = 0; t < 300; t++) {
          const N = 5 + Math.floor(tilf() * 3), navn = [...Array(N)].map((_, i) => 'L' + i), rem = [];
          for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) if (tilf() < 0.5) rem.push(tilf() < 0.5 ? [navn[i], navn[j]] : [navn[j], navn[i]]);
          rem.length = Math.min(rem.length, 8);
          const byname = {};
          navn.forEach(k => { const left = rem.filter(p => p[0] === k || p[1] === k).length, pts = Math.floor(tilf() * 9); byname[k] = {name: k, pts, gd: 0, gf: 0, left, max: pts + 3 * left}; });
          const soner = []; for (let lo = 1; lo <= N; lo++) for (let hi = lo; hi <= N; hi++) soner.push([lo, hi]);
          const cfg = {badges: [{above: 1, cls: 'a', text: 'a'}], relegatedBadge: {cls: 'r', text: 'r'}, relegatedAt: N - 1, soner};
          for (const k of navn) {
            const y = ny(byname, rem, k, 5000, cfg), s = sann(byname, rem, k), g = gml(byname, rem, k, 5000, cfg);
            ut.lag++;
            if (y.verst < s.verst || y.best > s.best) ut.ugyldige++;
            if (g.verst < s.verst || g.best > s.best) ut.gmlUgyldige++;
            for (const [lo, hi] of soner) { ut.statuser++; const a = st(y, lo, hi), b = st(s, lo, hi); if (b) ut.avgjort++;
              if (a !== b && ut.ulike.length < 3) ut.ulike.push(`${k} [${lo},${hi}]: søket ${a}, opptellingen ${b}`); else if (a !== b) ut.ulike.push(''); }
          }
        }
        return ut;
      });
      check(`${liga}: ytterpunktene er like opptellingen av alle utfall (${sok.lag} lag, ${sok.statuser} soner, ${sok.avgjort} avgjort)`,
        sok.treff === 1 && sok.lag >= 1500 && sok.avgjort > 1000 && sok.ugyldige === 0 && sok.ulike.length === 0,
        `treff ${sok.treff}, ${sok.ugyldige} ugyldige, ${sok.ulike.length} ulike: ${sok.ulike.slice(0, 3).join('; ')}`);
      check(`${liga}: med den gamle grensen for "atmost" blir best for optimistisk (${sok.gmlUgyldige} lag), så testen fanger feilen`,
        sok.gmlUgyldige > 0, String(sok.gmlUgyldige));

      // 2) Tabellen, kortene, lagboksen og bildet viser det samme, og
      // "100 %"/"–" følger statusen. Både i bildet fra 1.10. og (OBOS) med
      // runde 24 slik den sto 3.10.
      const vent = () => pg.waitForFunction(() => lastMCFinal && lastMCScenarioKey === qaScenarioKey()
        && lastYtterSig === badgeSignatureOf(compute().rows), {timeout: 120000});
      const les = () => pg.evaluate(() => {
        const KOL = [['gull', 'td.gull'], ['europa', 'td.p3'], ['ned', 'td.ned']];
        const celler = {}, brudd = [], ytter = ytterNaa();
        let hundre = 0, strek = 0, alleSim = 0;
        document.querySelectorAll('#tbl tbody tr').forEach(tr => {
          const t = tr.dataset.team; celler[t] = {};
          for (const [k, sel] of KOL) {
            const txt = tr.querySelector(sel).textContent.trim(), s = soneStatus(t, k), v = zoneSum(lastMC[t], k);
            celler[t][k] = txt;
            if (txt === '100 %') hundre++; if (txt === '–') strek++;
            if (s === 0 && (v >= 1 - 1e-9 || v === 0)) alleSim++;
            if ((txt === '100 %') !== (s === 1)) brudd.push(`${t} ${k}: "${txt}", status ${s}`);
            if ((txt === '–') !== (s === -1)) brudd.push(`${t} ${k}: "${txt}", status ${s}`);
            if (txt === '0 %') brudd.push(`${t} ${k}: "0 %" i tabellen`);
          }
          // Merket og statusen: samme ytterpunkter.
          const b = badgeFor(t), y = ytter[t], cfg = LEAGUE.badges.find(x => b && x.cls === b.cls && x.text === b.text);
          if (cfg && !(y.verst <= cfg.above)) brudd.push(`${t}: merket ${b.text}, men verst ${y.verst}`);
          if (b && b.cls === 'relegated' && soneStatus(t, 'ned') !== 1) brudd.push(`${t}: rykket ned, men nedrykk ${soneStatus(t, 'ned')}`);
        });
        // Kortene: samme tekst som cellen for samme lag og kolonne.
        const kort = [];
        for (const k of ['gull', 'europa', 'ned']) document.querySelectorAll(`.card[data-card="${k}"] .card-list li:not(.empty)`).forEach(li => {
          const t = li.querySelector('.card-team').textContent, p = li.querySelector('.card-pct').textContent;
          kort.push(t); const c = celler[t] && celler[t][k];
          if (c !== (p === '0 %' ? '–' : p)) brudd.push(`kortet ${k}: ${t} "${p}", tabellen "${c}"`);
        });
        // Bildet: sjansene i tabellVisning er cellene.
        const vis = tabellVisning();
        vis.rader.forEach(r => { if (!r.sjanser) return; ['gull', 'europa', 'ned'].forEach((k, i) => {
          if (r.sjanser[i].tekst !== celler[r.lag][k]) brudd.push(`bildet ${r.lag} ${k}: "${r.sjanser[i].tekst}", tabellen "${celler[r.lag][k]}"`); }); });
        return {brudd, hundre, strek, alleSim, kort: kort.length, celler,
          y: Object.fromEntries(Object.entries(ytter).map(([t, v]) => [t, `${v.best}-${v.verst}`]))};
      });
      const lagboks = lag => pg.evaluate(async lag => {
        SELECTED_TEAM = lag; render();
        const t0 = Date.now(); while (!document.querySelector('#odds .odds-jump') && Date.now() - t0 < 20000) await new Promise(r => setTimeout(r, 50));
        const ut = {};
        document.querySelectorAll('#odds .odds-jump').forEach(b => ut[b.dataset.zone] = b.querySelector('strong').textContent);
        return {knapper: ut, celle: (() => { const tr = document.querySelector(`#tbl tbody tr[data-team="${lag}"]`);
          return {gull: tr.querySelector('td.gull').textContent.trim(), europa: tr.querySelector('td.p3').textContent.trim(), nedrykk: tr.querySelector('td.ned').textContent.trim()}; })()};
      }, lag);
      const sammeBoks = r => Object.entries(r.knapper).filter(([k]) => k in r.celle).every(([k, v]) => (v === '0 %' ? '–' : v) === r.celle[k]);

      await vent();
      const a = await les();
      check(`${liga}, bildet fra ${DATA_DAG}: "100 %" og "–" bare når statusen sier det, og kortene (${a.kort}) og bildet har tabellens tekst`,
        a.brudd.length === 0 && a.kort >= 5, a.brudd.slice(0, 4).join('; '));
      if (liga === 'eliteserien') { await pg.close(); continue; }

      // OBOS: runde 24 slik den sto 3.10.
      await pg.evaluate(R24 => { for (const [h, b, hg, ag] of R24) { const m = matches.find(x => x.home === h && x.away === b); setMatch(m, hg, ag); } render(); }, R24);
      await vent();
      const o = await les();
      const sum = await pg.evaluate(() => { const d = lastMC.Haugesund; let v = 0; for (let q = 0; q < 6; q++) v += d[q]; return v; });
      console.log(`      Haugesund, summen av plass 1 til 6 i simuleringen: ${sum} (${sum < 1 ? 'under 1' : 'nøyaktig 1'}); ytterpunkter ${JSON.stringify(o.y)}`);
      check('OBOS 3.10.: Haugesund er sikret topp 6: merket «Topp 6» og "100 %" i Topp 6 (ikke ">99 %")',
        o.celler.Haugesund.europa === '100 %' && await pg.evaluate(() => (badgeFor('Haugesund') || {}).text) === 'Topp 6', JSON.stringify(o.celler.Haugesund));
      check('OBOS 3.10.: Strømsgodset og Kongsvinger er ikke sikret topp 6: ikke "100 %"',
        !['Strømsgodset', 'Kongsvinger'].some(t => o.celler[t].europa === '100 %')
        && await pg.evaluate(() => soneStatus('Strømsgodset', 'europa') === 0 && soneStatus('Kongsvinger', 'europa') === 0),
        `${o.celler.Strømsgodset.europa} / ${o.celler.Kongsvinger.europa}`);
      check('OBOS 3.10.: Åsane kan fortsatt nå topp 6: ikke "–"',
        o.celler['Åsane'].europa !== '–' && await pg.evaluate(() => soneStatus('Åsane', 'europa') === 0), o.celler['Åsane'].europa);
      check(`OBOS 3.10.: "100 %" og "–" følger statusen i hele tabellen (${o.hundre} × "100 %", ${o.strek} × "–"), kortene og bildet har tabellens tekst`,
        o.brudd.length === 0 && o.hundre >= 1 && o.strek >= 1, o.brudd.slice(0, 4).join('; '));
      const hb = await lagboks('Haugesund'), ab = await lagboks('Åsane');
      check('OBOS 3.10.: lagboksen har tabellens tekst (Haugesund og Åsane)', sammeBoks(hb) && sammeBoks(ab), JSON.stringify([hb, ab]));
      // Svarene: "100 %" bare når sonen er sikret, "0 %" bare når den er umulig.
      const svar = await pg.evaluate(async () => {
        const brudd = []; let hundre = 0;
        for (const t of TEAMS) {
          const z = qaTargetZone(t); if (!z) continue;
          for (const txt of [await qaLastMatch(t), await qaNextMatch(t)]) {
            if (/(^|[^\d>])100 %/.test(txt)) { hundre++; if (z.mat !== 1) brudd.push(`${t} (${z.key}, status ${z.mat}): ${txt.slice(0, 160)}`); }
            if (/(^|[^\d<])0 %/.test(txt) && z.mat !== -1) brudd.push(`${t} (${z.key}, status ${z.mat}): ${txt.slice(0, 160)}`);
          }
        }
        qaWhyZoneOverride = 'europa';
        const sporsmal = {Haugesund: qaWhyLabel('Haugesund'), Kongsvinger: qaWhyLabel('Kongsvinger')};
        qaWhyZoneOverride = null;
        return {brudd, hundre, sporsmal};
      });
      check('OBOS 3.10.: svarene om forrige og neste kamp skriver "100 %" og "0 %" bare når sonen er avgjort',
        svar.brudd.length === 0, svar.brudd.slice(0, 3).join(' | '));
      check('OBOS 3.10.: spørsmålet om topp 6 sier "sikret" om Haugesund, og ikke om Kongsvinger',
        svar.sporsmal.Haugesund === 'Hvorfor er Haugesund sikret topp 6?' && !/^Hvorfor er Kongsvinger sikret/.test(svar.sporsmal.Kongsvinger),
        JSON.stringify(svar.sporsmal));
      // 3) Formatet: alle simuleringene i sonen uten at det er sikret gir
      // ">99 %", ingen i sonen uten at det er umulig gir "<1 %".
      const fmt = await pg.evaluate(() => {
        const f = [pctTxt(1), pctTxt(0.995), pctTxt(0.9949), pctTxt(0), pctTxt(0.0049), pctTxt(0.9999999, 1), pctTxt(0.2, -1)];
        const t = TEAMS.find(x => soneStatus(x, 'europa') === 0), ekte = lastMC[t];
        const alle = new Array(16).fill(0); alle[0] = 1;
        const ingen = new Array(16).fill(0); ingen[15] = 1;
        const celle = () => document.querySelector(`#tbl tbody tr[data-team="${t}"] td.p3`).textContent.trim();
        lastMC[t] = alle; fillOdds(); const c1 = celle();
        lastMC[t] = ingen; fillOdds(); const c2 = celle();
        lastMC[t] = ekte; fillOdds();
        const sikret = TEAMS.find(x => soneStatus(x, 'europa') === 1), ekteS = lastMC[sikret];
        const nesten = new Array(16).fill(0); for (let q = 0; q < 6; q++) nesten[q] = (1 - 1e-12) / 6;
        lastMC[sikret] = nesten; fillOdds();
        const c3 = document.querySelector(`#tbl tbody tr[data-team="${sikret}"] td.p3`).textContent.trim();
        lastMC[sikret] = ekteS; fillOdds();
        return {f, t, c1, c2, sikret, c3};
      });
      check(`formatet: pctTxt gir ">99 %" for 1 og 0,995, "99 %" for 0,9949, "<1 %" for 0 og 0,0049; "100 %"/"0 %" bare med status`,
        fmt.f.join('|') === '>99 %|>99 %|99 %|<1 %|<1 %|100 %|0 %', fmt.f.join('|'));
      check(`OBOS: ${fmt.t} (ikke avgjort) med alle simuleringene i topp 6 står med ">99 %", med ingen "<1 %"`,
        fmt.c1 === '>99 %' && fmt.c2 === '<1 %', `${fmt.c1} / ${fmt.c2}`);
      check(`OBOS: ${fmt.sikret} (sikret) med summen 0,999999999999 står med "100 %"`, fmt.c3 === '100 %', fmt.c3);
      // 4) Et svar fra Workeren gjelder bare scenarioet det ble regnet for.
      const gammel = await pg.evaluate(() => {
        const t = TEAMS.find(x => soneStatus(x, 'gull') === 0);
        const ekte = {y: lastYtter, s: lastYtterSig};
        lastYtter = Object.fromEntries(TEAMS.map(x => [x, {verst: 1, best: 1}])); lastYtterSig = 'et annet scenario';
        const annet = soneStatus(t, 'gull');
        lastYtterSig = badgeSignatureOf(compute().rows);
        const samme = soneStatus(t, 'gull');
        lastYtter = ekte.y; lastYtterSig = ekte.s;
        return {t, annet, samme, igjen: soneStatus(t, 'gull')};
      });
      check(`et svar fra Workeren for et annet scenario brukes ikke (${gammel.t}: ${gammel.annet}), for samme scenario brukes det (${gammel.samme})`,
        gammel.annet === 0 && gammel.samme === 1 && gammel.igjen === 0, JSON.stringify(gammel));
      await pg.close();
    }
  };
  // Flyttede kamper i tidslinjen (4.10.2026). En enkeltkamp utenfor rundens
  // vanlige tidsrom (flyttetFraRunde) plasseres der den spilles: den drar
  // aldri aktiv runde eller "Forrige runde" tilbake (eller fram), er med i
  // neste runde for tidsrommet den spilles i, står i kamplisten i
  // tidsrekkefølge merket "Utsatt kamp fra runde N" / "Kamp fra runde N", og
  // rundetabellen "etter runde N (dato)" er tabellen slik den sto på rundens
  // sluttdato. En hel flyttet runde (Eliteseriens runde 12) gjenkjennes av
  // datoene og er en egen runde. Siden lastes med falsk klokke (Date) og
  // kampdata der kampene før tidspunktet er spilt (ekte resultater fra bildet,
  // ellers resultater laget av lagnavnene): OBOS 5.10. (runde 24 uten
  // Sogndal-Raufoss), 12.10. (runde 25), 19.10. (runde 27), 21.10. (etter
  // Sogndal-Raufoss) og 25.10. (runde 28), med en kamp fra runde 29 flyttet
  // fram til 20.10.; Eliteserien 19.10. og 25.10. (runde 12) og 16.4. (etter
  // Tromsø-Lillestrøm fra runde 15, spilt 15.4.), og bildet slik det er (de
  // spilte flyttede kampene i runde 1, 2, 8, 11, 15, 17 og 18). Kjøres med
  // resten av suiten, eller alene:
  //   node tests/regression.js --bare flyttede
  const flyttede = async () => {
    setGroup('Flyttede kamper: tidslinjen, kamplisten og rundetabellen');
    const off = d => (d < '2026-03-29' || d >= '2026-10-25') ? '+01:00' : '+02:00';
    const avspark = m => Date.parse(`${m.date}T${m.time || '18:00'}:00${off(m.date)}`);
    const laget = (h, a) => { let x = 0; for (const c of h + a) x = (x * 31 + c.charCodeAt(0)) % 9973; return [x % 4, Math.floor(x / 4) % 3]; };
    // Kampdataene slik de ville vært på tidspunktet T.
    const data = (liga, T, endre) => {
      const fx = JSON.parse(fs.readFileSync(dataFil(liga, 'data', 'fixtures.json'), 'utf8'));
      const spilt = JSON.parse(fs.readFileSync(dataFil(liga, 'data', 'matches.json'), 'utf8'));
      let alle = spilt.map(m => ({date: m.date, time: m.time, round: m.round, home: m.home, away: m.away, hg: m.hg, ag: m.ag}))
        .concat(fx.flatMap(r => r.matches.filter(m => !m.played).map(m => ({date: m.date, time: m.time, round: r.round, home: m.home, away: m.away, hg: null, ag: null}))));
      if (endre) alle = endre(alle);
      alle.forEach(m => {
        if (avspark(m) + 2 * 3600e3 > T) { m.hg = null; m.ag = null; }
        else if (m.hg == null) [m.hg, m.ag] = laget(m.home, m.away);
      });
      const spilte = alle.filter(m => m.hg != null).sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')));
      const runder = [...new Set(alle.filter(m => m.hg == null).map(m => m.round))];
      const fixtures = runder.map(r => ({round: r, when: '', matches: alle.filter(m => m.round === r)
        .map(m => ({home: m.home, away: m.away, date: m.date, time: m.time, played: m.hg != null, hg: m.hg, ag: m.ag}))}));
      return {spilte, kropp: {matches: JSON.stringify(spilte), fixtures: JSON.stringify(fixtures)}};
    };
    const aapne = async (liga, T, d) => {
      const pg = await browser.newPage();
      pg.on('pageerror', e => errors.push(`${liga} (klokke ${new Date(T).toISOString()}): ${e.message}`));
      if (T != null) await pg.evaluateOnNewDocument(T => { const E = Date, off = T - E.now();
        class F extends E { constructor(...a) { if (a.length) super(...a); else super(E.now() + off); } static now() { return E.now() + off; } }
        window.Date = F; }, T);
      if (d) {
        await pg.setRequestInterception(true);
        pg.on('request', req => {
          const m = /\/(?:eliteserien|obos)\/data\/(matches|fixtures|grunnlag|keymatch|lastmatch)\.json(?:\?|$)/.exec(req.url());
          if (!m) return req.continue();
          if (!(m[1] in d.kropp)) return req.respond({status: 404, body: ''});
          req.respond({status: 200, contentType: 'application/json', body: d.kropp[m[1]]});
        });
      }
      await pg.setViewport({width: 1400, height: 1000});
      await pg.goto(base.replace('/eliteserien/', `/${liga}/`) + '#team=', {waitUntil: 'networkidle0'});
      await pg.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true && lastMC', {timeout: 120000});
      return pg;
    };
    const les = (pg, lagene) => pg.evaluate(lagene => {
      const txt = el => el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
      const nr = qaNextRoundMatches(buildQaOpen().openMatches);
      const kort = {};
      for (const t of lagene) { SELECTED_TEAM = t; renderNextMatch(); kort[t] = txt(document.getElementById('nmWhen')); }
      SELECTED_TEAM = null; render();
      const rundevelger = R => { const i = ROUND_SEQ.findIndex(x => x.round === R); if (i < 0) return null; selRoundIdx = i; render();
        const t = txt(document.getElementById('roundLabel')); selRoundIdx = null; render(); return t; };
      return {
        aktiv: ROUND_SEQ[currentRoundIdx()].round,
        forrige: {info: txt(document.getElementById('lastRoundInfo')),
          linjer: [...document.querySelectorAll('#lastRound .round > *')].map(e => e.classList.contains('dayhead') ? `# ${txt(e)}` : `${e.dataset.home}-${e.dataset.away}`)},
        grupper: [...document.querySelectorAll('#rounds > .round, #hiddenRounds > .round')].map(g => {
          const ids = [...g.querySelectorAll('.match[data-id]')].map(r => matches.find(m => m.id === r.dataset.id));
          return {tittel: txt(g.querySelector('h3 > span')), flyttet: !!g.dataset.flyttet, nokkel: g.dataset.gruppe || null,
            gul: g.classList.contains('moved'), merknad: txt(g.querySelector('.moved-note')), knapp: g.querySelector('.round-sim') ? txt(g.querySelector('.round-sim')) : null,
            fra: [...g.querySelectorAll('.fra-runde')].map(txt),
            dato: ids.length ? ids.map(m => m.date).sort()[0] : '', kamper: ids.map(m => `${m.home}-${m.away}`)}; }),
        neste: {runde: nr.round, kamper: nr.list.map(m => `${m.home}-${m.away}`)},
        kort,
        slutt: Object.fromEntries(ROUND_SEQ.map(r => [r.round, r.end])),
        tabeller: ROUND_SEQ.map((r, i) => ({runde: r.round, end: r.end, merknad: roundGapNote(i),
          K: Object.fromEntries(computeAt(i).map(x => [x.name, x.p]))})),
        rv12: rundevelger(12),
      };
    }, lagene);
    // Rundetabellen er tabellen slik den sto på sluttdatoen: K = kampene laget
    // har spilt til og med datoen, talt her fra kampdataene, ikke av siden.
    const tabellBrudd = (r, spilte) => {
      const brudd = [];
      for (const t of r.tabeller) for (const [lag, k] of Object.entries(t.K)) {
        const n = spilte.filter(m => (m.home === lag || m.away === lag) && m.date <= t.end).length;
        if (n !== k) brudd.push(`runde ${t.runde} (${t.end}): ${lag} K ${k}, spilt til og med datoen ${n}`);
      }
      return brudd;
    };
    const plass = (r, tittel) => r.grupper.findIndex(g => g.tittel === tittel);
    const gruppe = (r, tittel) => r.grupper.find(g => g.tittel === tittel) || {};
    // Knappen i en gruppe, og H på én kamp med "Fyll ut runden" på: hvilke
    // kamper som fylles (fra tom).
    const fylt = pg => pg.evaluate(() => matches.filter(m => m.hg != null).map(m => `${m.home}-${m.away}`).sort().join(', '));
    const tomt = pg => pg.evaluate(() => { matches.forEach(m => setMatch(m, null, null)); document.getElementById('autoFillToggle').checked = true; render(); });
    const rolig = pg => pg.waitForFunction(() => typicalResolvers.size === 0, {timeout: 60000}).then(() => new Promise(r => setTimeout(r, 200)));
    const knappIGruppe = async (pg, nokkel) => { await tomt(pg); await klikk(pg, `.round-sim[data-gruppe="${nokkel}"]`); await rolig(pg); return fylt(pg); };
    const hPaa = async (pg, kamp) => { await tomt(pg);
      const id = await pg.evaluate(k => matches.find(m => `${m.home}-${m.away}` === k).id, kamp);
      await klikk(pg, `.match[data-id="${id}"] .quick button[data-q="H"]`); await rolig(pg); return fylt(pg); };
    const kronologisk = r => r.grupper.every((g, i) => i === 0 || !g.dato || !r.grupper[i - 1].dato || r.grupper[i - 1].dato <= g.dato);

    // ---- OBOS, med en kamp fra runde 29 flyttet fram til 20.10. kl. 19 ----
    let fram = null;
    const endre = alle => {
      const m = alle.filter(x => x.round === 29 && ![x.home, x.away].some(t => t === 'Sogndal' || t === 'Raufoss'))
        .sort((a, b) => a.home.localeCompare(b.home, 'no'))[0];
      fram = `${m.home}-${m.away}`;
      return alle.map(x => x === m ? {...x, date: '2026-10-20', time: '19:00'} : x);
    };
    const TIDER = [['5.10. etter runde 24', '2026-10-05T21:45:00+02:00'], ['12.10. etter runde 25', '2026-10-12T23:00:00+02:00'],
      ['19.10. etter runde 27', '2026-10-19T12:00:00+02:00'], ['21.10. etter Sogndal-Raufoss', '2026-10-21T21:45:00+02:00'],
      ['25.10. etter runde 28', '2026-10-25T23:00:00+01:00'], ['2.11. etter runde 29', '2026-11-02T23:00:00+01:00']];
    const SR = 'Sogndal-Raufoss', UT24 = 'Utsatt kamp fra runde 24', FRA29 = 'Kamp fra runde 29';
    for (const [navn, iso] of TIDER) {
      const T = Date.parse(iso), d = data('obos', T, endre), framLag = fram.split('-')[0];
      const pg = await aapne('obos', T, d);
      const r = await les(pg, ['Sogndal', framLag]);
      // Utformingen: gul, stiplet boks, merknad og knapp, som runde 12.
      const ut = gruppe(r, UT24), fr = gruppe(r, FRA29);
      if (ut.tittel) check(`OBOS ${navn}: "${UT24}" har samme utforming som en flyttet runde: merknad "${ut.merknad}" og knappen "${ut.knapp}"`,
        ut.gul && /^Runde 24 (ble spilt|spilles) 2\. til 5\. oktober\.$/.test(ut.merknad) && ut.knapp === 'Simuler kampen' && ut.fra.length === 0, JSON.stringify(ut));
      if (fr.tittel) check(`OBOS ${navn}: "${FRA29}" (flyttet fram) har samme utforming: "${fr.merknad}"`,
        fr.gul && fr.merknad === 'Runde 29 spilles 1. til 2. november.' && fr.knapp === 'Simuler kampen', JSON.stringify(fr));
      if (navn.startsWith('19.10')) {
        const a = await knappIGruppe(pg, ut.nokkel), b = await knappIGruppe(pg, fr.nokkel), c = await hPaa(pg, SR);
        check(`OBOS 19.10.: "Simuler kampen" og H med "Fyll ut runden" fyller bare gruppen (${SR}; ${fram})`,
          a === SR && b === fram && c === SR, JSON.stringify([a, b, c]));
      }
      await pg.close();
      const tb = tabellBrudd(r, d.spilte);
      check(`OBOS ${navn}: kamplisten i tidsrekkefølge (${r.grupper.map(g => g.tittel).join(', ')})`, kronologisk(r) && r.grupper.length > 0, JSON.stringify(r.grupper.map(g => [g.tittel, g.dato])));
      check(`OBOS ${navn}: rundetabellene er tabellen på sluttdatoen (${r.tabeller.length} runder)`, tb.length === 0, tb.slice(0, 3).join('; '));
      check(`OBOS ${navn}: "Runde 12" i rundevelgeren uten "(utsatt)" (OBOS har ingen flyttet runde)`, r.rv12 === 'Runde 12 av 30', r.rv12);
      if (navn.startsWith('5.10')) {
        check('OBOS 5.10.: aktiv runde 24, "Forrige runde" er runde 24 uten den utsatte kampen',
          r.aktiv === 24 && r.forrige.info === 'Runde 24' && !r.forrige.linjer.includes(SR), JSON.stringify(r.forrige));
        check(`OBOS 5.10.: kamplisten har ikke "Runde 24" øverst; "${UT24}" står etter runde 27 og "${FRA29}" (20.10.), før runde 28`,
          plass(r, 'Runde 24') < 0 && plass(r, 'Runde 25') === 0 && plass(r, 'Runde 27') < plass(r, FRA29)
          && plass(r, FRA29) < plass(r, UT24) && plass(r, UT24) < plass(r, 'Runde 28'), r.grupper.map(g => g.tittel).join(', '));
        check('OBOS 5.10.: neste runde er 25, uten de flyttede kampene', r.neste.runde === 25 && !r.neste.kamper.includes(SR) && !r.neste.kamper.includes(fram), JSON.stringify(r.neste));
      }
      if (navn.startsWith('12.10')) {
        check('OBOS 12.10.: aktiv runde 25, neste runde 26 uten de flyttede kampene',
          r.aktiv === 25 && r.neste.runde === 26 && !r.neste.kamper.includes(SR) && !r.neste.kamper.includes(fram), JSON.stringify([r.aktiv, r.neste]));
        const t24 = r.tabeller.find(t => t.runde === 24);
        check('OBOS 12.10.: rundetabellen etter runde 24: "Sogndal-Raufoss er utsatt til 21. oktober."', t24.merknad === 'Sogndal-Raufoss er utsatt til 21. oktober.', t24.merknad);
      }
      if (navn.startsWith('19.10')) {
        check(`OBOS 19.10.: neste runde er 28, med ${SR} (21.10.) og ${fram} (20.10.), som spilles før rundens siste kamp`,
          r.aktiv === 27 && r.neste.runde === 28 && r.neste.kamper.includes(SR) && r.neste.kamper.includes(fram) && r.neste.kamper.length === 10, JSON.stringify(r.neste));
        check('OBOS 19.10.: kortet "Neste kamp" sier "utsatt kamp fra runde 24" for Sogndal og "kamp fra runde 29" for kampen flyttet fram',
          /· utsatt kamp fra runde 24$/.test(r.kort.Sogndal) && /· kamp fra runde 29$/.test(r.kort[framLag]), JSON.stringify(r.kort));
        check(`OBOS 19.10.: kamplisten begynner med "${FRA29}" og "${UT24}", så runde 28`,
          plass(r, FRA29) === 0 && plass(r, UT24) === 1 && plass(r, 'Runde 28') === 2, r.grupper.map(g => g.tittel).join(', '));
      }
      if (navn.startsWith('21.10')) {
        check(`OBOS 21.10.: aktiv runde fortsatt 27 (ikke 24 eller 29); "Forrige runde" er runde 27 med de to flyttede kampene merket`,
          r.aktiv === 27 && r.forrige.info === 'Runde 27, og 2 flyttede kamper'
          && r.forrige.linjer.join('|').includes(`# ${FRA29}|${fram}`) && r.forrige.linjer.join('|').includes(`# ${UT24}|${SR}`), JSON.stringify(r.forrige));
        check('OBOS 21.10.: neste runde er 28 uten de spilte flyttede kampene', r.neste.runde === 28 && r.neste.kamper.length === 8, JSON.stringify(r.neste));
      }
      if (navn.startsWith('25.10')) {
        const t24 = r.tabeller.find(t => t.runde === 24);
        check('OBOS 25.10.: aktiv runde 28 (ikke 29), "Forrige runde" er runde 28 uten de flyttede kampene',
          r.aktiv === 28 && r.forrige.info === 'Runde 28' && !r.forrige.linjer.includes(SR), JSON.stringify(r.forrige));
        check('OBOS 25.10.: etter runde 24: "Sogndal-Raufoss ble utsatt til 21. oktober og er ikke med."',
          t24.merknad === 'Sogndal-Raufoss ble utsatt til 21. oktober og er ikke med.' && t24.K.Sogndal === 23, JSON.stringify(t24));
      }
      if (navn.startsWith('2.11')) {
        // Runde 28 er ikke lenger dagens tabell, og har merknaden.
        const t28 = r.tabeller.find(t => t.runde === 28);
        check('OBOS 2.11.: aktiv runde 29; etter runde 28: begge de flyttede kampene "er med", i datorekkefølge',
          r.aktiv === 29 && t28.merknad === `${fram} fra runde 29 ble spilt 20. oktober og er med. Sogndal-Raufoss fra runde 24 ble spilt 21. oktober og er med.`, t28.merknad);
      }
    }

    // ---- Eliteserien: runde 12 flyttet i sin helhet ----
    for (const [navn, iso] of [['19.10.', '2026-10-19T12:00:00+02:00'], ['25.10.', '2026-10-25T23:00:00+01:00']]) {
      const T = Date.parse(iso), d = data('eliteserien', T);
      const pg = await aapne('eliteserien', T, d);
      const r = await les(pg, ['Viking']);
      await pg.close();
      const tb = tabellBrudd(r, d.spilte);
      check(`Eliteserien ${navn}: runde 12 er en egen runde, ingen kamp i den merkes som flyttet; kamplisten i tidsrekkefølge`,
        // Rundevelgeren sier "Etter 25. okt." for runde 12, ikke "Runde 12 (utsatt) av 30" (28.10.2026).
        r.grupper.every(g => !g.flyttet) && kronologisk(r) && r.rv12 === 'Etter 25. okt.', JSON.stringify([r.grupper.map(g => g.tittel), r.rv12]));
      check(`Eliteserien ${navn}: rundetabellene er tabellen på sluttdatoen`, tb.length === 0, tb.slice(0, 3).join('; '));
      if (navn === '19.10.') check('Eliteserien 19.10.: aktiv runde 24, neste runde 12 med alle åtte kampene, "Runde 12 (utsatt)" øverst i kamplisten',
        r.aktiv === 24 && r.neste.runde === 12 && r.neste.kamper.length === 8 && r.grupper[0].tittel === 'Runde 12 (utsatt)' && /· runde 12$/.test(r.kort.Viking),
        JSON.stringify([r.aktiv, r.neste, r.grupper[0], r.kort]));
      if (navn === '25.10.') check('Eliteserien 25.10.: aktiv runde og "Forrige runde" er runde 12; tabellen etter runde 24 er uten runde 12',
        r.aktiv === 12 && r.forrige.info === 'Runde 12' && r.tabeller.find(t => t.runde === 24).K.Viking === 23, JSON.stringify([r.aktiv, r.forrige.info, r.tabeller.find(t => t.runde === 24).K.Viking]));
    }
    // Eliteserien 19.5.: tre utsatte kamper 20.5. fra runde 2 og 8 i én gruppe,
    // med runden på hver kamp, og to 22.7. fra runde 2 og 11.
    {
      const T = Date.parse('2026-05-19T12:00:00+02:00'), d = data('eliteserien', T);
      const pg = await aapne('eliteserien', T, d);
      const r = await les(pg, []);
      const g20 = r.grupper.find(g => g.flyttet && g.dato === '2026-05-20') || {}, g22 = r.grupper.find(g => g.flyttet && g.dato === '2026-07-22') || {};
      check('Eliteserien 19.5.: de tre utsatte kampene 20.5. står i én gruppe "Utsatte kamper", i avsparksrekkefølge med runden på hver kamp',
        g20.tittel === 'Utsatte kamper' && g20.kamper.join(', ') === 'Start-Bodø/Glimt, Lillestrøm-Kristiansund, Aalesund-Brann'
        && g20.fra.join(', ') === 'Fra runde 8, Fra runde 2, Fra runde 8' && g20.gul, JSON.stringify(g20));
      check(`Eliteserien 19.5.: merknaden "${g20.merknad}" og knappen "${g20.knapp}"`,
        g20.merknad === 'Runde 2 ble spilt 21. til 22. mars. Runde 8 ble spilt 8. til 10. mai.' && g20.knapp === 'Simuler kampene', JSON.stringify(g20));
      check('Eliteserien 19.5.: 22.7. er Bodø/Glimt-HamKam (runde 2) og Lillestrøm-Viking (runde 11) én gruppe "Utsatte kamper"',
        g22.tittel === 'Utsatte kamper' && g22.fra.length === 2 && g22.kamper.length === 2 && kronologisk(r), JSON.stringify(g22));
      const tre = 'Aalesund-Brann, Lillestrøm-Kristiansund, Start-Bodø/Glimt';
      const a = await knappIGruppe(pg, g20.nokkel), b = await hPaa(pg, 'Lillestrøm-Kristiansund');
      check('Eliteserien 19.5.: "Simuler kampene" og H med "Fyll ut runden" fyller de tre kampene, ikke flere',
        a === tre && b === tre, JSON.stringify([a, b]));
      await pg.close();
    }
    // Eliteserien 16.4.: Tromsø-Lillestrøm fra runde 15 (spilt 15.4.) drar ikke aktiv runde fram.
    {
      const T = Date.parse('2026-04-16T12:00:00+02:00'), d = data('eliteserien', T);
      const flyttet = new Set(['Tromsø-Lillestrøm', 'Sarpsborg 08-Bodø/Glimt']);
      const sisteEgen = d.spilte.filter(m => !flyttet.has(`${m.home}-${m.away}`)).at(-1);
      const pg = await aapne('eliteserien', T, d);
      const r = await les(pg, ['Tromsø']);
      await pg.close();
      check(`Eliteserien 16.4.: Tromsø-Lillestrøm fra runde 15 drar ikke aktiv runde fram: runde ${sisteEgen.round}, ikke 15`,
        r.aktiv === sisteEgen.round && r.aktiv !== 15, JSON.stringify([r.aktiv, sisteEgen]));
      check('Eliteserien 16.4.: "Forrige runde" har de to kampene merket der de ble spilt ("Kamp fra runde 15", "Utsatt kamp fra runde 1")',
        r.forrige.linjer.join('|').includes('# Kamp fra runde 15|Tromsø-Lillestrøm') && r.forrige.linjer.join('|').includes('# Utsatt kamp fra runde 1|Sarpsborg 08-Bodø/Glimt'),
        JSON.stringify(r.forrige));
    }
    // ---- Bildet slik det er: de spilte flyttede kampene ----
    for (const [liga, ventet] of [['eliteserien', ['Sarpsborg 08-Bodø/Glimt', 'Tromsø-Lillestrøm', 'Tromsø-Brann', 'Bodø/Glimt-Start', 'Start-Bodø/Glimt',
      'Lillestrøm-Kristiansund', 'Aalesund-Brann', 'Bodø/Glimt-HamKam', 'Lillestrøm-Viking']], ['obos', ['Egersund-Raufoss', 'Ranheim-Strømmen']]]) {
      const spilte = JSON.parse(fs.readFileSync(dataFil(liga, 'data', 'matches.json'), 'utf8'));
      const pg = await aapne(liga, null, null);
      const r = await les(pg, []);
      const f = await pg.evaluate(() => MATCHES.filter(m => flyttetFraRunde(m) != null).map(m => `${m.home}-${m.away}`));
      await pg.close();
      const tb = tabellBrudd(r, spilte);
      check(`${liga}: de spilte flyttede kampene gjenkjennes av datoene (${f.length}: ${f.join(', ')})`,
        f.length === ventet.length && ventet.every(k => f.includes(k)), f.join(', '));
      check(`${liga}: alle ${r.tabeller.length} rundetabellene er tabellen på sluttdatoen`, tb.length === 0, tb.slice(0, 3).join('; '));
      if (liga === 'eliteserien') {
        const t = R => r.tabeller.find(x => x.runde === R);
        const forste15 = r.tabeller.find(x => x.merknad.includes('Tromsø-Lillestrøm fra runde 15'));
        check('Eliteserien: etter runde 2 (22. mars) er de to utsatte kampene ikke med, og merknaden sier det',
          t(2).merknad === 'Lillestrøm-Kristiansund ble utsatt til 20. mai og er ikke med. Bodø/Glimt-HamKam ble utsatt til 22. juli og er ikke med.'
          && t(2).K['Bodø/Glimt'] === 0, JSON.stringify(t(2)));
        check(`Eliteserien: Tromsø-Lillestrøm (runde 15, spilt 15. april) nevnes i den første tabellen den er med i (runde ${forste15 && forste15.runde}), og bare der`,
          !!forste15 && forste15.end >= '2026-04-15' && r.tabeller.filter(x => x.merknad.includes('Tromsø-Lillestrøm fra runde 15')).length === 1, forste15 && forste15.merknad);
      }
    }
  };
  // ---- Svarene: kamper til gode (4.10.2026) ----
  // Sammenligner et svar poengene til to lag som har spilt ulikt antall
  // kamper (K i tabellen, med innfylte og simulerte resultater), sies det:
  // "Kongsvinger har en kamp til gode", "..., men har en kamp til gode",
  // "... har i tillegg en kamp til gode". Med like mange kamper sies
  // ingenting. Aldri "som har" etter en plass ("på tredjeplassen, som har"
  // er tvetydig). Først DETERMINISTISK: tabellen (compute) og laget i veien
  // eller konkurrenten byttes ut med valgte tall. Så ekte: et innfylt og et
  // simulert resultat endrer K og skaper og fjerner merknaden.
  //   node tests/regression.js --bare tilgode
  const kamperTilGode = async () => {
    setGroup('Svarene: kamper til gode når lagene har spilt ulikt antall kamper');
    {
      // Eliteserien: OBOS-siden har ikke eksempelet i "Om modellen".
      const ep = await open(1400, 900, base);
      await settle(ep);
      const r = await ep.evaluate(async () => {
        const orig = {compute, qaFieldInWay, qaFindRival, qaSettled, qaTargetZone, modelVsTableExample};
        const ekte = orig.compute(), N = ekte.rows[0].p + ekte.rows[0].left;
        const A = ekte.rows[1].name, B = ekte.rows[2].name;
        const zone = orig.qaTargetZone(A) || qaZoneByKey(A, 'kvalik');
        const sett = (pA, kA, pB, kB) => {
          compute = () => ({rows: ekte.rows.map(x => x.name === A ? {...x, pts: pA, p: kA, left: N - kA}
            : x.name === B ? {...x, pts: pB, p: kB, left: N - kB} : x), played: ekte.played});
        };
        qaSettled = () => null; qaTargetZone = () => zone; qaWhyZoneOverride = null;
        const ut = {A, B, N, felt: {}, konk: {}, eks: {}};
        try {
          // Laget i veien (qaFieldInWay): B på tredjeplassen.
          for (const [navn, pA, kA, pB, kB] of [['like', 51, 24, 50, 24], ['bakFaerre', 51, 24, 50, 23], ['foranFaerre', 51, 23, 50, 24],
              ['toKamper', 51, 24, 50, 22], ['selvBakFaerre', 50, 23, 51, 24], ['bakAndreFaerre', 50, 24, 51, 23],
              ['liktSelvFaerre', 50, 23, 50, 24], ['liktAndreFaerre', 50, 24, 50, 23], ['treKamper', 50, 21, 51, 24]]) {
            sett(pA, kA, pB, kB);
            qaFieldInWay = () => ({outside: true, zoneBack: false, names: [], shown: [], more: 0, nearest: B, nearestPts: pB,
              margin: Math.abs(pA - pB), refLabel: 'tredjeplassen'});
            qaFindRival = () => null;
            ut.felt[navn] = (await qaWhy(A)).split('\n')[0];
          }
          // Nærmeste konkurrent (qaFindRival), ingen lag i veien.
          for (const [navn, pA, kA, pB, kB] of [['like', 30, 24, 28, 24], ['selvBakFaerre', 23, 23, 25, 24], ['lederAndreFaerre', 30, 24, 28, 23],
              ['lederSelvFaerre', 30, 23, 28, 24], ['bakAndreFaerre', 23, 24, 25, 23], ['liktAndreFaerre', 25, 24, 25, 23],
              ['liktSelvFaerre', 25, 23, 25, 24], ['toKamper', 23, 22, 25, 24]]) {
            sett(pA, kA, pB, kB);
            qaFieldInWay = () => null; qaFindRival = () => ({t: B});
            ut.konk[navn] = (await qaWhy(A)).split('\n')[0];
          }
          // Eksempelet i "Om modellen".
          const m = matches.find(x => x.hg == null);
          for (const [navn, kA, kB] of [['like', 24, 24], ['bakFaerre', 24, 23], ['foranFaerre', 23, 24]]) {
            sett(40, kA, 34, kB);
            modelVsTableExample = () => ({m, o: {H: 0.45, U: 0.25, B: 0.30}, fav: A, dog: B, gap: 6, pFav: 0.45, pDog: 0.30, score: 1, favHome: true});
            renderModelExample();
            ut.eks[navn] = document.getElementById('modelExample').textContent;
          }
        } finally {
          compute = orig.compute; qaFieldInWay = orig.qaFieldInWay; qaFindRival = orig.qaFindRival; qaSettled = orig.qaSettled;
          qaTargetZone = orig.qaTargetZone; modelVsTableExample = orig.modelVsTableExample; qaWhyZoneOverride = null;
          renderModelExample();
        }
        return ut;
      });
      const {A, B, N, felt, konk, eks} = r;
      const vis = o => Object.entries(o).map(([k, v]) => `${k}: ${v}`).join(' | ');
      console.log(`      laget i veien: ${felt.bakFaerre}\n      konkurrenten: ${konk.selvBakFaerre}\n      Om modellen: ${eks.bakFaerre}`);
      const pa = `${A} ligger ett poeng foran ${B} på tredjeplassen`, pb = `${A} ligger ett poeng bak ${B} på tredjeplassen`;
      check('laget i veien, like mange kamper: ingen merknad',
        felt.like.startsWith(`${pa} og er `) && !/til gode/.test(felt.like), felt.like);
      check('laget i veien, laget bak har én kamp til gode: egen setning, ikke "som har" etter plassen',
        felt.bakFaerre.startsWith(`${pa}. ${B} har en kamp til gode. `), felt.bakFaerre);
      check('laget i veien, laget foran har én kamp til gode: "har i tillegg en kamp til gode"',
        felt.foranFaerre.startsWith(`${pa}. ${A} har i tillegg en kamp til gode`), felt.foranFaerre);
      check('laget i veien, to kamper: "to kamper til gode"', felt.toKamper.startsWith(`${pa}. ${B} har to kamper til gode. `), felt.toKamper);
      check('laget i veien, sett fra laget bak med kampen til gode: "..., men har en kamp til gode."',
        felt.selvBakFaerre.startsWith(`${pb}, men har en kamp til gode. `), felt.selvBakFaerre);
      check('laget i veien, sett fra laget bak når laget foran har kampen til gode: "har i tillegg"',
        felt.bakAndreFaerre.startsWith(`${pb}. ${B} har i tillegg en kamp til gode. `), felt.bakAndreFaerre);
      check('laget i veien, like mange poeng: "men har en kamp til gode" / "B har en kamp til gode"',
        felt.liktSelvFaerre.startsWith(`${A} har like mange poeng som ${B} på tredjeplassen, men har en kamp til gode. `)
        && felt.liktAndreFaerre.startsWith(`${A} har like mange poeng som ${B} på tredjeplassen. ${B} har en kamp til gode. `), vis({a: felt.liktSelvFaerre, b: felt.liktAndreFaerre}));
      check('laget i veien, tre kamper: "tre kamper til gode"', felt.treKamper.startsWith(`${pb}, men har tre kamper til gode. `), felt.treKamper);
      check('laget i veien: styrken står for seg etter merknaden, med "Lagene er omtrent like sterke" når de er det',
        Object.entries(felt).filter(([k]) => k !== 'like' && k !== 'foranFaerre').every(([, v]) =>
          /til gode\. (Lagene er omtrent like sterke|\S.* er (litt|klart) (sterkere|svakere)) ifølge modellen \(\d,\d mot \d,\d\)\./.test(v)), vis(felt));
      check('ingen "som har" etter en plass, ingen "kamp mer"', Object.values(felt).concat(Object.values(konk)).every(v => !/plassen, som har|plass, som har|kamp(er)? mer/.test(v)), vis(felt));
      const ig = n => `${n} kamper igjen`;
      check('konkurrenten, like mange kamper: ingen merknad', konk.like.startsWith(`${A} leder ${B} 30-28 i poeng, med ${ig(N - 24)}.`) && !/til gode/.test(konk.like), konk.like);
      check('konkurrenten, laget bak har kampen til gode: "Sogndal ligger bak Sandnes Ulf 23-25 i poeng, men har en kamp til gode. Sogndal har 7 kamper igjen."',
        konk.selvBakFaerre.startsWith(`${A} ligger bak ${B} 23-25 i poeng, men har en kamp til gode. ${A} har ${ig(N - 23)}.`), konk.selvBakFaerre);
      check('konkurrenten, laget leder og konkurrenten har kampen til gode',
        konk.lederAndreFaerre.startsWith(`${A} leder ${B} 30-28 i poeng, med ${ig(N - 24)}. ${B} har en kamp til gode.`), konk.lederAndreFaerre);
      check('konkurrenten, laget leder og har selv kampen til gode',
        konk.lederSelvFaerre.startsWith(`${A} leder ${B} 30-28 i poeng og har i tillegg en kamp til gode. ${A} har ${ig(N - 23)}.`), konk.lederSelvFaerre);
      check('konkurrenten, laget ligger bak og konkurrenten har kampen til gode',
        konk.bakAndreFaerre.startsWith(`${A} ligger bak ${B} 23-25 i poeng, med ${ig(N - 24)}. ${B} har i tillegg en kamp til gode.`), konk.bakAndreFaerre);
      check('konkurrenten, likt på poeng, begge veier',
        konk.liktAndreFaerre.startsWith(`${A} står likt med ${B} på 25 poeng, med ${ig(N - 24)}. ${B} har en kamp til gode.`)
        && konk.liktSelvFaerre.startsWith(`${A} står likt med ${B} på 25 poeng, men har en kamp til gode. ${A} har ${ig(N - 23)}.`), vis({a: konk.liktAndreFaerre, b: konk.liktSelvFaerre}));
      check('konkurrenten, to kamper', konk.toKamper.startsWith(`${A} ligger bak ${B} 23-25 i poeng, men har to kamper til gode. ${A} har ${ig(N - 22)}.`), konk.toKamper);
      check('"kamper igjen" sies med lagnavnet, aldri "De har" (setningen før nevner begge lagene)',
        Object.values(konk).every(v => !/\bDe har\b/.test(v)) && Object.entries(konk).filter(([k]) => /SelvFaerre|toKamper/.test(k))
          .every(([, v]) => new RegExp(`\\. ${A} har \\d+ kamper igjen\\.`).test(v)), vis(konk));
      check('"kamp til gode" og "kamper igjen" står aldri i samme setning',
        Object.values(konk).every(v => v.split('. ').every(set => !(/til gode/.test(set) && /igjen/.test(set)))), vis(konk));
      check('Om modellen, like mange kamper: som før',
        eks.like.startsWith(`${A} ligger seks poeng foran ${B}, men det betyr ikke at ${A} er stor favoritt i en enkelt kamp. `), eks.like);
      check('Om modellen, laget bak har kampen til gode',
        eks.bakFaerre.startsWith(`${A} ligger seks poeng foran ${B}, som har en kamp til gode. Det betyr likevel ikke at ${A} er stor favoritt i en enkelt kamp. `), eks.bakFaerre);
      check('Om modellen, laget foran har kampen til gode',
        eks.foranFaerre.startsWith(`${A} ligger seks poeng foran ${B} og har i tillegg en kamp til gode. Det betyr likevel ikke at ${A} er stor favoritt i en enkelt kamp. `), eks.foranFaerre);
      await ep.close();

      // Ekte K: et innfylt og et simulert resultat. "Fyll ut runden" slås av,
      // så bare de to kampene endres. Laget i veien er fast (B), resten er
      // ekte: tabellen, K-kolonnen og simuleringen for scenarioet.
      const sp = await open(1400, 900, base.replace('/eliteserien/', '/obos/'));
      await settle(sp);
      await sp.evaluate(() => { const t = document.getElementById('autoFillToggle'); if (t.checked) t.click(); });
      await settle(sp);
      const par = await sp.evaluate(() => {
        const {rows} = compute();
        const synlig = m => { const el = document.querySelector(`.match[data-id="${m.id}"] [data-side=h]`); return el && el.offsetParent; };
        const apne = matches.filter(m => m.hg == null && synlig(m));
        for (const m1 of apne) for (const m2 of apne) {
          const A = m1.home, B = m2.home;
          if (m1 === m2 || [m2.home, m2.away].includes(A) || [m1.home, m1.away].includes(B)) continue;
          const ra = rows.find(x => x.name === A), rb = rows.find(x => x.name === B);
          if (ra.p === rb.p) return {A, B, m1: m1.id, m2: m2.id, k: ra.p};
        }
        return null;
      });
      const svar = (A = par.A, B = par.B) => sp.evaluate(async (A, B) => {
        const {rows} = compute(), ra = rows.find(x => x.name === A), rb = rows.find(x => x.name === B);
        const lagre = {qaFieldInWay, qaSettled, qaTargetZone}, zone = qaTargetZone(A) || qaZoneByKey(A, 'kvalik');
        qaFieldInWay = () => ({outside: true, zoneBack: false, names: [], shown: [], more: 0, nearest: B, nearestPts: rb.pts,
          margin: Math.abs(ra.pts - rb.pts), refLabel: '7. plass'});
        qaSettled = () => null; qaTargetZone = () => zone; qaWhyZoneOverride = null;
        const kKol = t => +document.querySelector(`#tbl .teamname[data-team="${t}"]`).closest('tr').querySelector('td.spilt').textContent;
        try { return {tekst: (await qaWhy(A)).split('\n')[0], kA: ra.p, kB: rb.p, kolA: kKol(A), kolB: kKol(B)}; }
        finally { qaFieldInWay = lagre.qaFieldInWay; qaSettled = lagre.qaSettled; qaTargetZone = lagre.qaTargetZone; }
      }, A, B);
      const rad = id => `.match[data-id="${id}"]`;
      check(`ekte: fant to lag med like mange kamper og hver sin åpne kamp (${par && `${par.A} og ${par.B}, K ${par.k}`})`, !!par, 'ingen');
      const s0 = await svar();
      check('ekte, like mange kamper: ingen merknad', s0.kA === s0.kB && !/til gode/.test(s0.tekst), JSON.stringify(s0));
      // Innfylt resultat for A: A har spilt én kamp mer, B har en kamp til gode.
      await sp.evaluate(r => document.querySelector(r).scrollIntoView({block: 'center'}), rad(par.m1));
      await sp.click(`${rad(par.m1)} [data-side=h]`); await sp.keyboard.type('2');
      await sp.click(`${rad(par.m1)} [data-side=a]`); await sp.keyboard.type('1'); await sp.keyboard.press('Tab');
      await sp.waitForFunction(i => { const m = matches.find(x => x.id === i); return m.hg === 2 && m.ag === 1 && !m.sim; }, {timeout: 20000}, par.m1);
      await settle(sp);
      const s1 = await svar();
      check(`ekte, innfylt resultat for ${par.A}: K og K-kolonnen ${par.k + 1} mot ${par.k}, og ${par.B} har en kamp til gode`,
        s1.kA === par.k + 1 && s1.kB === par.k && s1.kolA === s1.kA && s1.kolB === s1.kB
        && new RegExp(`\\. ${par.B} har (i tillegg )?en kamp til gode\\. `).test(s1.tekst), JSON.stringify(s1));
      // Trukket resultat for B (H-knappen, et eget resultat): like mange igjen,
      // merknaden er borte.
      await klikk(sp, `${rad(par.m2)} .quick button[data-q="H"]`);
      await sp.waitForFunction(i => matches.find(x => x.id === i).hg != null, {timeout: 20000}, par.m2);
      await settle(sp);
      const s2 = await svar();
      check('ekte, trukket resultat (H) for laget som lå bak i kamper: like mange, merknaden er borte',
        s2.kA === par.k + 1 && s2.kB === par.k + 1 && s2.kolB === s2.kB && !/til gode/.test(s2.tekst), JSON.stringify(s2));
      // Det innfylte resultatet tømmes: nå har A kampen til gode.
      await klikk(sp, `${rad(par.m1)} .quick button[data-q="X"]`);
      await sp.waitForFunction(i => matches.find(x => x.id === i).hg == null, {timeout: 20000}, par.m1);
      await settle(sp);
      const s3 = await svar();
      check(`ekte, innfylt resultat fjernet: ${par.A} har kampen til gode`,
        s3.kA === par.k && s3.kB === par.k + 1 && s3.kolA === s3.kA
        && new RegExp(`(, men har en kamp til gode\\. |\\. ${par.A} har i tillegg en kamp til gode)`).test(s3.tekst), JSON.stringify(s3));
      await klikk(sp, `${rad(par.m2)} .quick button[data-q="X"]`);
      await sp.waitForFunction(i => matches.find(x => x.id === i).hg == null, {timeout: 20000}, par.m2);
      await settle(sp);
      const s4 = await svar();
      check('ekte, begge tømt: like mange, ingen merknad', s4.kA === par.k && s4.kB === par.k && !/til gode/.test(s4.tekst), JSON.stringify(s4));
      // Simulert (Simuler runden, grå resultater): lagene i runden får én kamp
      // mer, og et lag uten kamp i runden har en kamp til gode (OBOS 1.10.:
      // Sogndal og Raufoss, Sogndal-Raufoss er utsatt). Nullstill fjerner det.
      const R = await sp.evaluate(i => matches.find(x => x.id === i).round, par.m1);
      const foer = await sp.evaluate(() => Object.fromEntries(compute().rows.map(x => [x.name, x.p])));
      await klikk(sp, `.round-sim[data-round="${R}"]`);
      await sp.waitForFunction(i => matches.find(x => x.id === i).sim === true, {timeout: 30000}, par.m1);
      await settle(sp);
      const C = await sp.evaluate((foer, A) => { const c = compute().rows.find(x => x.p === foer[x.name] && foer[x.name] === foer[A]);
        return c ? c.name : null; }, foer, par.A);
      check(`ekte, Simuler runden ${R}: et lag uten kamp i runden finnes (${C})`, !!C, JSON.stringify(foer));
      if (C) {
        const s5 = await svar(par.A, C);
        check(`ekte, simulert runde: ${par.A} ${par.k + 1} kamper, ${C} ${par.k}, og ${C} har en kamp til gode`,
          s5.kA === par.k + 1 && s5.kB === par.k && s5.kolA === s5.kA && s5.kolB === s5.kB
          && new RegExp(`\\. ${C} har (i tillegg )?en kamp til gode\\. `).test(s5.tekst), JSON.stringify(s5));
        await klikk(sp, '#reset');
        await sp.waitForFunction(() => matches.every(m => m.hg == null), {timeout: 20000});
        await settle(sp);
        const s6 = await svar(par.A, C);
        check('ekte, nullstilt: like mange, ingen merknad', s6.kA === s6.kB && !/til gode/.test(s6.tekst), JSON.stringify(s6));
      }
      await sp.close();
    }
  };
  // ---- "Hvilke kamper betyr mest": visningen (4.10.2026) ----
  // Én rad per kamp med tynn linje mellom, to faste kolonner til høyre (Seier
  // og Tap, eller "X vinner" når laget ikke spiller), sannsynligheten først og
  // endringen i pp under, tabular-nums og hardt mellomrom, diskret grønn og
  // rød. Ingen parentesform, ingen "Tallet i parentes", aldri "poeng".
  // "Kopier tekst" kopierer ren tekst med de samme tallene. På mobil får
  // kampnavnet hele bredden, og kolonnene står fortsatt rett under hverandre.
  //   node tests/regression.js --bare betyrmest
  const kamperBetyrMest = async () => {
    setGroup('Hvilke kamper betyr mest: rader og faste kolonner');
    for (const [w, h, form] of [[1400, 900, 'PC'], [390, 844, 'mobil']]) {
      const pg = await open(w, h, base);
      await settle(pg);
      await pg.evaluate(() => { window.__kopi = []; navigator.clipboard.writeText = async t => { window.__kopi.push(t); };
        const sel = document.getElementById('teamSelect'); sel.value = 'Viking'; sel.dispatchEvent(new Event('change')); qaSetOpen(true); });
      await settle(pg);
      const svar = async blandet => pg.evaluate(async blandet => {
        const orig = runMatchImpactAsync;
        if (blandet) {
          // Lagets egen kamp størst, så to kamper der andre lag spiller, med
          // ett utfall under to prosentpoeng ("endrer lite").
          const {openMatches} = buildQaOpen();
          runMatchImpactAsync = async (team, zone, specs) => {
            let egne = 0, andre = 0;
            return {results: specs.map(c => { const m = openMatches[c.idx], egen = m.home === team || m.away === team;
              const d = egen ? (egne++ === 0 ? 0.15 : 0.01) : (andre++ < 2 ? 0.12 : 0.005);
              const hjemme = !egen || m.home === team;   // lagets egen seier gir +d
              return {idx: c.idx, baseProb: 0.4, homeProb: 0.4 + (hjemme ? d : -d), awayProb: egen ? 0.4 + (hjemme ? -d : d) : 0.398,
                drawProb: 0.4 - d / 4, diff: 2 * d}; })};
          };
        }
        try {
          await runQaQuestion('keymatches', false, true);
          const a = document.getElementById('qaAnswer'), km = a.querySelector('.qr');
          if (!km) return {feil: a.textContent.slice(0, 200)};
          const farge = v => { const d = document.createElement('span'); d.style.color = `var(${v})`; document.body.appendChild(d);
            const c = getComputedStyle(d).color; d.remove(); return c; };
          const rader = [...km.querySelectorAll('.qr-rad')].map(li => {
            const kamp = li.querySelector('.qr-navn').getBoundingClientRect();
            return {kamp: li.querySelector('.qr-navn').textContent, kampBunn: Math.round(kamp.bottom), kampHoyre: Math.round(kamp.right),
              naar: li.querySelector('.qr-meta').textContent, linje: getComputedStyle(li).borderBottomStyle,
              celler: [...li.querySelectorAll('.qr-celle')].map(c => { const b = c.getBoundingClientRect(), p = c.querySelector('.qr-p');
                return {hoyre: Math.round(b.right), venstre: Math.round(b.left), topp: Math.round(b.top), klasse: c.className,
                  hva: (c.querySelector('.qr-l') || c.querySelector('.qr-hva') || {}).textContent || null, hvaSynlig: (c.querySelector('.qr-hva') || {}).innerText || null,
                  p: p.textContent, pp: c.querySelector('.qr-pp').textContent,
                  ppSammeLinje: Math.abs(c.querySelector('.qr-pp').getBoundingClientRect().bottom - p.getBoundingClientRect().bottom) < 5,
                  hvaOver: !!c.querySelector('.qr-hva') && c.querySelector('.qr-hva').getBoundingClientRect().bottom <= p.getBoundingClientRect().top + 1,
                  farge: getComputedStyle(p).color, pStr: parseFloat(getComputedStyle(p).fontSize), ppStr: parseFloat(getComputedStyle(c.querySelector('.qr-pp')).fontSize),
                  tall: getComputedStyle(c).fontVariantNumeric}; })};
          });
          const kopi = a.querySelector('[data-kopi="tekst"]'); const n = window.__kopi.length; kopi.click();
          await new Promise(r => setTimeout(r, 200));
          return {rader, hode: [...km.querySelectorAll('.qr-hode span')].map(x => x.textContent), intro: km.querySelector('.qr-intro').textContent,
            synlig: a.textContent, tekst: qaKopi && qaKopi.svar, kort: Object.fromEntries(TEAMS.map(t => [t, shortTeam(t)])), kopiert: window.__kopi[n] || '', gronn: farge('--eu-text'), rod: farge('--accent-text')};
        } finally { runMatchImpactAsync = orig; }
      }, blandet);
      for (const [navn, blandet] of [['ekte', false], ['blandet', true]]) {
        const r = await svar(blandet);
        if (r.feil) { check(`${form}, ${navn}: svaret har radvisningen`, false, r.feil); continue; }
        const blokker = r.tekst.split('\n\n'), kamper = blokker.slice(1);
        const NB = '\u00a0';
        console.log(`      ${form}, ${navn}: ${r.rader.map(x => `${x.kamp} | ${x.celler.map(c => `${c.hva || ''} ${c.p} ${c.pp}`).join(' | ')}`).join(' ; ')}`);
        check(`${form}, ${navn}: én rad per kamp, like mange som i teksten (${r.rader.length})`,
          r.rader.length >= 1 && r.rader.length <= 3 && r.rader.length === kamper.length && r.rader.every(x => x.celler.length === 3), JSON.stringify(r.rader).slice(0, 300));
        check(`${form}, ${navn}: innledningen "Disse kampene påvirker ... mest. Nå: N %"`,
          /^Disse kampene påvirker .+ mest\. Nå:\u00a0(\d+|<1|>99)\u00a0%$/.test(r.intro) && blokker[0] === r.intro.replace(/\u00a0/g, ' '), r.intro);
        check(`${form}, ${navn}: kolonnene står rett under hverandre (samme høyrekant i alle radene)`,
          [0, 1, 2].every(k => new Set(r.rader.map(x => x.celler[k].hoyre)).size === 1) && r.rader[0].celler[0].hoyre < r.rader[0].celler[1].venstre
          && r.rader[0].celler[1].hoyre < r.rader[0].celler[2].venstre, JSON.stringify(r.rader.map(x => x.celler.map(c => [c.venstre, c.hoyre]))));
        check(`${form}, ${navn}: tynn linje mellom radene`, r.rader.slice(0, -1).every(x => x.linje === 'solid'), r.rader.map(x => x.linje).join(','));
        // Tre kolonner (5.10.2026): kampen og datoen har full bredde og tallene
        // står under, også på PC (svaret er rundt 460 piksler bredt der).
        check(`${form}, ${navn}: kampnavnet får plassen (egen linje over tallene, på én linje)`,
          r.rader.every(x => x.kampBunn <= Math.min(...x.celler.map(c => c.topp)) + 1), JSON.stringify(r.rader.map(x => [x.kampHoyre, x.kampBunn, x.celler[0].venstre, x.celler[0].topp])));
        check(`${form}, ${navn}: runde og dato under navnet ("Runde 26, onsdag 14. okt")`,
          r.rader.every(x => /^Runde \d+, (mandag|tirsdag|onsdag|torsdag|fredag|lørdag|søndag) \d{1,2}\. [a-zæøå]{3}$/.test(x.naar)), r.rader.map(x => x.naar).join(' | '));
        // Samme tall i visningen og i teksten.
        const like = r.rader.every((x, i) => { const linjer = kamper[i].split('\n');
          return linjer[0] === `${x.kamp}, ${x.naar.charAt(0).toLowerCase()}${x.naar.slice(1)}` && x.celler.every((c, k) => {
            // Under to prosentpoeng: tallet i visningen ("+1", "±0"), "endrer lite" i teksten.
            const lite = /^(±0|[+−]1)$/.test(c.pp);
            return linjer[k + 1] === `${c.hva}: ${c.p.replace(NB, ' ')} (${lite ? 'endrer lite' : c.pp + ' prosentpoeng'})`; }); });
        check(`${form}, ${navn}: samme tall i visningen og i teksten "Kopier tekst" gir`, like, `${r.tekst} || ${JSON.stringify(r.rader.map(x => x.celler.map(c => [c.hva, c.p, c.pp])))}`);
        check(`${form}, ${navn}: ingen parentesform, ingen "Tallet i parentes", verken "poeng" eller "pp" i visningen`,
          !/\(\s*[+−-]?\d/.test(r.synlig) && !/parentes/.test(r.synlig + r.tekst) && !/poeng|\bpp\b/i.test(r.synlig), r.synlig.slice(0, 300));
        check(`${form}, ${navn}: teksten sier "(+31 prosentpoeng)", aldri bare "poeng"`,
          /\([+−]\d+ prosentpoeng\)/.test(r.tekst) && !/(?<!prosent)poeng/.test(r.tekst) && !/\bpp\b/.test(r.tekst), r.tekst);
        check(`${form}, ${navn}: endringen er bare tallet ("+31", "−13"), hardt mellomrom mellom tall og %, tabular-nums`,
          r.rader.every(x => x.celler.every(c => /^(\d+|<1|>99)\u00a0%$/.test(c.p) && /^([+−]\d+|±0)$/.test(c.pp) && /tabular-nums/.test(c.tall))), JSON.stringify(r.rader.map(x => x.celler.map(c => [c.p, c.pp, c.tall]))));
        check(`${form}, ${navn}: ingen kolonneoverskrift; "Seier" og "Tap" (eller "X vinner") står over tallene i hver celle`,
          r.hode.length === 0 && r.rader.every(x => x.celler.every(c => c.hva && c.hvaOver))
          && r.rader.every(x => { const h = x.celler.map(c => c.hva); return h.join() === 'Seier,Uavgjort,Tap' || (/ vinner$/.test(h[0]) && h[1] === 'Uavgjort' && / vinner$/.test(h[2])); }),
          JSON.stringify(r.rader.map(x => x.celler.map(c => [c.hva, c.hvaOver]))));
        check(`${form}, ${navn}: sannsynligheten større enn endringen, og endringen på samme linje ("53 %  +31")`,
          r.rader.every(x => x.celler.every(c => c.pStr >= c.ppStr + 3 && c.ppSammeLinje)),
          JSON.stringify(r.rader.map(x => x.celler.map(c => [c.pp, c.ppSammeLinje]))));
        check(`${form}, ${navn}: grønn tone på det gode utfallet, rød på det dårlige, ingen farge under to prosentpoeng`,
          r.rader.every(x => x.celler.every(c => /godt/.test(c.klasse) ? c.farge === r.gronn : /darlig/.test(c.klasse) ? c.farge === r.rod
            : /^(±0|[+−]1)$/.test(c.pp) && c.farge !== r.gronn && c.farge !== r.rod))
          && r.rader.filter(x => x.celler[0].hva === 'Seier').every(x => (/godt/.test(x.celler[0].klasse) || /^(±0|[+−]1)$/.test(x.celler[0].pp))
            && (/darlig/.test(x.celler[2].klasse) || /^(±0|[+−]1)$/.test(x.celler[2].pp))),
          JSON.stringify(r.rader.map(x => x.celler.map(c => [c.klasse, c.farge]))));
        check(`${form}, ${navn}: "Kopier tekst" kopierer ren tekst med de samme tallene`,
          r.kopiert.includes(r.tekst) && !/[<>]/.test(r.kopiert) && !/\u00a0/.test(r.tekst), r.kopiert.slice(0, 200));
        if (blandet) {
          const egne = r.rader.filter(x => x.celler.map(c => c.hva).join() === 'Seier,Uavgjort,Tap');
          const andre = r.rader.filter(x => / vinner$/.test(x.celler[0].hva || '') && x.celler[1].hva === 'Uavgjort' && / vinner$/.test(x.celler[2].hva || ''));
          check(`${form}: lagets egen kamp med "Seier", "Uavgjort" og "Tap", andre lags kamper med "A vinner", "Uavgjort", "B vinner" i kampens rekkefølge`,
            egne.length === 1 && andre.length === 2
            && andre.every(x => [x.celler[0].hva, x.celler[2].hva].map(h => h.replace(/ vinner$/, '')).join(' mot ') === x.kamp), JSON.stringify(r.rader.map(x => [x.kamp, x.celler.map(c => c.hva)])));
          check(`${form}: ${form === 'mobil' ? 'korte lagnavn i etiketten ("KBK vinner"), som i kamplisten' : 'hele lagnavnet i etiketten ("Kristiansund vinner")'}`,
            andre.every(x => x.celler.every(c => c.hvaSynlig === (c.hva === 'Uavgjort' ? 'Uavgjort' : form === 'mobil' ? `${r.kort[c.hva.replace(/ vinner$/, '')]} vinner` : c.hva))),
            JSON.stringify(andre.map(x => x.celler.map(c => c.hvaSynlig))));
          check(`${form}: et utfall under to prosentpoeng står med tallet ("+1", "±0") på samme linje, uten farge, og som "endrer lite" i teksten`,
            andre.every(x => x.celler.some(c => /^(±0|[+−]1)$/.test(c.pp) && c.ppSammeLinje && !/godt|darlig/.test(c.klasse))) && /\(endrer lite\)/.test(r.tekst),
            `${r.tekst} | ${JSON.stringify(andre.map(x => x.celler.map(c => [c.pp, c.ppSammeLinje, c.klasse])))}`);
        }
      }
      await pg.close();
    }
  };
  // ---- "Hvilke kamper betyr mest": uavgjort, og tillegget i grunnlagsfilen (5.10.2026) ----
  // Tre utfall per kamp. Uavgjort er det samme som i "Hva betyr neste kamp"
  // for samme kamp (samme frø og N), med og uten scenario. Grunnlagsfilen
  // har uavgjort bare for kampene "Hvilke kamper betyr mest?" velger for
  // minst ett lag (tillegget), ikke for alle åpne kamper: samme svar, mindre
  // fil. Det holder fordi en oppgave regnet alene gir nøyaktig det samme som i
  // den samlede regningen, og med tillegget kommer svaret helt fra filen.
  //   node tests/regression.js --bare uavgjort
  const uavgjortBetyrMest = async () => {
    setGroup('Hvilke kamper betyr mest: uavgjort, og tillegget i grunnlagsfilen');
    const forrige = GRUNNLAG_MODUS;
    if (!live) GRUNNLAG_MODUS = {innhold: {eliteserien: await grunnlagFilFor('eliteserien')}};
    try {
      const pg = await open(1400, 900, base);
      await pg.waitForFunction('GRUNNLAG_STATUS!=="venter"', {timeout: 60000});
      const r = await pg.evaluate(async () => {
        if (GRUNNLAG_STATUS !== 'i bruk') return {status: GRUNNLAG_STATUS};
        // Filen uten tillegget (som før 5.10.2026): da kommer svaret ikke helt fra filen.
        const fil = {...GRUNNLAG.fil, tillegg: undefined}, medU = new Set(fil.oppgaver.filter(o => /:U$/.test(o[0])).map(o => o[1]));
        await grunnlagMottatt(fil);
        const ekte0 = grunnlagSvar; let bomUten = 0;
        grunnlagSvar = (p, ts, g) => { const x = ekte0(p, ts, g); if (!x && !g.startsWith('grunnlag')) bomUten++; return x; };
        try { for (const lag of TEAMS) await qaKeyMatches(lag); } finally { grunnlagSvar = ekte0; }
        // En uavgjort-oppgave regnet alene er den samme som i filen.
        const enU = fil.oppgaver.find(o => /:U$/.test(o[0]));
        const alene = await grunnlagTilleggRegn([enU[1]]);
        const likAlene = JSON.stringify(alene.utfall[enU[0]]) === JSON.stringify(fil.utfall[enU[0]]);
        // Tillegget: kampene svaret velger, uavgjort for dem som mangler det.
        const valgt = await grunnlagKeymatchKamper(), nye = valgt.filter(i => !medU.has(i));
        const t = await grunnlagTilleggRegn(nye);
        await grunnlagMottatt({...fil, tillegg: [...(fil.tillegg || []), ...t.oppgaver], utfall: {...fil.utfall, ...t.utfall}});
        const status = GRUNNLAG_STATUS;
        const ekte = grunnlagSvar; let bom = 0;
        grunnlagSvar = (p, ts, g) => { const x = ekte(p, ts, g); if (!x && !g.startsWith('grunnlag')) bom++; return x; };
        const svar = {}, t0 = performance.now();
        try { for (const lag of TEAMS) svar[lag] = await qaKeyMatches(lag); } finally { grunnlagSvar = ekte; }
        const ms = performance.now() - t0;
        // Uavgjort i "betyr mest" og i "neste kamp" for samme kamp.
        const uavgjort = (tekst, kamp) => { const b = tekst.split('\n\n').find(x => x.startsWith(kamp + ','));
          return b ? (b.split('\n').find(l => l.startsWith('Uavgjort: ')) || '').replace('Uavgjort: ', '') : null; };
        const sammeSom = async () => { for (const lag of TEAMS) {
          const nm = await qaNextMatch(lag), km = await qaKeyMatches(lag);
          const neste = matches.filter(m => m.hg == null && (m.home === lag || m.away === lag)).sort((a, b) => a.date.localeCompare(b.date))[0];
          const kamp = neste && `${neste.home} mot ${neste.away}`, u = kamp && uavgjort(km, kamp);
          if (!u) continue;
          const nmU = (nm.match(/Uavgjort gir ((?:\d+|<1|>99) %)/) || [])[1];
          return {lag, kamp, km: u, nm: nmU}; } return null; };
        const fraFil = await sammeSom();
        // Med et scenario regnes begge på siden, med samme frø og N.
        const m = matches.filter(x => x.hg == null).at(-1); setMatch(m, 1, 1, false); mcStraks = true; render();
        const vent = f => new Promise(ok => { const i = setInterval(() => { if (f()) { clearInterval(i); ok(); } }, 50); });
        await vent(() => lastMCFinal && lastMCScenarioKey === qaScenarioKey());
        const medScenario = await sammeSom();
        setMatch(m, null, null, false); render();
        return {status, likAlene, enU: enU[0], valgt: valgt.length, nye: nye.length, bom, bomUten, ms: Math.round(ms), fraFil, medScenario,
          tre: Object.values(svar).filter(x => x.startsWith('Disse kampene')).every(x => x.split('\n\n').slice(1).every(b => {
            const l = b.split('\n'); return l.length === 4 && l[2].startsWith('Uavgjort: '); })),
          antallSvar: Object.values(svar).filter(x => x.startsWith('Disse kampene')).length};
      });
      if (r.status && !r.likAlene && r.likAlene !== false) { check('grunnlagsfilen er i bruk', false, r.status); }
      else {
        check(`en uavgjort-oppgave regnet alene gir nøyaktig samme fordeling som i filen (${r.enU})`, r.likAlene === true, JSON.stringify(r));
        check(`uten tillegget kommer svaret ikke helt fra filen (${r.bomUten} kall regnet på siden)`, r.bomUten > 0, JSON.stringify(r));
        check(`tillegget: uavgjort for ${r.nye} av ${r.valgt} kamper svaret velger, og siden godtar filen med tillegget`, r.status === 'i bruk' && r.valgt > 0 && r.nye > 0, JSON.stringify(r));
        check(`med tillegget kommer "Hvilke kamper betyr mest?" helt fra filen for alle lagene (${r.ms} ms for 16 lag)`, r.bom === 0, JSON.stringify(r));
        check(`tre utfall per kamp i teksten: seier, uavgjort og tap (${r.antallSvar} svar)`, r.tre && r.antallSvar >= 8, JSON.stringify(r));
        check(`uavgjort er det samme som i "Hva betyr neste kamp" (${r.fraFil && `${r.fraFil.lag}, ${r.fraFil.kamp}: ${r.fraFil.km}`})`,
          !!r.fraFil && r.fraFil.km.startsWith(r.fraFil.nm + ' '), JSON.stringify(r.fraFil));
        check(`og med et scenario, regnet på siden (${r.medScenario && `${r.medScenario.lag}: ${r.medScenario.km}`})`,
          !!r.medScenario && r.medScenario.km.startsWith(r.medScenario.nm + ' '), JSON.stringify(r.medScenario));
      }
      await pg.close();
    } finally { GRUNNLAG_MODUS = forrige; }
  };
  // ---- Svarene i "Spør om tabellen": samme visuelle språk (5.10.2026) ----
  // Lister med kamper eller lag og tall får kompakte rader (.qr), de
  // forklarende svarene er avsnitt (.qt) med bare nøkkeltallet i halvfet.
  // Hardt mellomrom mellom tall og enhet, ingen stor luke før "Kopier tekst",
  // og "Kopier tekst" kopierer ren tekst (ingen HTML, ingen harde mellomrom).
  //   node tests/regression.js --bare svarstil
  const svarstil = async () => {
    setGroup('Svarene i "Spør om tabellen": samme visuelle språk');
    for (const [form, vp] of [['PC', {width: 1400, height: 900}],
                              ['mobil', {width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true}]]) {
      const pg = await browser.newPage();
      pg.on('pageerror', e => errors.push(`svarstil ${form}: ${e.message}`));
      await pg.setViewport(vp);
      await pg.goto(base + '#team=Viking', {waitUntil: 'networkidle0'});
      await settle(pg);
      const r = await pg.evaluate(async () => {
        qaSetOpen(true);
        const ut = {};
        const NB = '\u00a0';
        // Spørsmålene som vises for Viking (qaSynligeSporsmal), og "Hvorfor" om
        // den andre retningen (whyandre) for et lag i regel 1, Tromsø i
        // testdataene, så det nye spørsmålet også får sjekket utseendet
        // (20.10.2026). Før gikk testen gjennom alle i QA_QUESTIONS, og et
        // spørsmål som ikke vises, har ingen svarboks.
        const regel1 = qaRetninger('Tromsø').regel === 1 ? 'Tromsø' : TEAMS.find(t => qaRetninger(t).regel === 1);
        const kjoring = qaSynligeSporsmal('Viking').map(q => [q, 'Viking']).concat(regel1 ? [[QA_QUESTIONS.find(q => q.id === 'whyandre'), regel1]] : []);
        ut._regel1 = regel1 || null;
        for (const [q, lag] of kjoring) {
          if (SELECTED_TEAM !== lag) {
            const sel = document.getElementById('teamSelect'); sel.value = lag; sel.dispatchEvent(new Event('change'));
            await new Promise(r => setTimeout(r, 300));
          }
          await runQaQuestion(q.id, false, true);
          const a = document.getElementById('qaAnswer'), kopi = a.querySelector('.qa-kopi');
          const innhold = [...a.children].filter(e => !e.classList.contains('qa-kopi') && !e.classList.contains('qa-merke'));
          const bunn = Math.max(...innhold.map(e => e.getBoundingClientRect().bottom));
          const rad = el => { const b = el.getBoundingClientRect(); return {topp: b.top, bunn: b.bottom, h: b.height, v: b.left, h2: b.right}; };
          const rader = [...a.querySelectorAll('.qr-rad')].map(li => ({navn: li.querySelector('.qr-navn').textContent, rad: rad(li),
            navnR: rad(li.querySelector('.qr-navn')), meta: li.querySelector('.qr-meta') ? {tekst: li.querySelector('.qr-meta').textContent, ...rad(li.querySelector('.qr-meta')),
              linjeH: parseFloat(getComputedStyle(li.querySelector('.qr-meta')).lineHeight)} : null,
            celler: [...li.querySelectorAll('.qr-celle')].map(c => ({hva: (c.querySelector('.qr-l') || c.querySelector('.qr-hva') || {}).textContent || null,
              synlig: (c.querySelector('.qr-hva') || {}).innerText || null, p: c.querySelector('.qr-p').textContent,
              pp: (c.querySelector('.qr-pp') || {}).textContent || null, ...rad(c)}))}));
          ut[q.id] = {tekst: qaKopi ? qaKopi.svar : '', kopiert: kopi ? 'ja' : 'nei', luke: kopi ? kopi.getBoundingClientRect().top - bunn : null,
            qt: !!a.querySelector('.qt'), qr: !!a.querySelector('.qr'), deler: innhold.map(e => e.className).join(' '),
            fet: [...a.querySelectorAll('.qn')].map(e => e.textContent), hode: [...a.querySelectorAll('.qr-hode span')].map(e => e.textContent),
            grupper: [...a.querySelectorAll('.qr-gruppe')].map(e => e.textContent), rader,
            intro: (a.querySelector('.qr-intro') || {}).textContent || '', synlig: a.textContent,
            // Teksten slik den står i dokumentet, uten det som er skjult: det
            // Safari og Firefox kopierer ved en vanlig markering.
            ren: (() => { const deler = []; const gaa = n => { if (n.nodeType === 3) deler.push(n.nodeValue);
              else if (n.nodeType === 1 && getComputedStyle(n).display !== 'none') n.childNodes.forEach(gaa); };
              a.querySelectorAll('.qr').forEach(gaa); return deler.join(''); })(),
            sporsmal: q.label(lag), kort: Object.fromEntries(TEAMS.map(t => [t, shortTeam(t)]))};
        }
        return ut;
      });
      const regel1Lag = r._regel1; delete r._regel1;
      check(`${form}: "Hvorfor" om den andre retningen er med for et lag i regel 1 (${regel1Lag})`, !!regel1Lag && !!r.whyandre && !!r.whyandre.tekst, '');
      const nb = /(\d|<1|>99) %|\d poeng/;
      const alle = Object.entries(r);
      check(`${form}: alle svarene vises som avsnitt (.qt) eller rader (.qr), ingen rå tekst`, alle.every(([, x]) => x.qt || x.qr), alle.filter(([, x]) => !x.qt && !x.qr).map(([k]) => k).join(', '));
      check(`${form}: hardt mellomrom mellom tall og % og mellom tall og poeng i alle svarene`,
        alle.every(([, x]) => !nb.test(x.synlig)), alle.filter(([, x]) => nb.test(x.synlig)).map(([k, x]) => `${k}: ${x.synlig.match(nb)[0]}`).join('; '));
      check(`${form}: ingen stor luke før "Kopier tekst" (høyst 14 piksler)`, alle.every(([, x]) => x.luke != null && x.luke <= 14),
        alle.map(([k, x]) => `${k} ${x.luke && x.luke.toFixed(0)}`).join(', '));
      const lim = /\S(Runde \d)|(Seier|Tap|Uavgjort|vinner|Vanskeligst|Lettest)(\d|<|>)|%[+−±]|[a-zæøå]\d|[%.][A-ZÆØÅ]|(Tøffest|Lettest|Forskjell|forventet)[A-ZÆØÅ]/;
      check(`${form}: en vanlig markering limer ikke teksten sammen i radene ("KongsvingerRunde 26", "Seier83 %+27")`,
        alle.every(([, x]) => !lim.test(x.ren)), alle.filter(([, x]) => lim.test(x.ren)).map(([k, x]) => `${k}: ...${x.ren.match(lim)[0]}...`).join('; '));
      check(`${form}: "Kopier tekst" er ren tekst: ingen HTML og ingen harde mellomrom`, alle.every(([, x]) => x.tekst && !/[<>]/.test(x.tekst) && !/\u00a0/.test(x.tekst)), '');
      // Hva betyr neste kamp: én rad, Seier/Uavgjort/Tap, "gullsjanse", "Nå: 22 %" samlet.
      const nm = r.nextmatch;
      check(`${form}: neste kamp: én rad med Seier, Uavgjort og Tap, og "Nå:" med hardt mellomrom`,
        nm.rader.length === 1 && nm.rader[0].celler.map(c => c.hva).join() === 'Seier,Uavgjort,Tap' && /sjanse\. Nå:\u00a0(\d+|<1|>99)\u00a0%$/.test(nm.intro)
        && !/sjansen\. Nå/.test(nm.intro), `${nm.intro} | ${JSON.stringify(nm.rader.map(x => x.celler.map(c => c.hva)))}`);
      if (form === 'mobil') {
        const x = nm.rader[0];
        check('mobil: neste kamp: navnet og datoen har full bredde, datoen på én linje, Seier/Uavgjort/Tap på linja under',
          x.meta && x.meta.h <= x.meta.linjeH * 1.5 && x.celler.every(c => c.topp >= x.meta.bunn - 1), JSON.stringify(x.meta) + ' ' + JSON.stringify(x.celler.map(c => c.topp)));
      }
      // Heie på: sjansen etter utfallet og endringen.
      const ch = r.cheer;
      check(`${form}: heie på: sjansen etter utfallet og endringen ("43 %  +21"), også i teksten`,
        ch.rader.length >= 1 && ch.rader.every(x => x.celler.length === 1 && /^(\d+|<1|>99)\u00a0%$/.test(x.celler[0].p) && /^[+−]\d+$/.test(x.celler[0].pp))
        && /: (\d+|<1|>99) % \([+−]\d+ prosentpoeng\)/.test(ch.tekst), `${ch.tekst} | ${JSON.stringify(ch.rader.map(x => x.celler))}`);
      const lagEtiketter = [...ch.rader, ...r.keymatches.rader].flatMap(x => x.celler).filter(c => / vinner$/.test(c.hva || ''));
      check(`${form}: ${form === 'mobil' ? 'korte lagnavn i lange utfallsetiketter ("KBK vinner")' : 'hele lagnavnet i utfallsetikettene'} (${lagEtiketter.length})`,
        lagEtiketter.length >= 1 && lagEtiketter.every(c => c.synlig === (form === 'mobil' ? `${ch.kort[c.hva.replace(/ vinner$/, '')]} vinner` : c.hva)),
        JSON.stringify(lagEtiketter.map(c => c.synlig)));
      // Vanskeligst: to kompakte rader.
      check(`${form}: vanskeligst: to rader, vanskeligst og lettest`,
        r.hardest.rader.length === 2 && r.hardest.rader.map(x => x.celler[0].hva).join() === 'Vanskeligst,Lettest', JSON.stringify(r.hardest.rader.map(x => x.celler)));
      // Restprogrammet: lag og ett tall, ingen overskrift, tette rader.
      const ri = r.runin;
      check(`${form}: restprogram: lag og ett tall, ingen kolonneoverskrift, "kamper igjen" ikke vist når tallet er likt for alle`,
        ri.rader.length === 6 && ri.rader.every(x => x.celler.length === 1 && !x.meta) && ri.hode.length === 0 && ri.grupper.join() === 'Tøffest,Lettest',
        JSON.stringify({hode: ri.hode, grupper: ri.grupper, rader: ri.rader.map(x => [x.navn, x.celler.length, !!x.meta])}));
      check(`${form}: restprogram: tette rader (høyst 30 piksler)`, ri.rader.every(x => x.rad.h <= 30), ri.rader.map(x => x.rad.h.toFixed(0)).join(' '));
      // Heldig eller uheldig: tre på hver side, poeng minus forventet er forskjellen.
      const lu = r.luck, tall = t => parseFloat(t.replace(',', '.').replace('−', '-'));
      check(`${form}: heldig/uheldig: tre lag på hver side med Poeng, Ventet og Forskjell, og tallene går opp`,
        lu.rader.length === 6 && lu.hode.join() === 'Poeng,Ventet,Forskjell' && lu.rader.every(x => Math.abs(tall(x.celler[0].p) - tall(x.celler[1].p) - tall(x.celler[2].p)) < 0.06)
        && lu.rader.slice(0, 3).every(x => tall(x.celler[2].p) > 0) && lu.rader.slice(3).every(x => tall(x.celler[2].p) < 0),
        JSON.stringify(lu.rader.map(x => [x.navn, ...x.celler.map(c => c.p)])));
      // Rundens viktigste kamp: tekst, én rad med de tre utfallene, tekst.
      const kr = r.keyround;
      check(`${form}: rundens viktigste kamp: tekst, så kampen som én rad med tre utfall`,
        kr.qt && kr.qr && kr.rader.length === 1 && kr.rader[0].celler.length === 3 && /^qt qr/.test(kr.deler), kr.deler);
      // Hvorfor: bare nøkkeltallet i halvfet.
      const w = r.why, q = (w.sporsmal.match(/(\d+|<1|>99) %/) || [])[0];
      check(`${form}: hvorfor: bare nøkkeltallet som svarer på spørsmålet er i halvfet (${q})`,
        !!q && w.fet.length === 1 && w.fet[0] === q.replace(' ', '\u00a0'), JSON.stringify(w.fet));
      await pg.close();
    }
  };
  // ---- Det som ble trykket, står på samme sted på skjermen (4.10.2026) ----
  // Avviket: Eliteserien, Brann fulgt, "Fyll ut runden" av, åtte kamper lagt
  // inn, "Simuler på nytt" i runde 23 mange ganger. Siden rullet av seg selv,
  // fordi delene over kamplisten endret høyde når Brann byttet sone mellom
  // topp 4 og kvalikfare: linja under "Neste kamp" (avgjort kvalikfare har
  // ingen linje) og fordelingsstripen (vist fra 5 %). Knappen flyttet seg 71
  // piksler. Her: 20 trykk på PC og mobil, knappen flytter seg ikke mer enn
  // én piksel. Testen krever at noe over knappen faktisk endret høyde
  // underveis, ellers sier den ingenting. Fordelingsstripen forsvinner ikke
  // så lenge noe er over 1 %, og rulling brukeren gjør selv, tas ikke tilbake.
  //   node tests/regression.js --bare rulling
  const knappenStaar = async () => {
    setGroup('Det som ble trykket, står på samme sted på skjermen');
    for (const [form, vp] of [['PC', {width: 1400, height: 900}],
                              ['mobil', {width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true}]]) {
      const pg = await browser.newPage();
      pg.on('pageerror', e => errors.push(`rulling ${form}: ${e.message}`));
      await pg.setViewport(vp);
      await pg.goto(base + '#team=Brann', {waitUntil: 'networkidle0'});
      // Safari (iPhone) har ikke nettleserens egen rulleankring, og i Chrome
      // holdt den på mobil, men ikke på PC. Den slås av, så testen gjelder
      // siden selv, slik Safari ser den.
      await pg.addStyleTag({content: '*{overflow-anchor:none !important}'});
      const rolig = () => pg.waitForFunction(() => typeof lastMCFinal !== 'undefined' && lastMCFinal && lastMCScenarioKey === qaScenarioKey()
        && !document.getElementById('nmImpact').classList.contains('venter') && !plassHold, {timeout: 120000, polling: 50});
      await rolig();
      // Plassen som holdes av ved fulgt lag (data-fulgt, 24.10.2026) tar opp
      // høydeendringene i lagboksen og «Neste kamp», så ingenting over knappen
      // endret høyde (0 av 40 trykk). Den slås av her, så testen fortsatt
      // prøver at siden holder knappen på plass når noe over faktisk endrer høyde.
      await pg.evaluate(() => { delete document.documentElement.dataset.fulgt; });
      // Åtte kamper lagt inn for hånd: Brann taper noen, rivalene om topp 4
      // vinner noen, resten uavgjort. Oppsettet velges slik at Brann ligger
      // rundt 1 % topp 4-sjanse når runde 23 er simulert: da kommer og går
      // linjer i lagboksen med trekningene, så høyden over knappen endrer seg.
      // Før 19.10.2026 var det rundt 5 %, der 5 %-regelen byttet sone mellom
      // topp 4 og kvalik; nå følger lagboksen den mest åpne retningen
      // (qaRetninger) og blir stående på topp 4, og over 4 % endret høyden seg
      // ikke (0 av 40 trykk).
      await pg.evaluate(() => { const t = document.getElementById('autoFillToggle'); if (t.checked) t.click(); });
      let valgt = null;
      for (const [tap, vinn] of [[1, 6], [1, 4], [2, 0], [2, 2], [1, 5], [0, 6], [1, 3], [0, 4]]) {
        await pg.evaluate((tap, vinn) => {
          matches.forEach(m => setMatch(m, null, null));
          const fri = m => m.hg == null && m.round !== 23;
          const brann = matches.filter(m => fri(m) && (m.home === 'Brann' || m.away === 'Brann')).slice(0, tap);
          brann.forEach(m => m.home === 'Brann' ? setMatch(m, 0, 2) : setMatch(m, 2, 0));
          const riv = ['Molde', 'Rosenborg', 'Lillestrøm', 'Tromsø', 'Fredrikstad'];
          const vinner = matches.filter(m => fri(m) && !brann.includes(m) && m.home !== 'Brann' && m.away !== 'Brann'
            && (riv.includes(m.home) || riv.includes(m.away))).slice(0, vinn);
          vinner.forEach(m => riv.includes(m.home) ? setMatch(m, 2, 0) : setMatch(m, 0, 2));
          matches.filter(m => fri(m) && !brann.includes(m) && !vinner.includes(m) && m.home !== 'Brann' && m.away !== 'Brann')
            .slice(0, 8 - brann.length - vinner.length).forEach(m => setMatch(m, 1, 1));
          mcStraks = true; render();
        }, tap, vinn);
        await rolig();
        // Opptil fire trekninger av runde 23 per oppsett: sjansen etter én
        // trekning varierer (mobil fant ingen med bare én, 19.10.2026).
        for (let t = 0; t < 4 && !valgt; t++) {
          await pg.evaluate(async t => { await simulateGroup('r23', t > 0); render(); }, t);
          await rolig();
          const p = await pg.evaluate(() => (qaZoneByKey('Brann', 'europa') || {}).pct || 0);
          if (p >= 0.005 && p <= 0.03) valgt = {tap, vinn, p};
        }
        if (valgt) break;
      }
      check(`${form}: fant et oppsett med åtte kamper der Brann ligger rundt 1 % topp 4-sjanse (${valgt ? `Brann taper ${valgt.tap}, rivaler vinner ${valgt.vinn}: ${Math.round(valgt.p * 100)} %` : 'ingen'})`, !!valgt, '');
      if (!valgt) { await pg.close(); continue; }
      const sel = '.round-sim[data-round="23"]';
      await pg.evaluate(s => { const b = document.querySelector(s); window.scrollTo(0, b.getBoundingClientRect().top + scrollY - 200); }, sel);
      await new Promise(r => setTimeout(r, 300));
      const maal = () => pg.evaluate(s => {
        const b = document.querySelector(s), h = id => { const e = document.getElementById(id); return e && !e.hidden ? e.getBoundingClientRect().height : 0; };
        const d = lastMC.Brann, sone = k => { const z = LEAGUE.zones[k]; let v = 0; for (let i = z.lo; i <= z.hi; i++) v += d[i - 1]; return v; };
        const bv = matches.find(m => m.home === 'Brann' && m.away === 'Viking');
        return {topp: b.getBoundingClientRect().top, y: scrollY, tekst: b.textContent, over: h('verdict') + h('nextMatch'),
          stripe: !!document.querySelector('#odds .hist'), maks: Math.max(sone('europa'), sone('kvalik'), sone('nedrykk')), bv: bv ? `${bv.hg}-${bv.ag}` : '?'};
      }, sel);
      const trykk = async () => { const box = await (await pg.$(sel)).boundingBox();
        if (form === 'mobil') await pg.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
        else await pg.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await new Promise(r => setTimeout(r, 30)); await rolig(); };
      // 20 trykk; ga trekningene færre enn to høydeendringer over knappen,
      // trykkes det videre (høyst 40), så testen ikke blir tom av tilfeldighet.
      const rader = [], endretI = r => Math.abs(r.e.over - r.f.over) >= 1;
      for (let i = 0; i < 20 || (rader.filter(endretI).length < 2 && i < 40); i++) {
        const f = await maal(); await trykk(); const e = await maal(); rader.push({f, e, flytt: e.topp - f.topp}); }
      const maks = Math.max(...rader.map(r => Math.abs(r.flytt)));
      const endret = rader.filter(endretI).length;
      console.log(`      ${form}: flytt per trykk ${rader.map(r => r.flytt.toFixed(1)).join(' ')}; høyden over knappen endret i ${endret} av ${rader.length}; Brann-Viking ${rader.map(r => r.e.bv).join(' ')}`);
      check(`${form}: ${rader.length} trykk på "Simuler på nytt": knappen flytter seg ikke mer enn én piksel (største ${maks.toFixed(1)})`,
        maks <= 1 && rader.every(r => r.e.tekst === 'Simuler på nytt'), rader.map(r => r.flytt.toFixed(1)).join(' '));
      check(`${form}: og ikke mer enn én piksel til sammen etter ${rader.length} trykk`, Math.abs(rader.at(-1).e.topp - rader[0].f.topp) <= 1,
        `${rader[0].f.topp} -> ${rader.at(-1).e.topp}`);
      check(`${form}: noe over knappen endret faktisk høyde underveis (${endret} av ${rader.length} trykk), og runden ble simulert på nytt`,
        endret >= 2 && new Set(rader.map(r => r.e.bv)).size >= 3, '');
      check(`${form}: fordelingsstripen forsvinner ikke så lenge noe er over 1 %`,
        rader.every(r => !(r.f.stripe && !r.e.stripe) || r.e.maks < 0.01), JSON.stringify(rader.map(r => [r.f.stripe, r.e.stripe, Math.round(r.e.maks * 100)])));
      // Brukeren ruller selv mens siden regner: det tas ikke tilbake.
      const f = await maal();
      const box = await (await pg.$(sel)).boundingBox();
      await pg.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await new Promise(r => setTimeout(r, 20));
      // På telefonen begynner rulling med en berøring (touchstart), på PC med hjulet.
      if (form === 'mobil') { await pg.touchscreen.touchStart(box.x + 5, box.y + 300); await pg.evaluate(() => window.scrollBy(0, 300));
        await pg.touchscreen.touchEnd(); }
      else await pg.mouse.wheel({deltaY: 300});
      await rolig();
      const e = await maal();
      check(`${form}: rulling brukeren gjør selv mens siden regner, tas ikke tilbake (knappen ${f.topp.toFixed(0)} -> ${e.topp.toFixed(0)})`,
        e.topp < f.topp - 200, `${f.topp} -> ${e.topp}, y ${f.y} -> ${e.y}`);
      await pg.close();
    }
  };
  // ---- Trekningen i "Simuler runden" og "Simuler tomme kamper" (5.10.2026) ----
  // Avviket: OBOS, runde 24 med bare Moss-Kongsvinger igjen (B 57 %): "Simuler
  // på nytt" ga B 200 av 200 ganger. runTypical hadde to filtre: en
  // enkeltkamp med under 10 % sjanse ble trukket på nytt, og hele trekningen
  // måtte ha et "normalt" antall overraskelser (med én kamp: aldri én). Nå:
  // 10 %-regelen er borte overalt, og runden, kampene og "Fyll ut runden"
  // trekkes fritt. Filteret står bare for "Simuler tomme kamper", til det er
  // målt. Deterministisk: faste frø, ingen store tellinger (de er analyse).
  //   node tests/regression.js --bare trekning
  const trekning = async () => {
    setGroup('Trekningen i Simuler runden og Simuler tomme kamper');
    const pg = await open(1400, 900, base.replace('/eliteserien/', '/obos/'));
    const r = await pg.evaluate(async () => {
      const ut = {};
      ut.kildeUten10 = !/catP\s*>=\s*0\.10/.test(WORKER_SRC) && !/rtry/.test(WORKER_SRC);
      const utfall = m => m.hg > m.ag ? 'H' : m.hg < m.ag ? 'B' : 'U';
      const sjanser = m => { const [lh, la] = rateFor(m.home, m.away), o = outcome(lh, la); return {H: o.H, U: o.U, B: o.B}; };
      const alle = matches.filter(isEmpty), p = alle.map(sjanser);
      ut.aapne = alle.length;
      ut.under10 = alle.reduce((n, m, j) => n + Object.values(p[j]).filter(x => x < 0.10).length, 0);
      // Et utfall under 10 % kan trekkes, med et kjent frø (fri trekning):
      // det minst sannsynlige utfallet blant de åpne kampene.
      const x = alle.map((m, j) => { const k = Object.keys(p[j]).sort((a, b) => p[j][a] - p[j][b])[0]; return {m, k, p: p[j][k]}; })
        .sort((a, b) => a.p - b.p)[0];
      ut.lav = x && x.p < 0.10 ? {kamp: `${x.m.home}-${x.m.away}`, utfall: x.k, p: +(x.p * 100).toFixed(1)} : null;
      if (ut.lav) {
        for (let seed = 1; seed <= 4000 && !ut.lav.seed; seed++) {
          await simulateTypicalAsync([x.m], seed, true);
          if (utfall(x.m) === x.k) ut.lav.seed = seed, ut.lav.res = `${x.m.hg}-${x.m.ag}`;
        }
        if (ut.lav.seed) { await simulateTypicalAsync([x.m], ut.lav.seed, true); ut.lav.igjen = `${x.m.hg}-${x.m.ag}`; }
        setMatch(x.m, null, null, false);
      }
      // Også med filteret ("Simuler tomme kamper"): over resten av sesongen
      // forekommer utfall under 10 %.
      let lavFilter = 0, forsok = 0;
      for (let seed = 1; seed <= 40 && !lavFilter && ut.under10; seed++) {
        forsok = seed;
        await simulateTypicalAsync(alle, seed, false);
        lavFilter = alle.filter((m, j) => p[j][utfall(m)] < 0.10).length;
      }
      ut.lavFilter = {antall: lavFilter, frø: forsok, fri: !!(lastTypicalDiagnostics && lastTypicalDiagnostics.fri)};
      alle.forEach(m => setMatch(m, null, null, false));
      // Samme frø gir samme scenario, i begge modusene.
      const scen = () => alle.map(m => `${m.hg}-${m.ag}`).join(',');
      const likt = async fri => { await simulateTypicalAsync(alle, 777, fri); const a = scen(); await simulateTypicalAsync(alle, 777, fri); const b = scen();
        await simulateTypicalAsync(alle, 778, fri); const c = scen(); alle.forEach(m => setMatch(m, null, null, false)); return {likt: a === b, ulikt: a !== c}; };
      ut.sammeFri = await likt(true); ut.sammeFilter = await likt(false);
      // "Simuler på nytt" for Moss-Kongsvinger (B 57 %), 200 trykk gjennom
      // knappens egen kode (simulateGroup) med fast frø per trykk. Er kampen
      // spilt, tas den åpne kampen med størst favoritt. Resten av gruppen
      // fylles inn som egne resultater, så kampen står alene i trekningen.
      const mk = alle.find(m => m.home === 'Moss' && m.away === 'Kongsvinger')
        || alle.slice().sort((a, b) => Math.max(...Object.values(sjanser(b))) - Math.max(...Object.values(sjanser(a))))[0];
      const gruppe = kampGruppe(mk);
      const andre = matches.filter(m => kampGruppe(m) === gruppe && m !== mk && isEmpty(m));
      andre.forEach(m => setMatch(m, 1, 1, false));
      const ekteRandom = Math.random, tell = {H: 0, U: 0, B: 0}, res = new Set();
      let frøFeil = 0, friAlle = true;
      for (let i = 0; i < 200; i++) {
        const frø = Math.imul(i + 1, 2654435761) >>> 0;
        // Frøet trekkes med Math.random synkront i simulateTypicalAsync.
        Math.random = () => frø / 4294967296;
        let kall; try { kall = simulateGroup(gruppe, i > 0); } finally { Math.random = ekteRandom; }
        await kall;
        if (lastSimSeed !== frø) frøFeil++;
        friAlle = friAlle && !!(lastTypicalDiagnostics && lastTypicalDiagnostics.fri);
        tell[utfall(mk)]++; res.add(`${mk.hg}-${mk.ag}`);
      }
      ut.mk = {kamp: `${mk.home}-${mk.away}`, tell, ulike: res.size, sjanser: sjanser(mk), fri: friAlle, frøFeil};
      // Lenken: en simulert runde står med resultatene, ikke frøet.
      ut.lenkeRunde = encodeScenario();
      andre.forEach(m => setMatch(m, null, null, false));
      matches.forEach(m => { if (m.sim) setMatch(m, null, null, false); });
      await simulateEmpty();
      ut.lenkeTomme = encodeScenario();
      matches.forEach(m => { if (m.sim) setMatch(m, null, null, false); });
      return ut;
    });
    check('10 %-regelen er borte fra trekningen (Worker-koden)', r.kildeUten10, '');
    // Ved sesongslutt kan alle åpne utfall ha 10 % eller mer: da sier testen fra.
    if (!r.lav) check(`ingen åpne utfall under 10 % å trekke (${r.aapne} åpne kamper)`, r.aapne < 16, JSON.stringify(r));
    else {
      check(`et utfall under 10 % kan trekkes med et kjent frø: ${r.lav.kamp} ${r.lav.utfall} (${r.lav.p} %) med frø ${r.lav.seed}: ${r.lav.res}`,
        !!r.lav.seed && r.lav.igjen === r.lav.res, JSON.stringify(r.lav));
      check(`også med filteret ("Simuler tomme kamper"): ${r.lavFilter.antall} av ${r.under10} mulige utfall under 10 % trukket med frø ${r.lavFilter.frø}`,
        r.lavFilter.antall > 0 && !r.lavFilter.fri, JSON.stringify(r.lavFilter));
    }
    check('samme frø gir samme scenario (fri trekning), et annet frø et annet', r.sammeFri.likt && r.sammeFri.ulikt, JSON.stringify(r.sammeFri));
    check('samme frø gir samme scenario (med filteret), et annet frø et annet', r.sammeFilter.likt && r.sammeFilter.ulikt, JSON.stringify(r.sammeFilter));
    const t = r.mk.tell, s = r.mk.sjanser;
    check(`${r.mk.kamp}, 200 trykk på "Simuler på nytt" (fast frø per trykk): H ${t.H}, U ${t.U}, B ${t.B} (modellen ${Math.round(s.H * 100)}/${Math.round(s.U * 100)}/${Math.round(s.B * 100)} %), ${r.mk.ulike} ulike resultater`,
      t.H > 0 && t.U > 0 && t.B > 0 && r.mk.fri && !r.mk.frøFeil && r.mk.ulike > 5, JSON.stringify(r.mk));
    check('en simulert runde står i lenken med resultatene (fri trekning), "Simuler tomme kamper" med frøet',
      !r.lenkeRunde.includes('~') && r.lenkeTomme.includes('~'), `${r.lenkeRunde.slice(0, 60)} | ${r.lenkeTomme.slice(0, 60)}`);
    // "Simuler tomme kamper" (7.10.2026): filteret med to standardavvik når det
    // er mer enn én runde igjen, fri trekning med én runde eller mindre.
    const t2 = await pg.evaluate(async () => {
      const ut = {}, ekteRandom = Math.random, utfall = m => m.hg > m.ag ? 'H' : m.hg < m.ag ? 'B' : 'U';
      const tom = () => matches.forEach(m => { if (m.hg != null) setMatch(m, null, null, false); });
      // Hele resten: toleransen er to standardavvik (regnet uavhengig her), og
      // en sesong mellom ett og to standardavvik fra det forventede godtas på
      // første forsøk. Med Z=1 ble den avvist.
      const alle = matches.filter(isEmpty);
      const sd = Math.sqrt(alle.reduce((v, m) => { const [lh, la] = rateFor(m.home, m.away), o = outcome(lh, la);
        const sp = [o.H, o.U, o.B].filter(x => x < 0.30).reduce((a, b) => a + b, 0); return v + sp * (1 - sp); }, 0));
      ut.hele = {n: alle.length, sd: +sd.toFixed(3)};
      for (let seed = 1; seed <= 200 && !ut.hele.seed; seed++) {
        Math.random = () => seed / 4294967296;
        let kall; try { kall = simulateEmpty(); } finally { Math.random = ekteRandom; }
        await kall;
        const d = lastTypicalDiagnostics, avvik = Math.abs(d.actualTotal - d.expectedTotal);
        ut.hele.tol = +d.tolTotal.toFixed(3); ut.hele.fri = d.fri;
        if (d.attempts === 1 && avvik > d.tolTotal / 2 && avvik <= d.tolTotal)
          Object.assign(ut.hele, {seed, avvik: +avvik.toFixed(2), forventet: +d.expectedTotal.toFixed(2), faktisk: d.actualTotal});
      }
      ut.hele.lenke = encodeScenario().includes('~');
      tom();
      // Én runde igjen (TEAMS.length/2 kamper): fri trekning; én kamp til: filteret.
      const rekke = matches.filter(isEmpty).sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')));
      const runde = Math.floor(TEAMS.length / 2);
      const fyllTil = k => { tom(); rekke.slice(0, rekke.length - k).forEach(m => setMatch(m, 1, 1, false)); };
      fyllTil(runde); await simulateEmpty();
      ut.enRunde = {n: runde, fri: lastTypicalDiagnostics.fri, lenke: encodeScenario().includes('~')};
      fyllTil(runde + 1); await simulateEmpty();
      ut.merEnn = {n: runde + 1, fri: lastTypicalDiagnostics.fri};
      // Én kamp igjen (Moss-Kongsvinger i bildet fra 1.10., ellers den siste
      // kampen): 200 trykk med fast frø per trykk gir alle tre utfallene.
      const mk = rekke.find(m => m.home === 'Moss' && m.away === 'Kongsvinger') || rekke[rekke.length - 1];
      tom(); rekke.filter(m => m !== mk).forEach(m => setMatch(m, 1, 1, false));
      const tell = {H: 0, U: 0, B: 0}; let friAlle = true;
      for (let i = 0; i < 200; i++) {
        const frø = Math.imul(i + 1, 2654435761) >>> 0;
        Math.random = () => frø / 4294967296;
        let kall; try { kall = simulateEmpty(); } finally { Math.random = ekteRandom; }
        await kall;
        friAlle = friAlle && lastTypicalDiagnostics.fri;
        tell[utfall(mk)]++;
      }
      ut.enKamp = {kamp: `${mk.home}-${mk.away}`, tell, fri: friAlle};
      tom();
      return ut;
    });
    const h = t2.hele;
    check(`"Simuler tomme kamper", hele resten (${h.n} kamper): toleransen er to standardavvik (${h.tol} mot 2 x ${h.sd})`,
      !h.fri && Math.abs(h.tol / (2 * h.sd) - 1) < 0.03, JSON.stringify(h));
    check(`og en sesong mellom ett og to standardavvik godtas på første forsøk: frø ${h.seed}, ${h.faktisk} overraskelser mot ${h.forventet} forventet`,
      !!h.seed && h.lenke, JSON.stringify(h));
    check(`én runde igjen (${t2.enRunde.n} kamper): fri trekning, og lenken har resultatene`, t2.enRunde.fri === true && !t2.enRunde.lenke, JSON.stringify(t2.enRunde));
    check(`${t2.merEnn.n} kamper igjen: filteret`, t2.merEnn.fri === false, JSON.stringify(t2.merEnn));
    const tk = t2.enKamp.tell;
    check(`én kamp igjen (${t2.enKamp.kamp}), 200 trykk på "Simuler tomme kamper": H ${tk.H}, U ${tk.U}, B ${tk.B}`,
      tk.H > 0 && tk.U > 0 && tk.B > 0 && t2.enKamp.fri, JSON.stringify(t2.enKamp));
    await pg.close();
  };
  // ---- "Før kampen var den" fra tabellen før avspark (7.10.2026) ----
  // Det siste bildet i history.json før kampstart, og endringen regnet fra
  // det. Kongsvinger etter Moss-Kongsvinger: 56 % før, +6 (ikke forventningen
  // 52 % og +10). Bildet fra 1.10. har bare ett bilde, tatt etter lagenes
  // siste kamp, så testen legger inn bilder med kjente tall.
  //   node tests/regression.js --bare forkampen
  const forKampen = async () => {
    setGroup('Forrige kamp: "Før kampen var den" er tabellen før avspark');
    const obosUrl = base.replace('/eliteserien/', '/obos/');
    const pg = await open(1400, 900, obosUrl);
    await settle(pg);
    const r = await pg.evaluate(async () => {
      const ut = {fil: LEAGUE.historyFile, lastet: Array.isArray(HISTORIKK) ? HISTORIKK.length : null};
      const ekte = HISTORIKK, ekteGrunnlag = GRUNNLAG;
      // Et lag med en spilt kamp, en sone og tall fra før avspark.
      let t = null, m = null, z = null;
      for (const lag of TEAMS) {
        const k = sisteKampFor(lag), sone = qaTargetZone(lag);
        if (k && !matches.includes(k) && k.time && sone && preKickProbs(k.home, k.away)) { t = lag; m = k; z = sone; break; }
      }
      if (!t) return {...ut, feil: 'fant ikke et lag'};
      const start = osloDateTimeToMs(m.date, m.time);
      const iso = ms => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
      const naaPct = Math.round(z.pct * 100);
      // Før kampen 6 prosentpoeng under tallet nå (eller over, nær 100 %).
      const foerPct = naaPct >= 10 ? naaPct - 6 : naaPct + 6;
      const bilde = (tid, p) => ({date: m.date, updated: iso(tid), teams: {[t]: {[z.key]: p}}});
      const svar = async () => { FORRIGE_DATA.clear(); const d = await qaLastMatchData(t); return {d, tekst: await qaLastMatch(t)}; };
      ut.lag = t; ut.kamp = `${m.home}-${m.away} ${m.date} ${m.time}`; ut.naa = naaPct; ut.foer = foerPct;
      try {
        // 1. Et bilde to timer før avspark og ett etter: det før gjelder.
        HISTORIKK = [bilde(start - 2 * 3600e3, (foerPct + 0.2) / 100), bilde(start + 2 * 3600e3, 0.999)];
        let a = await svar();
        ut.tabell = {basis: a.d.basis, pp: a.d.pp, foerP: a.d.foer, tekst: a.tekst.split('\n')[0]};
        ut.tabell.linje = qaLastMatchLine(t, {...forrigeKampRad(a.d), foer: a.d.foer, naa: a.d.tableP}).html;
        ut.tabell.rad = forrigeKampRad(a.d);
        // 2. Bare et bilde ETTER avspark: ingen bilde før kampen, forventningen.
        HISTORIKK = [bilde(start + 60e3, (foerPct + 0.2) / 100)];
        a = await svar();
        ut.etter = {basis: a.d.basis, pp: a.d.pp, ventet: a.d.expected == null ? null : naaPct - Math.round(a.d.expected * 100)};
        // 3. Bildet ett minutt før avspark gjelder.
        HISTORIKK = [bilde(start - 60e3, (foerPct + 0.2) / 100)];
        a = await svar();
        ut.minuttFoer = {basis: a.d.basis, pp: a.d.pp};
        // 4. Det SISTE bildet før avspark, ikke det første.
        HISTORIKK = [bilde(start - 5 * 86400e3, 0.01), bilde(start - 3600e3, (foerPct + 0.2) / 100), bilde(start - 3 * 86400e3, 0.99)];
        a = await svar();
        ut.siste = {pp: a.d.pp, foerP: a.d.foer};
        const ekteLm = LASTMATCH;
        // 5b. Sjansen lagret i prekick-raden ved avspark går foran bildet i
        // history.json (7.10.2026), og svaret sier "Før kampen ga siden".
        const ekteP = PREKICK, pk = `${LEAGUE.season}|${m.home}|${m.away}`;
        const foerPk = naaPct >= 20 ? naaPct - 12 : naaPct + 12;
        PREKICK = Object.assign({}, ekteP || {}, {[pk]: {...((ekteP || {})[pk] || {H: 0.4, U: 0.3, B: 0.3, kilde: 'odds+modell'}), frosset: true, stamp: iso(start - 30 * 60e3),
          sjanser: {[t]: {[z.key]: (foerPk + 0.2) / 100}}}});
        a = await svar();
        ut.avspark = {basis: a.d.basis, pp: a.d.pp, foerP: a.d.foer, foerPk, tekst: a.tekst};
        GRUNNLAG = null;
        LASTMATCH = {teams: {[t]: forrigeKampRad(a.d)}};
        ut.avspark.lagret = !!lagretForrige(t, m, z.key);
        LASTMATCH = {teams: {[t]: {...forrigeKampRad(a.d), basis: 'tabell', foer: 0.5}}};
        ut.avspark.lagretTabell = !!lagretForrige(t, m, z.key);
        LASTMATCH = ekteLm; GRUNNLAG = ekteGrunnlag;
        // Uten sjanser i raden: history.json som reserve.
        PREKICK = Object.assign({}, ekteP || {}, {[pk]: {...((ekteP || {})[pk] || {H: 0.4, U: 0.3, B: 0.3, kilde: 'odds+modell'}), frosset: true}});
        a = await svar();
        ut.avspark.utenSjanser = a.d.basis;
        PREKICK = ekteP;
        // 5. Lagrede rader: med et bilde før kampen gjelder bare en rad målt mot
        // tabellen; en eldre rad målt mot forventningen gjelder ikke.
        GRUNNLAG = null;
        const rad = forrigeKampRad(a.d);
        LASTMATCH = {teams: {[t]: rad}};
        ut.lagret = {tabell: !!lagretForrige(t, m, z.key)};
        LASTMATCH = {teams: {[t]: {...rad, basis: 'forventning', foer: null, expected: 0.5}}};
        ut.lagret.gammel = !!lagretForrige(t, m, z.key);
        HISTORIKK = null;
        ut.lagret.gammelUtenHistorikk = !!lagretForrige(t, m, z.key);
        LASTMATCH = ekteLm; GRUNNLAG = ekteGrunnlag;
        // 6. Med et scenario fylt inn: forventningen, også når bildet finnes.
        HISTORIKK = [bilde(start - 3600e3, (foerPct + 0.2) / 100)];
        const annen = matches.find(k => isEmpty(k) && k.home !== t && k.away !== t);
        setMatch(annen, 1, 0, false);
        mcStraks = true; render();
        await new Promise(res => { const v = () => (lastMCFinal && lastMCScenarioKey === qaScenarioKey()) ? res() : setTimeout(v, 50); v(); });
        a = await svar();
        ut.scenario = {basis: a.d.basis};
        setMatch(annen, null, null, false);
        mcStraks = true; render();
        await new Promise(res => { const v = () => (lastMCFinal && lastMCScenarioKey === qaScenarioKey()) ? res() : setTimeout(v, 50); v(); });
      } finally { HISTORIKK = ekte; GRUNNLAG = ekteGrunnlag; FORRIGE_DATA.clear(); }
      return ut;
    });
    check(`OBOS: history.json hentes (${r.fil}, ${r.lastet} bilde(r) i bildet fra 1.10.)`, r.fil === 'data/history.json' && r.lastet >= 1, JSON.stringify(r).slice(0, 200));
    const n = Math.abs(r.naa - r.foer), verb = r.naa > r.foer ? 'økte' : 'senket';
    check(`${r.lag} (${r.kamp}): «… ${verb} … med ${n} prosentpoeng, til ${r.naa} %. Før kampen var den ${r.foer} %.» fra bildet før avspark`,
      r.tabell && r.tabell.basis === 'tabell' && Math.abs(r.tabell.pp) === n
      && r.tabell.tekst.includes(`${verb} `) && r.tabell.tekst.includes(` med ${n} prosentpoeng, til ${r.naa} %. Før kampen var den ${r.foer} %.`),
      JSON.stringify(r.tabell));
    check('lagboks-linja sier det samme tallet', r.tabell && r.tabell.linje.includes(`>${n}</b> prosentpoeng`), r.tabell && r.tabell.linje);
    check('raden til lastmatch.json: basis «tabell», foer fra bildet, pp som svaret',
      r.tabell && r.tabell.rad.basis === 'tabell' && Math.abs(r.tabell.rad.foer - (r.foer + 0.2) / 100) < 1e-6 && r.tabell.rad.pp === r.tabell.pp,
      JSON.stringify(r.tabell && r.tabell.rad));
    check('bare et bilde etter avspark: forventningen, som før', r.etter.basis === 'forventning' && r.etter.pp === r.etter.ventet, JSON.stringify(r.etter));
    check('et bilde ett minutt før avspark gjelder', r.minuttFoer.basis === 'tabell' && Math.abs(r.minuttFoer.pp) === n, JSON.stringify(r.minuttFoer));
    check('det siste bildet før avspark gjelder, ikke et eldre eller et etter', Math.abs(r.siste.pp) === n && Math.abs(r.siste.foerP - (r.foer + 0.2) / 100) < 1e-6, JSON.stringify(r.siste));
    check('lagret rad: målt mot tabellen gjelder; en eldre rad målt mot forventningen gjelder ikke når bildet finnes, men gjør det uten historikk',
      r.lagret.tabell && !r.lagret.gammel && r.lagret.gammelUtenHistorikk, JSON.stringify(r.lagret));
    check('med et scenario fylt inn: forventningen, også når bildet finnes', r.scenario.basis === 'forventning', JSON.stringify(r.scenario));
    const av = r.avspark, nA = Math.abs(r.naa - av.foerPk);
    check(`sjansen lagret ved avspark (prekick.json) går foran history.json: «Før kampen var den ${av.foerPk} %», ${nA} prosentpoeng`,
      av.basis === 'avspark' && Math.abs(av.pp) === nA && av.tekst.includes(`Før kampen var den ${av.foerPk} %.`), JSON.stringify(av).slice(0, 400));
    check('svaret sier «Før kampen ga siden <lag> N % sjanse», ikke «Modellen ga»',
      new RegExp(`Før kampen ga siden ${r.lag} \\d+ % sjanse`).test(av.tekst) && !/Modellen ga/.test(av.tekst), av.tekst.split('\n\n')[1]);
    check('lagret rad målt mot sjansen ved avspark gjelder; en rad målt mot history.json gjelder ikke da', av.lagret && !av.lagretTabell, JSON.stringify(av));
    check('uten sjanser i prekick-raden: history.json som reserve', av.utenSjanser === 'tabell', JSON.stringify(av));
    await pg.close();
    // Eliteserien henter også history.json.
    for (const [url, navn, fil] of [[base, 'Eliteserien', 'data/history.json']]) {
      const p2 = await open(1400, 900, url);
      await settle(p2);
      const x = await p2.evaluate(async () => {
        const t = TEAMS.find(l => { const k = sisteKampFor(l); return k && !matches.includes(k) && qaTargetZone(l) && preKickProbs(k.home, k.away); });
        const d = t ? await qaLastMatchData(t) : null;
        return {fil: LEAGUE.historyFile, historikk: Array.isArray(HISTORIKK), basis: d && d.basis, lag: t};
      });
      // Testsiden bruker aldri history.json (sjansen ved avspark fra sin egen
      // prekick.json, ellers forventningen).
      check(`${navn}: historyFile ${fil}${fil ? ', lastet' : ', ingen historikk'} (${x.lag}: ${x.basis})`,
        x.fil === fil && x.historikk === !!fil && (fil || x.basis !== 'tabell') && ['forventning', 'avspark', 'tabell'].includes(x.basis), JSON.stringify(x));
      await p2.close();
    }
  };
  // ---- "Simuler på nytt" i en blandet runde (7.10.2026) ----
  // Knappen vises når ingen kamper i runden er tomme og minst én er simulert,
  // også når noen er fylt inn for hånd; bare de simulerte trekkes på nytt.
  // Og forsvinner (eller skjules) det trykkede elementet, holder siden plassen
  // for blokken det sto i.
  //   node tests/regression.js --bare blandet
  // Stempelet (10.10.2026): en feilet sjekk vises aldri for besøkende. Den
  // står i status.json og går til varslingen. Før sto "Siste automatiske
  // sjekk feilet" i rødt på alle tre sidene.
  const stempel = async () => {
    setGroup('Stempelet: en feilet sjekk vises aldri for besøkende');
    for (const side of ['eliteserien', 'obos']) {
      const url = base.replace('/eliteserien/', `/${side}/`);
      for (const ok of [false, true]) {
        const status = {last_checked: '2026-10-10T16:00:29+00:00', ok,
          ...(ok ? {} : {error: '1 kritisk(e) avvik mellom terminlisten og kalenderfeeden: Rosenborg-Start', revisjon_avvik: 1})};
        const pg = await browser.newPage();
        pg.on('pageerror', e => errors.push(`${url} (status ok=${ok}): ${e.message}`));
        let spurt = 0;
        await pg.setRequestInterception(true);
        pg.on('request', req => {
          if (/\/data\/status\.json(?:\?|$)/.test(req.url())) { spurt++;
            return req.respond({status: 200, contentType: 'application/json', body: JSON.stringify(status)}); }
          req.continue();
        });
        await pg.setViewport({width: 1400, height: 900});
        await pg.goto(url, {waitUntil: 'networkidle0'});
        await pg.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true', {timeout: 120000});
        if (ok) await pg.waitForFunction(() => /sjekk/i.test(document.querySelector('.stamp').textContent), {timeout: 20000}).catch(() => {});
        else await new Promise(r => setTimeout(r, 1500));
        const s = await pg.evaluate(() => { const el = document.querySelector('.stamp');
          return {tekst: el.textContent, warn: !!el.querySelector('.warn'), html: el.innerHTML}; });
        if (ok) check(`${side}: ok=true gir sjekkteksten i stempelet (status.json hentet ${spurt} gang)`,
          spurt > 0 && /Sist sjekket|Neste sjekk/.test(s.tekst), s.tekst);
        else check(`${side}: ok=false gir ingen "feilet", ingen rød tekst og ingen sjekktekst (status.json hentet ${spurt} gang)`,
          spurt > 0 && !/feilet/i.test(s.tekst) && !s.warn && !/sjekk/i.test(s.tekst), s.tekst);
        await pg.close();
      }
    }
  };
  // DEN FASTE TESTEN (16.10.2026): seier, uavgjort og tap vektet med
  // utfallssjansene skal gi tallet nå, innenfor støyen. Før låste svarene én
  // stilling (Glimt-Kristiansund 10.10.: 6-0), og «seier» bommet med opptil
  // 3,5 prosentpoeng. Nå låses utfallet, og stillingen trekkes per sesong.
  // På Eliteserien og OBOS, med grunnlagsfilen (100 000 sesonger):
  //   (a) hvert lags neste kamp og (b) alle kampene i neste runde for hvert lag
  //       og hver åpne sone («Heie på», «Hvilke kamper betyr mest»), med svar
  //       fra filen; (c) «Hva betydde forrige kamp»: de tre utfallene vektet,
  //       mot samme stilling med kampen åpen (regnet på siden, 100 000).
  // Grensen er 3 standardfeil per tall (uavhengige trekk; frøet er felles, så
  // den er romslig). Og innbyrdes oppgjør i simuleringen: to lag helt likt
  // rangeres etter kampene mellom dem, ikke ved loddtrekning.
  //   node tests/regression.js --bare samsvar
  const samsvar = async () => {
    setGroup('Seier, uavgjort og tap vektet med utfallssjansene gir tallet nå (den faste testen)');
    const forrige = GRUNNLAG_MODUS;
    GRUNNLAG_MODUS = {};
    try {
      for (const side of ['eliteserien', 'obos']) {
        const pg = await open(1400, 900, base.replace('/eliteserien/', `/${side}/`));
        await pg.waitForFunction('typeof GRUNNLAG_STATUS!=="undefined" && GRUNNLAG_STATUS!=="venter"', {timeout: 120000});
        const r = await pg.evaluate(async (medForrige) => {
          const {P0, G0, F0, open, openMatches, oddsOverride, scenarioKey} = buildQaOpen();
          const nr = qaNextRoundMatches(openMatches);
          const pFor = m => { const [lh, la] = rateFor(m.home, m.away); return outcome(lh, la); };
          const se = (p, h, u, b, base, N) => Math.sqrt((p.H * p.H * h * (1 - h) + p.U * p.U * u * (1 - u) + p.B * p.B * b * (1 - b) + base * (1 - base)) / N);
          const ut = {status: GRUNNLAG_STATUS, neste: [], runde: [], forrige: [], fraFil: true, ib: {}, foer: [], utenFoer: 0, avtrykk: null};
          // Uten filen ville alt blitt regnet på siden med 100 000 sesonger (for
          // tregt): da stopper testen her, med en tydelig feil. Filene i
          // tests/data må regnes på nytt når koden i simuleringen endres.
          if (GRUNNLAG_STATUS !== 'i bruk') return ut;
          for (const team of TEAMS) {
            for (const key of ZONE_KEYS.filter(k => LEAGUE.zones[k])) {
              const zone = qaZoneByKey(team, key);
              if (!zone || zone.pct < 0.01 || zone.pct > 0.99) continue;
              const tasks = [{id: 'base', idx: -1, score: null}];
              nr.list.forEach(m => { const idx = openMatches.indexOf(m);
                tasks.push({id: idx + ':H', idx, utfall: 'H'}, {id: idx + ':U', idx, utfall: 'U'}, {id: idx + ':B', idx, utfall: 'B'}); });
              const res = await runZoneTasks({mu: MODEL.mu, H: MODEL.H, k: FORM_K, ...simStilling(open),
                P0: Array.from(P0), G0: Array.from(G0), F0: Array.from(F0), open, oddsOverride,
                N: GRUNNLAG_N, ti: TI[team], zone, seed: hashStr(scenarioKey + '|impact')}, tasks, null, 'samsvar');
              if (res.sesonger !== GRUNNLAG_N) ut.fraFil = false;
              for (const m of nr.list) {
                const idx = openMatches.indexOf(m), p = pFor(m), h = res[idx + ':H'].prob, u = res[idx + ':U'].prob, b = res[idx + ':B'].prob, b0 = res.base.prob;
                const rad = {lag: team, sone: key, kamp: `${m.home}-${m.away}`, bom: p.H * h + p.U * u + p.B * b - b0, se: se(p, h, u, b, b0, res.sesonger)};
                ut.runde.push(rad);
                if ((m.home === team || m.away === team) && qaTargetZone(team).key === key) ut.neste.push(rad);
              }
            }
            // (c) Forrige kamp: alternativene og det faktiske utfallet, vektet, mot kampen åpen.
            const zone = qaTargetZone(team), m = lastPlayedFor(team);
            if (!medForrige || !zone || !m || zone.pct < 0.01 || zone.pct > 0.99) continue;
            const alt = forrigeOppgaver(m, P0, G0, F0), over = alt[0].over;
            const faktisk = m.hg > m.ag ? 'H' : m.hg < m.ag ? 'B' : 'U';
            const tasks = [{id: 'aapen', idx: -1, score: null, over}, ...alt,
                           {id: `f:${m.home}|${m.away}:${faktisk}`, q: faktisk, idx: 0, utfall: faktisk, over}];
            const res = await runZoneTasks({mu: MODEL.mu, H: MODEL.H, k: FORM_K, ...simStilling(open),
              P0: Array.from(P0), G0: Array.from(G0), F0: Array.from(F0), open, oddsOverride,
              N: GRUNNLAG_N, ti: TI[team], zone, seed: hashStr(scenarioKey + '|samsvar')}, tasks, null, 'samsvar-forrige');
            const [lh, la] = over.oddsOverride[0], p = outcome(lh, la), id = q => `f:${m.home}|${m.away}:${q}`;
            // Målratene for den gjenåpnede kampen er fra før avspark: de gir
            // sjansene ved avspark (preKickProbs), ikke modellens sjanser nå.
            const pk = preKickProbs(m.home, m.away);
            if (pk) ut.foer.push({kamp: `${m.home}-${m.away}`, avvik: Math.max(Math.abs(p.H - pk.H), Math.abs(p.B - pk.B)),
                                  naa: (o => Math.max(Math.abs(o.H - pk.H), Math.abs(o.B - pk.B)))(outcome(...rateFor(m.home, m.away)))});
            else ut.utenFoer++;
            const h = res[id('H')].prob, u = res[id('U')].prob, b = res[id('B')].prob, b0 = res.aapen.prob;
            ut.forrige.push({lag: team, sone: zone.key, kamp: `${m.home}-${m.away}`, bom: p.H * h + p.U * u + p.B * b - b0, se: se(p, h, u, b, b0, res.sesonger)});
          }
          // Sjansene ved avspark står i grunnlagsfilens avtrykk for hver oppgave i forrige kamp.
          if (medForrige) {
            const f = grunnlagInndata(GRUNNLAG_N).oppgaver.filter(o => String(o[0]).startsWith('f:'));
            ut.avtrykk = {n: f.length, fire: f.filter(o => o.length === 4).length, medFoer: f.filter(o => Array.isArray(o[3]) && o[3].length === 3).length};
          }
          // Innbyrdes oppgjør i simuleringen: lag 0 og 1 står helt likt i hver sesong
          // (ingen åpne kamper); lag 0 vant innbyrdes. Gull for lag 0: 1 med, 0,5 uten.
          const n = TEAMS.length, nuller = () => new Array(n).fill(0);
          const Pl = TEAMS.map((_, i) => i < 2 ? 50 : 40 - i), IB = {p: new Array(n * n).fill(0), g: new Array(n * n).fill(0), f: new Array(n * n).fill(0)};
          IB.p[0 * n + 1] = 3; IB.g[0 * n + 1] = 1; IB.f[0 * n + 1] = 1; IB.g[1 * n + 0] = -1;
          const lik = {mu: MODEL.mu, H: MODEL.H, k: 0, att: nuller(), con: nuller(), ha: nuller(), hc: nuller(),
            P0: Pl, G0: TEAMS.map(() => 0), F0: TEAMS.map(() => 30), open: [], oddsOverride: [], N: 4000, ti: 0,
            zone: {key: 'gull', lo: 1, hi: 1, dir: 'front'}, seed: 7};
          const medIB = await runZoneTasks({...lik, innbyrdes: IB}, [{id: 'base', idx: -1, score: null}], null, 'samsvar-ib1');
          const utenIB = await runZoneTasks(lik, [{id: 'base', idx: -1, score: null}], null, 'samsvar-ib2');
          ut.ib = {med: medIB.base.prob, uten: utenIB.base.prob};
          return ut;
        }, true);
        const verst = rader => rader.reduce((v, x) => Math.abs(x.bom) / x.se > Math.abs(v.bom) / v.se ? x : v, {bom: 0, se: 1});
        const vis = (rader, navn) => { const v = verst(rader), u = rader.filter(x => Math.abs(x.bom) > 3 * x.se);
          return [u.length === 0, `${navn}: ${rader.length} tall, største ${(100 * v.bom).toFixed(2)} pp (${(Math.abs(v.bom) / v.se).toFixed(1)} SE, ${v.lag || ''} ${v.kamp || ''})`,
                  u.slice(0, 4).map(x => `${x.lag} ${x.sone} ${x.kamp}: ${(100 * x.bom).toFixed(2)} pp`).join('; ')]; };
        check(`${side}: grunnlagsfilen er i bruk og svarene kommer fra den`, r.status === 'i bruk' && r.fraFil, `${r.status} ${r.fraFil}`);
        if (r.status !== 'i bruk') { await pg.close(); continue; }
        for (const [rader, navn] of [[r.neste, 'neste kamp'], [r.runde, 'neste runde, alle lag og åpne soner'],
                                     [r.forrige, 'forrige kamp']]) {
          const [ok, tekst, detalj] = vis(rader, navn);
          check(`${side}: ${tekst}, alle innenfor 3 SE`, ok && rader.length > 0, detalj);
        }
        {
          const verstF = r.foer.reduce((v, x) => x.avvik > v.avvik ? x : v, {avvik: 0});
          const ulike = r.foer.filter(x => x.naa > 0.01).length;
          check(`${side}: forrige kamp regnes med målratene fra før avspark: ${r.foer.length} kamper med sjanser ved avspark gir dem tilbake innenfor 0,005 (største ${verstF.avvik.toFixed(4)}, ${verstF.kamp || ''}); ${ulike} av dem skiller seg over 1 prosentpoeng fra modellen nå`,
            r.foer.length > 0 && verstF.avvik <= 0.005 && ulike > 0, JSON.stringify(r.foer.slice(0, 4)));
          check(`${side}: sjansene ved avspark står i grunnlagsfilens avtrykk (${r.avtrykk && r.avtrykk.medFoer} av ${r.avtrykk && r.avtrykk.n} oppgaver i forrige kamp)`,
            !!r.avtrykk && r.avtrykk.n > 0 && r.avtrykk.fire === r.avtrykk.n && r.avtrykk.medFoer > 0, JSON.stringify(r.avtrykk));
        }
        check(`${side}: innbyrdes oppgjør i simuleringen: to lag helt likt rangeres etter kampene mellom dem (${r.ib.med} med, ${r.ib.uten.toFixed(3)} uten)`,
          r.ib.med === 1 && Math.abs(r.ib.uten - 0.5) < 0.05, JSON.stringify(r.ib));
        await pg.close();
      }
    } finally { GRUNNLAG_MODUS = forrige; }
  };
  // AVGJORT, MED BEGRUNNELSE (19.10.2026). Før svarte "Hvorfor er X så godt
  // som sikret ...?" bare med konklusjonen. Nå fra tabellen: plassen,
  // avstanden til grenseplassen, kampene igjen og hvor mange lag som må forbi.
  // Lagene som telles, er bare de som kan nå laget (eller som laget kan nå)
  // på flest mulige poeng, og tre eller færre nevnes ved navn.
  //   safe/out:   "Det er matematisk avgjort.", ingen prosent; out sier hvem
  //               som alt har flere poeng enn lagets maks
  //   safe~/out~: "under 1 % av simuleringene", ikke "matematisk"
  // De andre svarene har konklusjonen først. På begge ligaene: (a) alle
  // avgjorte lag og soner i bildet, (b) bunnlaget taper til det ikke lenger
  // kan unngå kvalik (out i bunnsonen), og (c) konkurrenter som møter
  // hverandre: nok lag kan nå laget hver for seg, men Workeren (ytterpunkter)
  // finner at de ikke kan ta poengene samtidig. Da skal svaret si det (hver
  // for seg, tar poeng fra hverandre, verste/beste plass), ikke telle som om det
  // fortsatt var mulig. Scenarioet i (c): alle kampene unntatt de R siste
  // rundene fylt med simulateTypicalAsync(frø), funnet med et søk 19.10.:
  // Aalesund (safe) i Eliteserien og Moss (out, topp 6) i OBOS.
  //   node tests/regression.js --bare avgjort
  const AVGJORT_SCENARIO = {eliteserien: {R: 2, fro: 3}, obos: {R: 2, fro: 6}};
  const avgjort = async () => {
    setGroup('Avgjort: svaret begrunner med tabellen (safe, safe~, out, out~, og konkurrenter som møter hverandre)');
    const ORD = ['null', 'én', 'to', 'tre', 'fire', 'fem', 'seks', 'sju', 'åtte', 'ni', 'ti', 'elleve', 'tolv'];
    const tall = n => n <= 12 ? ORD[n] : String(n), lagTall = n => n === 1 ? 'ett' : tall(n);
    const stor = t => t.charAt(0).toUpperCase() + t.slice(1);
    const merker = pg => pg.waitForFunction('lastYtterSig===badgeSignatureOf(compute().rows, matches.filter(isEmpty).map(m=>[m.home,m.away]))', {timeout: 60000});
    // Alle avgjorte lag og soner på siden nå, med lagene som teller.
    const hent = pg => pg.evaluate(async () => {
      const {rows} = compute(), y = ytterNaa(), ut = [];
      for (const [i, row] of rows.entries()) {
        for (const key of ZONE_KEYS.filter(k => LEAGUE.zones[k])) {
          const z = qaZoneByKey(row.name, key), st = z && qaSettled(row.name, z);
          if (!st || st.kind === 'done') continue;
          qaWhyZoneOverride = key;
          let label, svar;
          try { label = qaWhyLabel(row.name); svar = await qaWhy(row.name); } finally { qaWhyZoneOverride = null; }
          // Null av N (23.11.2026): det motsatte skjedde ikke i én eneste sesong.
          const d = lastMC[row.name]; let sp = 0; for (let k = 0; k < st.b; k++) sp += d[k];
          const null0 = (st.kind === 'safe~' ? 1 - sp : st.kind === 'out~' ? sp : 1) * lastMCN < 0.5;
          ut.push({lag: row.name, key, kind: st.kind, label, svar, pos: i + 1, b: st.b, pts: row.pts, max: row.max, null0, N: lastMCN,
            antForan: i, antBak: rows.length - i - 1, verst: y[row.name].verst, best: y[row.name].best,
            jagere: rows.slice(i + 1).filter(x => x.max >= row.pts).map(x => x.name),
            naabare: rows.slice(0, i).filter(x => x.pts <= row.max).map(x => x.name),
            utenfor: rows.slice(0, i).filter(x => x.pts > row.max).map(x => x.name),
            medKonklusjon: qaSettledText(row.name, z, st, true)});
        }
      }
      return ut;
    });
    // Lagene i lista: ved navn når de er tre eller færre, ellers "av de N ...".
    const nevnt = (svar, liste, alleHvor, ellers) => liste.length <= 3 ? liste.every(n => svar.includes(n))
      : svar.includes(`de ${tall(liste.length)} ${alleHvor ? 'lagene ' + alleHvor : ellers}`);
    const konkurrenter = x => x.kind === 'safe' ? x.jagere.length >= x.b - x.pos + 1 : x.kind === 'out' && x.utenfor.length < x.b;
    const feilI = x => {
      const feil = [];
      if (!x.svar.startsWith(`${x.lag} ligger på ${x.pos}. plass med `)) feil.push('begynner ikke med plassen');
      if (/undefined|NaN|\[object|null/.test(x.svar + x.label)) feil.push('undefined/NaN');
      // Ingen setning begynner med et tall i siffer, og ett av få lag heter "enten ... eller".
      if (/(^|\. )\d/.test(x.svar)) feil.push('en setning begynner med siffer');
      if (/\bett av lagene\b/.test(x.svar)) feil.push('«ett av lagene» i stedet for «enten ... eller»');
      if (!x.medKonklusjon.endsWith(x.svar) || x.medKonklusjon === x.svar) feil.push('konklusjonen står ikke først i de andre svarene');
      const mat = x.kind === 'safe' || x.kind === 'out';
      if (mat && (!x.svar.endsWith('Det er matematisk avgjort.') || /%/.test(x.svar))) feil.push('matematisk: uten «Det er matematisk avgjort.» eller med prosent');
      // Så godt som avgjort: "under 1 %", eller når det motsatte skjedde i 0 av
      // N sesonger, at det ikke skjedde i noen av dem (23.11.2026).
      const ingenTxt = `i noen av de ${String(x.N).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} simuleringene.`;
      if (!mat && x.null0 && (!new RegExp(`(skjedde ikke|slo ikke feil) ${ingenTxt.replace(/\./g, '\\.')}$`).test(x.svar) || /under 1 %|matematisk/.test(x.svar))) feil.push('så godt som, 0 av N: uten «skjedde ikke i noen av de N simuleringene»');
      if (!mat && !x.null0 && (!/(skjer|slår feil) i under 1 % av simuleringene\.$/.test(x.svar) || /matematisk/.test(x.svar))) feil.push('så godt som: uten «under 1 % av simuleringene»');
      const lab = {safe: `Hvorfor er ${x.lag} `, 'safe~': `Hvorfor er ${x.lag} så godt som `, out: `Hvorfor kan ${x.lag} ikke lenger `,
                   'out~': `Hvorfor har ${x.lag} så godt som ingen mulighet til å `}[x.kind];
      if (!x.label.startsWith(lab)) feil.push(`spørsmålet: ${x.label}`);
      if (x.kind === 'safe~' && x.pos <= x.b && !nevnt(x.svar, x.jagere, x.jagere.length === x.antBak ? 'bak' : null, `lagene som kan nå ${x.pts} poeng`))
        feil.push(`de ${x.jagere.length} lagene som kan nå laget, er ikke nevnt rett`);
      if (x.kind === 'out~' && x.pos > x.b && !nevnt(x.svar, x.naabare, x.naabare.length === x.antForan ? 'foran' : null, 'lagene de kan nå'))
        feil.push(`de ${x.naabare.length} lagene laget kan nå, er ikke nevnt rett`);
      if (konkurrenter(x)) {
        if (!/hver for seg/.test(x.svar) || !/tar poeng fra hverandre/.test(x.svar)) feil.push('konkurrentene: uten «hver for seg» og «tar poeng fra hverandre»');
        if (x.kind === 'safe' && !(x.verst <= x.b && x.svar.includes(`i verste fall ende på ${x.verst}. plass`))) feil.push(`konkurrentene: verste plass ${x.verst}`);
        if (x.kind === 'out' && !(x.best > x.b && x.svar.includes(`i beste fall ende på ${x.best}. plass`))) feil.push(`konkurrentene: beste plass ${x.best}`);
      } else if (x.kind === 'out') {
        const ok = x.utenfor.length <= 3 ? x.utenfor.every(n => x.svar.includes(n)) && x.svar.includes(' har allerede ')
          : x.svar.includes(x.utenfor.length > 12 ? `Av de ${tall(x.antForan)} lagene foran har ${x.utenfor.length} allerede mer enn ${x.max} poeng.`
                          : `${stor(tall(x.utenfor.length))} av de ${tall(x.antForan)} lagene foran har allerede mer enn ${x.max} poeng.`);
        if (!ok) feil.push(`de ${x.utenfor.length} lagene som alt har mer enn ${x.max} poeng, er ikke nevnt rett`);
        if (/hver for seg/.test(x.svar)) feil.push('«hver for seg» uten at konkurrentene møter hverandre');
      } else if (x.kind === 'safe') {
        if (!x.svar.includes(`Det må ${lagTall(x.b - x.pos + 1)} til`)) feil.push('safe: hvor mange som må forbi');
        if (/hver for seg/.test(x.svar)) feil.push('«hver for seg» uten at konkurrentene møter hverandre');
      }
      return feil;
    };
    const vurder = (side, hvor, alle) => {
      const typer = ['safe', 'safe~', 'out', 'out~'].map(k => `${k} ${alle.filter(x => x.kind === k).length}`).join(', ');
      const gale = alle.map(x => ({x, feil: feilI(x)})).filter(r => r.feil.length);
      alle.filter(x => x.kind.endsWith('~')).forEach(x => nullSett.add(x.null0 ? '0 av N' : 'under 1 %'));
      check(`${side}, ${hvor}: ${alle.length} avgjorte lag og soner (${typer}), alle begrunnet fra tabellen`, alle.length > 0 && !gale.length,
        gale.slice(0, 3).map(r => `${r.x.lag} ${r.x.key} ${r.x.kind}: ${r.feil.join('; ')}: ${r.x.svar}`).join(' | '));
    };
    const sett = new Set(), nullSett = new Set();
    for (const side of ['eliteserien', 'obos']) {
      const url = base.replace('/eliteserien/', `/${side}/`);
      // (a) bildet slik det er
      let pg = await open(1400, 900, url);
      await settle(pg); await merker(pg);
      const a = await hent(pg);
      vurder(side, 'bildet', a);
      a.forEach(x => sett.add(x.kind));
      // (b) bunnlaget taper kamp for kamp til det ikke lenger kan unngå kvalik
      const bunn = await pg.evaluate(() => compute().rows.slice(-1)[0].name);
      let ute = null;
      for (let n = 1; n <= 30 && !ute; n++) {
        const fortsatt = await pg.evaluate(t => {
          document.getElementById('autoFillToggle').checked = false;
          const m = matches.find(x => isEmpty(x) && (x.home === t || x.away === t));
          if (!m) return false;
          setMatch(m, m.home === t ? 0 : 2, m.home === t ? 2 : 0); render(); return true;
        }, bunn);
        if (!fortsatt) break;
        await merker(pg);
        ute = await pg.evaluate(t => { const z = qaZoneByKey(t, 'kvalik'), st = z && qaSettled(t, z); return st && st.kind === 'out'; }, bunn) ? n : null;
      }
      const b = (await hent(pg)).filter(x => x.lag === bunn && x.key === 'kvalik' && x.kind === 'out');
      check(`${side}: ${bunn} taper ${ute} kamper og kan ikke lenger unngå kvalik`, !!ute && b.length === 1, `${ute}`);
      if (b.length) vurder(side, `${bunn} etter ${ute} tap`, b);
      await pg.close();
      // (c) konkurrenter som møter hverandre
      const sc = AVGJORT_SCENARIO[side];
      pg = await open(1400, 900, url);
      await settle(pg);
      await pg.evaluate(async (R, fro) => {
        document.getElementById('autoFillToggle').checked = false;
        const maxR = Math.max(...matches.map(m => m.round));
        await simulateTypicalAsync(matches.filter(m => isEmpty(m) && m.round <= maxR - R), fro);
        render();
      }, sc.R, sc.fro);
      await merker(pg);
      const c = (await hent(pg)).filter(konkurrenter);
      check(`${side}: med alt unntatt de ${sc.R} siste rundene fylt (frø ${sc.fro}) er ${c.length} lag avgjort fordi konkurrentene møter hverandre (${c.map(x => `${x.lag} ${x.key} ${x.kind}`).join(', ')})`,
        c.length > 0, '');
      if (c.length) vurder(side, 'konkurrenter som møter hverandre', c);
      c.forEach(x => sett.add(x.kind + ' konkurrenter'));
      await pg.close();
    }
    check(`alle fire tilfellene er prøvd (${[...sett].sort().join(', ')})`, ['safe', 'safe~', 'out', 'out~'].every(k => sett.has(k)), '');
    check(`så godt som avgjort: både «under 1 %» og 0 av N er prøvd (${[...nullSett].sort().join(', ')})`, nullSett.size === 2, '');
  };
  // TRE TILSTANDER I "SPØR OM TABELLEN" (19.10.2026). Før valgte qaTargetZone
  // første sone over 5 % og falt tilbake på kvalik, også når kvalik var
  // avgjort: Brann fikk tre like svar om kvalik. Nå bygger valget på
  // matStatus (qaRetninger): opp er den matematisk åpne sonen foran der
  // utfallet er mest åpent, ned er 13. plass eller bedre så lenge den ikke er
  // matematisk avgjort.
  //   1  begge åpne, regel 1 (sjansen for det minst sannsynlige utfallet i
  //      den mest åpne retningen er over 5 %, 20.10.2026): som 2 for den, og
  //      "Hvorfor" om den andre retningen først under Flere spørsmål
  //   1  regel 2 (5 % eller mindre, Brann): "Hva må", "Hvorfor" og "Hvilke
  //      kamper betyr mest" øverst; "Hva må" og kampene følger den mest åpne
  //      retningen, "Hvorfor" den andre, og de tre svarene er ulike
  //   2  én åpen: de vanlige spørsmålene, alle om den
  //   3  midtsone: "Hvilken plass ender X på?", "Hvem kjemper X mot om
  //      plassene?" og "Hvilken kamp blir vanskeligst" øverst, ingen spørsmål
  //      som bare kan svare med noe som er avgjort, og banneret spør om plassen
  // For alle lagene i bildet og i et scenario med alt unntatt de to siste
  // rundene fylt (frø 1), der noen lag havner i midtsonen. Svarene om plassen
  // og om hvem laget kjemper mot, prøves for hvert lag i midtsonen.
  //   node tests/regression.js --bare tilstander
  const tilstander = async () => {
    setGroup('Spør om tabellen: tre tilstander per lag (begge retninger åpne, én avgjort, midtsone)');
    const merker = pg => pg.waitForFunction('lastYtterSig===badgeSignatureOf(compute().rows, matches.filter(isEmpty).map(m=>[m.home,m.away]))', {timeout: 60000});
    const vurder = pg => pg.evaluate(async () => {
      const {rows} = compute(), y = ytterNaa(), feil = [], antall = {1: 0, 2: 0, 3: 0, regel1: 0, regel2: 0}, naer = p => Math.abs(p - 0.5);
      const b13 = LEAGUE.zones.kvalik.boundary;
      for (const [i, row] of rows.entries()) {
        const t = row.name, r = qaRetninger(t), f = m => feil.push(`${t}: ${m}`);
        antall[r.tilstand]++;
        // Retningene fra matStatus, ikke fra 5 %-grensen.
        const aapneOpp = ['gull', 'cl', 'europa'].filter(k => LEAGUE.zones[k]).map(k => qaZoneByKey(t, k)).filter(z => z && z.mat === 0);
        if (!!r.opp !== aapneOpp.length > 0 || (r.opp && aapneOpp.some(z => naer(z.pct) < naer(r.opp.pct)))) f('opp er ikke den mest åpne matematisk åpne sonen foran');
        if (!!r.ned !== (matStatus(t, 1, b13) === 0)) f('ned følger ikke matStatus for 13. plass');
        if (r.tilstand !== (r.opp && r.ned ? 1 : r.opp || r.ned ? 2 : 3)) f(`tilstand ${r.tilstand}`);
        const ids = qaSynligeSporsmal(t).map(q => q.id), topp = ids.slice(0, QA_TOP_N);
        const sone = rolle => (qaTargetZone(t, rolle) || {}).key;
        if (r.tilstand !== 1 && ids.includes('whyandre')) f('"Hvorfor" om den andre retningen utenfor tilstand 1');
        if (r.tilstand === 1) {
          const andre = r.aapnest === r.opp ? r.ned : r.opp;
          // Regel: sjansen for det minst sannsynlige utfallet i den mest åpne retningen.
          const p = r.aapnest === r.opp ? r.opp.pct : lastMC[t].slice(0, b13).reduce((a, x) => a + x, 0);
          const regel = Math.min(p, 1 - p) > 0.05 ? 1 : 2;
          antall[`regel${regel}`]++;
          if (r.regel !== regel || r.andre !== andre) f(`regel ${r.regel}, ventet ${regel}`);
          if (regel === 1) {
            if (topp.join() !== 'why,howto,keymatches' || ids[QA_TOP_N] !== 'whyandre') f(`regel 1, øverst: ${ids.slice(0, QA_TOP_N + 1)}`);
            if ([sone('howto'), sone('why'), sone()].some(k => k !== r.aapnest.key) || sone('whyandre') !== andre.key) f(`regel 1, sonene: why ${sone('why')}, andre ${sone('whyandre')}`);
            if (qaWhyLabel(t, 'whyandre') === qaWhyLabel(t)) f('regel 1: de to "Hvorfor" er like');
          } else {
            if (topp.join() !== 'howto,why,keymatches' || ids.includes('whyandre')) f(`regel 2, øverst: ${topp}`);
            if (sone('howto') !== r.aapnest.key || sone() !== r.aapnest.key || sone('why') !== andre.key) f(`regel 2, sonene: howto ${sone('howto')}, why ${sone('why')}, kampene ${sone()}`);
          }
        } else if (r.tilstand === 2) {
          if (topp.join() !== 'why,howto,keymatches') f(`øverst: ${topp}`);
          if ([sone('howto'), sone('why'), sone()].some(k => k !== r.aapnest.key)) f('sonene følger ikke den åpne retningen');
        } else {
          if (topp.join() !== 'range,rivals,hardest') f(`øverst: ${topp}`);
          if (ids.some(id => QA_BARE_SONE.has(id))) f(`spørsmål om noe avgjort: ${ids.filter(id => QA_BARE_SONE.has(id))}`);
          const lab = id => QA_QUESTIONS.find(q => q.id === id).label(t);
          if (lab('range') !== `Hvilken plass ender ${t} på?` || lab('rivals') !== `Hvem kjemper ${t} mot om plassene?`) f('spørsmålsteksten');
          // Plassen: matematisk laveste og høyeste, mest sannsynlige fra simuleringene.
          const d = lastMC[t], mode = d.indexOf(Math.max(...d)) + 1, svar = qaRange(t);
          if (y[t].verst === y[t].best ? !svar.includes(`ender på ${y[t].best}. plass uansett`)
              : !(svar.includes(`ende fra ${y[t].best}. til ${y[t].verst}. plass`) && svar.includes(`Oftest blir det ${mode}. plass`))) f(`plassen: ${svar}`);
          // Spennet (22.11.2026): ikke når det er hele det matematiske spennet,
          // eller når én plass har 90 % eller mer.
          const sp = svar.match(/ender de mellom (\d+)\. og (\d+)\. plass/);
          if (sp && (+sp[1] === y[t].best && +sp[2] === y[t].verst || d[mode - 1] >= 0.9)) f(`plassen, spennet sier ikke noe nytt: ${svar}`);
          // Hvem den kjemper mot: lagene som fortsatt kan bytte plass (qaCanCross).
          const kan = rows.filter(x => x.name !== t && qaCanCross(row, x)), sv = await qaRivals(t);
          if (!sv.startsWith(`${t} ligger på ${i + 1}. plass med `)) f(`kjemper: ${sv}`);
          if (!kan.length ? !sv.includes('ingen lag kan lenger bytte plass') : !kan.every(x => sv.includes(x.name) || /I alt kan /.test(sv))) f(`kjemper, lagene: ${sv}`);
        }
      }
      return {feil, antall};
    });
    const sett = {1: 0, 2: 0, 3: 0, regel1: 0, regel2: 0};
    for (const side of ['eliteserien', 'obos']) {
      const url = base.replace('/eliteserien/', `/${side}/`);
      const pg = await open(1400, 900, url);
      await settle(pg); await merker(pg);
      for (const [hvor, R] of [['bildet', 0], ['alt unntatt de to siste rundene fylt (frø 1)', 2]]) {
        if (R) {
          await pg.evaluate(async R => {
            document.getElementById('autoFillToggle').checked = false;
            const maxR = Math.max(...matches.map(m => m.round));
            await simulateTypicalAsync(matches.filter(m => isEmpty(m) && m.round <= maxR - R), 1);
            render();
          }, R);
          await settle(pg); await merker(pg);
        }
        const v = await vurder(pg);
        [1, 2, 3].forEach(k => { sett[k] += v.antall[k]; });
        sett.regel1 += v.antall.regel1; sett.regel2 += v.antall.regel2;
        check(`${side}, ${hvor}: tilstand 1 for ${v.antall[1]} (regel 1: ${v.antall.regel1}, regel 2: ${v.antall.regel2}), 2 for ${v.antall[2]} og 3 for ${v.antall[3]} lag; retningene, sonene og spørsmålene stemmer for alle`,
          !v.feil.length, v.feil.slice(0, 4).join(' | '));
        // Banneret og de tre øverste svarene for ett lag i hver tilstand.
        const valg = await pg.evaluate(() => [[1, 1], [1, 2], [2, null], [3, null]].map(([k, g]) =>
          (compute().rows.find(r => { const x = qaRetninger(r.name); return x.tilstand === k && x.regel === g; }) || {}).name).filter(Boolean));
        for (const lag of valg) {
          await pg.select('#teamSelect', lag);
          await settle(pg);
          const b = await pg.evaluate(async t => {
            const r = qaRetninger(t), el = document.getElementById('qaHighlight');
            const qs = qaSynligeSporsmal(t);
            const topp = qs.slice(0, QA_TOP_N).filter(q => q.id !== 'keymatches').concat(qs.filter(q => q.id === 'whyandre'));
            const svar = [];
            for (const q of topp) svar.push(await q.run(t, () => {}));
            return {tilstand: r.tilstand, regel: r.regel, banner: el.textContent, qid: el.dataset.qid, svar,
              forventet: r.tilstand === 3 ? `Hvilken plass ender ${t} på?` : r.regel === 2 ? QA_QUESTIONS.find(q => q.id === 'howto').label(t) : null};
          }, lag);
          check(`${side}, ${hvor}: ${lag} (tilstand ${b.tilstand}${b.regel ? `, regel ${b.regel}` : ''}): banneret «${b.banner}», og svarene øverst er ulike og uten feil`,
            (!b.forventet || b.banner === b.forventet) && new Set(b.svar).size === b.svar.length
              && b.svar.every(s => s.length > 20 && !/undefined|NaN|\[object|^Klarte ikke/.test(s)), JSON.stringify(b).slice(0, 600));
        }
      }
      await pg.close();
    }
    check(`alle tre tilstandene og begge reglene er prøvd (1: ${sett[1]}, regel 1: ${sett.regel1}, regel 2: ${sett.regel2}, 2: ${sett[2]}, 3: ${sett[3]} lag)`,
      sett[1] > 0 && sett[2] > 0 && sett[3] > 0 && sett.regel1 > 0 && sett.regel2 > 0, '');
  };
  // GOOGLE (20.10.2026). Forsiden videresender bare den som har vært her før
  // (tk:sisteLiga); førstegangsbesøk og søkemotorer ser oversikten. Ligasidene
  // har tabellen med tall og sjanser i HTML-en (regionene STATISK-*, skrevet
  // av lag_grunnlag.js): uten JavaScript står den der med "Oppdatert ...",
  // og med JavaScript tar render() over og fjerner merknaden.
  //   node tests/regression.js --bare statisk
  const statisk = async () => {
    setGroup('Google: forsiden videresender bare kjente, og tabellen står i HTML-en');
    const rot = base.replace('/eliteserien/', '/');
    const forside = async (siste, hash = '') => {
      const pg = await browser.newPage();
      await pg.goto(rot + '?velg', {waitUntil: 'domcontentloaded'});
      await pg.evaluate(s => { localStorage.clear(); if (s) localStorage.setItem('tk:sisteLiga', s); }, siste);
      await pg.goto(rot + hash, {waitUntil: 'networkidle0'});
      await new Promise(r => setTimeout(r, 300));
      const ut = await pg.evaluate(() => ({sti: location.pathname + location.hash, h1: (document.querySelector('h1') || {}).textContent || ''}));
      await pg.close();
      return ut;
    };
    const f0 = await forside(null), fo = await forside('obos'), fe = await forside('eliteserien'), fx = await forside('tull'), fh = await forside(null, '#team=Brann');
    check(`forsiden: førstegangsbesøk blir på oversikten (${f0.sti}, «${f0.h1.trim()}»)`, f0.sti === '/' && f0.h1.trim().length > 0, JSON.stringify(f0));
    check(`forsiden: med tk:sisteLiga videresendes kjente til ligaen (obos: ${fo.sti}, eliteserien: ${fe.sti}); ukjent verdi blir på oversikten (${fx.sti})`,
      fo.sti === '/obos/' && fe.sti === '/eliteserien/' && fx.sti === '/', JSON.stringify({fo, fe, fx}));
    check(`forsiden: gamle delte lenker (#team=...) går fortsatt til Eliteserien (${fh.sti})`, fh.sti === '/eliteserien/#team=Brann', JSON.stringify(fh));
    // Delingsbildet (23.10.2026): og:image og twitter:image peker på sidens
    // eget bilde (<side>/og.png), som finnes, er 1200 x 630 og under 25 KB.
    const bildeFeil = async (sti, og, tw) => {
      const vent = `https://tabellkalkulator.no${sti}og.png`;
      if (og !== vent || tw !== vent) return `meta ${og} ${tw}`;
      try {
        const r = await fetch(new URL(`${sti}og.png`, base).href), b = Buffer.from(await r.arrayBuffer());
        if (r.status !== 200 || b.length < 24 || b.readUInt32BE(16) !== 1200 || b.readUInt32BE(20) !== 630 || b.length >= 25 * 1024) return `bilde ${r.status} ${b.length} B`;
      } catch (e) { return `bilde ${e.message}`; }
      return null;
    };
    for (const side of ['eliteserien', 'obos']) {
      const url = base.replace('/eliteserien/', `/${side}/`);
      // Uten JavaScript: det søkemotorer og alle uten JS ser.
      const uten = await browser.newPage();
      await uten.setJavaScriptEnabled(false);
      await uten.goto(url, {waitUntil: 'domcontentloaded'});
      const u = await uten.evaluate(() => {
        const rader = [...document.querySelectorAll('#tbl tbody tr')];
        return {rader: rader.length, lag: rader.map(r => r.dataset.team), tall: rader.map(r => [...r.querySelectorAll('td.odds')].map(td => td.textContent)),
          poeng: rader.map(r => (r.querySelector('td.pts') || {}).textContent), note: (document.getElementById('oppdatertLinje') || {}).textContent || '',
          oppsummering: !!document.querySelector('#oppsummering, .oppsummering, #bunntekst'),
          kort: Object.fromEntries(['gull', 'europa', 'ned'].map(k => [k, [...document.querySelectorAll(`.card[data-card="${k}"] .card-list li`)].map(li => [
            (li.querySelector('.card-team') || {}).textContent, (li.querySelector('.card-pct') || {}).textContent])])),
          seAlle: [...document.querySelectorAll('#summaryCards a.card-link')].map(a => a.getAttribute('href')),
          kol: ['gull', 'europa', 'kvalik', 'ned'].map(k => document.getElementById(k + 'Header')).filter(Boolean).map(th => th.textContent.trim()), tittel: document.title};
      });
      await uten.close();
      // Det samme som tekster.json (lag_sider.py skriver tabellen fra den): lag,
      // poeng og sjanser i samme rekkefølge, lest fra filen i repoet.
      const tk = JSON.parse(fs.readFileSync(path.join(ROOT, side, 'data', 'tekster.json'), 'utf8')).tabell.rader;
      // Sonekolonnene (7.12.2026): Eliteserien har Kvalik, OBOS tre som før.
      const tkKol = JSON.parse(fs.readFileSync(path.join(ROOT, side, 'data', 'tekster.json'), 'utf8')).tabell.kolonner.map(k => k.key);
      const kolVent = side === 'eliteserien' ? ['gull', 'europa', 'kvalik', 'ned'] : ['gull', 'europa', 'ned'];
      check(`${side}: sonekolonnene i tekster.json er ${kolVent.join(', ')}`, JSON.stringify(tkKol) === JSON.stringify(kolVent), JSON.stringify(tkKol));
      check(`${side}: tabellen uten JavaScript er den i tekster.json (lag, poeng og sjanser)`,
        JSON.stringify(u.lag) === JSON.stringify(tk.map(r => r.lag)) && JSON.stringify(u.poeng) === JSON.stringify(tk.map(r => r.poeng_vist))
          && JSON.stringify(u.tall) === JSON.stringify(tk.map(r => tkKol.map(k => r.sjanser[k].vist))), JSON.stringify({u: u.lag.slice(0, 3), tk: tk.slice(0, 3).map(r => r.lag)}));
      // Bunnteksten nederst (fra 20.10.2026; før oppsummeringen øverst): tallene
      // er de samme som i tabellen i tekster.json, med «Oppdatert».
      const tkHel = JSON.parse(fs.readFileSync(path.join(ROOT, side, 'data', 'tekster.json'), 'utf8'));
      const oppsFeil = (tekst, ventetKamp) => {
        const f = [];
        for (const r of tkHel.tabell.rader) {
          const esc = r.lag.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
          for (const m of tekst.matchAll(new RegExp(`${esc} \\(?(\\S+)\u00a0%`, 'g')))
            if (!Object.values(r.sjanser).some(s => s.vist === `${m[1]} %`)) f.push(`${r.lag} ${m[1]} %`);
        }
        if (!/Oppdatert \d+\. \S+ \d{4} kl\. \d\d\.\d\d\./.test(tekst)) f.push('uten «Oppdatert»');
        if (ventetKamp && tkHel.viktigste && !tekst.includes(tkHel.viktigste.banner)) f.push('uten rundens viktigste kamp');
        return f;
      };
      const opsU = await (async () => { const pu = await browser.newPage(); await pu.setJavaScriptEnabled(false);
        await pu.goto(base.replace('/eliteserien/', '/'), {waitUntil: 'domcontentloaded'});
        const f = await pu.evaluate(s => { const p = [...document.querySelectorAll('p.naa')]; return p.map(x => x.textContent); }, side);
        await pu.close(); return {forside: f}; })();
      // Ligasiden (20.10.2026): ingen oppsummeringssetning; boksene har tallene
      // fra tabellen i tekster.json, og «Se alle →» i toppsonen og nedrykk går
      // til spørsmålssidene.
      // Etter sesongen (10.11.2026): en linje uten lag («Ingen kamp om
      // plassene») er riktig, og 0 % i kortet er det samme som «–» i tabellen.
      const kortFeil = Object.entries(u.kort).flatMap(([k, li]) => !li.length ? [`${k} tom`]
        : li.filter(([lag]) => lag != null).filter(([lag, pst]) => { const r = tkHel.tabell.rader.find(x => x.lag === lag), v = (pst || '').replace(/\u00a0/g, ' ');
            return !r || (r.sjanser[k].vist !== v && !(r.sjanser[k].vist === '–' && v === '0 %')); })
          .map(([lag, pst]) => `${k}: ${lag} ${pst}`));
      const sider = ({eliteserien: ['hvem-vinner', 'hvem-rykker-ned'], obos: ['hvem-rykker-opp', 'hvem-rykker-ned']})[side];
      check(`${side}: uten JavaScript har ligasiden ingen oppsummering, boksene har tallene fra tekster.json, og «Se alle →» går til ${sider.join(' og ')}`,
        !u.oppsummering && !kortFeil.length && JSON.stringify(u.seAlle) === JSON.stringify(sider.map(s => `/${side}/${s}/`)), JSON.stringify({kortFeil, seAlle: u.seAlle}));
      const fsTekst = opsU.forside[side === 'eliteserien' ? 0 : 1] || '';
      check(`forsiden: uten JavaScript står den korte oppsummeringen for ${side}, med de samme tallene`, fsTekst.length > 30 && !oppsFeil(fsTekst, false).length,
        oppsFeil(fsTekst, false).join('; ') + ' ' + fsTekst.slice(0, 80));
      check(`${side}: uten JavaScript står tabellen med ${u.rader} lag, poeng og ${kolVent.length} sjanser per lag, overskriftene (${u.kol.join(', ')}) og «${u.note.slice(0, 45)}...»`,
        u.rader === 16 && new Set(u.lag).size === 16 && u.poeng.every(p => /^\*?\d+$/.test(p)) && u.tall.every(t => t.length === kolVent.length && t.every(x => /%|–/.test(x)))
          && u.kol.length === kolVent.length && u.kol.every(k => k.length > 1) && /^Oppdatert \d+\. \S+ \d{4} kl\. \d\d\.\d\d, [\d\u00a0 ]+ simulerte sesonger\.$/.test(u.note), JSON.stringify(u).slice(0, 400));
      // Spørsmålssidene (fase 2): uten JavaScript står svaret med de samme
      // tallene som tabellen i tekster.json, «Hvorfor» for hvert aktuelt lag,
      // tabellutsnittet og kampene; med JavaScript ingen JS-feil, og lenkene
      // fra ligasiden og forsiden finnes.
      // Etter siste runde (terminlisten uten uspilte kamper) er det ingen kamper å vise.
      const sesongFerdig = JSON.parse(fs.readFileSync(path.join(ROOT, side, 'data', 'fixtures.json'), 'utf8'))
        .every(r => r.matches.every(m => m.played));
      for (const [sti, sone] of ({eliteserien: [['hvem-vinner', 'gull'], ['hvem-rykker-ned', 'nedrykk']], obos: [['hvem-rykker-opp', 'gull'], ['hvem-rykker-ned', 'nedrykk']]})[side] || []) {
        const sideUrl = base.replace('/eliteserien/', `/${side}/${sti}/`);
        const sp = tkHel.sporsmal[sone];
        const pu = await browser.newPage(); await pu.setJavaScriptEnabled(false);
        await pu.goto(sideUrl, {waitUntil: 'domcontentloaded'});
        const s = await pu.evaluate(() => ({h1: document.querySelector('h1').textContent, svar: document.querySelector('.svar').textContent,
          h2: [...document.querySelectorAll('h2')].map(h => h.textContent), h3: [...document.querySelectorAll('h3')].map(h => h.textContent), utsnitt: [...document.querySelectorAll('.utsnitt tbody tr')].map(tr => tr.children[1].textContent),
          dato: (document.querySelector('.dato') || {}).textContent || '', kamper: document.querySelectorAll('.kamper li').length,
          lenker: [...document.querySelectorAll('a')].map(a => a.getAttribute('href')),
          og: (document.querySelector('meta[property="og:image"]') || {}).content, tw: (document.querySelector('meta[name="twitter:image"]') || {}).content}));
        await pu.close();
        const sFeil = oppsFeil(s.svar + ' ' + s.dato.replace('Sjansene er', ''), false);
        // Sonen avgjort før sesongslutt (7.12.2026): ingen kamper betyr noe.
        // Da står ikke «Kampene som avgjør», og svaret sier hvem som har plassene.
        const avgjortLag = sp.lag.filter(x => (tkHel.tabell.rader.find(r => r.lag === x.lag) || {sjanser: {}}).sjanser[sp.kolonne]?.avgjort === 1).map(x => x.lag);
        const avgjortUtenKamper = s.kamper === 0 && avgjortLag.length === sp.lag.length && avgjortLag.length > 0
          && !s.h2.includes('Kampene som avgjør') && !s.h3.some(h => h.startsWith('Kampene som betyr mest')) && avgjortLag.every(x => s.svar.includes(x));
        const bF = await bildeFeil(`/${side}/${sti}/`, s.og, s.tw);
        check(`${side}/${sti}: delingsbildet er sidens eget (og:image og twitter:image), 1200 x 630 og under 25 KB`, !bF, bF || '');
        check(`${side}/${sti}: uten JavaScript svarer siden med lag og prosent som i tekster.json («${s.svar.slice(0, 60)}...»), «Hvorfor» for ${sp.lag.length} lag, tabellutsnittet og ${s.kamper} kamper`,
          /^Hvem /.test(s.h1) && !sFeil.length && sp.lag.every(x => s.h3.includes(x.sporsmal)) && sp.lag.every(x => s.utsnitt.includes(x.lag))
            && (s.kamper > 0 || sesongFerdig || avgjortUtenKamper) && s.lenker.includes(`/${side}/`), JSON.stringify({sFeil, h1: s.h1, h3: s.h3.slice(0, 3)}));
        // Regelsvarene (20.10.2026): synlige uten JavaScript, med plassene fra
        // tekster.json «regler» (LEAGUE) i svaret.
        const regelSp = ({eliteserien: {'hvem-rykker-ned': ['Hvor mange rykker ned fra Eliteserien?', 'Når avsluttes Eliteserien?']},
          obos: {'hvem-rykker-opp': ['Hvor mange rykker opp fra OBOS-ligaen?', 'Hvordan fungerer kvaliken?'],
                 'hvem-rykker-ned': ['Hvor mange rykker ned fra OBOS-ligaen?', 'Hvordan fungerer kvaliken?']}})[side][sti] || [];
        if (regelSp.length) {
          const rg = tkHel.regler, ned = rg.soner.nedrykk, opp = rg.soner.gull;
          const pr = await (async () => { const pu = await browser.newPage(); await pu.setJavaScriptEnabled(false);
            await pu.goto(sideUrl, {waitUntil: 'domcontentloaded'});
            const x = await pu.evaluate(sp => sp.map(q => { const h = [...document.querySelectorAll('h3')].find(e => e.textContent === q);
              const p = h && h.nextElementSibling; return p && p.tagName === 'P' && p.offsetHeight > 0 ? p.textContent.replace(/\u00a0/g, ' ') : null; }), regelSp);
            await pu.close(); return x; })();
          const forste = sti === 'hvem-rykker-opp' ? `nummer ${opp.lo} og ${opp.hi}` : `nummer ${ned.lo} og ${ned.hi}`;
          const tallOk = pr[0] && pr[0].includes(forste) && pr[1] && (side === 'eliteserien' ? pr[1].includes(`runde ${rg.siste_runde}`) : pr[1].includes('Eliteserien'))
            && !pr.some(x => x && x.includes('2. divisjon'));
          check(`${side}/${sti}: uten JavaScript står regelsvarene (${regelSp.join(' og ')}) synlig, med plassene fra tekster.json`,
            pr.every(Boolean) && tallOk, JSON.stringify(pr).slice(0, 300));
        }
        const pj = await browser.newPage(); const jsFeil = []; pj.on('pageerror', e => jsFeil.push(e.message));
        await pj.goto(sideUrl, {waitUntil: 'networkidle0'}); await pj.close();
        const ligaLenke = await (async () => { const pl = await browser.newPage(); await pl.setJavaScriptEnabled(false);
          await pl.goto(url, {waitUntil: 'domcontentloaded'}); const a = await pl.evaluate(h => !!document.querySelector(`#summaryCards a[href="${h}"]`), `/${side}/${sti}/`);
          await pl.goto(base.replace('/eliteserien/', '/'), {waitUntil: 'domcontentloaded'}); const b = await pl.evaluate(h => !!document.querySelector(`p.naa a[href="${h}"]`), `/${side}/${sti}/`);
          await pl.close(); return a && b; })();
        check(`${side}/${sti}: med JavaScript ingen JS-feil, og siden er lenket fra ligasiden og forsiden`, !jsFeil.length && ligaLenke, jsFeil.join('; '));
      }
      // Lagsidene (fase 3): uten JavaScript står plassen og sjansene, tabell-
      // utsnittet med de samme tallene som tabellen på ligasiden (begge laget
      // fra tekster.json), svarene fra Spør om tabellen og kampene som er igjen,
      // og ligasiden lenker til alle i lista nederst. Med JavaScript: ingen
      // JS-feil, og «Følg <lag>» åpner ligasiden med laget valgt.
      const slug = s => s.toLowerCase().replace(/æ/g, 'ae').replace(/ø/g, 'o').replace(/å/g, 'a').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const nb = s => s.replace(/\u00a0/g, ' ');
      const ligaUten = u.lag.reduce((o, lag, i) => (o[lag] = u.tall[i].map(nb), o), {});
      const lagLenker = await (async () => { const pu = await browser.newPage(); await pu.setJavaScriptEnabled(false);
        await pu.goto(url, {waitUntil: 'domcontentloaded'});
        const l = await pu.evaluate(() => [...document.querySelectorAll('#lagsider a')].map(a => a.getAttribute('href'))); await pu.close(); return l; })();
      const lagFeil = [];
      for (const r of tkHel.tabell.rader) {
        const d = tkHel.lag[r.lag], sti = `/${side}/${slug(r.lag)}/`;
        const pu = await browser.newPage(); await pu.setJavaScriptEnabled(false);
        await pu.goto(base.replace('/eliteserien/', sti), {waitUntil: 'domcontentloaded'});
        const s = await pu.evaluate(() => ({h1: (document.querySelector('h1') || {}).textContent || '', tittel: document.title,
          svar: (document.querySelector('.svar') || {}).textContent || '',
          utsnitt: [...document.querySelectorAll('.utsnitt tbody tr')].map(tr => [...tr.children].map(td => td.textContent.trim())),
          h3: [...document.querySelectorAll('h3')].map(h => h.textContent), rest: [...document.querySelectorAll('ul.rest li')].map(li => li.textContent),
          lenker: [...document.querySelectorAll('a')].map(a => a.getAttribute('href')),
          og: (document.querySelector('meta[property="og:image"]') || {}).content, tw: (document.querySelector('meta[name="twitter:image"]') || {}).content,
          historikk: (document.querySelector('p.historikk') || {}).textContent || '', restprogram: (document.querySelector('p.restprogram') || {}).textContent || '',
          figurer: [...document.querySelectorAll('svg[role="img"]')].map(v => { const b = v.getBoundingClientRect(), id = (v.getAttribute('aria-labelledby') || '').split(' ');
            return {synlig: b.width > 100 && b.height > 40 && b.width <= 640, tekst: id.every(x => x && (document.getElementById(x) || {}).textContent),
              hist: !!v.closest('figure.hist')}; }),
          vanskeligst: document.querySelectorAll('ul.rest li.vanskeligst').length}));
        await pu.close();
        const f = [];
        // Lagsidene utvidet (23.10.2026): historikken som tekst, restprogrammet
        // med «Vanskeligst» merket i lista, og figurene synlige uten JavaScript
        // med tekstalternativ (title og desc).
        // Historikken: søyler fra fire punkter (uten teksten under), ellers tekst.
        // Uten åpen sone (alt avgjort, som Odd og Raufoss etter 25.10.2026, eller
        // sesongen ferdig) har lagsiden ingen historikk: samme regel som
        // _lagets_soner i scripts/lag_sider.py og failsafe-sjekken.
        const aapen = !tkHel.liga.ferdig && (d.soner || []).some(z => (z.avgjort === 0 && !['<1 %', '>99 %'].includes(z.vist)) || z.key === d.aapnest);
        const hRunder = (JSON.parse(fs.readFileSync(path.join(ROOT, side, 'data', 'sjansehistorikk.json'), 'utf8')).runder || []).filter(x => x.lag[r.lag]);
        const hp = hRunder.length;
        // En sone der alle de viste søylene (høyst åtte) er under 1 %, har ingen
        // figur, og uten noen igjen ingen seksjon (28.10.2026).
        const aapne = (d.soner || []).filter(z => z.avgjort === 0 && !['<1 %', '>99 %'].includes(z.vist));
        const harGraf = (aapne.length ? aapne : (d.soner || []).filter(z => z.key === d.aapnest))
          .some(z => hRunder.slice(-8).some(x => x.lag[r.lag][z.key] >= 0.005));
        if (!aapen ? (s.historikk || s.figurer.some(x => x.hist))
            : hp >= 4 ? (s.historikk || s.figurer.some(x => x.hist) !== harGraf) :!/^(Sjansen for .+ var .+ etter runde \d+|Etter runde \d+ var sjansen)/.test(s.historikk)) f.push(`historikk ${hp}${aapen ? '' : ' (ingen åpen sone)'}`);
        if (d.restprogram && (!s.restprogram.includes('motstanderne har i snitt') || s.vanskeligst !== 1)) f.push('restprogram');
        if (!s.figurer.length || !s.figurer.every(x => x.synlig && x.tekst)) f.push(`figurer ${JSON.stringify(s.figurer)}`);
        if (s.h1 !== s.tittel || !s.h1.startsWith(`${r.lag} ${tkHel.liga.sesong}: `)) f.push(`tittel «${s.h1}»`);
        if (!nb(s.svar).includes(`${r.plass}. plass`) || !nb(s.svar).includes(`${r.poeng} poeng`)) f.push(`svar «${s.svar.slice(0, 60)}»`);
        // Sjansene i første setning er de samme som sonene i tekster.json.
        const prosa = v => ({'>99 %': 'over 99 %', '<1 %': 'under 1 %'})[v] || v;
        for (const m of nb(s.svar).matchAll(/for (.+?) (?:er )?((?:over |under )?\d+ %)/g)) {
          const z = d.soner.find(x => x.navn === m[1]);
          if (!z || prosa(z.vist) !== m[2]) f.push(`sone ${m[1]} ${m[2]}`);
        }
        // Utsnittet: hvert lag har de samme sjansene som tabellen på ligasiden.
        for (const rad of s.utsnitt) if (JSON.stringify(rad.slice(4).map(nb)) !== JSON.stringify(ligaUten[rad[1]])) f.push(`utsnitt ${rad[1]} ${rad.slice(4).join('/')}`);
        if (!s.utsnitt.some(rad => rad[1] === r.lag)) f.push('laget mangler i utsnittet');
        const lov = new Set([...d.topp.map(q => q.sporsmal), d.plass.sporsmal, `Har ${r.lag} tatt flere eller færre poeng enn ventet?`]);
        if (s.h3.length < 2 || s.h3.some(h => !lov.has(h))) f.push(`spørsmål ${s.h3.join(' | ')}`);
        if (s.rest.length !== d.rest.length || d.rest.some((k, i) => !nb(s.rest[i] || '').includes(`Seier ${k.seier}`) || !(s.rest[i] || '').includes(k.motstander)))
          f.push(`kamper ${s.rest.length}/${d.rest.length}`);
        if (!s.lenker.includes(`/${side}/`) || !s.lenker.includes(`/${side}/#team=${encodeURIComponent(r.lag)}`)) f.push('lenker');
        if (!lagLenker.includes(sti)) f.push('ikke lenket fra ligasiden');
        const bF = await bildeFeil(sti, s.og, s.tw); if (bF) f.push(`delingsbilde: ${bF}`);
        if (f.length) lagFeil.push(`${r.lag}: ${f.join(', ')}`);
      }
      check(`${side}: uten JavaScript har alle ${tkHel.tabell.rader.length} lagsidene plassen og sjansene fra tekster.json, utsnittet med de samme tallene som ligasiden, svarene og kampene som er igjen, eget delingsbilde, og er lenket fra lista nederst på ligasiden`,
        tkHel.tabell.rader.length === 16 && !lagFeil.length, lagFeil.slice(0, 4).join('; '));
      for (const sti_ of [`/${side}/${slug(tkHel.tabell.rader[0].lag)}/`, `/${side}/hvem-rykker-ned/`]) {
        const tema = async (lagret, system) => {
          const pt = await browser.newPage();
          await pt.evaluateOnNewDocument(v => { try { localStorage.clear(); if (v) localStorage.setItem('theme', v); } catch (e) {} }, lagret);
          await pt.emulateMediaFeatures([{name: 'prefers-color-scheme', value: system}]);
          // Ved DOMContentLoaded: data-theme og bakgrunnen før noe annet har kjørt.
          await pt.evaluateOnNewDocument(() => document.addEventListener('DOMContentLoaded', () => {
            window.__tidlig = {tema: document.documentElement.dataset.theme || '', bg: getComputedStyle(document.body).backgroundColor}; }));
          await pt.goto(base.replace('/eliteserien/', sti_), {waitUntil: 'networkidle0'});
          const ut = await pt.evaluate(() => window.__tidlig);
          const knapp = await pt.evaluate(() => { const b = document.getElementById('themeToggle'); return !!b && !b.hidden; });
          await pt.click('#themeToggle');
          const etter = await pt.evaluate(() => ({tema: document.documentElement.dataset.theme, lagret: localStorage.getItem('theme'), bg: getComputedStyle(document.body).backgroundColor}));
          await pt.close();
          return {...ut, knapp, etter};
        };
        const morkLagret = await tema('dark', 'light'), systemMork = await tema(null, 'dark'), lysLagret = await tema('light', 'dark');
        const mork = bg => bg === 'rgb(10, 18, 32)', lys = bg => bg === 'rgb(238, 242, 247)';
        check(`${sti_}: lagret tema settes før siden tegnes (mørkt lagret i lyst system, lyst lagret i mørkt), systemets tema uten lagret valg, og månknappen bytter og lagrer`,
          morkLagret.tema === 'dark' && mork(morkLagret.bg) && morkLagret.knapp && morkLagret.etter.tema === 'light' && morkLagret.etter.lagret === 'light' && lys(morkLagret.etter.bg)
            && systemMork.tema === '' && mork(systemMork.bg) && systemMork.etter.tema === 'light'
            && lysLagret.tema === 'light' && lys(lysLagret.bg) && lysLagret.etter.lagret === 'dark',
          JSON.stringify({morkLagret, systemMork, lysLagret}).slice(0, 400));
      }
      for (const r of [tkHel.tabell.rader[0], tkHel.tabell.rader[6]]) {
        const pj = await browser.newPage(); const jsFeil = []; pj.on('pageerror', e => jsFeil.push(e.message));
        await pj.goto(base.replace('/eliteserien/', `/${side}/${slug(r.lag)}/`), {waitUntil: 'networkidle0'});
        await Promise.all([pj.waitForNavigation({waitUntil: 'load'}), pj.click('a.knapp')]);
        let valgt = '';
        try { await pj.waitForFunction(l => typeof SELECTED_TEAM !== 'undefined' && SELECTED_TEAM === l, {timeout: 60000}, r.lag); valgt = r.lag; }
        catch (e) { valgt = await pj.evaluate(() => typeof SELECTED_TEAM !== 'undefined' ? String(SELECTED_TEAM) : 'ukjent'); }
        const sti = await pj.evaluate(() => location.pathname);
        await pj.close();
        check(`${side}/${slug(r.lag)}: med JavaScript ingen JS-feil, og «Følg ${r.lag}» åpner ligasiden med laget valgt (${sti}, ${valgt})`,
          !jsFeil.length && sti === `/${side}/` && valgt === r.lag, jsFeil.join('; '));
      }
      // Med JavaScript: render() tar over, og «Oppdatert»-linja nederst står.
      const med = await open(1400, 900, url);
      await settle(med);
      const m = await med.evaluate(() => ({rader: document.querySelectorAll('#tbl tbody tr').length, note: (document.getElementById('oppdatertLinje') || {}).textContent || '',
        forst: (document.querySelector('#tbl tbody tr') || {dataset: {}}).dataset.team, sidenForst: compute().rows[0].name}));
      // Lagboksen (20.10.2026): under «Forrige kamp» står kjernen av
      // «Hvorfor»-svaret, fra svaret selv: svaret begynner med den.
      const lk = await med.evaluate(async () => {
        const sel = document.getElementById('teamSelect'), ut = [];
        for (const t of [0, 6, 12].map(i => compute().rows[i].name)) {
          sel.value = t; sel.dispatchEvent(new Event('change'));
          const t0 = Date.now(); let k = '';
          while (Date.now() - t0 < 60000) { k = (document.getElementById('lagKjerne') || {}).textContent || ''; if (k) break; await new Promise(r => setTimeout(r, 200)); }
          const hel = await qaWhy(t), box = document.getElementById('odds');
          const lm = box.querySelector('.lastmatch'), el = box.querySelector('.lag-kjerne'), mer = document.querySelector('.lagboks-kopi a.lag-mer');
          ut.push({t, k, ok: !!k && hel.startsWith(k), under: !!el && (!lm || !!(lm.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)),
            mer: !!mer && mer.textContent === `Mer om ${t} →` && mer.getAttribute('href') === `${LEAGUE.path}${lagSlug(t)}/` && mer.getBoundingClientRect().height > 0});
        }
        sel.value = ''; sel.dispatchEvent(new Event('change'));
        return ut;
      });
      check(`${side}: lagboksen har kjernen av «Hvorfor»-svaret under «Forrige kamp» (${lk.map(x => x.t).join(', ')}), og svaret begynner med den`,
        lk.length === 3 && lk.every(x => x.ok && x.under), JSON.stringify(lk).slice(0, 400));
      check(`${side}: lagboksen har «Mer om <lag> →» nederst, synlig, til lagsiden (${lk.map(x => x.t).join(', ')})`, lk.length === 3 && lk.every(x => x.mer), JSON.stringify(lk).slice(0, 300));
      await med.close();
      check(`${side}: med JavaScript tar tabellen over (${m.rader} rader, først ${m.forst}), og «Oppdatert»-linja står nederst`,
        m.rader === 16 && /^Oppdatert /.test(m.note) && m.forst === m.sidenForst, JSON.stringify(m));
      // Hoppet ved lasting (20.10.2026): det JS fyller, står i HTML-en
      // (tabellen og statiskeDeler()), så ingenting fra menyen ned til boksene
      // flytter seg eller endrer høyde når JS tar over. Siden uten JavaScript
      // lages av det JS viser her (testdataene), slik lag_sider.py gjør fra
      // tekster.json, og måles mot siden med JavaScript, på PC og mobil, uten
      // lag fulgt (et fulgt lag gir lagboksen, som ikke kan stå i HTML-en).
      const MAAL = ['#leagueTabs', '.pagehead', '.stamp', '#qaHighlight', '#tbl', '#legend', '#summaryCards'];
      const maal = pg => pg.evaluate(M => M.map(sel => { const e = document.querySelector(sel); if (!e) return null;
        const r = e.getBoundingClientRect(); return [Math.round(r.top + scrollY), Math.round(r.height)]; }), MAAL);
      const kildeSide = fs.readFileSync(path.join(ROOT, side, 'index.html'), 'utf8');
      for (const [b, h, navn] of [[1400, 900, 'PC'], [390, 844, 'mobil']]) {
        const pj = await browser.newPage(); await pj.evaluateOnNewDocument(() => { try { localStorage.clear(); } catch (e) {} });
        await pj.setViewport({width: b, height: h});
        await pj.goto(url, {waitUntil: 'networkidle0'});
        await settle(pj); await pj.evaluate(() => document.fonts.ready); await new Promise(r => setTimeout(r, 800));
        const etter = await maal(pj);
        const deler = await pj.evaluate(() => ({...statiskeDeler(), tabell: document.querySelector('#tbl tbody').innerHTML,
          kolonner: LEAGUE.cols.map(c => document.getElementById(kolHeaderId(c.key)).outerHTML).join('\n          ')}));
        await pj.close();
        const reg = {LIGAMENY: deler.ligameny, STEMPEL: deler.stempel, FORKLARING: deler.forklaring, KOLONNER: deler.kolonner, TABELL: deler.tabell,
          ...Object.fromEntries(Object.entries(deler.kort).map(([k, v]) => ['KORT' + k.toUpperCase(), v]))};
        const statiskHtml = kildeSide.replace(/(<!-- STATISK-([A-Z]+) -->)([\s\S]*?)(<!-- \/STATISK-\2 -->)/g, (m0, a, k, inn, z) => k in reg ? a + reg[k] + z : m0);
        const pu = await browser.newPage(); await pu.setJavaScriptEnabled(false); await pu.setViewport({width: b, height: h});
        await pu.setRequestInterception(true);
        pu.on('request', r => r.url() === url ? r.respond({status: 200, contentType: 'text/html; charset=utf-8', body: statiskHtml}) : r.continue());
        await pu.goto(url, {waitUntil: 'networkidle0'}); await pu.evaluate(() => document.fonts.ready);
        const foer = await maal(pu); await pu.close();
        const avvik = MAAL.map((s, i) => !foer[i] || !etter[i] || foer[i][0] !== etter[i][0] || foer[i][1] !== etter[i][1] ? `${s} ${JSON.stringify(foer[i])} -> ${JSON.stringify(etter[i])}` : null).filter(Boolean);
        check(`${side} ${navn}: ingenting fra menyen ned til boksene flytter seg eller endrer høyde når JS tar over`, !avvik.length, avvik.join('; '));
      }
    }
  };
  // Innbyrdes oppgjør i tabellen (16.10.2026, NFFs kampreglement § 5-3):
  // poeng, målforskjell, scorede mål, så en minitabell av kampene mellom lagene
  // som står helt likt (rangerTabell). På alle tre sidene: (a) regelen selv med
  // tre konstruerte tilfeller, (b) tabellen på siden er compute() sin
  // rekkefølge, og (c) to lag som står helt likt i dagens tabell, står i
  // minitabellens rekkefølge. Kjøres med resten av suiten, eller alene:
  //   node tests/regression.js --bare innbyrdes
  const innbyrdes = async () => {
    setGroup('Innbyrdes oppgjør i tabellen (kampreglementet § 5-3)');
    for (const side of ['eliteserien', 'obos']) {
      const url = base.replace('/eliteserien/', `/${side}/`);
      const pg = await browser.newPage();
      pg.on('pageerror', e => errors.push(`innbyrdes ${side}: ${e.message}`));
      await pg.setViewport({width: 1400, height: 900});
      await pg.goto(url, {waitUntil: 'networkidle0'});
      await pg.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true', {timeout: 120000});
      const r = await pg.evaluate(() => {
        const rad = (name, pts, gd, gf) => ({name, pts, gd, gf});
        const k = (home, away, hg, ag) => ({home, away, hg, ag});
        const navn = rows => rows.map(x => x.name).join(',');
        // To lag helt likt: B vant innbyrdes (2-0 og 1-1), og står over A selv om A kommer først alfabetisk.
        const to = navn(rangerTabell([rad('A', 50, 10, 40), rad('B', 50, 10, 40), rad('C', 60, 5, 30)],
          [k('A', 'B', 0, 2), k('B', 'A', 1, 1), k('A', 'C', 3, 0)]));
        // Tre lag helt likt, minitabellen: alle har 3 poeng innbyrdes; målforskjell innbyrdes avgjør (C +2, B 0, A -2).
        const tre = navn(rangerTabell([rad('A', 40, 0, 30), rad('B', 40, 0, 30), rad('C', 40, 0, 30)],
          [k('A', 'B', 1, 0), k('B', 'C', 1, 0), k('C', 'A', 3, 0)]));
        // Likt på poeng, men ulik målforskjell: innbyrdes teller IKKE (B slo A, men A har bedre målforskjell).
        const mf = navn(rangerTabell([rad('B', 40, 2, 30), rad('A', 40, 5, 30)], [k('A', 'B', 0, 1)]));
        // Helt likt også innbyrdes: navn.
        const navnet = navn(rangerTabell([rad('B', 40, 0, 30), rad('A', 40, 0, 30)], [k('A', 'B', 1, 1)]));
        // Dagens tabell: rekkefølgen på siden og alle par som står helt likt.
        const {rows} = compute();
        const dom = [...document.querySelectorAll('#tbl tbody tr .teamname .lg')].map(e => e.textContent.trim());
        const kamper = MATCHES.concat(matches.filter(m => m.hg != null && m.ag != null));
        const like = [], feil = [];
        for (let i = 0; i + 1 < rows.length; i++) {
          const a = rows[i], b = rows[i + 1];
          if (a.pts !== b.pts || a.gd !== b.gd || a.gf !== b.gf) continue;
          // Minitabellen for akkurat dette paret (en gruppe på to; større grupper er dekket av tilfellet over).
          const gr = rows.filter(x => x.pts === a.pts && x.gd === a.gd && x.gf === a.gf);
          const p = {}; gr.forEach(x => p[x.name] = [0, 0, 0]);
          kamper.forEach(m => { if (!p[m.home] || !p[m.away]) return; const h = p[m.home], w = p[m.away];
            h[1] += m.hg - m.ag; w[1] += m.ag - m.hg; h[2] += m.hg; w[2] += m.ag;
            if (m.hg > m.ag) h[0] += 3; else if (m.hg < m.ag) w[0] += 3; else { h[0]++; w[0]++; } });
          const x = p[a.name], y = p[b.name];
          const riktig = x[0] > y[0] || (x[0] === y[0] && (x[1] > y[1] || (x[1] === y[1] && (x[2] > y[2] || (x[2] === y[2] && a.name.localeCompare(b.name, 'no') <= 0)))));
          like.push(`${i + 1}. ${a.name} (${x.join('/')}) foran ${b.name} (${y.join('/')})`);
          if (!riktig) feil.push(`${a.name} foran ${b.name}, men minitabellen sier ${x.join('/')} mot ${y.join('/')}`);
        }
        return {to, tre, mf, navnet, rekke: navn(rows), dom: dom.join(','), like, feil};
      });
      check(`${side}: to lag helt likt rangeres etter innbyrdes oppgjør (B over A), ikke etter navn`, r.to === 'C,B,A', r.to);
      check(`${side}: tre lag helt likt rangeres etter minitabellen (målforskjell innbyrdes: C, B, A)`, r.tre === 'C,B,A', r.tre);
      check(`${side}: innbyrdes teller ikke før målforskjell og scorede mål`, r.mf === 'A,B', r.mf);
      check(`${side}: helt likt også innbyrdes gir navn`, r.navnet === 'A,B', r.navnet);
      check(`${side}: tabellen på siden står i compute() sin rekkefølge`, r.dom === r.rekke, `${r.dom} | ${r.rekke}`);
      check(`${side}: lag som står helt likt i dagens tabell, står i minitabellens rekkefølge (${r.like.length} par${r.like.length ? ': ' + r.like.join('; ') : ''})`,
        r.feil.length === 0, r.feil.join('; '));
      await pg.close();
    }
    // Det ekte tilfellet (tests/data/2026-10-16, før runde 24): Viking og
    // Bodø/Glimt står helt likt (53 poeng, +36, 56 scorede mål). Viking vant
    // innbyrdes 5-0 i april og skal stå først; før sto Bodø/Glimt først etter navn.
    const bilde = DATA_DAG;
    DATA_DAG = '2026-10-16';
    try {
      const pg = await browser.newPage();
      pg.on('pageerror', e => errors.push(`innbyrdes 16.10.: ${e.message}`));
      await pg.setViewport({width: 1400, height: 900});
      await pg.goto(base, {waitUntil: 'networkidle0'});
      await pg.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true', {timeout: 120000});
      const r = await pg.evaluate(() => ({
        dom: [...document.querySelectorAll('#tbl tbody tr .teamname .lg')].slice(0, 2).map(e => e.textContent.trim()),
        rader: compute().rows.slice(0, 2).map(x => `${x.name} ${x.pts} ${x.gd} ${x.gf}`),
        base: ['Viking', 'Bodø/Glimt'].map(n => basePos[n]),
        runde: (() => { const rr = computeAt(currentRoundIdx()); return rr.slice(0, 2).map(x => x.name); })()}));
      check('eliteserien 16.10.: Viking og Bodø/Glimt står helt likt (53, +36, 56)',
        r.rader.join('|') === 'Viking 53 36 56|Bodø/Glimt 53 36 56', r.rader.join(' | '));
      check('eliteserien 16.10.: Viking står først i tabellen på siden, i basePos og i tabellen for runden (innbyrdes 5-0)',
        r.dom.join(',') === 'Viking,Bodø/Glimt' && r.base.join(',') === '1,2' && r.runde.join(',') === 'Viking,Bodø/Glimt', JSON.stringify(r));
      await pg.close();
    } finally { DATA_DAG = bilde; }
  };
  const blandetRunde = async () => {
    setGroup('"Simuler på nytt" i en blandet runde, og plassen når knappen forsvinner');
    for (const [form, vp] of [['PC', {width: 1400, height: 900}],
                              ['mobil', {width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true}]]) {
      const pg = await browser.newPage();
      pg.on('pageerror', e => errors.push(`blandet ${form}: ${e.message}`));
      await pg.setViewport(vp);
      await pg.goto(base, {waitUntil: 'networkidle0'});
      await pg.addStyleTag({content: '*{overflow-anchor:none !important}'});
      const rolig = () => pg.waitForFunction(() => typeof lastMCFinal !== 'undefined' && lastMCFinal && lastMCScenarioKey === qaScenarioKey()
        && !document.getElementById('nmImpact').classList.contains('venter') && !plassHold, {timeout: 120000, polling: 50});
      await rolig();
      // En vanlig runde med minst fire åpne kamper: to fylles inn for hånd.
      const oppsett = await pg.evaluate(() => {
        const t = document.getElementById('autoFillToggle'); if (t.checked) t.click();
        const R = [...new Set(matches.filter(isEmpty).map(m => m.round))].find(r => {
          const g = matches.filter(m => kampGruppe(m) === `r${r}`); return g.length >= 4 && g.every(isEmpty); });
        const g = matches.filter(m => kampGruppe(m) === `r${R}`);
        setMatch(g[0], 3, 1); setMatch(g[1], 0, 0);
        mcStraks = true; render();
        return {R, n: g.length, egne: [g[0].id, g[1].id]};
      });
      await rolig();
      const sel = `.round-sim[data-round="${oppsett.R}"]`;
      const tilstand = () => pg.evaluate((s, R, egne) => {
        const b = document.querySelector(s), g = matches.filter(m => kampGruppe(m) === `r${R}`);
        return {tekst: b.textContent, vist: !b.hidden && b.getClientRects().length > 0, topp: b.getBoundingClientRect().top,
          egne: egne.map(id => { const m = matches.find(x => x.id === id); return `${m.hg}-${m.ag}${m.sim ? 's' : ''}`; }),
          sim: g.filter(m => m.sim).map(m => `${m.hg}-${m.ag}`).join(','), tomme: g.filter(isEmpty).length};
      }, sel, oppsett.R, oppsett.egne);
      await pg.evaluate(s => { const b = document.querySelector(s); window.scrollTo(0, b.getBoundingClientRect().top + scrollY - 250); }, sel);
      await new Promise(r => setTimeout(r, 300));
      const trykk = async () => { const box = await (await pg.$(sel)).boundingBox();
        if (form === 'mobil') await pg.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
        else await pg.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await new Promise(r => setTimeout(r, 30)); await rolig(); };
      const t0 = await tilstand();
      check(`${form}: runde ${oppsett.R} med to egne og ${oppsett.n - 2} tomme: «Simuler runden»`, t0.vist && t0.tekst === 'Simuler runden', JSON.stringify(t0));
      await trykk();
      const t1 = await tilstand();
      check(`${form}: etter trykket er runden blandet (egne og simulerte, ingen tomme): «Simuler på nytt» står, og knappen flyttet seg ikke (${(t1.topp - t0.topp).toFixed(1)} px)`,
        t1.vist && t1.tekst === 'Simuler på nytt' && t1.tomme === 0 && t1.egne.join() === '3-1,0-0' && Math.abs(t1.topp - t0.topp) <= 1, JSON.stringify(t1));
      const rader = []; let forrige = t1;
      for (let i = 0; i < 10; i++) { await trykk(); const t = await tilstand(); rader.push({flytt: t.topp - forrige.topp, t}); forrige = t; }
      const maks = Math.max(...rader.map(r => Math.abs(r.flytt)));
      check(`${form}: 10 trykk på «Simuler på nytt» i den blandede runden: de egne står (3-1, 0-0), de simulerte trekkes på nytt, knappen står og flytter seg høyst én piksel (største ${maks.toFixed(1)})`,
        rader.every(r => r.t.vist && r.t.tekst === 'Simuler på nytt' && r.t.egne.join() === '3-1,0-0' && r.t.tomme === 0) && maks <= 1
        && new Set(rader.map(r => r.t.sim)).size > 1, rader.map(r => `${r.flytt.toFixed(1)}:${r.t.sim}`).join(' '));
      // Alt fylt inn for hånd: ingen knapp.
      const alleEgne = await pg.evaluate((s, R) => { matches.filter(m => kampGruppe(m) === `r${R}` && m.sim).forEach(m => setMatch(m, 1, 1));
        updateRoundSimButtons(); const b = document.querySelector(s); return b.hidden; }, sel, oppsett.R);
      check(`${form}: alt i runden fylt inn for hånd: ingen knapp`, alleEgne === true);
      // Det trykkede elementet forsvinner mens innholdet over vokser med 150
      // piksler: blokken (runden) står på samme sted. Skjult (hidden, fortsatt
      // på siden) og fjernet.
      for (const maate of ['skjult', 'fjernet']) {
        const r = await pg.evaluate(async (s, R, maate) => {
          matches.filter(m => kampGruppe(m) === `r${R}`).slice(2).forEach(m => setMatch(m, null, null));
          updateRoundSimButtons();
          const b = document.querySelector(s), blokk = b.closest('.round');
          b.hidden = false;
          // Et nytt trykk, ikke samme knapp igjen uten rulling (plassAnker).
          plassAnker = null;
          const foer = blokk.getBoundingClientRect().top;
          holdPlass(b);
          if (maate === 'skjult') b.hidden = true; else b.remove();
          const fyll = document.createElement('div'); fyll.style.height = '150px'; fyll.id = 'testFyll';
          roundsEl.parentNode.insertBefore(fyll, roundsEl);
          await new Promise(res => setTimeout(res, 400));
          const etter = blokk.getBoundingClientRect().top;
          slippPlass(); fyll.remove();
          return {foer, etter};
        }, sel, oppsett.R, maate);
        check(`${form}: knappen ${maate} og 150 px mer over: runden står (${(r.etter - r.foer).toFixed(1)} px)`, Math.abs(r.etter - r.foer) <= 1, JSON.stringify(r));
        if (maate === 'fjernet') { await pg.close(); break; }
      }
    }
  };
  // ---- CLS: sidene hopper ikke ved lasting (24.10.2026) ----
  // Layout-skift (PerformanceObserver, layout-shift) fra siden åpnes til den er
  // ferdig regnet, med Chromes CLS: største sesjonsvindu (under 1 s mellom
  // skiftene, høyst 5 s). Grensen er 0,1 (Googles «god»), og den stopper
  // for_push. Ligasidene uten lagret lag, med fulgt lag, og med fulgt lag og
  // panelene («Spør om tabellen» og «Forrige runde») i motsatt stilling av
  // standarden, og en delt lenke med #team=; forsiden, to lagsider og en
  // spørsmålsside. PC og mobil. Med
  // dagens filer (DATA_DAG = null), som den statiske HTML-en er laget av, og
  // uten hurtigbuffer, som et første besøk (skriftene hentes på nytt).
  const CLS_GRENSE = 0.1;
  const cls = async () => {
    setGroup(`CLS: sidene hopper ikke ved lasting (under ${String(CLS_GRENSE).replace('.', ',')}, PC og mobil, første besøk)`);
    const bilde = DATA_DAG;
    DATA_DAG = null;
    try {
      const rot = base.replace(/\/eliteserien\/$/, '');
      const sider = [];
      for (const [liga, lag] of [['eliteserien', 'Brann'], ['obos', 'Odd']]) {
        sider.push({sti: `/${liga}/`, navn: `${liga} uten lag`, ls: () => ({}), liga: true});
        sider.push({sti: `/${liga}/`, navn: `${liga} fulgt ${lag}`, ls: () => ({[`${liga}:followTeam`]: lag}), liga: true});
        sider.push({sti: `/${liga}/`, navn: `${liga} fulgt ${lag}, panelene snudd`, liga: true,
          ls: pc => ({[`${liga}:followTeam`]: lag, [`${liga}:qaOpen`]: pc ? '0' : '1', [`${liga}:recentOpen`]: '1'})});
      }
      // En delt lenke med laget i adressen, uten lagret lag.
      sider.push({sti: '/eliteserien/#team=Brann', navn: 'eliteserien, delt lenke #team=Brann', ls: () => ({}), liga: true});
      for (const sti of ['/', '/eliteserien/brann/', '/obos/odd/', '/eliteserien/hvem-rykker-ned/']) sider.push({sti, navn: sti, ls: () => ({})});
      for (const s of sider) {
        for (const [w, h, form] of [[1400, 900, 'PC'], [390, 844, 'mobil']]) {
          const pg = await browser.newPage();
          const feil0 = errors.length;
          pg.on('pageerror', e => errors.push(`${s.sti}: ${e.message}`));
          await pg.setCacheEnabled(false);
          await pg.evaluateOnNewDocument(ls => {
            try { localStorage.clear(); for (const [k, v] of Object.entries(ls)) localStorage.setItem(k, v); } catch (e) {}
            window.__skift = [];
            const navn = n => !n ? '?' : n.id ? '#' + n.id : n.className && typeof n.className === 'string' ? `${n.tagName.toLowerCase()}.${n.className.split(' ')[0]}` : (n.tagName || n.nodeName || '?').toLowerCase();
            new PerformanceObserver(l => {
              for (const e of l.getEntries()) window.__skift.push({v: e.value, t: e.startTime, input: e.hadRecentInput,
                kilder: (e.sources || []).map(k => `${navn(k.node)} y${Math.round(k.previousRect.y)}->${Math.round(k.currentRect.y)} h${Math.round(k.previousRect.height)}->${Math.round(k.currentRect.height)}`)});
            }).observe({type: 'layout-shift', buffered: true});
          }, s.ls(form === 'PC'));
          await pg.setViewport({width: w, height: h});
          await pg.goto(rot + s.sti, {waitUntil: 'networkidle0'});
          if (s.liga) await pg.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true', {timeout: 120000});
          await sleep(1500);
          const skift = (await pg.evaluate(() => window.__skift)).filter(x => !x.input);
          await pg.close();
          let maks = 0, sum = 0, start = -1, forrige = -1, vindu = [], verst = [];
          for (const x of skift) {
            if (start < 0 || x.t - forrige > 1000 || x.t - start > 5000) { sum = 0; start = x.t; vindu = []; }
            sum += x.v; forrige = x.t; vindu.push(x);
            if (sum > maks) { maks = sum; verst = [...vindu]; }
          }
          check(`${s.navn}, ${form}: CLS ${maks.toFixed(3).replace('.', ',')}`, maks < CLS_GRENSE && errors.length === feil0,
            [...verst.map(x => `t=${Math.round(x.t)} ms ${x.v.toFixed(3)}: ${x.kilder.join(', ')}`), ...errors.slice(feil0)].join(' | '));
        }
      }
    } finally { DATA_DAG = bilde; }
  };
  const BARE = process.argv.includes('--bare') ? process.argv[process.argv.indexOf('--bare') + 1] : null;

  try {
    if (BARE) {
      // Bare én gruppe (se over).
      if (BARE === 'treffsikkerhet') await treffsikkerhetTekst();
      else if (BARE === 'sesongstart') await sesongstart();
      else if (BARE === 'hvamaa') await hvaMaaTekst();
      else if (BARE === 'del') await delKnapp();
      else if (BARE === 'telefon') await telefonTabell();
      else if (BARE === 'forrige') await forrigeKampScenario();
      else if (BARE === 'neste') await nesteKampKort();
      else if (BARE === 'nestelinje') await nesteKampLinje();
      else if (BARE === 'nullstill') await nullstillGrunnlag();
      else if (BARE === 'betinget') await betingetLike();
      else if (BARE === 'rundemerknad') await rundemerknad();
      else if (BARE === 'kanter') await overskriftKanter();
      else if (BARE === 'tidsrekkefolge') await tidsrekkefolge();
      else if (BARE === 'fyllrunden') await fyllrunden();
      else if (BARE === 'lagboks') await lagboks();
      else if (BARE === 'nedkort') await nedkort();
      else if (BARE === 'kvalikkol') await kvalikkol();
      else if (BARE === 'rundeslutt') await rundeslutt();
      else if (BARE === 'tabellbilde') await tabellbilde();
      else if (BARE === 'nyedata') await nyedata();
      else if (BARE === 'forrigedelt') await forrigedelt();
      else if (BARE === 'matstatus') await matstatus();
      else if (BARE === 'flyttede') await flyttede();
      else if (BARE === 'nederst') await nederstPaaSiden();
      else if (BARE === 'justering') await poengjusteringer();
      else if (BARE === 'tilgode') await kamperTilGode();
      else if (BARE === 'betyrmest') await kamperBetyrMest();
      else if (BARE === 'rulling') await knappenStaar();
      else if (BARE === 'svarstil') await svarstil();
      else if (BARE === 'uavgjort') await uavgjortBetyrMest();
      else if (BARE === 'trekning') await trekning();
      else if (BARE === 'forkampen') await forKampen();
      else if (BARE === 'blandet') await blandetRunde();
      else if (BARE === 'stempel') await stempel();
      else if (BARE === 'innbyrdes') await innbyrdes();
      else if (BARE === 'samsvar') await samsvar();
      else if (BARE === 'avgjort') await avgjort();
      else if (BARE === 'tilstander') await tilstander();
      else if (BARE === 'statisk') await statisk();
      else if (BARE === 'cls') await cls();
      else throw new Error(`--bare: ukjent gruppe ${BARE} (kjent: treffsikkerhet, sesongstart, hvamaa, del, telefon, forrige, neste, nestelinje, nullstill, betinget, rundemerknad, kanter, nederst, tidsrekkefolge, fyllrunden, rundeslutt, tabellbilde, nyedata, forrigedelt, matstatus, flyttede, justering, tilgode, betyrmest, rulling, svarstil, uavgjort, trekning, forkampen, blandet, stempel, statisk, cls)`);
    } else {
    // ---- 0. dagens data ----
    // Resten av suiten kjører mot det frosne bildet (DATA_DAG). Her lastes de
    // tre sidene med dagens filer fra repoet, så en endring i dataformatet fra
    // CI, eller data koden ikke tåler, fortsatt oppdages. Bare det som gjelder
    // uansett tabellstilling, sjekkes.
    if (!live) {
      setGroup(`Dagens data (resten av testene bruker bildet fra ${DATA_DAG})`);
      const bilde = DATA_DAG;
      DATA_DAG = null;
      try {
        for (const side of ['eliteserien', 'obos']) {
          const feil0 = errors.length;
          const pg = await open(1400, 900, base.replace('/eliteserien/', `/${side}/`));
          const d = await pg.evaluate(() => ({rader: document.querySelectorAll('#tbl tbody tr').length, lag: TEAMS.length,
            sum: TEAMS.map(t => lastMC[t].reduce((a, b) => a + b, 0)),
            poeng: compute().rows.every(r => r.pts === r.w * 3 + r.d + poengJust(r.name)),
            kamper: MATCHES.length + matches.length}));
          check(`${side}: dagens filer laster, ${d.lag} lag i tabellen, fordelingen summerer til 1, poengene stemmer med kampene og justeringene`,
            d.rader === 16 && d.lag === 16 && d.sum.every(x => Math.abs(x - 1) < 1e-9) && d.poeng && d.kamper === 240, JSON.stringify({...d, sum: undefined}));
          check(`${side}: ingen JS-feil med dagens filer`, errors.length === feil0, errors.slice(feil0).join('; '));
          await pg.close();
        }
      } finally { DATA_DAG = bilde; }
    }

    // ---- 1. lasting ----
    setGroup('Lasting');
    let page = await open();
    const rows = await page.$$eval('#tbl tbody tr', r => r.length);
    check('tabellen har 16 lag', rows === 16, `fant ${rows}`);
    const teams = await page.$$eval('#teamSelect option', o => o.map(x => x.value).filter(Boolean));
    check('16 lag i lagvelgeren', teams.length === 16, `fant ${teams.length}`);
    const sums = await page.evaluate(() => TEAMS.map(t => lastMC[t].reduce((a, b) => a + b, 0)));
    check('fordelingen summerer til 1 for hvert lag', sums.every(x => Math.abs(x - 1) < 1e-9),
      sums.filter(x => Math.abs(x - 1) >= 1e-9).join(', '));

    // ---- 2. sidelengs scroll ----
    setGroup('Ingen sidelengs scroll');
    for (const [w, h] of [[1400, 900], [1180, 900], [900, 800], [390, 800]]) {
      await page.setViewport({width: w, height: h});
      await sleep(400);
      const over = await page.evaluate(() => Math.max(
        document.documentElement.scrollWidth - document.documentElement.clientWidth,
        ...[...document.querySelectorAll('.tblwrap,.tblscroll')].map(e => 0)));
      check(`${w} px`, over === 0, `${over} px for bredt`);
    }
    await page.setViewport({width: 1400, height: 900});

    // ---- 3. Spør om tabellen: riktig størrelse i svaret ----
    setGroup('Spør om tabellen: svaret inneholder størrelsen spørsmålet ber om');
    const ask = (id, team) => page.evaluate(async (id, team) => {
      const q = QA_QUESTIONS.find(x => x.id === id);
      if (!q) return 'MANGLER';
      try { return await q.run(team); } catch (e) { return 'ERROR ' + e.message; }
    }, id, team);
    const ids = await page.evaluate(() => QA_QUESTIONS.map(q => q.id));
    check('alle spørsmål har en forventning i testen', ids.every(i => QA_EXPECT[i]),
      ids.filter(i => !QA_EXPECT[i]).join(', '));

    const scenarios = [
      ['dagens tabell', null],
      ['delvis utfylt', async () => { await page.evaluate(() => {
        document.getElementById('autoFillToggle').checked = false;
        matches.slice(0, 10).forEach(m => setMatch(m, 2, 1)); render(); }); await settle(page); }],
      ['ferdig sesong', async () => { await page.evaluate(async () => {
        await simulateTypicalAsync(matches.filter(m => isEmpty(m))); render(); }); await settle(page); }],
    ];
    for (const [label, setup] of scenarios) {
      if (setup) await setup();
      for (const team of ['Bodø/Glimt', 'Start', 'Molde']) {
        await page.select('#teamSelect', team);
        await sleep(300);
        await settle(page);
        for (const id of ids) {
          const a = await ask(id, team);
          const exp = QA_EXPECT[id];
          const bad = /^(ERROR|MANGLER)/.test(a) || /undefined|NaN|\[object/.test(a);
          const ok = !bad && (exp.pat.test(a) || SETTLED.test(a));
          check(`${label} · ${team} · ${id} (${exp.what})`, ok, a.slice(0, 160));
        }
      }
    }
    await page.evaluate(() => { matches.forEach(m => setMatch(m, null, null)); render(); });
    await settle(page);

    // ---- 4. svaret hører til laget og scenarioet ----
    setGroup('Svaret blir aldri stående fra en annen tilstand');
    await page.select('#teamSelect', 'Brann');
    await sleep(300);
    await page.evaluate(() => { qaSetOpen(true); runQaQuestion('range'); });
    await page.waitForFunction(`(()=>{const a=document.getElementById('qaAnswer');return a&&!a.classList.contains('loading')})()`, {timeout: 60000});
    const shownBrann = await page.evaluate(() => document.getElementById('qaAnswer').textContent);
    check('svaret gjelder laget som er valgt', shownBrann.includes('Brann'), shownBrann.slice(0, 120));
    // bytt lag og mål om et utdatert svar noen gang er synlig
    await page.evaluate(() => { window.__bad = 0; window.__iv = setInterval(() => {
      const a = document.getElementById('qaAnswer');
      if (a && !a.classList.contains('loading') && qaAnswerKey !== qaStateKey()) window.__bad++;
    }, 20); });
    await page.select('#teamSelect', 'Molde');
    await settle(page);
    await page.waitForFunction(`(()=>{const a=document.getElementById('qaAnswer');return a&&!a.classList.contains('loading')&&qaAnswerKey===qaStateKey()})()`, {timeout: 60000});
    const badTicks = await page.evaluate(() => { clearInterval(window.__iv); return window.__bad; });
    const shownMolde = await page.evaluate(() => document.getElementById('qaAnswer').textContent);
    check('utdatert svar er aldri synlig etter lagbytte', badTicks < 2, `${badTicks} målinger`);
    check('svaret er regnet om for det nye laget', shownMolde.includes('Molde'), shownMolde.slice(0, 120));

    // ---- 5. grå (simulerte) resultater ----
    setGroup('Grå resultater');
    await page.evaluate(() => { matches.forEach(m => setMatch(m, null, null)); document.getElementById('autoFillToggle').checked = false; render(); });
    await settle(page);
    const total = await page.evaluate(() => matches.length);
    await klikk(page, '#fxPanel #simRest');
    await filled(page, total);
    await settle(page);
    const greyAll = await page.evaluate(() => matches.filter(m => m.sim).length);
    check('"Simuler tomme kamper" fyller alle tomme', greyAll === total, `${greyAll} grå av ${total}`);
    const greyBefore = await page.evaluate(() => matches.filter(m => m.sim).length);
    await page.evaluate(() => {
      const m = matches[0]; setMatch(m, 4, 0); render();
    });
    await settle(page);
    const greyAfter = await page.evaluate(() => matches.filter(m => m.sim).length);
    check('eget resultat sletter ikke de grå', greyAfter === greyBefore - 1,
      `før ${greyBefore}, etter ${greyAfter}`);
    const ownStays = await page.evaluate(() => { const m = matches[0]; return m.hg === 4 && m.ag === 0 && !m.sim; });
    check('eget resultat er lagret som eget (ikke grått)', ownStays);
    await klikk(page, '#fxPanel #reset');
    await settle(page);
    const afterReset = await page.evaluate(() => matches.filter(m => m.hg != null).length);
    check('Nullstill tømmer alt', afterReset === 0, `${afterReset} igjen`);

    // ---- 6. sortering ----
    setGroup('Sortering');
    const posOrder = () => page.$$eval('#tbl tbody tr td.pos', c => c.map(x => +x.textContent));
    for (const key of ['gull', 'europa', 'ned', 'form']) {
      await page.evaluate(k => { tableSort = null; render(); cycleSort(k); }, key);
      await sleep(400);
      const vals = await page.evaluate(k => [...document.querySelectorAll('#tbl tbody tr')]
        .map(tr => k === 'form' ? Math.round(parseFloat(tr.querySelector('.formbox').textContent.replace(',', '.')) * 10)
          : Math.round(probOf(tr.dataset.team, k) * 100)), key);
      const asc = vals.every((v, i) => i === 0 || vals[i - 1] <= v);
      const desc = vals.every((v, i) => i === 0 || vals[i - 1] >= v);
      // nedrykk sorteres lavest først (som en vanlig tabell), de andre høyest først
      check(`${key} sorterer riktig vei`, key === 'ned' ? asc : desc, vals.join(','));
      const note = await page.evaluate(() => { const n = document.getElementById('sortNote'); return n.hidden ? null : n.textContent; });
      check(`${key} viser merknaden`, !!note && /Sortert etter/.test(note || ''), String(note));
      const dashed = await page.evaluate(() => [...document.querySelectorAll('#tbl tbody tr.cut')]
        .filter(tr => getComputedStyle(tr.querySelector('td')).borderBottomStyle === 'dashed').length);
      check(`${key} skjuler sonestrekene`, dashed === 0, `${dashed} stiplede`);
    }
    // Tre klikk fra usortert: synkende, stigende, av.
    await page.evaluate(() => { tableSort = null; render(); cycleSort('gull'); cycleSort('gull'); cycleSort('gull'); });
    await sleep(400);
    const backToPos = await posOrder();
    check('tredje klikk gir vanlig tabell',
      await page.evaluate(() => tableSort === null) &&
      backToPos.join(',') === backToPos.slice().sort((a, b) => a - b).join(','), backToPos.join(','));
    await page.evaluate(k => cycleSort(k), 'gull');
    await sleep(300);
    await klikk(page, '#fxPanel #simRest');
    await filled(page, total);
    await settle(page);
    check('sortering nullstilles ved simulering', await page.evaluate(() => tableSort === null));
    await klikk(page, '#fxPanel #reset');
    await settle(page);

    // ---- 7. delingslenker ----
    setGroup('Delingslenker');
    await page.evaluate(() => {
      document.getElementById('autoFillToggle').checked = false;
      matches.slice(0, 6).forEach((m, i) => setMatch(m, i % 3, 1)); render();
    });
    await settle(page);
    const before = await page.evaluate(() => ({
      hash: encodeScenario(),
      table: [...document.querySelectorAll('#tbl tbody tr')].map(tr => tr.dataset.team + ':' + tr.querySelector('.pts').textContent).join('|'),
      filled: matches.filter(m => m.hg != null).map(m => `${m.id}:${m.hg}-${m.ag}${m.sim ? 's' : ''}`).join(','),
    }));
    check('scenarioet blir kodet', before.hash.length > 0, before.hash.slice(0, 60));
    const page2 = await open(1400, 900, `${base}#s=${before.hash}`);
    await settle(page2);
    const after = await page2.evaluate(() => ({
      table: [...document.querySelectorAll('#tbl tbody tr')].map(tr => tr.dataset.team + ':' + tr.querySelector('.pts').textContent).join('|'),
      filled: matches.filter(m => m.hg != null).map(m => `${m.id}:${m.hg}-${m.ag}${m.sim ? 's' : ''}`).join(','),
    }));
    check('lenken gjenskaper resultatene', after.filled === before.filled, `${before.filled}\n      mot ${after.filled}`);
    check('lenken gjenskaper tabellen', after.table === before.table);
    await page2.close();
    await page.bringToFront();
    // grått sett: frø-snarveien i lenken skal gi samme sesong
    await page.evaluate(() => { matches.forEach(m => setMatch(m, null, null)); render(); });
    await settle(page);
    await klikk(page, '#fxPanel #simRest');
    await filled(page, total);
    await settle(page);
    const simBefore = await page.evaluate(() => ({hash: encodeScenario(),
      filled: matches.filter(m => m.hg != null).map(m => `${m.id}:${m.hg}-${m.ag}`).join(',')}));
    const page3 = await open(1400, 900, `${base}#s=${simBefore.hash}`);
    await settle(page3);
    const simAfter = await page3.evaluate(() => matches.filter(m => m.hg != null).map(m => `${m.id}:${m.hg}-${m.ag}`).join(','));
    check('lenken gjenskaper en simulert sesong', simAfter === simBefore.filled,
      `${simBefore.filled.slice(0, 80)}\n      mot ${simAfter.slice(0, 80)}`);
    await page3.close();
    await page.bringToFront();

    // ---- 8. datafilene fra workflowen ----
    setGroup('Datafiler fra workflowen');
    for (const f of ['keymatch.json', 'lastmatch.json', 'history.json']) {
      const p = path.join(ROOT, 'eliteserien', 'data', f);
      let ok = false, detail = 'mangler';
      if (fs.existsSync(p)) {
        try { const j = JSON.parse(fs.readFileSync(p, 'utf8'));
          ok = f === 'keymatch.json' ? !!(j.banner && j.match) : f === 'lastmatch.json' ? !!j.teams : Array.isArray(j.snapshots);
          detail = ok ? '' : 'uventet innhold';
        } catch (e) { detail = e.message; }
      }
      check(`${f} finnes og har riktig form`, ok, detail);
    }
    const fresh = await open();
    // Banneret viser lagspørsmålet når et lag er valgt (localStorage husker
    // valget mellom faner), så velg bort laget først.
    await fresh.select('#teamSelect', '');
    await sleep(600);
    const banner = await fresh.evaluate(() => ({txt: document.getElementById('qaHighlight').textContent,
      qid: document.getElementById('qaHighlight').dataset.qid}));
    // To gyldige former: én tydelig viktigste kamp, eller flere som betyr
    // omtrent like mye (se qaKeyBanner).
    check('banneret viser rundens viktigste kamp fra datafilen',
      banner.qid === 'keyround' &&
      /påvirker .+ mest denne runden/.test(banner.txt) &&
      / mot /.test(banner.txt), JSON.stringify(banner));
    await fresh.select('#teamSelect', 'Bodø/Glimt');
    await sleep(500);
    const lm = await fresh.evaluate(() => {
      const el = document.querySelector('.status .lastmatch');
      return el ? el.textContent : null;
    });
    check('lagboksen viser forrige kamp', !!lm && /^Forrige kamp: /.test(lm || ''), String(lm));
    await fresh.close();

    await poengjusteringer();

    // ---- 9. tabellen på mobil ----
    setGroup('Tabellen på mobil');
    const mob = await open(390, 800);
    const m9 = await mob.evaluate(() => {
      const wrap = document.querySelector('.tblwrap');
      const th = [...document.querySelectorAll('#tbl thead th')].filter(t => getComputedStyle(t).display !== 'none');
      const withBadge = [...document.querySelectorAll('#tbl tbody tr')].filter(tr => tr.querySelector('.badge').className !== 'badge');
      const longest = [...document.querySelectorAll('.teamname')].sort((a, b) => b.textContent.length - a.textContent.length)[0];
      const nedCells = [...document.querySelectorAll('#tbl tbody td.ned')];
      const wr = wrap.getBoundingClientRect();
      return {
        overflow: wrap.scrollWidth - wrap.clientWidth,
        sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        cols: th.map(t => t.innerText.trim()),
        badges: withBadge.length,
        badgeTextHidden: withBadge.length ? getComputedStyle(withBadge[0].querySelector('.bt')).display === 'none' : null,
        badgeIconShown: withBadge.length ? getComputedStyle(withBadge[0].querySelector('.bi')).display !== 'none' : null,
        longestName: longest.innerText.trim(),
        longestClipped: longest.scrollWidth > longest.clientWidth + 1,
        // siste tallkolonne må ligge helt innenfor tabellens synlige bredde
        nedInside: nedCells.every(c => c.getBoundingClientRect().right <= wr.right + 0.5),
      };
    });
    check('ingen sidelengs scroll i tabellen ved 390 px', m9.overflow === 0 && m9.sideways === 0,
      `tabell ${m9.overflow} px, side ${m9.sideways} px`);
    check('alle tallkolonnene er synlige', m9.cols.join(',').includes('Nedr.') && m9.nedInside,
      `${m9.cols.join(' | ')} | siste kolonne innenfor: ${m9.nedInside}`);
    check('merket vises som ikon, ikke tekst', m9.badges > 0 && m9.badgeTextHidden === true && m9.badgeIconShown === true,
      `${m9.badges} merker, tekst skjult: ${m9.badgeTextHidden}, ikon: ${m9.badgeIconShown}`);
    check('det lengste lagnavnet klippes ikke', !m9.longestClipped, m9.longestName);
    await mob.evaluate(() => {
      const tr = [...document.querySelectorAll('#tbl tbody tr')].find(x => x.querySelector('.badge').className !== 'badge');
      tr.querySelector('.badge').click();
    });
    await sleep(300);
    const tip = await mob.evaluate(() => {
      const t = document.getElementById('badgeTip');
      return {vist: t && !t.hidden, txt: t ? t.textContent : null};
    });
    check('trykk på merket forklarer det', tip.vist && /kan (ikke|verken)/.test(tip.txt || ''), JSON.stringify(tip));
    // Smale skjermer: kortnavn, Gull og Styrke, ingen sidelengs scroll.
    await telefonTabell();

    // ---- 10. lagbytte skal ikke scrolle ----
    setGroup('Lagbytte scroller ikke siden');
    for (const [w, h, label] of [[390, 800, 'mobil'], [1400, 900, 'PC']]) {
      const q = await open(w, h);
      await q.select('#teamSelect', 'Brann');
      await sleep(500);
      await q.evaluate(() => { qaSetOpen(true); runQaQuestion('range'); });
      await q.waitForFunction(`(()=>{const a=document.getElementById('qaAnswer');return a&&!a.classList.contains('loading')})()`, {timeout: 60000});
      await sleep(700);
      const afterClick = await q.evaluate(() => Math.round(window.scrollY));
      check(`${label}: trykk på et spørsmål scroller til svaret`, afterClick > 50, `scrollY ${afterClick}`);
      await q.evaluate(() => window.scrollBy(0, -300));
      await sleep(500);
      // Det som måles, er hvor det aktive spørsmålet står PÅ SKJERMEN, ikke
      // scrollY. Blir noe over skjermkanten høyere ved lagbyttet (lagboksen,
      // en lengre linje), justerer nettleseren scrollY nettopp for at det man
      // ser skal stå stille -- da endres scrollY uten at siden flytter seg.
      const topp = 'Math.round(document.querySelector(".qa-item.active").getBoundingClientRect().top)';
      const before = await q.evaluate(topp);
      await q.evaluate(t => { window.__mx = -1e9; window.__mn = 1e9;
        window.__iv = setInterval(() => { const el = document.querySelector('.qa-item.active'); if (!el) return;
          const y = Math.round(el.getBoundingClientRect().top);
          window.__mx = Math.max(window.__mx, y); window.__mn = Math.min(window.__mn, y); }, 20); }, topp);
      await q.select('#teamSelect', 'Tromsø');
      await q.waitForFunction(`(()=>{const a=document.getElementById('qaAnswer');return a&&!a.classList.contains('loading')&&qaAnswerKey===qaStateKey()})()`, {timeout: 60000});
      await sleep(900);
      const mv = await q.evaluate(() => { clearInterval(window.__iv); return {mx: window.__mx, mn: window.__mn}; });
      check(`${label}: lagbytte flytter ikke siden`,
        Math.abs(mv.mx - before) <= 5 && Math.abs(mv.mn - before) <= 5,
        `spørsmålet sto ${before} px fra toppen av skjermen, spenn ${mv.mn}–${mv.mx}`);
      const txt = await q.evaluate(() => document.getElementById('qaAnswer').textContent);
      check(`${label}: svaret er regnet om for det nye laget`, txt.includes('Tromsø'), txt.slice(0, 90));
      await q.close();
    }
    await mob.close();
    await page.bringToFront();

    // ---- 11. OBOS-ligaen: soner, tekster og grenser ----
    setGroup('OBOS-ligaen');
    const ob = await open(1400, 900, base.replace('/eliteserien/', '/obos/'));
    const o1 = await ob.evaluate(() => ({
      liga: LEAGUE.name, id: LEAGUE.id,
      rows: document.querySelectorAll('#tbl tbody tr').length,
      cols: [...document.querySelectorAll('#tbl thead th')].map(t => t.innerText.trim()).filter(Boolean),
      legend: [...document.querySelectorAll('.legend span')].map(s => s.textContent),
      cards: [...document.querySelectorAll('.card-title')].map(t => t.textContent),
      // soneklasse og stiplet linje per plassering
      bands: [...document.querySelectorAll('#tbl tbody tr')].map((tr, i) =>
        `${i + 1}:${[...tr.classList].filter(c => ['cl','eu','playoff','ned','cut'].includes(c)).join('+')}`),
      sums: TEAMS.map(t => lastMC[t].reduce((a, b) => a + b, 0)),
    }));
    check('OBOS: riktig liga og 16 lag', o1.id === 'obos' && o1.rows === 16, `${o1.liga}, ${o1.rows} rader`);
    check('OBOS: kolonnene heter Opprykk, Topp 6 og Nedrykk',
      o1.cols.includes('Opprykk') && o1.cols.includes('Topp 6') && o1.cols.includes('Nedrykk'),
      o1.cols.join(' | '));
    check('OBOS: ingen Gull- eller Topp 4-kolonne',
      !o1.cols.includes('Gull') && !o1.cols.includes('Topp 4'), o1.cols.join(' | '));
    check('OBOS: fargeforklaringen nevner opprykkskvalifisering',
      o1.legend.some(l => /Direkte opprykk \(1 og 2\)/.test(l)) &&
      o1.legend.some(l => /Opprykkskvalifisering \(3 til 6\)/.test(l)), o1.legend.join(' / '));
    check('OBOS: kortene heter Direkte opprykk, Topp 6, Nedrykk',
      o1.cards.slice(0, 3).join(',') === 'Direkte opprykk,Topp 6,Nedrykk', o1.cards.join(','));
    // sonene: 1-2 direkte opprykk, 3-6 opprykkskvalifisering, 14 kvalik, 15-16 ned,
    // med stiplet linje etter 2, 6 og 13
    const vent = ['1:cl','2:cl+cut','3:eu','4:eu','5:eu','6:eu+cut','7:','8:','9:','10:','11:','12:','13:cut','14:playoff','15:ned','16:ned'];
    check('OBOS: sonefarger og stiplede linjer på riktige plasser',
      o1.bands.join(' ') === vent.join(' '), `${o1.bands.join(' ')}\n      ventet: ${vent.join(' ')}`);
    check('OBOS: fordelingen summerer til 1 per lag', o1.sums.every(x => Math.abs(x - 1) < 1e-9));

    // hvert spørsmål må svare med riktig størrelse, og aldri arve Eliteserien-sonene
    const obTeams = await ob.$$eval('#teamSelect option', o => o.map(x => x.value).filter(Boolean));
    const obIds = await ob.evaluate(() => QA_QUESTIONS.map(q => q.id));
    for (const team of [obTeams[0], obTeams[8]]) {
      await ob.select('#teamSelect', team);
      await sleep(300);
      await settle(ob);
      for (const id of obIds) {
        const a = await ob.evaluate(async (id, t) => {
          const q = QA_QUESTIONS.find(x => x.id === id);
          try { return await q.run(t); } catch (e) { return 'ERROR ' + e.message; }
        }, id, team);
        const exp = QA_EXPECT[id];
        const bad = /^ERROR/.test(a) || /undefined|NaN/.test(a);
        const leak = /Europa|topp 4|gullsjansen|seriemester/i.test(a);
        check(`OBOS: ${team} · ${id} (${exp.what})`,
          !bad && !leak && (exp.pat.test(a) || SETTLED.test(a)), a.slice(0, 150));
      }
    }

    // ---- grensene: et lag som flytter seg over hver grense ----
    setGroup('OBOS: grensene');
    const boundaries = [[3, 2, 'eu', 'cl'], [7, 6, '', 'eu'], [15, 14, 'ned', 'playoff'], [14, 13, 'playoff', '']];
    for (const [from, to, clsFrom, clsTo] of boundaries) {
      const r = await ob.evaluate(({from, to}) => {
        // Kunstig scenario: gi laget på plass `from` nok poeng til å gå forbi
        // laget på plass `to`, og ingen andre kamper fylles ut.
        matches.forEach(m => setMatch(m, null, null));
        document.getElementById('autoFillToggle').checked = false;
        const rows = compute().rows;
        const mover = rows[from - 1].name, target = rows[to - 1].name;
        const need = rows[to - 1].pts - rows[from - 1].pts + 1;
        let won = 0;
        matches.filter(m => m.home === mover || m.away === mover).forEach(m => {
          if (won * 3 >= need) return;
          setMatch(m, m.home === mover ? 5 : 0, m.home === mover ? 0 : 5);
          won++;
        });
        render();
        const after = compute().rows;
        const nyPos = after.findIndex(x => x.name === mover) + 1;
        const tr = document.querySelector(`#tbl tbody tr[data-team="${CSS.escape(mover)}"]`);
        const band = LEAGUE.bands.find(b => nyPos >= b.lo && nyPos <= b.hi);
        return {mover, target, need, nyPos, ventetCls: band ? band.cls : '',
                cls: [...tr.classList].filter(c => ['cl','eu','playoff','ned'].includes(c)).join(''),
                tittel: tr.querySelector('td.pos').title || ''};
      }, {from, to});
      check(`${from}. til ${to}. plass: ${r.mover} krysset grensen`, r.nyPos <= to,
        `endte på ${r.nyPos}. plass (trengte ${r.need} poeng)`);
      // Sonefargen skal stemme med plasseringen laget FAKTISK endte på, ikke
      // bare med målplassen: et lag som hopper for langt skal ha sonen der.
      check(`${from}. til ${to}. plass: sonefargen følger ny plassering`,
        r.cls === r.ventetCls, `på ${r.nyPos}. plass fikk "${r.cls}", ventet "${r.ventetCls}"`);
    }
    await ob.evaluate(() => { matches.forEach(m => setMatch(m, null, null)); render(); });
    await ob.close();
    await page.bringToFront();

    // stempelet: dato og klokkeslett skal være ekte tekst, aldri undefined
    setGroup('Stempelet');
    for (const [url, navn] of [[base, 'Eliteserien'], [base.replace('/eliteserien/', '/obos/'), 'OBOS']]) {
      const sp = await open(1400, 900, url);
      await sleep(1200);
      const txt = await sp.evaluate(() => document.querySelector('.stamp').textContent);
      check(`${navn}: stempelet har ingen hull`, !/undefined|NaN|null/.test(txt), txt.slice(0, 140));
      check(`${navn}: neste sjekk har dato`, !/Neste sjekk/.test(txt) || /\d+\. \w+/.test(txt), txt.slice(0, 140));
      await sp.close();
    }
    await page.bringToFront();

    // ---- 11. ligaene skal ikke lekke inn i hverandre ----
    // Ligaene deler domene og dermed localStorage. Følger man Tromsø på
    // Eliteserien-siden, skal OBOS-siden ikke kjenne laget: det spiller ikke
    // der, og spørsmålene skal ikke handle om det.
    setGroup('Ingen lekkasje mellom ligaene');
    const obosUrl = base.replace('/eliteserien/', '/obos/');
    const peek = await open(1400, 900, obosUrl);
    const obosLag = await peek.evaluate(() => TEAMS.slice());
    await peek.close();

    const es = await open(1400, 900, base);
    const fulgt = await es.evaluate(lag => {
      const t = TEAMS.find(x => !lag.includes(x));
      const sel = document.getElementById('teamSelect');
      sel.value = t; sel.dispatchEvent(new Event('change'));
      return t;
    }, obosLag);
    check('fant et lag som bare finnes i Eliteserien', !!fulgt, `fikk "${fulgt}"`);
    await sleep(300);
    const lagret = await es.evaluate(() => Object.fromEntries(
      Object.keys(localStorage).map(k => [k, localStorage.getItem(k)])));
    check('fulgt lag lagres med ligaens id i nøkkelen',
      lagret['eliteserien:followTeam'] === fulgt && lagret.followTeam === undefined,
      JSON.stringify(lagret));
    await es.close();

    const ob2 = await open(1400, 900, obosUrl);
    await settle(ob2);
    const valgt = await ob2.evaluate(() => document.getElementById('teamSelect').value);
    // Enten ingen lag, eller et lag som faktisk spiller i OBOS -- aldri laget
    // fra den andre ligaen. (Testen kjører i samme nettleser som resten, så
    // OBOS kan ha sitt EGET lagrede lag fra en tidligere blokk. Det er riktig.)
    check('OBOS-siden har ikke valgt Eliteserien-laget',
      valgt !== fulgt && (valgt === '' || obosLag.includes(valgt)), `valgte "${valgt}"`);
    const nokler = await ob2.evaluate(() => Object.fromEntries(
      Object.keys(localStorage).map(k => [k, localStorage.getItem(k)])));
    check('ingen ligaløs nøkkel er igjen i localStorage',
      !('followTeam' in nokler) && !('qaOpen' in nokler), JSON.stringify(nokler));
    // Alt brukeren kan lese: overskrifter, banner, lagboks, kort og tabell.
    const synlig = await ob2.evaluate(() => document.body.innerText);
    check(`ingen tekst på OBOS-siden nevner ${fulgt}`, !synlig.includes(fulgt),
      (synlig.split('\n').find(l => l.includes(fulgt)) || '').slice(0, 140));
    // Og hvert spørsmål skal svare om et OBOS-lag, uten spor av det andre laget.
    const obIds2 = await ob2.evaluate(() => QA_QUESTIONS.map(q => q.id));
    for (const id of obIds2) {
      const a = await ob2.evaluate(async (id, t) => {
        const q = QA_QUESTIONS.find(x => x.id === id);
        try { return await q.run(t); } catch (e) { return 'ERROR ' + e.message; }
      }, id, obosLag[0]);
      check(`OBOS · ${id} nevner ikke ${fulgt}`,
        !a.includes(fulgt) && !/^ERROR/.test(a), a.slice(0, 160));
    }
    await ob2.close();
    await page.bringToFront();

    // ---- 12. tallene, ikke ordene ----
    // Kolonnene og kortene skal vise sonen LIGAEN har, ikke Eliteserien sin.
    // Auditen lette bare etter feil ord og så derfor ikke at OBOS viste
    // sjansen for 1. plass under "Opprykk" (som er 1. og 2.) og topp 4 under
    // "Topp 6". Derfor regnes fasiten ut her, fra lastMC og plasseringene
    // under -- som står i TESTEN, ikke i siden, så en feil i LEAGUE også
    // fanges opp.
    setGroup('Tallene i kolonnene og kortene');
    const SONER = {
      eliteserien: {gull: [1, 1], europa: [1, 4], ned: [15, 16]},
      obos:        {gull: [1, 2], europa: [1, 6], ned: [15, 16]},
    };
    for (const [url, liga] of [[base, 'eliteserien'], [obosUrl, 'obos']]) {
      const tp = await open(1400, 900, url);
      await settle(tp);
      const id = await tp.evaluate(() => LEAGUE.id);
      check(`${liga}: siden melder riktig liga-id`, id === liga, `fikk "${id}"`);
      const fasit = SONER[liga];
      const funn = await tp.evaluate(soner => {
        // "100 %" og "–" bare når siden har bevist det (soneStatus, samme
        // utregning som merkene); ellers ">99 %" og "<1 %" i endene, også når
        // alle simuleringene ga samme svar (4.10.2026).
        const pct = (x, s) => s === 1 ? '100 %' : s === -1 ? '–' : x >= 0.995 ? '>99 %' : x < 0.005 ? '<1 %' : Math.round(x * 100) + ' %';
        const sum = (d, [lo, hi]) => { let v = 0; for (let q = lo; q <= hi; q++) v += d[q - 1]; return v; };
        const celle = {gull: 'td.gull', europa: 'td.p3', ned: 'td.ned'};
        const rader = [...document.querySelectorAll('#tbl tbody tr')].map(tr => {
          const t = tr.dataset.team, d = lastMC[t], o = {team: t};
          for (const k of Object.keys(soner)) {
            const vist = tr.querySelector(celle[k]).textContent.trim();
            const ventet = sum(d, soner[k]);
            o[k] = {vist, ventet: pct(ventet, soneStatus(t, k)), andel: ventet};
          }
          return o;
        });
        const kort = {};
        for (const k of Object.keys(soner)) {
          const ul = document.querySelector(`[data-card="${k}"] .card-list`);
          kort[k] = [...ul.querySelectorAll('li')].map(li => ({
            team: (li.querySelector('.card-team') || {}).textContent,
            pct: (li.querySelector('.card-pct') || {}).textContent,
            tom: li.classList.contains('empty'),
          }));
        }
        return {rader, kort};
      }, fasit);
      for (const k of Object.keys(fasit)) {
        const gale = funn.rader.filter(r => r[k].vist !== r[k].ventet);
        check(`${liga}: kolonnen "${k}" viser plass ${fasit[k][0]}–${fasit[k][1]}`, gale.length === 0,
          gale.slice(0, 4).map(r => `${r.team}: viste ${r[k].vist}, ventet ${r[k].ventet}`).join('; '));
        // Kortet skal liste lag fra SAMME sone, med samme prosent som tabellen.
        const rader = funn.kort[k].filter(x => !x.tom);
        const feilKort = rader.filter(x => {
          const r = funn.rader.find(y => y.team === x.team);
          return !r || r[k].ventet !== (x.pct === '0 %' ? '–' : x.pct);
        });
        check(`${liga}: kortet "${k}" viser samme tall som kolonnen`, feilKort.length === 0,
          feilKort.map(x => `${x.team}: kort ${x.pct}`).join('; '));
        // Et tomt kort er bare riktig hvis ingen lag faktisk er i kampen.
        if (funn.kort[k].some(x => x.tom) && k === 'europa') {
          const iKamp = funn.rader.filter(r => r[k].andel >= 0.05 && r[k].andel <= 0.95);
          check(`${liga}: kortet "${k}" er tomt bare når ingen kjemper om plassene`,
            iKamp.length === 0, `${iKamp.length} lag mellom 5 og 95 %: ` +
            iKamp.slice(0, 4).map(r => `${r.team} ${r[k].ventet}`).join(', '));
        }
      }
      // Merkene skal passe til sonen laget faktisk kjemper om. "Sikret plass"
      // (berget kontrakten) er ikke saken for et lag som fortsatt kan nå topp 6.
    // Regelen gjelder der ligaen ber om den (hideIfChance). OBOS gjør det;
    // Eliteserien viser "Sikret plass" til alle som har berget kontrakten.
      const merker = await tp.evaluate(soner => {
        const sum = (d, [lo, hi]) => { let v = 0; for (let q = lo; q <= hi; q++) v += d[q - 1]; return v; };
        const regler = LEAGUE.badges.filter(b => b.hideIfChance)
          .map(b => ({tekst: b.text, sone: b.hideIfChance.zone, over: b.hideIfChance.over}));
        return {regler, rader: [...document.querySelectorAll('#tbl tbody tr')].map(tr => ({
          team: tr.dataset.team,
          merke: (tr.querySelector('.badge .bt') || {}).textContent || '',
          topp: sum(lastMC[tr.dataset.team], soner.europa),
        }))};
      }, fasit);
      for (const regel of merker.regler) {
        const feilMerke = merker.rader.filter(m => m.merke === regel.tekst && m.topp > regel.over);
        check(`${liga}: "${regel.tekst}" bare for lag uten sjanse i topp-striden`,
          feilMerke.length === 0,
          feilMerke.map(m => `${m.team} har ${Math.round(m.topp * 100)} %`).join('; '));
      }
      await tp.close();
    }
    await page.bringToFront();

    // ---- 13. kamplisten viser bare gjenstående kamper ----
    setGroup('Kamplisten');
    for (const [url, liga] of [[base, 'Eliteserien'], [obosUrl, 'OBOS']]) {
      const fp = await open(1400, 900, url);
      const f = await fp.evaluate(() => ({
        spilte: [...document.querySelectorAll('#rounds .match.played')].length,
        igjen: [...document.querySelectorAll('#rounds .match')].length,
        // Merkede runder skal bare finnes der ligaen sier at en runde er flyttet.
        // Gruppene med flyttede enkeltkamper har samme utforming (4.10.2026),
        // men er ikke runder: de telles ikke her.
        flyttet: [...document.querySelectorAll('#rounds .round.moved:not([data-flyttet])')].map(d => +d.dataset.round),
        sierFlyttet: Object.keys(LEAGUE.movedRounds || {}).map(Number),
      }));
      check(`${liga}: kamplisten har ingen spilte kamper`, f.spilte === 0, `fant ${f.spilte}`);
      check(`${liga}: kamplisten har kamper igjen`, f.igjen > 0, `fant ${f.igjen}`);
      check(`${liga}: "(utsatt)" bare der ligaen sier det`,
        f.flyttet.every(r => f.sierFlyttet.includes(r)),
        `merket ${f.flyttet.join(', ')}, ligaen sier ${f.sierFlyttet.join(', ') || 'ingen'}`);
      await fp.close();
    }
    await page.bringToFront();

    // ---- 14. ligavelgeren i overskriften ----
    // Tittelen er en meny som bytter liga. Den skal gå til samme del av siden,
    // og laget du følger skal IKKE bli med over -- det spiller i den andre ligaen.
    setGroup('Ligavelgeren');
    const lp = await open(1400, 900, base);
    await settle(lp);
    const meny = await lp.evaluate(() => {
      const tabs = document.getElementById('leagueTabs');
      return {
        finnes: !!tabs,
        // Nedtrekket i tittelen er borte; tittelen er vanlig tekst.
        nedtrekk: !!(document.getElementById('leagueMenu') || document.getElementById('leagueBtn')),
        tittel: document.getElementById('leagueName').textContent,
        tittelErTekst: !document.querySelector('h1 button'),
        valg: [...(tabs ? tabs.querySelectorAll('a') : [])].map(a => ({
          href: a.getAttribute('href'), navn: a.textContent.trim(),
          her: a.getAttribute('aria-current') === 'page',
        })),
        // Fanene skal stå til HØYRE for logoen, før seksjonslenkene.
        etterLogo: tabs ? tabs.compareDocumentPosition(document.querySelector('.brand')) === Node.DOCUMENT_POSITION_PRECEDING : false,
        forLenker: tabs ? tabs.compareDocumentPosition(document.getElementById('navLinks')) === Node.DOCUMENT_POSITION_FOLLOWING : false,
        // Seksjonslenkene skal være urørt.
        lenker: [...document.querySelectorAll('#navLinks a[data-target]')].map(a => a.dataset.target),
      };
    });
    check('ligafanene ligger i toppmenyen', meny.finnes && meny.etterLogo && meny.forLenker,
      JSON.stringify({finnes: meny.finnes, etterLogo: meny.etterLogo, forLenker: meny.forLenker}));
    check('nedtrekket i tittelen er borte', !meny.nedtrekk && meny.tittelErTekst,
      `nedtrekk=${meny.nedtrekk}, tittelErTekst=${meny.tittelErTekst}`);
    check('tittelen er ligaens navn og sesong', /^Eliteserien \d{4}$/.test(meny.tittel), meny.tittel);
    check('fanene har begge ligaene', meny.valg.length === 2
      && meny.valg.some(v => v.href === '/eliteserien/') && meny.valg.some(v => v.href === '/obos/'),
      JSON.stringify(meny.valg));
    check('ligaen du er på er merket', meny.valg.filter(v => v.her).length === 1
      && meny.valg.find(v => v.her).href === '/eliteserien/', JSON.stringify(meny.valg));
    check('seksjonslenkene står der de står',
      JSON.stringify(meny.lenker) === JSON.stringify(['tabell', 'fxPanel', 'qaPanel', 'omModellen']),
      meny.lenker.join(', '));
    // Mobil: fanene på egen linje under logoen, så seksjonslenkene ikke blir trangere.
    await lp.setViewport({width: 390, height: 844});
    await sleep(400);
    const fanerMobil = await lp.evaluate(() => {
      const t = document.getElementById('leagueTabs').getBoundingClientRect();
      const n = document.querySelector('.nav-links').getBoundingClientRect();
      const b = document.querySelector('.brand').getBoundingClientRect();
      return {egenLinje: t.bottom <= n.top + 1, underLogo: t.top >= b.top,
              innenfor: t.left >= -1 && t.right <= innerWidth + 1,
              scroll: document.documentElement.scrollWidth - document.documentElement.clientWidth};
    });
    check('mobil: fanene har egen linje under logoen',
      fanerMobil.egenLinje && fanerMobil.underLogo, JSON.stringify(fanerMobil));
    check('mobil: fanene er innenfor skjermen, ingen sidelengs scroll',
      fanerMobil.innenfor && fanerMobil.scroll === 0, JSON.stringify(fanerMobil));
    await lp.setViewport({width: 1400, height: 900});
    await sleep(300);
    // Følg et lag, stå i kamplisten, og bytt.
    await lp.evaluate(lag => {
      const s = document.getElementById('teamSelect');
      s.value = lag; s.dispatchEvent(new Event('change'));
      location.hash = '#fxPanel';
    }, fulgt);
    await sleep(400);
    await lp.evaluate(() => document.querySelector('#leagueTabs a[data-league="obos"]').click());
    await sleep(1500);
    await lp.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true && lastMC', {timeout: 120000});
    const etter = await lp.evaluate(() => ({
      url: location.href, tittel: document.getElementById('leagueName').textContent,
      lag: document.getElementById('teamSelect').value, tekst: document.body.innerText,
      herHref: (() => {
        const a = [...document.querySelectorAll('#leagueTabs a')].find(x => x.getAttribute('aria-current'));
        return a ? a.getAttribute('href') : null;
      })(),
    }));
    check('byttet går til samme del av siden', /\/obos\/#fxPanel$/.test(etter.url), etter.url);
    check('tittelen viser den nye ligaen', /^OBOS-ligaen \d{4}$/.test(etter.tittel), etter.tittel);
    check('den nye ligaen er markert som aktiv', etter.herHref === '/obos/', String(etter.herHref));
    check('fulgt lag følger ikke med over', etter.lag === '' || obosLag.includes(etter.lag), `valgte "${etter.lag}"`);
    check(`ingen tekst nevner ${fulgt} etter byttet`, !etter.tekst.includes(fulgt),
      (etter.tekst.split('\n').find(l => l.includes(fulgt)) || '').slice(0, 120));
    await lp.close();
    await page.bringToFront();

    // ---- 15. forsiden ----
    // Folk som har vært her før, sendes rett til ligaen de sist brukte;
    // førstegangsbesøkende blir på oversikten (20.10.2026). Teksten og
    // lenkene skal STÅ i HTML-en, for søkemotorer og for /?velg.
    setGroup('Forsiden');
    const rot = base.replace('/eliteserien/', '/');
    const ferskt = async (url) => {
      const ctx = await browser.createBrowserContext();
      const p = await ctx.newPage();
      await p.setViewport({width: 1400, height: 900});
      await p.goto(url, {waitUntil: 'networkidle0'});
      await sleep(900);
      const u = p.url();
      await ctx.close();
      return u;
    };
    // Fra 20.10.2026 videresendes bare den som har vært her før (tk:sisteLiga);
    // førstegangsbesøk og søkemotorer blir på oversikten (gruppen «statisk»).
    check('førstegangsbesøk blir på oversikten (ingen videresending uten tk:sisteLiga)', new URL(await ferskt(rot)).pathname === '/',
      await ferskt(rot));
    // Forsiden har ingen simulering, så den vanlige open() (som venter på
    // lastMCFinal) kan ikke brukes her.
    const oversikt = await browser.newPage();
    oversikt.on('pageerror', e => errors.push(`${rot}?velg: ${e.message}`));
    await oversikt.setViewport({width: 1400, height: 900});
    await oversikt.goto(rot + '?velg', {waitUntil: 'networkidle0'});
    await sleep(600);
    const fp2 = await oversikt.evaluate(() => ({
      url: location.href,
      lenker: [...document.querySelectorAll('.leagues a')].map(a => a.getAttribute('href')),
      tekst: document.body.innerText,
    }));
    check('/?velg blir stående på oversikten', /\?velg$/.test(fp2.url), fp2.url);
    check('oversikten lenker til begge ligaene',
      fp2.lenker.includes('/eliteserien/') && fp2.lenker.includes('/obos/'), fp2.lenker.join(', '));
    check('oversikten omtaler begge ligaene',
      /Eliteserien/.test(fp2.tekst) && /OBOS-ligaen/.test(fp2.tekst), fp2.tekst.slice(0, 120));
    await oversikt.close();
    // Og HTML-en selv, uten JS, slik en søkemotor først ser den.
    const raa = await (await fetch(rot)).text().catch(() => '');
    if (raa) {
      check('lenkene står i HTML-en, ikke bare etter JS',
        raa.includes('href="/eliteserien/"') && raa.includes('href="/obos/"'), 'fant dem ikke');
    }
    await page.bringToFront();

    // ---- 16. lagfarger ----
    // Hver liga har sine egne klubbfarger. Ingen lag skal falle til den
    // nøytrale reservefargen -- da ville OBOS-lagene fått Tabellkalkulators
    // egen blå i stedet for draktfargen sin.
    setGroup('Lagfarger');
    for (const [url, liga] of [[base, 'Eliteserien'], [obosUrl, 'OBOS']]) {
      const cp = await open(1400, 900, url);
      const farger = await cp.evaluate(() => {
        const felt = ['fill', 'deep', 'fillText', 'textLight', 'textDark', 'topDark', 'topDeepDark'];
        const mangler = TEAMS.filter(t => !TEAM_COLORS[t]);
        const ufullstendig = TEAMS.filter(t => TEAM_COLORS[t] &&
          felt.some(f => !/^#[0-9a-f]{6}$/i.test(TEAM_COLORS[t][f] || '')));
        // To lag KAN ha samme farge: bare ett lag vises om gangen, så de står
        // aldri side om side (Lillestrøm og Start i Eliteserien, Bryne,
        // Kongsvinger og Lyn i OBOS). Kravet er at hvert lag HAR en farge.
        return {
          lag: TEAMS.length, mangler, ufullstendig,
          reserve: NEUTRAL_ACCENT.fill,
          somReserve: TEAMS.filter(t => TEAM_COLORS[t] && TEAM_COLORS[t].fill === NEUTRAL_ACCENT.fill),
          ekstra: Object.keys(TEAM_COLORS).filter(t => !TEAMS.includes(t)),
        };
      });
      check(`${liga}: alle ${farger.lag} lag har en farge`, farger.mangler.length === 0,
        `mangler: ${farger.mangler.join(', ')}`);
      check(`${liga}: alle fargene har alle sju variantene`, farger.ufullstendig.length === 0,
        farger.ufullstendig.join(', '));
      check(`${liga}: ingen bruker reservefargen`, farger.somReserve.length === 0,
        `${farger.somReserve.join(', ')} har ${farger.reserve}`);
      check(`${liga}: ingen farger for lag som ikke er i ligaen`, farger.ekstra.length === 0,
        farger.ekstra.join(', '));
      // Og fargen skal faktisk bli brukt når laget følges, ikke bare finnes.
      const brukt = await cp.evaluate(() => {
        const t = TEAMS[0];
        const s = document.getElementById('teamSelect');
        s.value = t; s.dispatchEvent(new Event('change'));
        const v = getComputedStyle(document.documentElement).getPropertyValue('--team-fill').trim();
        return {t, v, ventet: TEAM_COLORS[t].fill};
      });
      check(`${liga}: fargen tas i bruk når laget følges`,
        brukt.v.toLowerCase() === brukt.ventet.toLowerCase(),
        `${brukt.t}: siden brukte ${brukt.v}, ventet ${brukt.ventet}`);
      await cp.close();
    }
    await page.bringToFront();

    // ---- 17. forrige kamp mot forventningen før avspark ----
    // Tallet skal komme fra det som var lagret FØR kampen (prekick.json),
    // ellers sluttoddsen. Aldri regnet på nytt nå: dagens lagstyrker har sett
    // resultatet, og da ville "overraskende" vært etterpåklokskap.
    setGroup('Forrige kamp mot forventningen');
    for (const [url, liga] of [[base, 'Eliteserien'], [obosUrl, 'OBOS']]) {
      const fk = await open(1400, 900, url);
      await settle(fk);
      const f = await fk.evaluate(() => {
        // Kilden skal aldri være dagens modell.
        const kilder = new Set();
        const linjer = [];
        for (const t of TEAMS) {
          const e = lastMatchEntry(t);
          if (!e) continue;
          const p = e.home ? preKickProbs(e.home, e.away) : null;
          if (p) kilder.add(p.kilde);
          const l = qaLastMatchLine(t, e);
          if (l) linjer.push({team: t, html: l.html, harTall: !!p,
                              sum: p ? p.H + p.U + p.B : null});
        }
        return {kilder: [...kilder], linjer, prekick: PREKICK ? Object.keys(PREKICK).length : 0,
                closing: CLOSING ? Object.keys(CLOSING).length : 0};
      });
      check(`${liga}: kildene er lagrede tall, ikke dagens modell`,
        f.kilder.every(k => ['odds og modell', 'modellen', 'sluttoddsen'].includes(k)),
        f.kilder.join(', '));
      const medTall = f.linjer.filter(l => l.harTall);
      check(`${liga}: sannsynlighetene summerer til 1`,
        medTall.every(l => Math.abs(l.sum - 1) < 1e-3),
        medTall.filter(l => Math.abs(l.sum - 1) >= 1e-3).map(l => `${l.team}: ${l.sum}`).join('; '));
      // Linja i lagboksen sier bare resultatet og hva det gjorde med lagets
      // sjanse (29.9.2026): ingen odds, marked eller hva som var ventet. Det
      // står i svaret på "Hva betydde forrige kamp?". Store bokstaver teller:
      // "Odds" er et lag i OBOS.
      const kildeOrd = f.linjer.filter(l => /ventet|markedet|modellen|\bodds\b|sluttodds|av tilfellene|sjanse for (seier|uavgjort|tap)/.test(l.html));
      check(`${liga}: linja nevner ikke odds, marked eller hva som var ventet`,
        kildeOrd.length === 0, kildeOrd.slice(0, 3).map(l => `${l.team}: ${l.html}`).join(' | '));
      // Samme form for alle lagene, også når resultatet endret lite.
      const form = f.linjer.filter(l => !/^Forrige kamp: \d+-\d+ mot [^.]+\.( (Seieren|Uavgjort|Tapet) (økte|senket) .+ med <b class="(good|bad)">\d+<\/b> prosentpoeng\.| Resultatet endret lite på .+\.)?$/.test(l.html));
      check(`${liga}: linja har samme form for alle lagene`,
        form.length === 0 && f.linjer.length === 16, form.slice(0, 3).map(l => `${l.team}: ${l.html}`).join(' | ') || `${f.linjer.length} linjer`);
      // Og det skal faktisk finnes tall å bruke for minst ett lag.
      check(`${liga}: har lagrede tall å måle mot`,
        f.prekick + f.closing > 0, `prekick ${f.prekick}, sluttodds ${f.closing}`);
      // Kjernen: tallet skal være endringen mot FORVENTNINGEN, ikke mot seier.
      // Et tap som var ventet i 72 % av tilfellene kan ikke flytte sjansen
      // mer enn avstanden fra forventningen til utfallet.
      const regnestykke = await fk.evaluate(async () => {
        const ut = [];
        for (const t of TEAMS) {
          const d = await qaLastMatchData(t);
          if (!d || d.noMatch || d.pp == null) continue;
          const sjanse = o => o === d.actual ? d.tableP
            : Math.min(1, Math.max(0, d.tableP + d.alts.find(x => x.o === o).d));
          const qFor = o => o === 'draw' ? 'U' : ((o === 'win') === d.isHome ? 'H' : 'B');
          const E = ['win', 'draw', 'loss'].reduce((s, o) => s + (d.preKick[qFor(o)] || 0) * sjanse(o), 0);
          // Avstanden fra forventningen til det beste/verste utfallet: pp kan
          // aldri være større enn spennet mellom utfallene.
          const alle = ['win', 'draw', 'loss'].map(sjanse);
          ut.push({team: t, pp: d.pp, E, tableP: d.tableP,
                   ventet: Math.round(d.tableP * 100) - Math.round(E * 100),
                   spenn: (Math.max(...alle) - Math.min(...alle)) * 100,
                   pSum: ['win', 'draw', 'loss'].reduce((s, o) => s + (d.preKick[qFor(o)] || 0), 0)});
        }
        return ut;
      });
      const feilPp = regnestykke.filter(r => r.pp !== r.ventet);
      check(`${liga}: pp er endringen mot forventningen`, feilPp.length === 0,
        feilPp.slice(0, 3).map(r => `${r.team}: pp ${r.pp}, mot forventning ${r.ventet}`).join('; '));
      const forStort = regnestykke.filter(r => Math.abs(r.pp) > r.spenn + 1);
      check(`${liga}: pp er aldri større enn spennet mellom utfallene`,
        forStort.length === 0,
        forStort.slice(0, 3).map(r => `${r.team}: pp ${r.pp}, spenn ${r.spenn.toFixed(0)}`).join('; '));
      check(`${liga}: utfallssannsynlighetene før kampen summerer til 1`,
        regnestykke.every(r => Math.abs(r.pSum - 1) < 1e-3),
        regnestykke.filter(r => Math.abs(r.pSum - 1) >= 1e-3).map(r => `${r.team}: ${r.pSum}`).join('; '));
      await fk.close();
    }
    await forrigeKampScenario();
    await nesteKampKort();
    await nesteKampLinje();
    await betingetLike();
    await nullstillGrunnlag();
    await rundemerknad();
    await overskriftKanter();
    await tidsrekkefolge();
    await fyllrunden();
    await lagboks();
    await nedkort();
    await kvalikkol();
    await rundeslutt();
    await tabellbilde();
    await nyedata();
    await forrigedelt();
    await matstatus();
    await flyttede();
    await page.bringToFront();

    // ---- 18. rulling til svaret på iPad-bredder ----
    // Trykker man på et spørsmål, skal SPØRSMÅLET stå øverst, rett under den
    // faste menylinja, med svaret under. Før ble svaret rullet inn med
    // block:'nearest', og på iPad havnet spørsmålet nederst på skjermen.
    setGroup('Rulling til svaret');
    for (const [w, h] of [[768, 1024], [820, 1180], [1024, 768], [1180, 820], [1366, 1024]]) {
      const sp = await open(w, h, obosUrl);
      await settle(sp);
      await sp.evaluate(() => { qaSetOpen(true); });
      await sleep(300);
      await sp.evaluate(() => document.querySelector('#qaButtons button').click());
      await sp.waitForFunction(
        'document.getElementById("qaAnswer") && document.getElementById("qaAnswer").textContent.length > 20',
        {timeout: 60000});
      await sleep(1400);   // den myke rullingen må få gå ferdig
      const r = await sp.evaluate(() => {
        const item = document.querySelector('.qa-item.active');
        const q = item.querySelector('button').getBoundingClientRect();
        const nav = document.querySelector('.topnav').getBoundingClientRect();
        const svar = document.getElementById('qaAnswer').getBoundingClientRect();
        return {qTop: Math.round(q.top), navBunn: Math.round(nav.bottom),
                svarTop: Math.round(svar.top), vh: innerHeight,
                scroll: document.documentElement.scrollWidth - document.documentElement.clientWidth};
      });
      // Under menylinja, ikke bak den.
      check(`${w} px: spørsmålet står under menylinja`, r.qTop >= r.navBunn - 2,
        `spørsmål ${r.qTop}, menylinja slutter ${r.navBunn}`);
      // Øverst, ikke nederst: godt over midten av skjermen.
      check(`${w} px: spørsmålet står øverst, ikke nederst`, r.qTop < r.vh * 0.5,
        `spørsmål ${r.qTop} av ${r.vh} px høyde`);
      // Og svaret skal begynne på skjermen, ikke under kanten.
      check(`${w} px: svaret begynner synlig`, r.svarTop < r.vh,
        `svaret starter ${r.svarTop} av ${r.vh}`);
      check(`${w} px: ingen sidelengs scroll`, r.scroll === 0, `${r.scroll} px`);
      await sp.close();
    }
    await page.bringToFront();

    // ---- 19. tokolonnesgrensen på 1100 px ----
    // iPad Air på tvers (1180) får tabell og sidekolonne ved siden av hverandre,
    // 1024 beholder én kolonne. Tabellen skal få plass uten å scrolle sidelengs
    // -- målt på .tblwrap rundt #tbl, ikke på en av tabellene i forklaringene.
    setGroup('Tokolonnesgrensen');
    for (const [url, liga] of [[base, 'Eliteserien'], [obosUrl, 'OBOS']]) {
      for (const [w, h, kol] of [[1024, 768, 1], [1099, 800, 1], [1100, 800, 2], [1180, 820, 2], [1219, 900, 2], [1366, 1024, 2]]) {
        const gp = await open(w, h, url);
        await sleep(500);
        const r = await gp.evaluate(() => {
          const g = getComputedStyle(document.querySelector('.wrap')).gridTemplateColumns.split(' ').filter(Boolean).length;
          const tw = document.getElementById('tbl').parentElement;
          const ikon = [...document.querySelectorAll('#tbl .badge .bt')].some(b => b.offsetParent !== null);
          return {g, scroll: tw.scrollWidth - tw.clientWidth, tekstmerke: ikon,
                  side: document.documentElement.scrollWidth - document.documentElement.clientWidth};
        });
        check(`${liga} ${w} px: ${kol} kolonne${kol > 1 ? 'r' : ''}`, r.g === kol, `fikk ${r.g}`);
        check(`${liga} ${w} px: tabellen scroller ikke sidelengs`, r.scroll <= 0 && r.side === 0,
          `tabell ${r.scroll} px, side ${r.side} px`);
        if (w >= 1100 && w <= 1219) {
          check(`${liga} ${w} px: merket vises som ikon`, !r.tekstmerke, 'merketekst synlig');
        }
        await gp.close();
      }
    }
    await page.bringToFront();

    // ---- 20. "Siste runde" sammenfoldet som standard, valget huskes per liga ----
    setGroup('Forrige runde');
    {
      const ctx = await browser.createBrowserContext();   // rent localStorage
      const nySide = async (url, w, h) => {
        const p = await ctx.newPage();
        p.on('pageerror', e => errors.push(`${url}: ${e.message}`));
        await p.setViewport({width: w, height: h});
        await p.goto(url, {waitUntil: 'networkidle0'});
        await p.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true && lastMC', {timeout: 120000});
        return p;
      };
      const tilstand = p => p.evaluate(() => {
        const el = document.getElementById('recentPanel');
        const s = el.querySelector('summary');
        return {open: el.open, tittel: s.textContent.replace(/\s+/g, ' ').trim(),
                // checkVisibility, ikke offsetParent: Chrome skjuler innholdet i en lukket
                // <details> med content-visibility, og da er offsetParent fortsatt satt.
                kamperSynlige: [...el.querySelectorAll('.match')].some(m => m.checkVisibility())};
      });
      for (const [url, liga] of [[base, 'Eliteserien'], [obosUrl, 'OBOS']]) {
        for (const [w, h, enhet] of [[1400, 900, 'PC'], [390, 844, 'mobil']]) {
          const p = await nySide(url, w, h);
          const t = await tilstand(p);
          check(`${liga} ${enhet}: sammenfoldet som standard`, !t.open && !t.kamperSynlige, JSON.stringify(t));
          check(`${liga} ${enhet}: overskriften viser runden`, /^Forrige runde .*Runde \d+/.test(t.tittel), t.tittel);
          await p.close();
        }
      }
      // Åpne på Eliteserien: huskes der, men ikke på OBOS.
      let p = await nySide(base, 1400, 900);
      await p.click('#recentPanel > summary');
      await sleep(300);
      const etterKlikk = await tilstand(p);
      check('åpnes med et trykk på overskriften', etterKlikk.open && etterKlikk.kamperSynlige, JSON.stringify(etterKlikk));
      await p.close();
      p = await nySide(base, 1400, 900);
      check('Eliteserien husker at den er åpnet', (await tilstand(p)).open);
      await p.close();
      p = await nySide(obosUrl, 1400, 900);
      check('OBOS er fortsatt sammenfoldet (valget gjelder én liga)', !(await tilstand(p)).open);
      const nokkel = await p.evaluate(() => Object.keys(localStorage).filter(k => /recentOpen/.test(k)));
      check('valget lagres med ligaens id i nøkkelen', nokkel.length === 1 && nokkel[0] === 'eliteserien:recentOpen',
        nokkel.join(', '));
      await p.close();
      await ctx.close();
    }
    await page.bringToFront();

    // ---- 21. trykk i tabellen: lagnavnet følger laget, Form-tallet viser grafen ----
    setGroup('Trykk i tabellen');
    for (const [url, liga] of [[base, 'Eliteserien'], [obosUrl, 'OBOS']]) {
      for (const [w, h, enhet] of [[1400, 900, 'PC'], [390, 844, 'mobil']]) {
        const ctx = await browser.createBrowserContext();
        const p = await ctx.newPage();
        p.on('pageerror', e => errors.push(`${url}: ${e.message}`));
        await p.setViewport({width: w, height: h});
        await p.goto(url, {waitUntil: 'networkidle0'});
        await p.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true && lastMC', {timeout: 120000});
        const lag = await p.evaluate(() => TEAMS[3]);
        const tilstand = () => p.evaluate(() => ({
          valgt: document.getElementById('teamSelect').value,
          fulgt: (document.querySelector('#tbl tr.followed') || {}).dataset?.team || '',
          boks: !document.getElementById('verdict').hidden,
          graf: !document.getElementById('formModalBackdrop').hidden,
        }));
        // Lagnavnet: velger laget, som "Følg laget ditt", og åpner ikke grafen.
        await p.click(`#tbl .teamname[data-team="${lag}"]`);
        await sleep(600);
        let t = await tilstand();
        check(`${liga} ${enhet}: trykk på lagnavnet følger laget`,
          t.valgt === lag && t.fulgt === lag && t.boks, JSON.stringify(t));
        check(`${liga} ${enhet}: lagnavnet åpner ikke formgrafen`, !t.graf, JSON.stringify(t));
        // Et nytt trykk på samme lag velger det bort.
        await p.click(`#tbl .teamname[data-team="${lag}"]`);
        await sleep(600);
        t = await tilstand();
        check(`${liga} ${enhet}: nytt trykk velger laget bort`, t.valgt === '' && t.fulgt === '', JSON.stringify(t));
        // Form-tallet: åpner formgrafen for riktig lag, og endrer ikke hvilket lag som følges.
        await p.click(`#tbl button.formbox[data-team="${lag}"]`);
        await sleep(400);
        t = await tilstand();
        const tittel = await p.evaluate(() => document.getElementById('formModalTitle').textContent);
        check(`${liga} ${enhet}: trykk på Form-tallet åpner formgrafen for laget`,
          t.graf && tittel === lag, `${JSON.stringify(t)} tittel "${tittel}"`);
        check(`${liga} ${enhet}: Form-tallet endrer ikke fulgt lag`, t.valgt === '', JSON.stringify(t));
        await ctx.close();
      }
    }
    await page.bringToFront();

    // ---- 22. "Rundens viktigste kamp i ligaen" følger den faste malen ----
    setGroup('Rundens viktigste kamp');
    for (const [url, liga] of [[base, 'Eliteserien'], [obosUrl, 'OBOS']]) {
      const kp = await open(1400, 900, url);
      await settle(kp);
      // Dataene bak svaret hentes i samme kjøring (samme frø, samme tall), så
      // testen vet hvilke avsnitt som skal stå der.
      const {svar, andre, tett} = await kp.evaluate(async () => {
        const q = QA_QUESTIONS.find(x => x.id === 'keyround');
        const d = await qaKeyRoundData();
        return {svar: await q.run(''), andre: d.best.teams.length - 1, tett: d.close.length};
      });
      // Leses som AVSNITT, ikke linjeindekser: kampen, laget kampen betyr mest
      // for, de andre lagene (bare når andre lag flyttes minst to
      // prosentpoeng) og de like viktige kampene (bare når det finnes slike).
      // Antallet følger altså dataene: med modellen fra 30. september 2026 har
      // OBOS ingen like viktig kamp i runden, og svaret har tre avsnitt.
      const avsnitt = svar.split('\n\n');
      const ventet = 2 + (andre > 0 ? 1 : 0) + (tett > 0 ? 1 : 0);
      check(`${liga}: avsnittene følger dataene (${andre} andre lag, ${tett} like viktige kamper)`,
        avsnitt.length === ventet, `${avsnitt.length} avsnitt, ventet ${ventet}`);
      if (andre > 0) check(`${liga}: tredje avsnitt gjelder de andre lagene`,
        / påvirkes også\. /.test(avsnitt[2] || ''), avsnitt[2]);
      if (tett > 0) check(`${liga}: siste avsnitt gjelder de like viktige kampene`,
        /omtrent like viktige?: /.test(avsnitt[avsnitt.length - 1] || ''), avsnitt[avsnitt.length - 1]);
      check(`${liga}: første avsnitt sier kamp og strid`,
        /^Rundens viktigste kamp er .+ mot .+ \S+ \d+\. \w+\. Den påvirker .+ mest\.$/.test(avsnitt[0]),
        avsnitt[0]);
      const l = (avsnitt[1] || '').split('\n');
      check(`${liga}: andre avsnitt sier hvem kampen betyr mest for`,
        /^Kampen betyr mest for .+:$/.test(l[0]), l[0]);
      // Nøyaktig tre utfallslinjer, og bare ett lag får tall.
      const utfall = l.slice(1, 4);
      const egen = utfall.every((x, i) => new RegExp(`^${['Seier', 'Uavgjort', 'Tap'][i]}: ${PCTL}$`).test(x));
      const annet = utfall.every((x, i) => new RegExp(i === 1 ? `^Uavgjort: ${PCTL}$` : `^.+-seier: ${PCTL}$`).test(x));
      check(`${liga}: tre utfall, i rekkefølgen seier, uavgjort, tap`, egen || annet, utfall.join(' | '));
      check(`${liga}: så dagens nivå`,
        new RegExp(`^.+(sjansen|faren) er ${PCTL} før kampen\.$`).test(l[4]), l[4]);
      // De øvrige avsnittene: retning uten tall.
      const rest = avsnitt.slice(2).join(' ');
      check(`${liga}: de andre lagene får ingen tall`,
        !rest || !new RegExp(PCTL).test(rest.replace(/ligger like bak.*/, '')), rest.slice(0, 160));
      check(`${liga}: bare ett lag har utfallstall`,
        (svar.match(new RegExp(PCTL, 'g')) || []).length === 4,
        (svar.match(new RegExp(PCTL, 'g')) || []).join(', '));
      await kp.close();
    }
    await page.bringToFront();

    // ---- 22a. "Kopier tekst" i svarene og i lagboksen ----
    // Nederst i hvert svar i "Spør om tabellen" og i lagboksen for laget man
    // følger står én dempet knapp, "Kopier tekst" (ingen "Kopier lenke": lenken
    // kopieres med "Del" og "Del scenario"). I svaret gir den spørsmålet,
    // svaret og "Tabellkalkulator, per <dato>: <lenke til ligasiden>" (navnet uten ".no", så det blir én lenke); i
    // lagboksen lagnavnet,
    // sjansene slik boksen viser dem (alle sonene i boksen, eller linja
    // «Ingenting er i spill», 1.12.2026), linja om forrige kamp,
    // det første avsnittet av "Hva må ... gjøre?" og kildelinja. Med et
    // scenario starter teksten med "Scenario, ikke dagens tall. Forutsetter:"
    // og resultatene (høyst fem, ellers "og N andre resultater"), kildelinja er
    // "Scenario laget på Tabellkalkulator, per <dato>: <scenariolenken>"
    // (samme som "Del scenario"), og svaret på siden
    // har merkelappen "Simulert". Datoen regnes her fra filene: når
    // grunnlagsfilen tallene bygger på ble laget ("laget"), eller når
    // model.json ble tilpasset hvis filen ikke er i bruk, i norsk tid. Det
    // lagboksen skal kopiere, leses her fra boksen og svaret på siden, ikke fra
    // kopifunksjonen. Utklippstavlen byttes ut med en opptaker.
    setGroup('Kopier tekst: i svarene og i lagboksen');
    const MND = ['januar', 'februar', 'mars', 'april', 'mai', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'desember'];
    const kopiDatoVentet = (mappe, grunnlagIBruk) => {
      const les = f => { try { return JSON.parse(fs.readFileSync(dataFil(mappe, 'data', f), 'utf8')); } catch (_) { return {}; } };
      const t = new Date(grunnlagIBruk ? les('grunnlag.json').laget : les('model.json').fitted_at);
      const d = Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone: 'Europe/Oslo', day: 'numeric', month: 'numeric'})
        .formatToParts(t).map(x => [x.type, x.value]));
      return `${+d.day}. ${MND[+d.month - 1]}`;
    };
    const kopiOpptaker = pg => pg.evaluate(() => { window.__kopi = []; navigator.clipboard.writeText = async t => { window.__kopi.push(t); }; });
    const velgLag = async (pg, lagNavn) => {
      await pg.evaluate(l => { const sel = document.getElementById('teamSelect'); sel.value = l; sel.dispatchEvent(new Event('change')); }, lagNavn);
      await settle(pg);
    };
    const kopiSvar = async (pg, lagNavn, qid) => {
      await velgLag(pg, lagNavn);
      await pg.evaluate(q => runQaQuestion(q, false, true), qid);
      await pg.waitForSelector('#qaAnswer .qa-kopi [data-kopi="tekst"]', {timeout: 60000});
      return pg.evaluate(() => { const a = document.getElementById('qaAnswer');
        return {sporsmal: document.querySelector('.qa-item.active > button').textContent,
          // Svaret vises som avsnitt eller rader (5.10.2026); teksten er qaKopi.svar.
          svar: a.querySelector('.qt, .qr') && qaKopi ? qaKopi.svar : '',
          knapper: [...a.querySelectorAll('.qa-kopi > button')].map(b => ({hva: b.dataset.kopi, tekst: b.textContent.trim(), type: b.type,
            ikon: (b.querySelector('svg path') || {}).outerHTML || ''})),
          lenkeknapp: document.querySelectorAll('[data-kopi="lenke"]').length,
          andre: [...document.querySelectorAll('.kopi, [data-kopi]')].filter(b => !b.closest('#qaAnswer') && !b.closest('#verdict')).length}; });
    };
    // Det lagboksen viser: sjansene (knappene i boksen, eller setningen når
    // ingenting er i spill) og linja om forrige kamp, som tekst.
    const lagboksen = pg => pg.evaluate(() => {
      const v = document.getElementById('verdict');
      const soner = [...v.querySelectorAll('.odds-jump')].map(b => ({key: b.dataset.zone, pct: b.querySelector('strong').textContent.trim(),
        label: b.textContent.replace(b.querySelector('strong').textContent, '').trim()}));
      const flat = v.querySelector('.odds-row.flat');
      const lm = v.querySelector('.lastmatch');
      return {soner, flat: flat ? flat.textContent.trim() : null, lm: lm ? lm.textContent.trim() : null,
        knapper: [...v.querySelectorAll('.kopi')].map(b => ({hva: b.dataset.kopi, tekst: b.textContent.trim(), type: b.type})),
        ekspandert: v.classList.contains('expanded')};
    });
    const sjanserVentet = lb => {
      if (lb.flat) return lb.flat;
      // Kopien viser det samme som boksen (1.12.2026): alle sonene i boksen.
      return lb.soner.map(x => `${x.label} ${x.pct}`).join(', ');
    };
    for (const [url, liga, mappe, lag, qid, lag2, qid2] of [[base, 'Eliteserien', 'eliteserien', 'Bodø/Glimt', 'nextmatch', '', 'keyround'],
                                                         [obosUrl, 'OBOS', 'obos', 'Kongsvinger', 'howto', '', 'luck']]) {
      const kp = await open(1400, 900, url);
      await kp.waitForFunction('GRUNNLAG_STATUS!=="venter"', {timeout: 60000});
      await settle(kp);
      await kopiOpptaker(kp);
      const iBruk = await kp.evaluate(() => GRUNNLAG_STATUS === 'i bruk');
      const dato = kopiDatoVentet(mappe, iBruk), side = `https://tabellkalkulator.no/${mappe}/`, kilde = `Tabellkalkulator, per ${dato}: ${side}`;
      // Én lenke i teksten: navnet står uten ".no", ellers blir det en lenke til.
      const enLenke = t => (t.match(/https?:\/\//g) || []).length === 1 && !/tabellkalkulator\.no/i.test(t.replace(/https?:\/\/\S+/g, ''));
      check(`${liga}: datoen i kildelinja er fra ${iBruk ? 'grunnlagsfilen' : 'model.json'} (${dato})`, /^\d{1,2}\. [a-zæøå]+$/.test(dato), dato);
      for (const [l, q] of [[lag, qid], [lag2, qid2]]) {
        const r = await kopiSvar(kp, l, q);
        const n0 = await kp.evaluate(() => window.__kopi.length);
        // Med Enter, og så med mellomromstasten.
        await kp.focus('#qaAnswer [data-kopi="tekst"]'); await kp.keyboard.press('Enter');
        await kp.waitForFunction(n => window.__kopi.length === n + 1, {timeout: 5000}, n0);
        const etter = await kp.$eval('#qaAnswer [data-kopi="tekst"]', b => b.textContent.trim());
        await kp.focus('#qaAnswer [data-kopi="tekst"]'); await kp.keyboard.press('Space');
        await kp.waitForFunction(n => window.__kopi.length === n + 2, {timeout: 5000}, n0);
        const [tekst, tekstIgjen] = await kp.evaluate(n => window.__kopi.slice(n), n0);
        const hva = `${q}${l ? ' for ' + l : ''}`;
        if (q === qid) {
          check(`${liga}: én knapp nederst i svaret, "Kopier tekst" med ikon, ingen "Kopier lenke" og ingen andre kopiknapper utenom lagboksen`,
            r.knapper.length === 1 && r.knapper[0].hva === 'tekst' && r.knapper[0].tekst === 'Kopier tekst' && r.knapper[0].type === 'button'
              && r.knapper[0].ikon && r.lenkeknapp === 0 && r.andre === 0,
            JSON.stringify({knapper: r.knapper.map(b => [b.hva, b.tekst, b.type]), lenke: r.lenkeknapp, andre: r.andre}));
          check(`${liga}: knappen viser "Kopiert" etter trykket`, etter === 'Kopiert', etter);
          check(`${liga}: uten scenario har svaret ikke merkelappen "Simulert"`, !(await kp.$('#qaAnswer .qa-merke')));
        }
        check(`${liga} (${hva}): "Kopier tekst" gir spørsmålet, svaret og "${kilde}", med lenken til ligasiden bare der, med Enter og mellomrom`,
          r.svar.length > 20 && tekst === `${r.sporsmal}\n${r.svar}\n${kilde}` && tekstIgjen === tekst
            && enLenke(tekst) && tekst.endsWith(`: ${side}`),
          JSON.stringify(tekst));
      }
      await new Promise(r => setTimeout(r, 2700));
      check(`${liga}: knappen går tilbake til "Kopier tekst"`,
        JSON.stringify(await kp.$$eval('#qaAnswer .qa-kopi > button', bs => bs.map(b => b.textContent.trim()))) === JSON.stringify(['Kopier tekst']));

      // Lagboksen: et topplag, et midtlag og et bunnlag (plass 1, 8 og 16 i
      // tabellen fra det frosne bildet).
      const rekke = await kp.evaluate(() => compute().rows.map(r => r.name));
      for (const [hvem, l] of [['topplag', rekke[0]], ['midtlag', rekke[7]], ['bunnlag', rekke[rekke.length - 1]]]) {
        const hm = await kopiSvar(kp, l, 'howto');
        const lb = await lagboksen(kp);
        const n1 = await kp.evaluate(() => window.__kopi.length);
        await kp.focus('#verdict [data-kopi="lagboks"]'); await kp.keyboard.press('Enter');
        await kp.waitForFunction(n => window.__kopi.length === n + 1, {timeout: 20000}, n1);
        const t = await kp.evaluate(n => window.__kopi[n], n1);
        const lb2 = await lagboksen(kp);
        const forste = hm.svar.split(/\n\s*\n/)[0].trim();
        const ventet = [l, sjanserVentet(lb), lb.lm, forste, kilde].filter(Boolean).join('\n');
        check(`${liga}, lagboksen (${hvem}, ${l}): én knapp, "Kopier tekst"`,
          lb.knapper.length === 1 && lb.knapper[0].tekst === 'Kopier tekst' && lb.knapper[0].type === 'button', JSON.stringify(lb.knapper));
        check(`${liga}, lagboksen (${hvem}, ${l}): lagnavnet, sjansene som er relevante, forrige kamp, første avsnitt av "Hva må ... gjøre?" og "${kilde}", med én lenke`,
          t === ventet && !!lb.lm && forste.length > 20 && enLenke(t), JSON.stringify({t, ventet}));
        check(`${liga}, lagboksen (${hvem}, ${l}): "Kopiert" etter trykket, og boksen klappes ikke sammen eller ut`,
          lb2.knapper[0].tekst === 'Kopiert' && lb2.ekspandert === lb.ekspandert, JSON.stringify(lb2));
      }
      // Soneregelen, på et lag som står i fare med en sone under 1 % (finnes
      // det et i bildet): faresonen under 1 % står likevel.
      const iFare = await kp.evaluate(() => compute().rows.map(r => r.name).find(t => {
        const d = lastMC[t]; const v = k => sonesjanse(d, k);
        return (v('kvalik') >= 0.005 && v('nedrykk') < 0.005) || (v('nedrykk') >= 0.005 && v('kvalik') < 0.005); }));
      if (iFare) {
        await velgLag(kp, iFare);
        const t = await kp.evaluate(async l => (await kopiTekstLagboks(l)).split('\n')[1], iFare);
        check(`${liga}, lagboksen (${iFare}): står i fare, så både kvalik og nedrykk står med, også den under 1 %`,
          /(Kvalik|Nedrykk) <1 %/.test(t) && /Kvalik/.test(t) && /Nedrykk/.test(t), t);
      }
      const trygg = await kp.evaluate(() => compute().rows.map(r => r.name).find(t => {
        const d = lastMC[t]; return sonesjanse(d, 'kvalik') < 0.005 && sonesjanse(d, 'nedrykk') < 0.005; }));
      await velgLag(kp, trygg);
      const tt = await kp.evaluate(async l => (await kopiTekstLagboks(l)).split('\n')[1], trygg);
      check(`${liga}, lagboksen (${trygg}): står ikke i fare, så kvalik og nedrykk under 1 % står ikke med`,
        !/Kvalik|Nedrykk/.test(tt), tt);

      // Et scenario. Forutsetningen skrives her fra kamplisten (resultatene
      // lagt inn først, så de simulerte; høyst fem med navn), ikke av sidens
      // kode.
      const forutsetter = async () => { const fylte = await kp.evaluate(() => matches.filter(m => m.hg != null && m.ag != null)
          .map(m => ({t: `${m.home}-${m.away} ${m.hg}-${m.ag}`, sim: !!m.sim})));
        const rekke = [...fylte.filter(x => !x.sim), ...fylte.filter(x => x.sim)].map(x => x.t);
        const vist = rekke.slice(0, 5), resten = rekke.length - 5;
        const liste = resten > 0 ? `${vist.join(', ')} og ${resten} ${resten === 1 ? 'annet resultat' : 'andre resultater'}`
          : vist.length > 1 ? `${vist.slice(0, -1).join(', ')} og ${vist[vist.length - 1]}` : vist[0];
        return `Scenario, ikke dagens tall. Forutsetter: ${liste}.`; };
      const scenKilde = `Scenario laget på Tabellkalkulator, per ${dato}`;
      const scenLenke = () => kp.evaluate(() => scenarioUrl());
      for (const [antall, beskr] of [[1, 'ett resultat'], [7, 'sju resultater']]) {
        await kp.evaluate(n => { const fylt = matches.filter(x => x.hg != null).length;
          matches.filter(x => x.hg == null).slice(0, n - fylt).forEach(m => setMatch(m, 2, 1)); render(); }, antall);
        await settle(kp);
        const r2 = await kopiSvar(kp, lag, qid);
        const n2 = await kp.evaluate(() => window.__kopi.length);
        // Klikket gjøres i siden: med et scenario blir tall ferdige i
        // bakgrunnen og svarlista tegnes på nytt, så en knapp puppeteer har
        // funnet kan være byttet ut før musen trykker. (Tastatur og trykk på
        // mobil testes over, uten scenario.)
        await kp.evaluate(() => document.querySelector('#qaAnswer [data-kopi="tekst"]').click());
        await kp.waitForFunction(n => window.__kopi.length === n + 1, {timeout: 5000}, n2);
        const tekst2 = await kp.evaluate(n => window.__kopi[n], n2);
        const linje = await forutsetter(), scen = await scenLenke();
        check(`${liga}, scenario med ${beskr}: teksten starter med "${linje.slice(0, 60)}...", kildelinja sier "Scenario laget på" og har scenariolenken`,
          tekst2 === `${linje}\n${r2.sporsmal}\n${r2.svar}\n${scenKilde}: ${scen}` && /#s=\d/.test(scen) && enLenke(tekst2)
            && (antall < 6 || /og 2 andre resultater\.$/.test(linje)),
          JSON.stringify(tekst2));
        check(`${liga}, scenario med ${beskr}: svaret har merkelappen "Simulert"`,
          await kp.evaluate(() => { const m = document.querySelector('#qaAnswer .qa-merke'); return !!m && m.textContent.trim() === 'Simulert'
            && m.compareDocumentPosition(document.querySelector('#qaAnswer .qa-kopi')) & Node.DOCUMENT_POSITION_FOLLOWING; }));
        // Lagboksen med scenarioet: samme forutsetning øverst og samme kildelinje.
        await kp.evaluate(() => document.querySelector('#verdict [data-kopi="lagboks"]').click());
        await kp.waitForFunction(n => window.__kopi.length === n + 2, {timeout: 20000}, n2);
        const lbt = await kp.evaluate(n => window.__kopi[n + 1], n2);
        check(`${liga}, scenario med ${beskr}: lagboksens tekst starter med samme forutsetning, med lagnavnet under, og slutter med "Scenario laget på" og scenariolenken`,
          lbt.startsWith(`${linje}\n${lag}\n`) && lbt.endsWith(`\n${scenKilde}: ${scen}`), JSON.stringify(lbt));
        // Tabellen og svarene er regnet på de samme sesongene: tallene
        // svarene som bygger på innsikten viser, er nøyaktig tabellens.
        const avvik = await kp.evaluate(async () => { const A = await innsiktData(); let m = 0;
          TEAMS.forEach(t => ['gull', 'cl', 'europa'].filter(k => LEAGUE.zones[k] && A.soner.includes(k)).forEach(k => {
            m = Math.max(m, Math.abs(sonesjanse(lastMC[t], k) - innsiktFor(A, t, k).successCount / A.N)); }));
          return {m, N: [lastMCN, A.N]}; });
        check(`${liga}, scenario med ${beskr}: svarene viser de samme tallene som tabellen (samme sesonger)`,
          avvik.m < 1e-9 && avvik.N[0] === avvik.N[1], JSON.stringify(avvik));
      }
      check(`${liga}: den skjulte delingen under "Del scenario" er urørt`,
        await kp.evaluate(() => document.getElementById('shareText').hidden && document.getElementById('shareBB').hidden));
      // Uten fulgt lag: ingen lagboks, og ingen knapp der.
      await velgLag(kp, '');
      check(`${liga}: uten fulgt lag er lagboksen skjult, og den har ingen kopiknapp`,
        await kp.evaluate(() => document.getElementById('verdict').hidden && !document.querySelector('#verdict .kopi')));
      await kp.close();
      // Mobil: trykk på skjermen.
      const mp = await browser.newPage();
      mp.on('pageerror', e => errors.push(`${url} (mobil): ${e.message}`));
      await mp.setViewport({width: 390, height: 844, isMobile: true, hasTouch: true});
      await mp.goto(url, {waitUntil: 'networkidle0'});
      await mp.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true && lastMC && GRUNNLAG_STATUS!=="venter"', {timeout: 120000});
      await settle(mp);
      await kopiOpptaker(mp);
      const rm = await kopiSvar(mp, lag, qid);
      // "Spør om tabellen" er lukket på mobil til man åpner den (runQaQuestion
      // åpner den ikke selv), og knappen skal stå midt på skjermen, ikke
      // under den faste menyen nederst.
      await mp.evaluate(() => { document.getElementById('qaPanel').open = true;
        document.querySelector('#qaAnswer .qa-kopi').scrollIntoView({block: 'center'}); });
      await mp.tap('#qaAnswer [data-kopi="tekst"]');
      await mp.waitForFunction('window.__kopi.length===1', {timeout: 5000});
      const [tm] = await mp.evaluate(() => window.__kopi);
      check(`${liga} mobil: trykk på "Kopier tekst" i svaret kopierer det samme`, tm === `${rm.sporsmal}\n${rm.svar}\n${kilde}`, JSON.stringify(tm));
      const lbm = await lagboksen(mp);
      await mp.evaluate(() => document.querySelector('#verdict [data-kopi="lagboks"]').scrollIntoView({block: 'center'}));
      await mp.tap('#verdict [data-kopi="lagboks"]');
      await mp.waitForFunction('window.__kopi.length===2', {timeout: 20000});
      const lbm2 = await lagboksen(mp);
      const tl = await mp.evaluate(() => window.__kopi[1]);
      check(`${liga} mobil: trykk på "Kopier tekst" i lagboksen kopierer lagets tekst, og boksen klappes ikke ut`,
        tl.startsWith(`${lag}\n`) && tl.endsWith(`\n${kilde}`) && lbm2.ekspandert === lbm.ekspandert, JSON.stringify({tl, lbm, lbm2}));
      await mp.close();
    }
    await page.bringToFront();

    await nederstPaaSiden();
    await page.bringToFront();

    // ---- 23. kamplisten: odds-merket og utsatte kamper ----
    setGroup('Kamplisten');
    for (const [url, liga] of [[base, 'Eliteserien'], [obosUrl, 'OBOS']]) {
      const kl = await open(1400, 900, url);
      const r = await kl.evaluate(() => {
        const merke = document.querySelector('#rounds .pct.src.odds');
        const muted = getComputedStyle(document.documentElement).getPropertyValue('--muted').trim();
        const hex = c => '#' + (c.match(/\d+/g) || []).slice(0, 3)
          .map(x => (+x).toString(16).padStart(2, '0')).join('');
        // Runder der en kamp er merket utsatt: datospennet i overskriften skal
        // ikke dekke den kampen.
        const runder = [...document.querySelectorAll('#rounds .round')].map(d => ({
          tittel: d.querySelector('h3').textContent.replace(/\s+/g, ' ').trim(),
          utsatte: [...d.querySelectorAll('.match .when .ut')].length,
          datoer: [...d.querySelectorAll('.match')].map(m => m.dataset.date || ''),
        }));
        return {harMerke: !!merke, farge: merke ? hex(getComputedStyle(merke).color) : null,
                muted, utsatte: runder.reduce((a, x) => a + x.utsatte, 0), runder};
      });
      if (r.harMerke) {
        check(`${liga}: "odds"-merket er dempet, ikke rødt`, r.farge === r.muted.toLowerCase(),
          `merket ${r.farge}, dempet ${r.muted}`);
      }
      // Alle utsatte kamper ligger etter datospennet i overskriften sin.
      const feil = r.runder.filter(x => x.utsatte > 0 && !/\d+\. \w+/.test(x.tittel));
      check(`${liga}: runder med utsatt kamp har fortsatt et datospenn`, feil.length === 0,
        feil.map(x => x.tittel).join('; '));
      await kl.close();
    }
    await page.bringToFront();

    // ---- 24. Styrke og Form er to ulike tall ----
    setGroup('Styrke og Form');
    for (const [url, liga] of [[base, 'Eliteserien'], [obosUrl, 'OBOS']]) {
      const sp = await open(1400, 900, url);
      await settle(sp);
      const r = await sp.evaluate(() => {
        const hd = [...document.querySelectorAll('#tbl thead th')].map(t => t.textContent.trim());
        const rader = [...document.querySelectorAll('#tbl tbody tr')].map(tr => ({
          lag: tr.dataset.team,
          styrke: parseFloat((tr.querySelector('.formbox') || {}).textContent.replace(',', '.')),
          form: parseFloat(((tr.querySelector('.form5') || {}).textContent || '').replace(',', '.')),
          tips: ((tr.querySelector('.form5') || {}).title || ''),
        }));
        // Fasit regnet på nytt fra resultatrutene: vanlige poeng, 3 for seier
        // og 1 for uavgjort, delt på maks mulige og ganget med 10.
        const fasit = {};
        [...document.querySelectorAll('#tbl tbody tr')].forEach(tr => {
          const res = [...tr.querySelectorAll('.form b')].map(b => b.className);
          fasit[tr.dataset.team] = res.length
            ? res.reduce((a, c) => a + (c === 'W' ? 3 : c === 'D' ? 1 : 0), 0) / (3 * res.length) * 10
            : null;
        });
        // Selve regnestykket, mot tallene oppgaven navngir.
        const skala = {
          femSeirer: form5From(['W', 'W', 'W', 'W', 'W']),
          femUavgjort: form5From(['D', 'D', 'D', 'D', 'D']),
          femTap: form5From(['L', 'L', 'L', 'L', 'L']),
          toKamper: form5From(['W', 'D']),
          ingen: form5From([]),
        };
        return {hd, rader, fasit, skala,
                kort: [...document.querySelectorAll('.card .card-title')].map(e => e.textContent)};
      });
      check(`${liga}: kolonnen heter Form`, r.hd.includes('Form'), r.hd.join(' | '));
      check(`${liga}: kolonnen Styrke står ved siden av`, r.hd.includes('Styrke'), r.hd.join(' | '));
      check(`${liga}: ingen kolonne heter "Siste 5" lenger`, !r.hd.includes('Siste 5'), r.hd.join(' | '));
      check(`${liga}: kortet heter Styrke`, r.kort.includes('Styrke'), r.kort.join(', '));

      // Skalaen: fem seirer = 15 av 15 = 10,0, fem uavgjorte = 5 av 15 = 3,3.
      check(`${liga}: fem seirer gir 10,0`, Math.abs(r.skala.femSeirer - 10) < 1e-9, `${r.skala.femSeirer}`);
      check(`${liga}: fem uavgjorte gir 3,3`, Math.abs(r.skala.femUavgjort - 10 / 3) < 1e-9, `${r.skala.femUavgjort}`);
      check(`${liga}: fem tap gir 0,0`, r.skala.femTap === 0, `${r.skala.femTap}`);
      // Uavgjort er en tredjedel av en seier, ikke en halv: en 2-1-0-skala
      // ville gitt 5,0 for fem uavgjorte.
      check(`${liga}: uavgjort teller en tredjedel, ikke en halv`,
        Math.abs(r.skala.femUavgjort - 5) > 1, `${r.skala.femUavgjort}`);
      check(`${liga}: færre enn fem kamper regnes av dem som er spilt`,
        Math.abs(r.skala.toKamper - 4 / 6 * 10) < 1e-9, `${r.skala.toKamper}`);
      check(`${liga}: ingen kamper gir ingen tall`, r.skala.ingen === null, `${r.skala.ingen}`);

      const feil = r.rader.filter(x => Math.abs(x.form - r.fasit[x.lag]) > 0.051);
      check(`${liga}: Form er regnet av de samme rutene`, feil.length === 0,
        feil.slice(0, 3).map(x => `${x.lag}: ${x.form} mot ${r.fasit[x.lag]}`).join('; '));
      check(`${liga}: begge tallene finnes for alle lagene`,
        r.rader.every(x => !Number.isNaN(x.styrke) && !Number.isNaN(x.form)),
        `${r.rader.length} rader`);
      // Tipsteksten viser regnestykket, og sier antallet når det er under fem.
      const tipsFeil = r.rader.filter(x => !/^\d+ av \d+ poeng i (den siste kampen|de (to|tre|fire|fem) siste)$/.test(x.tips));
      check(`${liga}: tipsteksten viser regnestykket`, tipsFeil.length === 0,
        tipsFeil.slice(0, 3).map(x => `${x.lag}: "${x.tips}"`).join('; '));
      // De to tallene er ikke det samme: det er hele poenget med å vise begge.
      const like = r.rader.filter(x => Math.abs(x.styrke - x.form) < 0.05).length;
      check(`${liga}: Styrke og Form er ikke samme tall`, like < r.rader.length / 2,
        `${like} av ${r.rader.length} rader like`);

      const sortert = await sp.evaluate(() => {
        cycleSort('form5');
        return [...document.querySelectorAll('#tbl tbody tr')]
          .map(tr => parseFloat(((tr.querySelector('.form5') || {}).textContent || '').replace(',', '.')));
      });
      check(`${liga}: Form kan sorteres`,
        sortert.every((v, i) => i === 0 || sortert[i - 1] >= v), sortert.join(' '));
      await sp.close();
    }
    await page.bringToFront();

    // ---- 25. Merkenavn, Nullstill i overskriften, oddsmerket, formtallet ----
    // Synlighet måles med checkVisibility({visibilityProperty:true}), ALDRI med
    // .hidden-egenskapen: Nullstill-knappen sto synlig i produksjon fordi
    // .head-reset{display:inline-flex} slår nettleserens [hidden]{display:none},
    // og en test som leste .hidden så ingenting galt.
    setGroup('Toppmeny, Nullstill, odds og form');
    for (const [url, liga] of [[base, 'Eliteserien'], [obosUrl, 'OBOS']]) {
      for (const w of [320, 500, 1400]) {
        const sp = await open(w, 900, url);
        await settle(sp);
        // Uten fulgt lag. Laget huskes i localStorage fra gruppene før, og med
        // et lag regnes linja om forrige kamp i lagboksen på nytt for
        // scenarioet under; til den er ferdig, står bare resultatet, og
        // lagboksen er én linje lavere (2.10.2026: med tabellens 10 000
        // sesonger tok det mer enn 900 ms, og rundevelgeren sto 17 px
        // høyere). Det er lagboksen, ikke toppmenyen, og hører ikke hjemme
        // her.
        await sp.select('#teamSelect', '');
        await settle(sp);
        const synlig = 'checkVisibility({visibilityProperty:true})';
        const f = await sp.evaluate(() => {
          const el = document.querySelector('.brand span');
          const hr = document.getElementById('headReset');
          const rn = document.getElementById('roundNav').getBoundingClientRect();
          return {navn: el.checkVisibility({visibilityProperty:true}) && el.getBoundingClientRect().width > 10,
                  navnTekst: el.textContent.trim(),
                  knapp: hr.checkVisibility({visibilityProperty:true}),
                  rnL: Math.round(rn.left), rnT: Math.round(rn.top),
                  scroll: document.documentElement.scrollWidth - document.documentElement.clientWidth};
        });
        check(`${liga} ${w}px: merkenavnet vises`, f.navn && f.navnTekst === 'Tabellkalkulator', f.navnTekst);
        check(`${liga} ${w}px: ingen vannrett sidescroll`, f.scroll <= 0, `${f.scroll}`);
        check(`${liga} ${w}px: Nullstill er skjult uten scenario`, !f.knapp);

        const e = await sp.evaluate(() => { setMatch(matches[0], 2, 1); render(); return null; });
        await new Promise(r => setTimeout(r, 900));
        const g = await sp.evaluate(() => {
          const hr = document.getElementById('headReset');
          const rn = document.getElementById('roundNav').getBoundingClientRect();
          const b = hr.getBoundingClientRect();
          return {knapp: hr.checkVisibility({visibilityProperty:true}),
                  tekst: hr.querySelector('span').checkVisibility(),
                  rnL: Math.round(rn.left), rnT: Math.round(rn.top),
                  overlapp: b.right > rn.left + 0.5};
        });
        check(`${liga} ${w}px: Nullstill vises når et scenario er aktivt`, g.knapp);
        check(`${liga} ${w}px: rundevelgeren står stille`,
          g.rnL === f.rnL && g.rnT === f.rnT, `${f.rnL},${f.rnT} -> ${g.rnL},${g.rnT}`);
        check(`${liga} ${w}px: Nullstill dekker ikke rundevelgeren`, !g.overlapp);
        check(`${liga} ${w}px: ${w >= 500 ? 'tekst ved siden av ikonet' : 'bare ikon'}`,
          g.tekst === (w >= 500));
        // Knappen gjør samme jobb som den nede ved kamplisten.
        const h = await sp.evaluate(() => {
          document.getElementById('headReset').click();
          return {igjen: matches.filter(m => m.hg != null).length,
                  forklaring: document.getElementById('resetSaid').textContent};
        });
        check(`${liga} ${w}px: Nullstill tømmer scenarioet`, h.igjen === 0, `${h.igjen}`);
        check(`${liga} ${w}px: forklaringen vises ved trykk`,
          /nullstilt/i.test(h.forklaring), h.forklaring);
        await sp.close();
      }

      // Oddsmerket: popoveren viser desimaloddsen, kilden og tidspunktet.
      const sp = await open(1400, 900, url);
      await settle(sp);
      const o = await sp.evaluate(() => {
        const merker = [...document.querySelectorAll('.pct.odds[data-mid]')];
        if (!merker.length) return {antall: 0};
        merker[0].click();
        const pop = document.getElementById('oddsPop');
        const m = matches.find(x => String(x.id) === String(merker[0].dataset.mid));
        const info = RATES[m.home + '|' + m.away];
        return {antall: merker.length, apen: !pop.hidden,
                tall: [...pop.querySelectorAll('.rad b')].map(x => parseFloat(x.textContent.replace(',', '.'))),
                // Er råoddsen lagret, skal DEN vises. Ellers den marginfrie,
                // og da SKAL forbeholdet stå.
                raa: (info.meta && info.meta.odds) || null,
                fasit: ((info.meta && info.meta.odds)
                  ? [info.meta.odds.H, info.meta.odds.U, info.meta.odds.B]
                  : info.mk.map(x => 1 / x)).map(x => +x.toFixed(2)),
                tekst: pop.textContent.replace(/\s+/g, ' '),
                liste: [...document.querySelectorAll('.match .pct[data-o]')].slice(0, 3).map(x => x.textContent.trim())};
      });
      check(`${liga}: oddsmerket åpner oddsen`, o.antall > 0 && o.apen, `${o.antall} merker`);
      check(`${liga}: oddsen i boksen er den lagrede`,
        o.tall && o.tall.every((v, i) => Math.abs(v - o.fasit[i]) < 0.011),
        `${(o.tall || []).join('/')} mot ${(o.fasit || []).join('/')}`);
      // Med råodds: ingen forklaring, for tallet ER prisen. Uten: forbeholdet
      // må stå, så et marginfritt tall ikke leses som en pris.
      const harForbehold = /Råoddsen er ikke lagret/.test(o.tekst || '');
      check(`${liga}: forbeholdet står bare når råoddsen mangler`,
        o.raa ? !harForbehold : harForbehold,
        o.raa ? 'råodds lagret' : 'ingen råodds');
      check(`${liga}: listen viser fortsatt sannsynligheter`,
        (o.liste || []).every(t => /%$/.test(t)), (o.liste || []).join(' '));

      // Formtallet står til HØYRE for resultatrutene.
      const fm = await sp.evaluate(() => {
        const rader = [...document.querySelectorAll('#tbl tbody tr')].map(tr => {
          const t = tr.querySelector('.form5'), r = tr.querySelector('.form');
          if (!t || !r) return null;
          const tb = t.getBoundingClientRect(), rb = r.getBoundingClientRect();
          return {begge: tb.width > 0 && rb.width > 0, hoyre: tb.left >= rb.right - 0.5};
        }).filter(Boolean);
        return {n: rader.filter(x => x.begge).length, ok: rader.filter(x => x.begge).every(x => x.hoyre)};
      });
      check(`${liga}: formtallet står til høyre for rutene`, fm.n > 0 && fm.ok, `${fm.n} rader`);
      await sp.close();
    }
    await page.bringToFront();

    // ---- 26. Nullstill begge veier, ny ordlyd, og "Ditt scenario" ----
    // Ikke alle lag har en forventning: en kamp uten pris i sluttoddsvinduet
    // har ingen, og da sier svaret det i stedet for å gjette.
    const TEAMS_MIN = 10;
    setGroup('Nullstill, ordlyd og scenariosum');
    for (const [url, liga, lag] of [[base, 'Eliteserien', 'Brann'], [obosUrl, 'OBOS', 'Bryne']]) {
      for (const w of [390, 1400]) {
        const sp = await open(w, 900, url);
        await settle(sp);
        const synlig = () => sp.evaluate(() =>
          document.getElementById('headReset').checkVisibility({visibilityProperty: true}));
        check(`${liga} ${w}px: Nullstill skjult på frisk side`, !(await synlig()));
        // Simuler slik en bruker gjør: klikk knappen, ikke sett matches direkte.
        await sp.evaluate(() => document.getElementById('simRest').click());
        await new Promise(r => setTimeout(r, 2500));
        const etterSim = await sp.evaluate(() => ({
          synlig: document.getElementById('headReset').checkVisibility({visibilityProperty: true}),
          sim: matches.filter(m => m.sim).length,
        }));
        check(`${liga} ${w}px: Nullstill kommer fram når man simulerer`,
          etterSim.synlig && etterSim.sim > 0, `synlig=${etterSim.synlig} sim=${etterSim.sim}`);
        // ... og forsvinner igjen når man nullstiller.
        await sp.evaluate(() => document.getElementById('headReset').click());
        await new Promise(r => setTimeout(r, 1200));
        const etterNull = await sp.evaluate(() => ({
          synlig: document.getElementById('headReset').checkVisibility({visibilityProperty: true}),
          igjen: matches.filter(m => m.hg != null).length,
        }));
        check(`${liga} ${w}px: Nullstill forsvinner når scenarioet tømmes`,
          !etterNull.synlig && etterNull.igjen === 0,
          `synlig=${etterNull.synlig} igjen=${etterNull.igjen}`);

        // "Ditt scenario": bare når alle lagets egne kamper er fylt inn selv.
        await sp.evaluate((t) => {
          const s = document.getElementById('teamSelect');
          s.value = t; s.dispatchEvent(new Event('change', {bubbles: true}));
        }, lag);
        await new Promise(r => setTimeout(r, 2200));
        const tom = await sp.evaluate(() => !!document.querySelector('.scenario-sum'));
        check(`${liga} ${w}px: ingen scenariosum uten resultater`, !tom);
        await sp.evaluate((t) => {
          matches.filter(m => m.home === t || m.away === t)
            .forEach(m => setMatch(m, m.home === t ? 2 : 0, m.home === t ? 0 : 2));
          render();
        }, lag);
        await new Promise(r => setTimeout(r, 2800));
        const sum = await sp.evaluate(() => {
          const el = document.querySelector('.scenario-sum');
          return el ? el.textContent.trim() : null;
        });
        check(`${liga} ${w}px: scenariosum vises når lagets kamper er fylt`,
          !!sum && /^Ditt scenario: med disse resultatene ender .+ på \d+ poeng\. .+ sjanse for .+\.$/.test(sum),
          sum || '(mangler)');
        // Simuleres resten, er hele sesongen fylt og prosenten sier ingenting.
        await sp.evaluate(() => document.getElementById('simRest').click());
        await new Promise(r => setTimeout(r, 2800));
        const etter = await sp.evaluate(() => !!document.querySelector('.scenario-sum'));
        check(`${liga} ${w}px: scenariosum borte når hele sesongen er fylt`, !etter);
        await sp.close();
      }

      // Ordlyden i "Hva betydde forrige kamp": tre avsnitt, riktige ord.
      const sp = await open(1400, 900, url);
      await settle(sp);
      const svar = await sp.evaluate(async () => {
        const ut = [];
        for (const t of TEAMS) ut.push([t, await qaLastMatch(t)]);
        return ut;
      });
      const medForventning = svar.filter(([, tx]) => /Før kampen var den|det samme som før kampen/.test(tx));
      check(`${liga}: svarene har en forventning å måle mot`,
        medForventning.length >= TEAMS_MIN, `${medForventning.length} av ${svar.length}`);
      const avsnitt = medForventning.filter(([, tx]) => tx.split('\n\n').length === 3);
      check(`${liga}: svaret står i tre avsnitt`,
        avsnitt.length === medForventning.length,
        `${avsnitt.length} av ${medForventning.length}`);
      // Første avsnitt: endringen og tallet før kampen, som linja i
      // lagboksen. Oddsen (kildeordet følger kilden, se «Forrige kamp:
      // kildeordet følger kilden») står i avsnittet etter.
      const pc = '(<1|>99|\\d+) %';
      const forste = new RegExp(`^(Seieren|Uavgjort|Tapet) \\d+-\\d+ mot [^\\n]+?( (økte|senket) [^\\n]+ med \\d+ prosentpoeng, til ${pc}\\. Før kampen var den ${pc}\\.| endret lite på [^\\n]+\\. Den er ${pc}(, det samme som før kampen|, og før kampen var den ${pc})\\.)\\n\\n(Sluttoddsen|Modellen) ga `);
      const ordlyd = medForventning.filter(([, tx]) => forste.test(tx));
      check(`${liga}: ny ordlyd i alle svarene`, ordlyd.length === medForventning.length,
        (medForventning.find(x => !ordlyd.includes(x)) || ['', ''])[1].slice(0, 160));
      const gamle = svar.filter(([, tx]) =>
        /ventet når alle mulige utfall|prosentpoeng (bedre|verre) enn|betydde lite|Poengdelingen|løftet|reduserte/.test(tx) ||
        /når alle tre mulige utfall/.test(tx) ||
        /Før kampen var den forventede/.test(tx) ||
        /prosentpoeng (høyere|lavere|mer|mindre) enn forventet/.test(tx) ||
        /ga \w+ bare \d/.test(tx) || /mest sannsynlige/.test(tx));
      check(`${liga}: ingen rester av gammel ordlyd`, gamle.length === 0,
        (gamle[0] || ['', ''])[1].slice(0, 120));
      await sp.close();
    }
    await page.bringToFront();

    // ---- 27. Nullstill rydder også adressen ----
    // "Del scenario" legger scenarioet i hashen. Nullstill tømte tabellen, men
    // lot s= stå -- og en oppfriskning leste scenarioet inn igjen, så tabellen
    // fylte seg selv på nytt.
    setGroup('Nullstill rydder adressen');
    for (const [url, liga, lag] of [[base, 'Eliteserien', 'Brann'], [obosUrl, 'OBOS', 'Bryne']]) {
      for (const knapp of ['reset', 'headReset']) {
        const sp = await open(1400, 900, url);
        await settle(sp);
        await sp.evaluate(t => { const s = document.getElementById('teamSelect');
          s.value = t; s.dispatchEvent(new Event('change', {bubbles: true})); }, lag);
        await new Promise(r => setTimeout(r, 1800));
        await sp.evaluate(t => { matches.filter(m => m.home === t || m.away === t).slice(0, 3)
          .forEach(m => setMatch(m, m.home === t ? 2 : 0, m.home === t ? 0 : 2)); render(); }, lag);
        await new Promise(r => setTimeout(r, 2200));
        await sp.evaluate(() => document.getElementById('share').click());
        await new Promise(r => setTimeout(r, 700));
        const med = await sp.evaluate(() => location.hash);
        check(`${liga}/${knapp}: "Del scenario" legger scenarioet i adressen`, /s=/.test(med), med.slice(0, 40));
        await sp.evaluate(i => document.getElementById(i).click(), knapp);
        await new Promise(r => setTimeout(r, 1200));
        const etter = await sp.evaluate(() => ({hash: location.hash,
          fylte: matches.filter(m => m.hg != null).length}));
        check(`${liga}/${knapp}: nullstill tømmer tabellen`, etter.fylte === 0, `${etter.fylte}`);
        check(`${liga}/${knapp}: nullstill fjerner scenarioet fra adressen`,
          !/s=/.test(etter.hash), etter.hash || '(tom)');
        // Det avgjørende: en oppfriskning skal ikke hente scenarioet tilbake.
        await sp.reload({waitUntil: 'networkidle0', timeout: 60000});
        await settle(sp);
        await new Promise(r => setTimeout(r, 1500));
        const igjen = await sp.evaluate(() => ({fylte: matches.filter(m => m.hg != null).length,
                                                lag: SELECTED_TEAM}));
        check(`${liga}/${knapp}: oppfriskning gir ikke scenarioet tilbake`, igjen.fylte === 0,
          `${igjen.fylte} fylte`);
        check(`${liga}/${knapp}: fulgt lag er beholdt`, igjen.lag === lag, igjen.lag);
        await sp.close();
      }
    }
    await page.bringToFront();

    // ---- 28. Linja under "Neste kamp" ----
    // Lagvalget settes via adressen, så det gjelder ALLEREDE ved sidelasting:
    // linja manglet nettopp da, fordi kortet tegnes før simuleringen er ferdig
    // og fillOdds() ikke oppdaterte den. Et lagbytte i testen ville skjult det.
    setGroup('Neste kamp: hva utfallene betyr');
    for (const [url, liga] of [[base, 'Eliteserien'], [obosUrl, 'OBOS']]) {
      const finn = await open(1400, 900, url);
      await settle(finn);
      const valg = await finn.evaluate(() => {
        let hjemme = null, borte = null;
        for (const t of TEAMS) {
          const m = matches.find(x => x.home === t || x.away === t);
          if (!m) continue;
          if (m.home === t && !hjemme) hjemme = t;
          if (m.away === t && !borte) borte = t;
        }
        return {hjemme, borte};
      });
      await finn.close();
      for (const [rolle, lag] of [['hjemmelag', valg.hjemme], ['bortelag', valg.borte]]) {
        if (!lag) continue;
        const sp = await open(1400, 900, url + '#team=' + encodeURIComponent(lag));
        await settle(sp);
        await new Promise(r => setTimeout(r, 1500));
        const r = await sp.evaluate(() => ({
          lag: SELECTED_TEAM,
          synlig: document.getElementById('nmImpact').checkVisibility({visibilityProperty: true}),
          tekst: document.getElementById('nmImpact').textContent,
        }));
        check(`${liga}: linja er der ved sidelasting (fulgt ${rolle})`,
          r.synlig && r.tekst.trim().length > 10, r.tekst.trim().slice(0, 60) || '(tom)');
        // Utfallet etter tallet: H/U/B over gjelder hjemmelaget, så "seier 5 %"
        // ble lest som hjemmeseier når man fulgte bortelaget.
        check(`${liga}: utfallet står etter tallet (fulgt ${rolle})`,
          /% med seier, .+% med uavgjort, .+% med tap\.$/.test(r.tekst.trim()), r.tekst.trim());
        check(`${liga}: sjansen er lagets egen (fulgt ${rolle})`,
          r.tekst.includes(`for ${r.lag}`), `${r.lag}`);
        await sp.close();
      }
      // Uten fulgt lag skal linja ikke vises.
      const u = await open(1400, 900, url + '#team=');
      await settle(u);
      await new Promise(r => setTimeout(r, 1200));
      check(`${liga}: linja er skjult uten fulgt lag`,
        await u.evaluate(() => !document.getElementById('nmImpact').checkVisibility({visibilityProperty: true})));
      await u.close();
    }
    await page.bringToFront();

    // ---- 29. "Hvilken kamp blir vanskeligst?" ----
    setGroup('Vanskeligste kamp');
    for (const [url, liga, lag] of [[base, 'Eliteserien', 'Brann'], [obosUrl, 'OBOS', 'Bryne']]) {
      const sp = await open(1400, 900, url);
      await settle(sp);
      // Uten fulgt lag skal spørsmålet ikke vises i det hele tatt.
      await sp.evaluate(() => { const s = document.getElementById('teamSelect');
        s.value = ''; s.dispatchEvent(new Event('change', {bubbles: true})); });
      await new Promise(r => setTimeout(r, 1500));
      const utenLag = await sp.evaluate(() =>
        [...document.querySelectorAll('.qa-item button')].some(b => /vanskeligst/i.test(b.textContent)));
      check(`${liga}: spørsmålet vises ikke uten fulgt lag`, !utenLag);

      await sp.evaluate(t => { const s = document.getElementById('teamSelect');
        s.value = t; s.dispatchEvent(new Event('change', {bubbles: true})); }, lag);
      await new Promise(r => setTimeout(r, 2000));
      const r = await sp.evaluate(async t => {
        const q = QA_QUESTIONS.find(x => x.id === 'hardest');
        // Fasit regnet av de SAMME vinnersjansene svaret skal bruke.
        const egne = matches.filter(m => isEmpty(m) && (m.home === t || m.away === t))
          .map(m => { const [lh, la] = rateFor(m.home, m.away), o = outcome(lh, la);
                      const hjemme = m.home === t;
                      return {opp: hjemme ? m.away : m.home, p: hjemme ? o.H : o.B}; })
          .sort((a, b) => a.p - b.p);
        return {svar: String(await q.run(t, () => {})), label: q.label(t),
                verst: egne[0], best: egne[egne.length - 1], n: egne.length};
      }, lag);
      check(`${liga}: spørsmålet heter det det skal`,
        r.label === `Hvilken kamp blir vanskeligst for ${lag}?`, r.label);
      check(`${liga}: svaret har begge ytterpunktene`,
        /^Vanskeligst blir (hjemme|borte) mot .+ \d+\. \w+, der modellen gir .+ sjanse for seier\. Lettest blir (hjemme|borte) mot .+ \d+\. \w+, med .+\.$/.test(r.svar),
        r.svar);
      check(`${liga}: vanskeligste kamp er den med lavest vinnersjanse`,
        r.svar.includes(`mot ${r.verst.opp} `) &&
        r.svar.indexOf(r.verst.opp) < r.svar.indexOf('Lettest'),
        `ventet ${r.verst.opp} (${Math.round(r.verst.p * 100)} %)`);
      check(`${liga}: letteste kamp er den med høyest vinnersjanse`,
        r.svar.indexOf(r.best.opp) > r.svar.indexOf('Lettest'),
        `ventet ${r.best.opp} (${Math.round(r.best.p * 100)} %)`);
      // En kamp man har fylt inn selv står ikke igjen, og skal ut av listen.
      const etter = await sp.evaluate(async t => {
        const m = matches.filter(x => isEmpty(x) && (x.home === t || x.away === t))[0];
        const opp = m.home === t ? m.away : m.home;
        setMatch(m, 1, 1); render();
        await new Promise(r => setTimeout(r, 600));
        const q = QA_QUESTIONS.find(x => x.id === 'hardest');
        return {opp, svar: String(await q.run(t, () => {}))};
      }, lag);
      check(`${liga}: en utfylt kamp regnes ikke som gjenstående`,
        !etter.svar.includes(`mot ${etter.opp} `), `${etter.opp}: ${etter.svar.slice(0, 80)}`);
      await sp.close();
    }
    await page.bringToFront();

    // ---- 30. Ofte spurt (FAQ) ----
    setGroup('Ofte spurt');
    for (const [url, liga, ventet] of [
        [base, 'Eliteserien', ['Hvem vinner Eliteserien 2026?', 'Hvem rykker ned fra Eliteserien 2026?']],
        [obosUrl, 'OBOS', ['Hvem rykker opp fra OBOS-ligaen 2026?', 'Hvem rykker ned fra OBOS-ligaen 2026?']]]) {
      const sp = await open(1400, 900, url);
      await settle(sp);
      await new Promise(r => setTimeout(r, 1200));
      const r = await sp.evaluate(() => {
        const sp3 = [...document.querySelectorAll('#faqList h3')].map(h => h.textContent);
        const sv = [...document.querySelectorAll('#faqList p')].map(p => p.textContent);
        let schema = null;
        try { schema = JSON.parse(document.getElementById('faqSchema').textContent); } catch (e) {}
        // Fasit for tallene: samme summering som resten av siden.
        const topp = k => TEAMS.map(t => ({t, v: sonesjanse(lastMC[t], k)}))
          .filter(x => x.v != null && x.v >= 0.005).sort((a, b) => b.v - a.v)[0];
        return {
          synlig: document.getElementById('faq').checkVisibility({visibilityProperty: true}),
          sp3, sv, schema,
          gull: topp('gull'), ned: topp('nedrykk'),
          antallLd: document.querySelectorAll('script[type="application/ld+json"]').length,
        };
      });
      check(`${liga}: FAQ-seksjonen vises`, r.synlig && r.sp3.length >= 3, `${r.sp3.length} spørsmål`);
      for (const q of ventet)
        check(`${liga}: har spørsmålet "${q}"`, r.sp3.includes(q), r.sp3.join(' | '));
      check(`${liga}: svarene er korte`, r.sv.every(x => x.length > 0 && x.length < 260),
        r.sv.map(x => x.length).join(', '));
      // Schemaet må speile det brukeren ser -- ellers er det et brudd på
      // Googles krav, og et tall kan bli stående feil i søkeresultatet.
      check(`${liga}: FAQPage-schema finnes ved siden av det gamle`,
        r.schema && r.schema['@type'] === 'FAQPage' && r.antallLd === 2, `${r.antallLd} blokker`);
      const fraSchema = (r.schema ? r.schema.mainEntity : []).map(x => ({q: x.name, a: x.acceptedAnswer.text}));
      const fraSiden = r.sp3.map((q, i) => ({q, a: r.sv[i]}));
      check(`${liga}: schemaet er identisk med den synlige teksten`,
        JSON.stringify(fraSchema) === JSON.stringify(fraSiden),
        JSON.stringify(fraSchema.slice(0, 1)));
      // Tallene skal komme fra modellen, ikke være skrevet inn.
      const alle = r.sv.join(' ');
      check(`${liga}: laget med størst sjanse i sonen står i svaret`,
        alle.includes(r.gull.t) && alle.includes(r.ned.t),
        `ventet ${r.gull.t} og ${r.ned.t}`);
      await sp.close();
    }
    await page.bringToFront();

    // ---- Merker ved poenglikhet ----
    // Et merke ("Seriemester", "Sikret topp 4", "Rykket ned" ...) skal ALDRI
    // være feil. Tabellen sorteres på poeng, målforskjell og scorede mål, så:
    //  - ferdigspilt, likt på poeng, ulik målforskjell: bare laget som faktisk
    //    står over grensen får merket for den grensen
    //  - kamper igjen: et lag som kan nå samme poengsum kan gå forbi på
    //    målforskjell, så merket skal vente
    //  - helt likt på poeng, målforskjell og scorede mål ved en grense: ingen
    //    av dem får merket, fordi innbyrdes oppgjør ikke er regnet inn
    // Hver grense i LEAGUE.badges testes, pluss nedrykksgrensen (14./15.), i
    // begge ligaene. Scenarioet bygges fra dagens tabell: alt 1-1, så justeres
    // lagene på plass K og K+1 med kamper mot lag langt fra grensen.
    setGroup('Merker ved poenglikhet');
    for (const [url, liga] of [[base, 'Eliteserien'], [base.replace('/eliteserien/', '/obos/'), 'OBOS']]) {
      const mp = await open(1400, 900, url);
      const grenser = await mp.evaluate(() =>
        [...LEAGUE.badges.map(b => ({K: b.above, tekst: b.text})),
         {K: TEAMS.length - 2, tekst: LEAGUE.relegatedBadge.text, ned: true}]);
      const bygg = (K, delta, apen) => mp.evaluate(({K, delta, apen}) => {
        document.getElementById('autoFillToggle').checked = false;
        matches.forEach(m => setMatch(m, null, null, false));
        const r0 = compute().rows, n = r0.length;
        const a = r0[K - 1].name, b = r0[K].name;
        const lag = {}; r0.forEach((r, i) => lag[r.name] = i < K - 1 ? 0 : (r.name === a || r.name === b ? 1 : 2));
        const tom = matches.filter(m => m.hg == null);
        // Fast seed, så en feil kan gjenskapes.
        let frø = 12345;
        const tilf = () => { frø = (frø * 1103515245 + 12345) % 2147483648; return frø / 2147483648; };
        const sett = (m, t, u) => { const h = m.home === t;   // u: 'S', 'U' eller 'T' sett fra t
          if (u === 'U') setMatch(m, 1, 1, false);
          else if (u === 'S') setMatch(m, h ? 1 : 0, h ? 0 : 1, false);
          else setMatch(m, h ? 0 : 1, h ? 1 : 0, false); };
        const utfall = (m, t) => { const [x, y] = m.home === t ? [m.hg, m.ag] : [m.ag, m.hg]; return x > y ? 'S' : x < y ? 'T' : 'U'; };
        const rad = t => compute().rows.find(r => r.name === t);
        const mot = t => tom.filter(m => (m.home === t || m.away === t) && ![a, b].includes(m.home === t ? m.away : m.home));
        for (let forsøk = 0; forsøk < 300; forsøk++) {
          // Lagene over grensen slår alle under, lagene under taper for alle
          // over; innen samme gruppe trekkes utfallet. a mot b blir 1-1.
          tom.forEach(m => {
            const th = lag[m.home], tb = lag[m.away];
            if (th !== tb) sett(m, th < tb ? m.home : m.away, 'S');
            else { const x = tilf(); sett(m, m.home, x < 0.4 ? 'S' : x < 0.7 ? 'U' : 'T'); }
          });
          // Juster a og b til like mange poeng med kampene deres mot andre.
          for (let i = 0; i < 30 && rad(a).pts !== rad(b).pts; i++) {
            const d = rad(a).pts - rad(b).pts, hi = d > 0 ? a : b, lo = d > 0 ? b : a, D = Math.abs(d);
            const opp = mot(lo).map(m => [m, lo, utfall(m, lo)]).filter(([, , u]) => u !== 'S')
              .map(([m, t, u]) => [m, t, u === 'T' && D >= 3 ? 'S' : 'U', u === 'T' && D >= 3 ? 3 : u === 'T' ? 1 : 2]).filter(x => x[3] <= D);
            const ned = mot(hi).map(m => [m, hi, utfall(m, hi)]).filter(([, , u]) => u !== 'T')
              .map(([m, t, u]) => [m, t, u === 'S' && D >= 2 ? 'U' : 'T', u === 'S' && D >= 2 ? 2 : u === 'S' ? 3 : 1]).filter(x => x[3] <= D);
            const valg = [...opp, ...ned];
            if (!valg.length) break;
            const [m, t, u] = valg[Math.floor(tilf() * valg.length)];
            sett(m, t, u);
          }
          if (rad(a).pts !== rad(b).pts) continue;
          const vA = mot(a).find(m => utfall(m, a) === 'S'), vB = mot(b).find(m => utfall(m, b) === 'S');
          if (!vA || !vB) continue;
          // Målene: a skal ha `delta` bedre målforskjell, og like mange scorede
          // mål når delta er 0. Justeres i en seier for hver, så poengene står.
          const sum = (t, unntak) => { let gf = 0, ga = 0; BASE.forEach(r => { if (r[0] === t) { gf += r[5]; ga += r[6]; } });
            matches.forEach(m => { if (m === unntak || m.hg == null) return;
              if (m.home === t) { gf += m.hg; ga += m.ag; } else if (m.away === t) { gf += m.ag; ga += m.hg; } });
            return {gf, ga}; };
          const ra = sum(a, vA), rb = sum(b, vB);
          const x = rb.gf - ra.gf + delta, y = rb.ga - ra.ga;
          const B2 = Math.max(0, -y), A2 = B2 + y;
          const B1 = Math.max(B2 + 1, A2 + 1 - x, 1), A1 = B1 + x;
          setMatch(vA, vA.home === a ? A1 : A2, vA.home === a ? A2 : A1, false);
          setMatch(vB, vB.home === b ? B1 : B2, vB.home === b ? B2 : B1, false);
          if (apen) setMatch(vB, null, null, false);
          const rows = compute().rows, P = rad(a).pts;
          // Bare a og b skal være med i avgjørelsen: strengt poenggap til
          // nabolagene på begge sider, ellers prøv på nytt.
          const over = rows.filter(r => r.name !== a && r.name !== b && lag[r.name] === 0);
          const under = rows.filter(r => r.name !== a && r.name !== b && lag[r.name] === 2);
          if (!over.every(r => r.pts > P) || !under.every(r => (apen ? r.max : r.pts) < P)) continue;
          render();
          const rA = rad(a), rB = rad(b), rr = compute().rows;
          return {a, b, forsøk, posA: rr.indexOf(rr.find(r => r.name === a)) + 1, posB: rr.indexOf(rr.find(r => r.name === b)) + 1,
                  A: `${rA.pts}p ${rA.gd >= 0 ? '+' : ''}${rA.gd} (${rA.gf}-${rA.ga})`,
                  B: `${rB.pts}p ${rB.gd >= 0 ? '+' : ''}${rB.gd} (${rB.gf}-${rB.ga})${apen ? ', 1 kamp igjen' : ''}`,
                  likt: rA.pts === rB.pts + (apen ? 3 : 0), tomme: matches.filter(m => m.hg == null).length};
        }
        return {feil: `fant ikke et scenario med ${a} og ${b} alene ved grensen etter 300 forsøk`};
      }, {K, delta, apen});
      // Merkene regnes i en Worker og patches inn etterpå. Vent til både
      // simuleringen (hideIfChance leser den) og et merkesvar er på plass.
      const merker = async (s, forvent) => {
        await settle(mp);
        await mp.waitForFunction(forvent, {timeout: 6000}, s).catch(() => {});
        return mp.evaluate(s => Object.fromEntries([s.a, s.b].map(t =>
          [t, (document.querySelector(`#tbl tbody tr[data-team="${CSS.escape(t)}"] .badge .bt`) || {}).textContent || ''])), s);
      };
      const merkeAv = (s, t) => `(document.querySelector('#tbl tbody tr[data-team="${t.replace(/"/g, '\\"')}"] .badge .bt')||{}).textContent||''`;
      for (const g of grenser) {
        const hvor = g.ned ? `${g.K}./${g.K + 1}. plass (${g.tekst})` : `grensen ${g.K}./${g.K + 1}. (${g.tekst})`;
        // 1) ferdigspilt, likt på poeng, a har 4 bedre målforskjell
        let s = await bygg(g.K, 4, false);
        let ok = !s.feil && s.posA === g.K && s.posB === g.K + 1 && s.likt && s.tomme === 0;
        check(`${liga} ${hvor}: scenarioet ble bygget (ferdigspilt, likt på poeng)`, ok, JSON.stringify(s));
        if (ok) {
          const lav = g.ned ? s.b : s.a, hoy = g.ned ? s.a : s.b;
          const m = await merker(s, `${merkeAv(s, lav)}===${JSON.stringify(g.tekst)} && ${merkeAv(s, hoy)}!==${JSON.stringify(g.tekst)}`);
          check(`${liga} ${hvor}: ferdigspilt, bare ${g.ned ? s.b : s.a} får «${g.tekst}»`,
            m[lav] === g.tekst && m[hoy] !== g.tekst,
            `${s.a} ${s.A}: «${m[s.a]}», ${s.b} ${s.B}: «${m[s.b]}»`);
        }
        // 2) helt likt på poeng, målforskjell og scorede mål -- ingen får merket.
        // Bygges fra 1), så bare målene endres: merkene må regnes på nytt
        // også når poengene står stille.
        s = await bygg(g.K, 0, false);
        ok = !s.feil && s.likt && s.tomme === 0 && s.A === s.B && [s.posA, s.posB].sort((x, y) => x - y).join() === `${g.K},${g.K + 1}`;
        check(`${liga} ${hvor}: scenarioet ble bygget (helt likt)`, ok, JSON.stringify(s));
        if (ok) {
          const m = await merker(s, `${merkeAv(s, s.a)}!==${JSON.stringify(g.tekst)} && ${merkeAv(s, s.b)}!==${JSON.stringify(g.tekst)}`);
          check(`${liga} ${hvor}: helt likt, ingen av dem får «${g.tekst}»`,
            m[s.a] !== g.tekst && m[s.b] !== g.tekst,
            `${s.a} ${s.A}: «${m[s.a]}», ${s.b} ${s.B}: «${m[s.b]}»`);
        }
        // 3) kamper igjen: b har én kamp igjen og kan nå a på poeng og gå
        // forbi på målforskjell. a skal ikke ha merket ennå.
        if (!g.ned) {
          s = await bygg(g.K, 4, true);
          ok = !s.feil && s.likt && s.tomme === 1 && s.posA === g.K;
          check(`${liga} ${hvor}: scenarioet ble bygget (én kamp igjen)`, ok, JSON.stringify(s));
          if (ok) {
            const m = await merker(s, `${merkeAv(s, s.a)}!==${JSON.stringify(g.tekst)}`);
            check(`${liga} ${hvor}: ${s.b} kan ta igjen ${s.a}, så ${s.a} har ikke «${g.tekst}» ennå`,
              m[s.a] !== g.tekst, `${s.a} ${s.A}: «${m[s.a]}», ${s.b} ${s.B}: «${m[s.b]}»`);
          }
        }
      }
      // Den øvre grensen i solveDirection. Når søket når tidsgrensen, gir
      // "above" metBase + bound(0), og computeOneBadge godtar det som bevis.
      // Det holder bare hvis grensen ALDRI er lavere enn det eksakte antallet.
      // Tidsgrensen sjekkes bare hver 512. node, så deadline = 0 alene gir
      // ofte et ferdig søk og ikke grensen. Testen bruker derfor en kopi av
      // Worker-koden der sjekken skjer ved første node -- nøyaktig én
      // tekstbytting, ellers feiler testen. Produksjonskoden er urørt.
      // Tabellene er tilfeldige med fast seed: alt fylles ut bortsett fra de
      // siste 2 eller 3 rundene, så det lange søket blir eksakt.
      await mp.evaluate(() => { matches.forEach(m => setMatch(m, null, null)); render(); });
      const grenseOk = await mp.evaluate(() => {
        const lag = src => { const W = {}; (new Function('W', 'var postMessage=function(){}; var self={};' + src + '; W.solve=solveDirection;'))(W); return W.solve; };
        const fra = '(visited & 511)===0 && Date.now()>deadline', til = 'Date.now()>deadline';
        const treff = WORKER_SRC.split(fra).length - 1;
        window.__grense = {treff, bare: lag(WORKER_SRC.replace(fra, til)), eksakt: lag(WORKER_SRC)};
        return treff;
      });
      check(`${liga}: grensetesten kan tvinge søket til å bruke bare grensen`, grenseOk === 1, `${grenseOk} treff på tidsgrensesjekken`);
      const stat = {tabeller: 0, tilfeller: 0, lik: 0, hoyere: 0, storst: 0, utenSok: 0, ikkeEksakt: 0, lavere: [], igjen: []};
      for (let bunke = 0; bunke < 10 && grenseOk === 1; bunke++) {
        const s = await mp.evaluate(bunke => {
          let frø = 777 + bunke;
          const tilf = () => { frø = (frø * 1103515245 + 12345) % 2147483648; return frø / 2147483648; };
          const tomme = matches.filter(m => m.hg == null || m.sim);
          const runder = [...new Set(tomme.map(m => m.round))].sort((a, b) => a - b);
          const ut = {tabeller: 0, tilfeller: 0, lik: 0, hoyere: 0, storst: 0, utenSok: 0, ikkeEksakt: 0, lavere: [], igjen: []};
          for (let n = 0; n < 20; n++) {
            const R = 2 + (n % 2), apne = new Set(runder.slice(-R));
            tomme.forEach(m => {
              if (apne.has(m.round)) { m.hg = null; m.ag = null; return; }
              const x = tilf(), g = () => Math.floor(tilf() * 4);
              let h = g(), a = g();
              if (x < 0.45) { if (h <= a) h = a + 1; } else if (x < 0.72) a = h; else if (a <= h) a = h + 1;
              m.hg = h; m.ag = a;
            });
            const {rows} = compute(), byname = {};
            rows.forEach(r => byname[r.name] = {name: r.name, pts: r.pts, gd: r.gd, gf: r.gf, left: r.left, max: r.max});
            const rem = matches.filter(m => m.hg == null).map(m => [m.home, m.away]);
            ut.igjen.push(rem.length);
            ut.tabeller++;
            rows.forEach(r => {
              const b = window.__grense.bare(byname, rem, r.name, r.pts, 'above', 0);
              const e = window.__grense.eksakt(byname, rem, r.name, r.pts, 'above', Date.now() + 10000);
              if (!e.exact) { ut.ikkeEksakt++; return; }
              if (b.exact) { ut.utenSok++; return; }   // svart før søket: ingen grense brukt
              ut.tilfeller++;
              const d = b.count - e.count;
              if (d < 0) ut.lavere.push(`${r.name}: grense ${b.count}, eksakt ${e.count}, ${rem.length} kamper igjen`);
              else if (d === 0) ut.lik++; else ut.hoyere++;
              ut.storst = Math.max(ut.storst, d);
            });
          }
          tomme.forEach(m => { m.hg = null; m.ag = null; });
          return ut;
        }, bunke);
        for (const k of ['tabeller', 'tilfeller', 'lik', 'hoyere', 'utenSok', 'ikkeEksakt']) stat[k] += s[k];
        stat.storst = Math.max(stat.storst, s.storst); stat.lavere.push(...s.lavere); stat.igjen.push(...s.igjen);
      }
      await mp.evaluate(() => { matches.forEach(m => setMatch(m, null, null)); render(); });
      const igjenMin = Math.min(...stat.igjen), igjenMaks = Math.max(...stat.igjen);
      console.log(`      ${liga}: ${stat.tabeller} tabeller med ${igjenMin} til ${igjenMaks} kamper igjen, ${stat.tilfeller} tilfeller der bare grensen ble brukt: ` +
        `${stat.lik} lik, ${stat.hoyere} høyere, største forskjell ${stat.storst}. ` +
        `${stat.utenSok} svart uten søk (teller ikke), ${stat.ikkeEksakt} der det lange søket ikke ble eksakt.`);
      check(`${liga}: ${stat.tabeller} tilfeldige tabeller, grensen er aldri lavere enn det eksakte antallet`,
        stat.tabeller >= 200 && igjenMin > 0 && stat.tilfeller > 0 && stat.lavere.length === 0 && stat.ikkeEksakt === 0,
        `${stat.lavere.length} lavere: ${stat.lavere.slice(0, 5).join('; ')}; ${stat.tilfeller} tilfeller, ${stat.ikkeEksakt} ikke eksakte`);

      // Tidlig stopp i merkesøket. Merket og statusen for sonene (4.10.2026)
      // avgjøres av tersklene (merkene og sonene i MERKE_CFG), så søket
      // stopper, og "atmost" kutter grener, når svaret er avgjort. Merkene og
      // statusene skal være LIKE dem søket uten terskler gir: testen bygger
      // den varianten ved å fjerne tersklene fra de to kallene i ytterpunkter
      // -- nøyaktig én tekstbytting hver, ellers feiler den. Uten terskler
      // får søket 5 s, så det blir eksakt. Sammenlignes på dagens tabell og
      // grensetestens 200 tilfeldige tabeller (samme frø).
      const stopp = await mp.evaluate(() => {
        const fra1 = "'above', deadline, over.filter(gyldig))", fra2 = "'atmost', deadline, under)";
        const treff = [WORKER_SRC.split(fra1).length - 1, WORKER_SRC.split(fra2).length - 1];
        const lagF = src => { const W = {}; (new Function('W', 'var postMessage=function(){}; var self={};' + src + '; W.f=ytterpunkter; W.m=merkeFra;'))(W); return W; };
        const Wny = lagF(WORKER_SRC), Wuten = lagF(WORKER_SRC.replace(fra1, "'above', deadline)").replace(fra2, "'atmost', deadline)"));
        const cfg = MERKE_CFG;
        const svar = (W, byname, rem, navn, ms) => { const y = W.f(byname, rem, navn, ms, cfg);
          return {merke: W.m(y, cfg), soner: cfg.soner.map(([lo, hi]) => y.verst <= hi && y.best >= lo ? 1 : (y.verst < lo || y.best > hi) ? -1 : 0).join('')}; };
        const ny = (byname, rem, navn, ms) => svar(Wny, byname, rem, navn, ms), uten = (byname, rem, navn) => svar(Wuten, byname, rem, navn, 5000);
        const ut = {treff, tabeller: 0, lag: 0, ulike: [], tregeNy: [], tidNy: 0, tidUten: 0, dagensUten: [], ikkeEksakt: []};
        const sammenlign = dagens => {
          const {rows} = compute(), byname = {};
          rows.forEach(r => byname[r.name] = {name: r.name, pts: r.pts, gd: r.gd, gf: r.gf, left: r.left, max: r.max});
          const rem = matches.filter(isEmpty).map(m => [m.home, m.away]);
          ut.tabeller++;
          rows.forEach(r => {
            let t0 = performance.now(); const u = uten(byname, rem, r.name); const dU = performance.now() - t0;
            t0 = performance.now(); const n = ny(byname, rem, r.name, 500); const dN = performance.now() - t0;
            ut.lag++; ut.tidNy += dN; ut.tidUten += dU;
            // Nådde søket uten terskler tidsgrensen, er det ingen fasit (det
            // er grunnen til tersklene): telles, ikke sammenlignet.
            if (dU > 4900) { ut.ikkeEksakt.push(`${dagens ? 'dagens' : 'tilfeldig'}: ${r.name}`); return; }
            if (JSON.stringify(u) !== JSON.stringify(n)) ut.ulike.push(`${dagens ? 'dagens' : 'tilfeldig'}: ${r.name} uten ${JSON.stringify(u)}, med ${JSON.stringify(n)}`);
            if (dagens && dU > 100) ut.dagensUten.push(`${r.name} ${dU.toFixed(0)} ms`);
          });
        };
        // Tiden måles på sidens egen kode, uavhengig av tekstbyttingen over.
        {
          const {rows} = compute(), byname = {};
          rows.forEach(r => byname[r.name] = {name: r.name, pts: r.pts, gd: r.gd, gf: r.gf, left: r.left, max: r.max});
          const rem = matches.filter(isEmpty).map(m => [m.home, m.away]);
          rows.forEach(r => { const t0 = performance.now(); ny(byname, rem, r.name, 500);
            const d = performance.now() - t0; if (d > 100) ut.tregeNy.push(`${r.name} ${d.toFixed(0)} ms`); });
        }
        if (treff[0] !== 1 || treff[1] !== 1) return ut;
        sammenlign(true);
        for (let bunke = 0; bunke < 10; bunke++) {
          let frø = 777 + bunke;
          const tilf = () => { frø = (frø * 1103515245 + 12345) % 2147483648; return frø / 2147483648; };
          const tomme = matches.filter(m => m.hg == null || m.sim);
          const runder = [...new Set(tomme.map(m => m.round))].sort((a, b) => a - b);
          for (let n = 0; n < 20; n++) {
            const R = 2 + (n % 2), apne = new Set(runder.slice(-R));
            tomme.forEach(m => {
              if (apne.has(m.round)) { m.hg = null; m.ag = null; return; }
              const x = tilf(), g = () => Math.floor(tilf() * 4);
              let h = g(), a = g();
              if (x < 0.45) { if (h <= a) h = a + 1; } else if (x < 0.72) a = h; else if (a <= h) a = h + 1;
              m.hg = h; m.ag = a;
            });
            sammenlign(false);
          }
          tomme.forEach(m => { m.hg = null; m.ag = null; });
        }
        return ut;
      });
      await mp.evaluate(() => { matches.forEach(m => setMatch(m, null, null)); render(); });
      console.log(`      ${liga}: ${stopp.lag} merker i ${stopp.tabeller} tabeller, søketid uten tidlig stopp ${(stopp.tidUten / 1000).toFixed(2)} s, med ${(stopp.tidNy / 1000).toFixed(2)} s` +
        (stopp.dagensUten.length ? `; dagens tabell uten tidlig stopp: ${stopp.dagensUten.join(', ')}` : ''));
      check(`${liga}: testen finner tersklene i ytterpunkter (én gang hver)`, stopp.treff.join() === '1,1', `treff ${stopp.treff}`);
      check(`${liga}: tidlig stopp gir samme merke og samme status for sonene som søket uten, i dagens tabell og ${stopp.tabeller - 1} tilfeldige`,
        stopp.treff.join() === '1,1' && stopp.tabeller === 201 && stopp.ulike.length === 0 && stopp.ikkeEksakt.length <= 5,
        `${stopp.ulike.length} ulike av ${stopp.lag}: ${stopp.ulike.slice(0, 5).join('; ')}; uten fasit (søket uten terskler nådde 5 s): ${stopp.ikkeEksakt.join(', ') || 'ingen'}`);
      check(`${liga}: dagens tabell, ingen lag bruker over 100 ms på merket`, stopp.tregeNy.length === 0,
        stopp.tregeNy.join(', '));

      // Merkene i egen Worker: simuleringen skal aldri stå i kø bak dem.
      const egen = await mp.evaluate(async () => {
        if (typeof getBadgeWorker !== 'function') return {finnes: false};
        const tell = {merke: 0, sim: 0};
        const bw = getBadgeWorker(), mw = getWorker();
        const lM = e => { if (e.data.mode === 'badges') tell.merke++; }, lS = e => { if (e.data.mode === 'badges') tell.sim++; };
        bw.addEventListener('message', lM); mw.addEventListener('message', lS);
        const f = lastBadges; lastBadgeSignature = null; computeBadgesAsync(compute().rows);
        const t0 = Date.now(); while (tell.merke + tell.sim === 0 && Date.now() - t0 < 5000) await new Promise(r => setTimeout(r, 10));
        bw.removeEventListener('message', lM); mw.removeEventListener('message', lS);
        return {finnes: true, ulike: bw !== mw, tell, oppdatert: lastBadges !== f};
      });
      check(`${liga}: merkene regnes i en egen Worker, ikke i simuleringens`,
        egen.finnes && egen.ulike && egen.tell.merke === 1 && egen.tell.sim === 0 && egen.oppdatert, JSON.stringify(egen));
      await mp.close();
    }
    await page.bringToFront();

    // ---- Tabellsimuleringen i egen Worker ----
    // Tabellens prosenter (runMCAsync) skal aldri stå i kø bak noe annet. Før
    // gikk kortet "Neste kamp" (matchImpact, 2500 × 4 sesonger) i samme Worker
    // og ble sendt FØR tabellsimuleringen etter et innfylt resultat. Testen
    // følger hjemmelaget i første åpne kamp, slår av «Fyll ut runden» (ellers
    // fylles lagets kamp grått og kortet regner ikke), og skriver et resultat
    // i en annen kamp, som en bruker. Kortet gjøres ti ganger tyngre (N × 10)
    // så rekkefølgen ikke avhenger av maskinen: på en rask maskin er kortet
    // ellers ferdig før tabellsimuleringen sendes (render() + 250 ms).
    // Kortets oppgaver går nå i poolen (én per utfall); kravet er at ingen av
    // dem går i tabellens Worker.
    // Kontrollert på de tre sidene: Eliteserien, OBOS og testsiden.
    setGroup('Tabellsimuleringen i egen Worker');
    for (const [sti, liga] of [['/eliteserien/', 'Eliteserien'], ['/obos/', 'OBOS']]) {
      const url = base.replace('/eliteserien/', sti);
      const probe = await open(1400, 900, url);
      const lag = await probe.evaluate(() => matches.find(m => m.hg == null).home);
      await probe.close();
      const wp = await browser.newPage();
      wp.on('pageerror', e => errors.push(`${url}: ${e.message}`));
      await wp.evaluateOnNewDocument(() => {
        window.__ws = {poster: [], svar: []};
        const W = window.Worker;
        window.Worker = function (u, o) {
          const w = new W(u, o), id = window.__ws.poster.length + ':' + Math.random().toString(36).slice(2, 6);
          const post = w.postMessage.bind(w);
          w.postMessage = m => { window.__ws.poster.push({id, mode: m.mode || 'tabell', t: performance.now()}); return post(m); };
          w.addEventListener('message', e => window.__ws.svar.push({id, mode: e.data.mode, done: e.data.done, t: performance.now()}));
          return w;
        };
      });
      await wp.setViewport({width: 1400, height: 900});
      await wp.goto(`${url}#team=${encodeURIComponent(lag)}`, {waitUntil: 'networkidle0'});
      await wp.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true && lastMC', {timeout: 120000});
      await wp.evaluate(() => { const t = document.getElementById('autoFillToggle'); if (t.checked) t.click(); });
      await settle(wp);
      await sleep(1500);
      const r = await wp.evaluate(async lag => {
        // Kortet gjøres tyngre, og tiden det er ferdig måles når kortets kall
        // er ferdig (oppgavene går i poolen eller, før, i én Worker).
        const orig = window.runMatchImpactAsync; let kortFerdig = null;
        window.runMatchImpactAsync = (t, z, c, k, b, g) => orig(t, z, c, k, {...b, N: (b.N || 400) * 10}, g)
          .then(r => { if (kortFerdig === null) kortFerdig = performance.now(); return r; });
        const row = [...document.querySelectorAll('.match')].find(r => { const m = matches.find(x => x.id === r.dataset.id);
          return m && m.hg == null && m.home !== lag && m.away !== lag && !r.querySelector('[data-side=h]').value; });
        const nP = __ws.poster.length, nS = __ws.svar.length;
        const h = row.querySelector('[data-side=h]'), a = row.querySelector('[data-side=a]');
        h.value = '2'; h.dispatchEvent(new Event('input', {bubbles: true}));
        a.value = '1'; a.dispatchEvent(new Event('input', {bubbles: true}));
        const t0 = Date.now();
        while (Date.now() - t0 < 60000 && !(__ws.svar.slice(nS).some(x => x.mode === 'prob' && x.done >= 10000)
                                             && kortFerdig !== null)) await new Promise(r => setTimeout(r, 20));
        window.runMatchImpactAsync = orig;
        const poster = __ws.poster.slice(nP), svar = __ws.svar.slice(nS);
        const tabellW = new Set(poster.filter(x => x.mode === 'tabell').map(x => x.id));
        const kortW = new Set(poster.filter(x => x.mode === 'matchImpact' || x.mode === 'zoneTask').map(x => x.id));
        const forste = svar.find(x => x.mode === 'prob'), kort = kortFerdig === null ? null : {t: kortFerdig};
        const kortPost = poster.find(x => x.mode === 'matchImpact' || x.mode === 'zoneTask'), tabPost = poster.find(x => x.mode === 'tabell');
        return {tabellW: [...tabellW], kortW: [...kortW], felles: [...tabellW].filter(x => kortW.has(x)),
                kortForTabell: !!(kortPost && tabPost && kortPost.t < tabPost.t),
                forste: forste ? Math.round(forste.t - poster[0].t) : null, kort: kort ? Math.round(kort.t - poster[0].t) : null};
      }, lag);
      console.log(`      ${liga} (følger ${lag}): kortet sendt før tabellen: ${r.kortForTabell}; første prosenter ${r.forste} ms, «Neste kamp» ferdig ${r.kort} ms (kortet × 10)`);
      check(`${liga}: tabellsimuleringen og «Neste kamp» går i ulike Workere`,
        r.tabellW.length === 1 && r.kortW.length >= 1 && r.felles.length === 0, JSON.stringify(r));
      check(`${liga}: tabellens første prosenter kommer før «Neste kamp» er ferdig`,
        r.forste != null && r.kort != null && r.forste < r.kort, `første ${r.forste} ms, kortet ${r.kort} ms`);
      await wp.close();
    }
    await page.bringToFront();

    // ---- Tabellprosentene: minne i fitRates og "send straks" ----
    // fitRates (~25 ms per kamp med odds) husker svaret for samme inndata, de
    // 500 sist brukte. Tabellsimuleringen sendes med en gang når en kamp er
    // ferdig utfylt eller H/U/B er trykket, men aldri mens en annen pågår: da
    // sendes bare den siste, når den pågående er ferdig.
    //  1. Samme handlinger med fast frø i Math.random gir bit-like RATES,
    //     prosenter i kamplisten, lastMC og merker med og uten minnet. Varianten
    //     uten minnet bygges ved tekstbytting i HTML-en (nøyaktig ett treff).
    //  2. Minnet overstiger aldri 500 etter mange ulike scenarioer.
    //  3. Straks: ferdig utfylt kamp og H/U/B sender simuleringen inne i
    //     render(), uten ventetiden; bare ett felt venter 250 ms som før.
    //  4. Raske klikk: fem H/U/B med 100 ms mellomrom. Ingen simulering sendes
    //     mens en annen pågår, og det siste scenarioet sendes uten ventetiden.
    setGroup('Tabellprosentene: minne og straks');
    const RP_INSTR = () => {
      let frø = 20260928; Math.random = () => { frø = (frø * 1103515245 + 12345) % 2147483648; return frø / 2147483648; };
      const R = window.__rp = {post: [], fin: [], render: [], mcKall: [], merke: -1, sendt: 0, ferdig: 0, regn: 0};
      const W = window.Worker;
      window.Worker = function (u, o) {
        const w = new W(u, o), post = w.postMessage.bind(w);
        w.postMessage = m => { if (m && !m.mode) { R.post.push({t: performance.now(), iGang: R.sendt - R.ferdig}); R.sendt++; } return post(m); };
        w.addEventListener('message', e => { const d = e.data;
          if (d.mode === 'prob' && d.done >= d.total) { R.ferdig++; R.fin.push(performance.now()); }
          if (d.mode === 'badges') R.merke = d.runId; });
        return w;
      };
      document.addEventListener('DOMContentLoaded', () => {
        const r = window.render;
        window.render = function () { const t = performance.now(); try { return r.apply(this, arguments); } finally { R.render.push([t, performance.now()]); } };
        const mc = window.runMCAsync;
        window.runMCAsync = function () { R.mcKall.push(performance.now()); return mc.apply(this, arguments); };
        if (typeof window.fitRatesRegn === 'function') { const f = window.fitRatesRegn; window.fitRatesRegn = function () { R.regn++; return f.apply(this, arguments); }; }
      });
    };
    const rpApne = async (url, bytt) => {
      const p = await browser.newPage();
      p.on('pageerror', e => errors.push(`${url}: ${e.message}`));
      await p.evaluateOnNewDocument(RP_INSTR);
      let treff = null;
      if (bytt) {
        const html = await (await fetch(url)).text();
        treff = html.split(bytt[0]).length - 1;
        const ny = html.replace(bytt[0], bytt[1]);
        await p.setRequestInterception(true);
        p.on('request', q => q.url().split('#')[0] === url ? q.respond({status: 200, contentType: 'text/html; charset=utf-8', body: ny}) : q.continue());
      }
      await p.setViewport({width: 1400, height: 900});
      await p.goto(`${url}#team=${encodeURIComponent(rpLag)}`, {waitUntil: 'networkidle0'});
      await p.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true && lastMC', {timeout: 120000, polling: 50});
      return {p, treff};
    };
    const rpRolig = async p => {
      await p.waitForFunction(`lastMCFinal===true && lastMCScenarioKey===qaScenarioKey() && __rp.merke===badgeRunId
        && (typeof mcVenter==='undefined' || !mcVenter)`, {timeout: 60000, polling: 50}).catch(async e => {
        const st = await p.evaluate(() => JSON.stringify({final: lastMCFinal, key: lastMCScenarioKey === qaScenarioKey(), merke: __rp.merke, badgeRunId,
          venter: typeof mcVenter === 'undefined' ? null : mcVenter, pagar: typeof mcPagar === 'undefined' ? null : mcPagar, sendt: __rp.sendt, ferdig: __rp.ferdig}));
        throw new Error(`rpRolig: ${st}`); });
      await sleep(600);
    };
    // Radene handlingene velger mellom: åpne kamper laget som følges ikke spiller.
    const RP_RADER = `[...document.querySelectorAll('.match')].filter(r => { const m = matches.find(x => x.id === r.dataset.id);
      return m && m.hg == null && m.home !== ${'${JSON.stringify(rpLag)}'} && m.away !== ${'${JSON.stringify(rpLag)}'} && !r.classList.contains('played'); })`;
    let rpLag = '';
    for (const [sti, liga] of [['/eliteserien/', 'Eliteserien'], ['/obos/', 'OBOS']]) {
      const url = base.replace('/eliteserien/', sti);
      { const q = await open(1400, 900, url); rpLag = await q.evaluate(() => matches.find(m => m.hg == null).home); await q.close(); }
      const rader = RP_RADER.replace(/\$\{JSON\.stringify\(rpLag\)\}/g, JSON.stringify(rpLag));
      const handling = (p, h) => p.evaluate(async (h, rader) => {
        const row = eval(rader)[h.nr];
        if (h.type === 'skriv') {
          const a = row.querySelector('[data-side=h]'), b = row.querySelector('[data-side=a]');
          a.value = String(h.s[0]); a.dispatchEvent(new Event('input', {bubbles: true}));
          await new Promise(r => setTimeout(r, 400));
          b.value = String(h.s[1]); b.dispatchEvent(new Event('input', {bubbles: true}));
        } else if (h.type === 'knapp') row.querySelector(`button[data-q="${h.q}"]`).click();
        else { const t = document.getElementById('autoFillToggle'); if (t.checked) t.click(); }
      }, h, rader);
      const bilde = p => p.evaluate(() => JSON.stringify({
        res: matches.map(m => [m.id, m.hg, m.ag, !!m.sim]),
        rates: Object.keys(RATES).sort().map(k => [k, RATES[k].r[0], RATES[k].r[1]]),
        pct: [...document.querySelectorAll('.match .quick')].map(q => [...q.querySelectorAll('.pct')].map(x => x.textContent + (x.classList.contains('best') ? '*' : '')).join('/')),
        mc: lastMC, merker: lastBadges}));

      // 1. Bit-like tall med og uten minnet.
      const MINNE = ['const husket = FIT_MINNE.get(k);', 'const husket = undefined;'];
      const med = await rpApne(url), uten = await rpApne(url, MINNE);
      const steg = [{type: 'skriv', nr: 0, s: [2, 1]}, {type: 'knapp', nr: 3, q: 'H'}, {type: 'av'}, {type: 'skriv', nr: 5, s: [0, 0]},
                    {type: 'knapp', nr: 7, q: 'B'}, {type: 'knapp', nr: 9, q: 'U'}, {type: 'skriv', nr: 2, s: [1, 3]}];
      const ulike = []; let tilstander = 0;
      const sml = async navn => { await rpRolig(med.p); await rpRolig(uten.p); tilstander++;
        const a = await bilde(med.p), b = await bilde(uten.p);
        if (a !== b) { const ja = JSON.parse(a), jb = JSON.parse(b); ulike.push(`${navn}: ${Object.keys(ja).filter(k => JSON.stringify(ja[k]) !== JSON.stringify(jb[k])).join(',')}`); } };
      if (uten.treff === 1) {
        await sml('lastet');
        for (const h of steg) { await handling(med.p, h); await handling(uten.p, h); await sml(JSON.stringify(h)); }
      }
      const regn = [await med.p.evaluate(() => __rp.regn), await uten.p.evaluate(() => __rp.regn)];
      console.log(`      ${liga}: ${tilstander} tilstander; fitRates regnet ${regn[0]} ganger med minnet, ${regn[1]} uten`);
      check(`${liga}: varianten uten minnet bygges (nøyaktig ett treff i tekstbyttingen)`, uten.treff === 1, `${uten.treff} treff`);
      check(`${liga}: samme handlinger og frø gir bit-like RATES, prosenter, lastMC og merker med og uten minnet`,
        uten.treff === 1 && tilstander === steg.length + 1 && ulike.length === 0 && regn[0] < regn[1], `${ulike.join('; ')}; regnet ${regn}`);
      await med.p.close(); await uten.p.close();

      // 2. Minnet overstiger aldri 500.
      { const {p} = await rpApne(url);
        const g = await p.evaluate(() => {
          if (typeof FIT_MINNE === 'undefined') return {finnes: false};
          let frø = 4242; const tilf = () => { frø = (frø * 1103515245 + 12345) % 2147483648; return frø / 2147483648; };
          const odds = matches.filter(m => ODDS_UP[m.home + '|' + m.away]);
          const apne = matches.filter(m => m.hg == null && !ODDS_UP[m.home + '|' + m.away]);
          // Tidsrekkefølgen (3.10.2026): bare resultater med tidligere dato
          // virker inn på oddskampene. Kampene som fylles inn, flyttes derfor
          // (bare i minnet) til før dem, så hvert scenario gir nye inndata.
          const datoer = apne.map(m => m.date), tidlig = odds.reduce((x, m) => m.date < x ? m.date : x, '9999');
          apne.forEach(m => { m.date = '2000-01-01'; });
          const r0 = __rp.regn; let maks = 0, scen = 0;
          while (__rp.regn - r0 < 560 && scen < 400) {
            scen++;
            apne.forEach(m => { if (tilf() < 0.3) setMatch(m, Math.floor(tilf() * 4), Math.floor(tilf() * 4), false); else setMatch(m, null, null, false); });
            refreshLiveState(); odds.forEach(m => rateFor(m.home, m.away));
            maks = Math.max(maks, FIT_MINNE.size);
          }
          // Sist brukt skal fortsatt være i minnet (eldste kastes, ikke nyeste).
          const r1 = __rp.regn; odds.forEach(m => { delete RATES[m.home + '|' + m.away]; rateFor(m.home, m.away); });
          const sistBruktHusket = __rp.regn === r1;
          apne.forEach((m, i) => { setMatch(m, null, null, false); m.date = datoer[i]; }); render();
          return {finnes: true, regnet: __rp.regn - r0, scen, maks, naa: FIT_MINNE.size, grense: FIT_MINNE_MAKS, sistBruktHusket, tidlig};
        });
        check(`${liga}: minnet overstiger aldri 500 etter mange ulike scenarioer`,
          g.finnes && g.grense === 500 && g.regnet > 500 && g.maks <= 500 && g.naa === 500 && g.sistBruktHusket, JSON.stringify(g));
        await p.close(); }

      // 3. Straks: ferdig utfylt kamp og H/U/B uten ventetid; ett felt venter som før.
      { const {p} = await rpApne(url);
        await handling(p, {type: 'av'}); await rpRolig(p);
        const st = await p.evaluate(async rader => {
          const R = __rp, vent = ms => new Promise(r => setTimeout(r, ms));
          const iRender = t => R.render.some(([a, b]) => t >= a && t <= b);
          const row = eval(rader)[0], a = row.querySelector('[data-side=h]'), b = row.querySelector('[data-side=a]');
          // Ett felt: runMCAsync kommer først etter ventetiden, ikke inne i render().
          let n = R.mcKall.length, nR = R.render.length;
          a.value = '2'; a.dispatchEvent(new Event('input', {bubbles: true}));
          await vent(600);
          const ettFelt = R.mcKall.slice(n).map(t => ({iRender: iRender(t), etterRender: R.render[nR] ? t - R.render[nR][1] : null}));
          // Begge felt.
          n = R.mcKall.length; const nP = R.post.length;
          b.value = '1'; b.dispatchEvent(new Event('input', {bubbles: true}));
          await vent(600);
          const begge = {kall: R.mcKall.slice(n).map(t => iRender(t)), sendt: R.post.length - nP};
          await vent(1500);
          // H-knapp i en annen kamp.
          n = R.mcKall.length; const nP2 = R.post.length;
          eval(rader)[2].querySelector('button[data-q="H"]').click();
          await vent(600);
          const hKnapp = {kall: R.mcKall.slice(n).map(t => iRender(t)), sendt: R.post.length - nP2};
          return {ettFelt, begge, hKnapp};
        }, rader);
        check(`${liga}: begge tallene fylt ut sender tabellsimuleringen uten ventetiden (inne i render())`,
          st.begge.kall[0] === true && st.begge.sendt >= 1, JSON.stringify(st.begge));
        check(`${liga}: H/U/B sender tabellsimuleringen uten ventetiden (inne i render())`,
          st.hKnapp.kall[0] === true && st.hKnapp.sendt >= 1, JSON.stringify(st.hKnapp));
        check(`${liga}: bare ett felt fylt: venter 250 ms som før`,
          st.ettFelt.length >= 1 && st.ettFelt[0].iRender === false && st.ettFelt[0].etterRender >= 240, JSON.stringify(st.ettFelt));
        await p.close(); }

      // 4. Raske klikk, med «Fyll ut runden» av og på.
      for (const autofyll of ['av', 'på']) {
        const {p} = await rpApne(url);
        if (autofyll === 'av') { await handling(p, {type: 'av'}); await rpRolig(p); }
        const rk = await p.evaluate(async rader => {
          const R = __rp, nP = R.post.length, rr = eval(rader);
          const valg = [[1, 'H'], [4, 'U'], [6, 'B'], [8, 'H'], [10, 'B']];
          let tSiste = 0;
          await new Promise(res => valg.forEach(([nr, q], i) => setTimeout(() => {
            rr[nr].querySelector(`button[data-q="${q}"]`).click(); if (i === valg.length - 1) { tSiste = performance.now(); res(); } }, 100 * i)));
          const t0 = Date.now();
          while (Date.now() - t0 < 30000 && !(lastMCFinal === true && lastMCScenarioKey === qaScenarioKey() && !(typeof mcVenter !== 'undefined' && mcVenter))) await new Promise(r => setTimeout(r, 5));
          await new Promise(r => setTimeout(r, 500));
          const poster = R.post.slice(nP), siste = poster[poster.length - 1];
          const iRender = R.render.some(([a, b]) => siste.t >= a && siste.t <= b);
          const etterFerdig = R.fin.filter(t => t <= siste.t + 0.001).map(t => siste.t - t).filter(d => d >= 0);
          return {sendt: poster.length, iKo: poster.filter(x => x.iGang > 0).length, sisteIRender: iRender,
                  sisteRettEtterFerdig: etterFerdig.length ? Math.min(...etterFerdig) < 30 : false,
                  sisteEtterKlikk: Math.round(siste.t - tSiste), riktig: lastMCScenarioKey === qaScenarioKey() && lastMCFinal === true};
        }, rader);
        console.log(`      ${liga}, fyll ut runden ${autofyll}: fem raske klikk ga ${rk.sendt} simuleringer, den siste sendt ${rk.sisteEtterKlikk} ms etter siste klikk`);
        check(`${liga}, fyll ut runden ${autofyll}: raske klikk sender ingen simulering mens en annen pågår`, rk.iKo === 0 && rk.riktig, JSON.stringify(rk));
        check(`${liga}, fyll ut runden ${autofyll}: det siste scenarioet sendes uten ventetiden (i render() eller rett etter den pågående)`,
          rk.riktig && (rk.sisteIRender || rk.sisteRettEtterFerdig), JSON.stringify(rk));
        await p.close();
      }
    }
    await page.bringToFront();

    // ---- Svarene: låst utfall, samme lagstyrker som uten låsing ----
    // SIDEN 16.10.2026 låser svarene UTFALLET (forcedOutcome H/U/B), ikke én
    // stilling: stillingen trekkes for hver simulerte sesong fra fordelingen
    // gitt utfallet, og lagstyrkene tilpasses IKKE på nytt etter utfallet.
    // Da gir seier, uavgjort og tap vektet med utfallssjansene tallet uten
    // låsing (den faste testen, gruppen «samsvar»). Testen fanger oppgavene
    // svarveien faktisk sender ("Rundens viktigste kamp", "Hva betyr neste
    // kamp?", "Heie på", finsilingen i "Hvilke kamper betyr mest?") og krever
    // for hver låste oppgave: låst utfall, ingen låst stilling (forcedScore,
    // laastStilling), og lagstyrkene, forskyvningen og målratene bit-like dem
    // simStilling gir for samme åpne kamper uten låsing. Uten og med et annet
    // resultat allerede fylt inn. Før (3.10.-16.10.) ble én stilling låst, og
    // lagstyrkene regnet på nytt i Workeren (laastStilling).
    //  I tillegg: de delte funksjonene i WORKER_SRC er tegn for tegn
    // hovedtrådens (Function.toString), deklarert én gang, og konstantene er
    // like; og grovsilingen i "Hvilke kamper betyr mest?" går i poolen med
    // låst utfall.
    setGroup('Svarene: låst utfall, samme lagstyrker som uten låsing');
    for (const [sti, liga] of [['/eliteserien/', 'Eliteserien'], ['/obos/', 'OBOS']]) {
      const url = base.replace('/eliteserien/', sti);
      const lp = await browser.newPage();
      lp.on('pageerror', e => errors.push(`${url}: ${e.message}`));
      await lp.evaluateOnNewDocument(() => {
        window.__sendt = [];
        const W = window.Worker;
        window.Worker = function (u, o) { const w = new W(u, o), post = w.postMessage.bind(w);
          w.postMessage = m => { if (m && (m.mode === 'zoneTask' || m.mode === 'matchImpact')) window.__sendt.push(m); return post(m); }; return w; };
      });
      await lp.setViewport({width: 1400, height: 900});
      await lp.goto(url, {waitUntil: 'networkidle0'});
      await lp.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true && lastMC', {timeout: 120000, polling: 50});

      // Én kilde: de delte funksjonene og konstantene.
      const kilde = await lp.evaluate(() => {
        const navn = ['pois', 'poisFyll', 'outcome', 'stateRate', 'computeLiveState', 'rateMedStilling', 'fitRates', 'fitRatesRegn',
                      'liveMedLaast', 'aapenKampFor', 'laastOver', 'dcTau', 'applyDrift'];
        const ut = {mangler: [], ulik: [], flere: [], konst: []};
        for (const n of navn) {
          const hoved = typeof window[n] === 'function' ? window[n].toString() : null;
          const antall = WORKER_SRC.split(`function ${n}(`).length - 1;
          if (!hoved || antall === 0) { ut.mangler.push(n); continue; }
          if (antall !== 1) ut.flere.push(`${n} (${antall})`);
          const i = WORKER_SRC.indexOf(`function ${n}(`);
          if (WORKER_SRC.slice(i, i + hoved.length) !== hoved) ut.ulik.push(n);
        }
        const W = {}; try { (new Function('W', 'var self={}; var postMessage=function(){};' + WORKER_SRC +
          '; W.v={GMAX, DC_RHO, DRIFT_CAP_ATTCON, DRIFT_CAP_HAHC, DRIFT_REVERSION, MAX_LAMBDA_LOG, FIT_MINNE_MAKS};'))(W); } catch (e) { ut.konst.push('feil: ' + e.message); }
        const hk = {GMAX, DC_RHO, DRIFT_CAP_ATTCON, DRIFT_CAP_HAHC, DRIFT_REVERSION, MAX_LAMBDA_LOG,
                    FIT_MINNE_MAKS: typeof FIT_MINNE_MAKS === 'undefined' ? null : FIT_MINNE_MAKS};
        for (const k in hk) if (!W.v || !Object.is(W.v[k], hk[k])) ut.konst.push(`${k}: ${W.v && W.v[k]} mot ${hk[k]}`);
        return {navn: navn.length, ...ut};
      });
      check(`${liga}: de delte funksjonene i WORKER_SRC er tegn for tegn hovedtrådens, én gang hver, og konstantene er like`,
        !kilde.mangler.length && !kilde.ulik.length && !kilde.flere.length && !kilde.konst.length,
        `mangler ${kilde.mangler.join(',')}; ulik ${kilde.ulik.join(',')}; flere ${kilde.flere.join(',')}; konstanter ${kilde.konst.join('; ')}`);

      // outcome(): bit-lik referansen bygget på pois() for hver celle (slik den
      // var), over fitRates-rutenettets område og tilfeldige lambda, og minst
      // dobbelt så rask. Fartskravet er relativt (samme side, samme maskin).
      const ut = await lp.evaluate(() => {
        const ref = (lh, la) => { let H = 0, U = 0, B = 0;
          for (let h = 0; h <= GMAX; h++) for (let a = 0; a <= GMAX; a++) { const p = pois(lh, h) * pois(la, a) * dcTau(h, a, lh, la); if (h > a) H += p; else if (h === a) U += p; else B += p; }
          const t = H + U + B; return {H: H / t, U: U / t, B: B / t}; };
        let n = 0, ulike = 0, frø = 99; const tilf = () => { frø = (frø * 1103515245 + 12345) % 2147483648; return frø / 2147483648; };
        const sjekk = (lh, la) => { n++; const a = outcome(lh, la), b = ref(lh, la); if (!Object.is(a.H, b.H) || !Object.is(a.U, b.U) || !Object.is(a.B, b.B)) ulike++; };
        for (let lh = 0.15; lh <= 4.5; lh += 0.01) for (let la = 0.15; la <= 4.5; la += 0.1) sjekk(lh, la);
        for (let i = 0; i < 50000; i++) sjekk(0.01 + 7 * tilf(), 0.01 + 7 * tilf());
        const tid = f => { const t = performance.now(); for (let i = 0; i < 20000; i++) f(0.5 + (i % 40) * 0.1, 1.1); return performance.now() - t; };
        tid(outcome); tid(ref);
        const tNy = Math.min(tid(outcome), tid(outcome)), tRef = Math.min(tid(ref), tid(ref));
        return {n, ulike, tNy: Math.round(tNy), tRef: Math.round(tRef)};
      });
      check(`${liga}: outcome() er bit-lik referansen med pois() per celle (${ut.n} lambda-par) og minst dobbelt så rask`,
        ut.n > 60000 && ut.ulike === 0 && ut.tNy * 2 <= ut.tRef, `${ut.ulike} ulike; 20 000 kall: ${ut.tNy} ms mot ${ut.tRef} ms`);

      for (const medAnnet of [false, true]) {
        if (medAnnet) {
          await lp.evaluate(() => { const m = matches.filter(x => x.hg == null).slice(-1)[0]; setMatch(m, 2, 0); render(); });
          await settle(lp);
        }
        const r = await lp.evaluate(async () => {
          const {openMatches} = buildQaOpen(); const nr = qaNextRoundMatches(openMatches);
          const lag = TEAMS.find(t => { const z = qaTargetZone(t); return z && !qaSettled(t, z) && nr.list.some(m => m.home === t || m.away === t); });
          __sendt.length = 0;
          await qaKeyRoundData(); await qaNextMatch(lag); await qaCheerFor(lag); await qaKeyMatches(lag);
          // Hver låste oppgave: låst utfall, ingen låst stilling, og samme
          // lagstyrker, forskyvning og målrater som uten låsing.
          const laaste = __sendt.filter(m => m.mode === 'zoneTask' && m.forcedIdx >= 0);
          const merket = laaste.filter(m => ['H', 'U', 'B'].includes(m.forcedOutcome) && m.forcedScore == null && !m.laastStilling).length;
          const utfall = new Set(laaste.map(m => m.forcedOutcome));
          const likt = (a, b) => a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
          const ulike = []; let par = 0, maksAvvik = 0;
          laaste.forEach(m => {
            const o = m.open[m.forcedIdx], navn = `${TEAMS[o[0]]}-${TEAMS[o[1]]} ${m.forcedOutcome}`, S = simStilling(m.open);
            for (const f of ['att', 'con', 'ha', 'hc']) { par++;
              if (!likt(Array.from(m[f]), Array.from(S[f]))) { ulike.push(`${navn}: ${f}`); maksAvvik = Math.max(maksAvvik, ...Array.from(S[f]).map((v, j) => Math.abs(v - m[f][j]))); } }
            par++;
            if (JSON.stringify(m.forskyvningIdx || null) !== JSON.stringify(S.forskyvningIdx || null)
                || JSON.stringify(m.forskyvning || null) !== JSON.stringify(S.forskyvning || null)) ulike.push(`${navn}: forskyvning`);
            m.open.forEach((oo, j) => {
              const sc = oddsOverrideFor(TEAMS[oo[0]], TEAMS[oo[1]]), sendt = (m.oddsOverride || [])[j] || null; par++;
              if (!((sc === null && sendt === null) || (sc && sendt && likt(sc, sendt)))) ulike.push(`${navn}: oddsOverride ${TEAMS[oo[0]]}-${TEAMS[oo[1]]}`); });
          });
          render();
          return {lag, kjoringer: laaste.length, merket, utfall: [...utfall].sort().join(''), kamper: new Set(laaste.map(m => m.forcedIdx)).size, par, ulike: ulike.length, eks: ulike.slice(0, 4), maksAvvik};
        });
        await settle(lp);
        const hvor = medAnnet ? 'med et annet resultat fylt inn' : 'uten scenario';
        console.log(`      ${liga} ${hvor} (følger ${r.lag}): ${r.kjoringer} låste oppgaver i ${r.kamper} kamper, ${r.merket} med låst utfall og ingen låst stilling, ${r.par} sammenligninger`);
        check(`${liga}, ${hvor}: hver låste oppgave låser utfallet (H, U og B), ikke stillingen, og har lagstyrkene og målratene fra simuleringen uten låsing`,
          r.kjoringer >= 20 && r.kamper >= 5 && r.merket === r.kjoringer && r.utfall === 'BHU' && r.ulike === 0,
          `${r.ulike} ulike av ${r.par}, største avvik ${r.maksAvvik.toExponential(1)}, utfall ${r.utfall}: ${r.eks.join('; ')}`);
      }

      // Grovsilingen i "Hvilke kamper betyr mest?" går i poolen, 400 sesonger
      // (før: hjelpe-Workeren). Alle oppgavene med N = QA_N_IMPACT låser
      // utfallet (H og B, to per kandidatkamp), ingen låser stillingen, og
      // ingen matchImpact-melding sendes.
      const grov = await lp.evaluate(async () => {
        const {openMatches} = buildQaOpen(); const nr = qaNextRoundMatches(openMatches);
        const lag = TEAMS.find(t => { const z = qaTargetZone(t); return z && !qaSettled(t, z) && nr.list.some(m => m.home === t || m.away === t); });
        const kand = buildMatchImpactCandidates(lag, openMatches).length;
        __sendt.length = 0;
        await qaKeyMatches(lag);
        const g = __sendt.filter(m => m.mode === 'zoneTask' && m.N === QA_N_IMPACT);
        return {lag, kand, N: QA_N_IMPACT, oppgaver: g.length, laaste: g.filter(m => m.forcedIdx >= 0 && ['H', 'B'].includes(m.forcedOutcome) && m.forcedScore == null && !m.laastStilling).length,
                matchImpact: __sendt.filter(m => m.mode === 'matchImpact').length};
      });
      check(`${liga}: grovsilingen går i poolen med 400 sesonger og låser utfallet, ikke stillingen`,
        grov.N === 400 && grov.kand >= 10 && grov.oppgaver === 2 * grov.kand && grov.laaste === grov.oppgaver && grov.matchImpact === 0,
        JSON.stringify(grov));
      // matchImpact-svarene i poolen blir ferdige også når et annet svar starter
      // imens. Poolen forkaster køede oppgaver når et nytt kall i samme gruppe
      // starter; lå "Hva betyr neste kamp?" i samme gruppe som "Heie på", ble
      // det aldri ferdig. Hvert matchImpact-kall har derfor egen gruppe.
      const samtidig = await lp.evaluate(async () => {
        const {openMatches} = buildQaOpen(); const nr = qaNextRoundMatches(openMatches);
        const lag = TEAMS.find(t => { const z = qaTargetZone(t); return z && !qaSettled(t, z) && nr.list.some(m => m.home === t || m.away === t); });
        const ferdig = [];
        const svar = [['neste kamp', () => qaNextMatch(lag)], ['heie på', () => qaCheerFor(lag)], ['betyr mest', () => qaKeyMatches(lag)],
                      ['neste kamp igjen', () => qaNextMatch(lag)]]
          .map(([n, f]) => f().then(() => ferdig.push(n)));
        await Promise.race([Promise.all(svar), new Promise(r => setTimeout(r, 30000))]);
        return {ferdig, av: svar.length};
      });
      check(`${liga}: «Hva betyr neste kamp?» og finsilingen blir ferdige når «Heie på» starter samtidig`, samtidig.ferdig.length === samtidig.av, JSON.stringify(samtidig));
      // "Heie på", "Rundens viktigste kamp" og "Hva betydde forrige kamp?" har
      // hver sin forkastingsgruppe: startet to og to rett etter hverandre blir
      // begge ferdige, med nøyaktig samme tall som når de kjøres hver for seg.
      // Før delte de gruppen "svar", og det første ble aldri ferdig.
      const par = await lp.evaluate(async () => {
        const {openMatches} = buildQaOpen(); const nr = qaNextRoundMatches(openMatches);
        const lag = TEAMS.find(t => { const z = qaTargetZone(t); return z && !qaSettled(t, z) && nr.list.some(m => m.home === t || m.away === t); });
        const svar = {
          heie: () => qaCheerFor(lag),
          runde: async () => { const d = await qaKeyRoundData(); return JSON.stringify(d.list.map(r => [r.m.id, r.total])) + '|' + d.close.map(r => r.m.id).join(); },
          forrige: () => qaLastMatch(lag)};
        const alene = {}; for (const k in svar) alene[k] = await svar[k]();
        const ut = [];
        for (const [a, b] of [['heie', 'runde'], ['heie', 'forrige'], ['runde', 'forrige'], ['runde', 'heie']]) {
          const ferdig = {}, pa = svar[a]().then(v => ferdig[a] = v), pb = svar[b]().then(v => ferdig[b] = v);
          await Promise.race([Promise.all([pa, pb]), new Promise(r => setTimeout(r, 30000))]);
          ut.push({par: `${a}+${b}`, ferdig: Object.keys(ferdig), like: [a, b].filter(k => ferdig[k] === alene[k])});
        }
        return {lag, ut, forrigeSvar: String(alene.forrige).slice(0, 60)};
      });
      check(`${liga}: «Heie på», «Rundens viktigste kamp» og «Hva betydde forrige kamp?» startet to og to blir begge ferdige med samme tall som hver for seg`,
        par.ut.length === 4 && par.ut.every(x => x.ferdig.length === 2 && x.like.length === 2), JSON.stringify(par));
      await lp.close();
    }
    await page.bringToFront();

    // ---- Rundens viktigste kamp: tabellens N i nettleseren, høy N i CI ----
    // Svaret som regnes i nettleseren bruker QA_KEY_N = QA_N_BETINGET, altså
    // tabellens 10 000 sesonger og frø (før 2.10.2026: 3 000), og dermed den
    // strammere grensa 0,93 (fra QA_KEY_N_STRAM = 6 000). Innleggene
    // (lag_innlegg.js) regnes med QA_KEY_N_CI /
    // QA_KEY_CLOSE_CI: minst 6 000 og 0,93. Banneret i keymatch.json regnes fra
    // grunnlagsfilen (lag_grunnlag.js, 100 000 sesonger, grensa 0,93, se
    // «Grunnlagsfilen på siden»). Testen fanger N som faktisk sendes til
    // poolen, og sjekker hvilke konstanter skriptene bruker.
    setGroup('Rundens viktigste kamp: N i nettleseren og i CI');
    {
      const innl = fs.readFileSync(path.join(ROOT, 'scripts', 'lag_innlegg.js'), 'utf8');
      check('lag_innlegg.js regner kåringen med CI-nivået (QA_KEY_N_CI, QA_KEY_CLOSE_CI)',
        innl.includes('qaKeyRoundData({N: QA_KEY_N_CI, close: QA_KEY_CLOSE_CI})') && !/qaKeyRoundData\(\)/.test(innl), 'lag_innlegg.js');
      const lg = fs.readFileSync(path.join(ROOT, 'scripts', 'lag_grunnlag.js'), 'utf8'), sp = fs.readFileSync(path.join(ROOT, 'scripts', 'snapshot_probs.js'), 'utf8');
      check('banneret regnes fra grunnlagsfilen av lag_grunnlag.js (samme kall som svaret), ikke av snapshot_probs.js',
        lg.includes('keymatchFra(await qaKeyRoundData())') && !sp.includes('qaKeyRoundData'), '');
      for (const [sti, liga] of [['/eliteserien/', 'Eliteserien'], ['/obos/', 'OBOS']]) {
        const kp = await open(1400, 900, base.replace('/eliteserien/', sti));
        const r = await kp.evaluate(async () => {
          if (typeof QA_KEY_N_CI === 'undefined') return {finnes: false};
          const zt = window.runZoneTasks, N = [];
          window.runZoneTasks = function (payload, ...rest) { N.push(payload.N); return zt.call(this, payload, ...rest); };
          try {
            const nett = await qaKeyRoundData(), ci = await qaKeyRoundData({N: QA_KEY_N_CI, close: QA_KEY_CLOSE_CI});
            return {finnes: true, konst: [QA_KEY_N, QA_KEY_CLOSE, QA_KEY_N_CI, QA_KEY_CLOSE_CI], sendt: N, MC_N,
                    nett: [nett.sesonger, nett.grense], ci: [ci.sesonger, ci.grense],
                    // grensa brukes: med CI-grensa er ingen i "close" under 93 % av lederen
                    ciGrenseHolder: ci.close.every(x => x.total >= ci.best.total * QA_KEY_CLOSE_CI)};
          } finally { window.runZoneTasks = zt; }
        });
        check(`${liga}: nettleseren regner rundens viktigste kamp med tabellens ${r.MC_N} sesonger og grense 0,93`,
          r.finnes && r.MC_N === 10000 && r.konst[0] === r.MC_N && r.sendt[0] === r.MC_N && r.nett.join() === `${r.MC_N},0.93`, JSON.stringify(r));
        check(`${liga}: CI-nivået er minst 6 000 sesonger med grense 0,93, og brukes når det sendes`,
          r.finnes && r.konst[2] >= 6000 && r.konst[3] === 0.93 && r.sendt[1] === r.konst[2] && r.ci.join() === `${r.konst[2]},0.93` && r.ciGrenseHolder,
          JSON.stringify(r));
        await kp.close();
      }
    }
    await page.bringToFront();

    // ---- Dødmannsknappen: livstegn bare når alt gikk bra ----
    // planlegger/worker.js sender livstegn til healthchecks.io bare etter en
    // PLANLAGT runde innenfor vinduet der alle utløsningene fikk 204.
    // Feiler en runde, sendes ingenting (varselet skal komme når noe har vært
    // galt en stund, ikke ved hver feil), og aldri til /fail. update-data.yml
    // og obos-results.yml sender livstegn i SISTE steg, bare når jobben er
    // grønn, og steget kan aldri gjøre jobben rød. Workeren kjøres her i Node
    // med fetch og klokka byttet ut.
    setGroup('Dødmannsknappen: livstegn bare når alt gikk bra');
    {
      const {pathToFileURL} = require('url');
      const kilde = fs.readFileSync(path.join(ROOT, 'planlegger', 'worker.js'), 'utf8');
      const W = (await import(pathToFileURL(path.join(ROOT, 'planlegger', 'worker.js')).href + `?t=${Date.now()}`)).default;
      const EkteDate = Date, ekteFetch = globalThis.fetch;
      const kjor = async ({utc, status = () => 204, env = {}, manuell = false}) => {
        const kall = [];
        globalThis.Date = class extends EkteDate { constructor(...a) { super(...(a.length ? a : [utc])); } static now() { return new EkteDate(utc).getTime(); } };
        globalThis.fetch = async (url, o = {}) => { kall.push(String(url));
          if (String(url).startsWith('https://api.github.com/')) { const st = status(String(url)); return {status: st, ok: st === 204, text: async () => 'feil'}; }
          return {status: 200, ok: true, text: async () => ''}; };
        const fullEnv = {GITHUB_TOKEN: 'x', HEALTHCHECK_URL: 'https://hc-ping.com/test', UTLOSER_NOKKEL: 'n', ...env};
        const ekteLog = console.log; console.log = () => {};   // workerens egen logg hører ikke hjemme i testutskriften
        try {
          if (manuell) await W.fetch(new Request('https://w.example/?kjor=1', {headers: {'x-planlegger-nokkel': 'n'}}), fullEnv);
          else { const vent = []; await W.scheduled({}, fullEnv, {waitUntil: p => vent.push(p)}); await Promise.all(vent); }
        } finally { globalThis.Date = EkteDate; globalThis.fetch = ekteFetch; console.log = ekteLog; }
        return {utlost: kall.filter(u => u.startsWith('https://api.github.com/')).length, ping: kall.filter(u => u.startsWith('https://hc-ping.com/')),
                fail: kall.filter(u => u.includes('/fail')).length};
      };
      const inne = '2026-10-02T12:00:00Z', ute = '2026-10-02T23:00:00Z';
      const liste = (kilde.match(/const WORKFLOWS = \[([\s\S]*?)\];/) || [])[1] || '';
      const antall = (liste.match(/"[a-z-]+\.yml"/g) || []).length;
      check('planleggeren: WORKFLOWS har update-odds.yml (tidsporten avgjør om The Odds API kalles)', /"update-odds\.yml"/.test(liste) && antall >= 5, `${antall} workflows`);
      const r1 = await kjor({utc: inne});
      check('planleggeren: planlagt runde, alle 204: ett livstegn', r1.utlost === antall && r1.ping.length === 1 && r1.ping[0] === 'https://hc-ping.com/test', JSON.stringify(r1));
      const r2 = await kjor({utc: inne, status: u => u.includes('update-data') ? 500 : 204});
      check('planleggeren: én utløsning feilet: ingen livstegn, ingen /fail', r2.utlost === antall && r2.ping.length === 0 && r2.fail === 0, JSON.stringify(r2));
      // Om natten (7.10.2026): bare pages-vakten, i det første tiende
      // minuttet av hver time, og uten livstegn.
      const nattKall = [];
      const kjorNatt = async utc => { const r = await kjor({utc, status: u => { nattKall.push(u); return 204; }}); return r; };
      const r3 = await kjorNatt(ute);
      check('planleggeren: om natten, første tiende minutt: bare pages-vakt.yml, intet livstegn',
        r3.utlost === 1 && r3.ping.length === 0 && nattKall.length === 1 && nattKall[0].includes('/workflows/pages-vakt.yml/dispatches'), JSON.stringify({r3, nattKall}));
      const r3b = await kjor({utc: '2026-10-02T23:10:00Z'}), r3c = await kjor({utc: '2026-10-03T08:59:00Z'});
      check('planleggeren: om natten ellers i timen: ingen utløsning, intet livstegn', r3b.utlost === 0 && r3b.ping.length === 0 && r3c.utlost === 0, JSON.stringify({r3b, r3c}));
      check('planleggeren: NATT_WORKFLOWS er bare pages-vakt.yml, og den tar inputen planlagt',
        /const NATT_WORKFLOWS = \["pages-vakt\.yml"\];/.test(kilde)
        && /workflow_dispatch:\s*\n\s*inputs:\s*\n\s*planlagt:/.test(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'pages-vakt.yml'), 'utf8')), '');
      const r4 = await kjor({utc: inne, manuell: true});
      check('planleggeren: manuell utløsning teller ikke som livstegn', r4.utlost === antall && r4.ping.length === 0, JSON.stringify(r4));
      const r5 = await kjor({utc: inne, env: {HEALTHCHECK_URL: ''}});
      const r6 = await kjor({utc: inne, env: {GITHUB_TOKEN: ''}});
      check('planleggeren: uten HEALTHCHECK_URL eller GITHUB_TOKEN: ingen livstegn, ingen krasj', r5.utlost === antall && r5.ping.length === 0 && r6.utlost === 0 && r6.ping.length === 0, JSON.stringify({r5, r6}));
      check('planleggeren: koden sender aldri til /fail', !kilde.includes('/fail'), '');
      for (const [wf, navn] of [['update-data.yml', 'HEALTHCHECK_UPDATE_DATA'], ['obos-results.yml', 'HEALTHCHECK_OBOS']]) {
        const t = fs.readFileSync(path.join(ROOT, '.github', 'workflows', wf), 'utf8');
        const steg = t.split('\n      - ').slice(1), siste = steg[steg.length - 1] || '', nest = steg[steg.length - 2] || '';
        const kode = siste.split('\n').filter(l => !l.trim().startsWith('#')).join('\n');
        // 12.10.2026: scripts/livstegn.py avgjør (livstegn, eller /fail når
        // kjøringen er rød eller status.json har ok: false). Reglene og at
        // skriptet aldri gjør jobben rød testes i tests/kilder/test_kilder.py.
        const liga = wf === 'update-data.yml' ? 'eliteserien' : 'obos';
        check(`${wf}: livstegnet/varselet er siste steg, etter kildevakten, og kjøres også når jobben er rød`,
          /healthchecks/i.test(siste.split('\n')[0]) && nest.includes('hentelogg.py sjekk') && kode.includes('if: ${{ !cancelled() }}') && !kode.includes('continue-on-error'),
          siste.split('\n')[0]);
        check(`${wf}: steget bruker hemmeligheten ${navn} og kjører scripts/livstegn.py ${liga} (ingen curl i workflowen)`,
          kode.includes(`HC_URL: \${{ secrets.${navn} }}`) && kode.includes(`python3 scripts/livstegn.py ${liga}`) && !kode.includes('curl')
          && kode.includes('JOBB_STATUS: ${{ job.status }}') && kode.includes('STEG: ${{ toJSON(steps) }}'),
          '');
      }
    }

    // ---- Prekick: frysing ved avspark ----
    // prekick.json skal bare oppdateres FØR avspark fra terminlisten, og
    // fryses med siste stempel fra før avspark når resultatet kommer. Før
    // denne regelen ble raden skrevet på nytt til resultatet var inne, og den
    // frosne prognosen fikk som regel et stempel etter avspark. Testene kaller
    // regelen direkte (scripts/prekick_frys.js), den samme koden
    // snapshot_probs.js bruker for begge ligaer.
    setGroup('Prekick: frysing ved avspark');
    {
      const F = require(path.join(ROOT, 'scripts', 'prekick_frys.js'));
      // Norsk tid til UTC, også over sommertidsskiftet 25. oktober 2026.
      const utc = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h, mi);
      const tider = [['2026-10-09', '19:00', utc(2026, 10, 9, 17, 0)],
                     ['2026-10-24', '17:00', utc(2026, 10, 24, 15, 0)],
                     ['2026-10-25', '17:00', utc(2026, 10, 25, 16, 0)],
                     ['2026-12-05', '18:00', utc(2026, 12, 5, 17, 0)]];
      const feilTid = tider.filter(([d, tt, v]) => F.avsparkUtcMs(d, tt) !== v);
      check('avspark regnes om fra norsk tid til UTC, også over sommertidsskiftet', feilTid.length === 0,
        feilTid.map(([d, tt, v]) => `${d} ${tt}: ${new Date(F.avsparkUtcMs(d, tt)).toISOString()} mot ${new Date(v).toISOString()}`).join('; '));

      for (const liga of ['eliteserien', 'obos']) {
        const fx = JSON.parse(fs.readFileSync(dataFil(liga, 'data', 'fixtures.json'), 'utf8'));
        const avspark = F.avsparkFraTerminliste(fx);
        const kamper = fx.flatMap(r => r.matches);
        check(`${liga}: hver kamp i terminlisten får et avspark`,
          kamper.length > 0 && kamper.every(m => Number.isFinite(avspark[`${m.home}|${m.away}`])),
          `${kamper.filter(m => !Number.isFinite(avspark[`${m.home}|${m.away}`])).length} uten`);
        const m = kamper[0], a = avspark[`${m.home}|${m.away}`];
        const k = `2026|${m.home}|${m.away}`;
        const rad = (H) => ({[k]: {home: m.home, away: m.away, date: m.date, H, U: 0.3, B: 0.7 - H}});
        const iso = ms => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
        const fil = {version: 1, matches: {}};
        // 1) før avspark: raden skrives, og en ny kjøring før avspark oppdaterer den
        F.oppdaterPrekick(fil, rad(0.40), [], avspark, a - 3 * 3600e3, iso(a - 3 * 3600e3));
        const n1 = F.oppdaterPrekick(fil, rad(0.41), [], avspark, a - 60e3, iso(a - 60e3));
        check(`${liga}: en kamp før avspark oppdateres (${m.home} - ${m.away})`,
          n1.oppdatert === 1 && fil.matches[k].H === 0.41 && fil.matches[k].stamp === iso(a - 60e3),
          JSON.stringify(fil.matches[k]));
        // 2) ved og etter avspark: raden røres ikke
        const n2 = F.oppdaterPrekick(fil, rad(0.55), [], avspark, a, iso(a));
        const n3 = F.oppdaterPrekick(fil, rad(0.60), [], avspark, a + 105 * 60e3, iso(a + 105 * 60e3));
        check(`${liga}: ved og etter avspark røres ikke raden`,
          n2.etterAvspark === 1 && n3.etterAvspark === 1 && fil.matches[k].H === 0.41 && fil.matches[k].stamp === iso(a - 60e3),
          JSON.stringify(fil.matches[k]));
        const tom = {version: 1, matches: {}};
        F.oppdaterPrekick(tom, rad(0.5), [], avspark, a + 60e3, iso(a + 60e3));
        check(`${liga}: en rad som mangler, lages ikke etter avspark`, !tom.matches[k], JSON.stringify(tom.matches));
        // 3) resultatet kommer: fryses med stempelet fra før avspark
        const n4 = F.oppdaterPrekick(fil, {}, [k], avspark, a + 3 * 3600e3, iso(a + 3 * 3600e3));
        const s = Date.parse(fil.matches[k].stamp);
        check(`${liga}: frysingen skjer når resultatet kommer, med stempelet fra før avspark`,
          n4.frosne === 1 && fil.matches[k].frosset === true && s < a && fil.matches[k].H === 0.41,
          `${JSON.stringify(fil.matches[k])}, avspark ${iso(a)}`);
        const n5 = F.oppdaterPrekick(fil, rad(0.9), [k], avspark, a - 3600e3, iso(a - 3600e3));
        check(`${liga}: en frosset rad røres aldri`, fil.matches[k].H === 0.41 && n5.oppdatert === 0,
          JSON.stringify(fil.matches[k]));
      }
      // HVEM SOM SKRIVER RADEN. Datajobbene (--uten-prekick-vindu) lar rader
      // med avspark innen 80 minutter være; "Odds nær avspark" (--bare-prekick)
      // skriver bare dem, når oddsen i kjøringen ble hentet 70 til 15 minutter
      // før avspark og skrivingen lander senest 10 minutter før. Se
      // scripts/prekick_frys.js. Feiler på koden fra før (uten modus skrev
      // begge alt).
      {
        const a = F.avsparkUtcMs('2026-10-02', '19:00'), a2 = a + 3 * 3600e3, M = 60e3;
        const avspark = {'A|B': a, 'C|D': a2};
        const iso = ms => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
        const rad = (H) => ({'2026|A|B': {home: 'A', away: 'B', H, U: 0.3, B: 0.7 - H},
                             '2026|C|D': {home: 'C', away: 'D', H, U: 0.3, B: 0.7 - H}});
        const start = () => ({version: 1, matches: {'2026|A|B': {home: 'A', away: 'B', H: 0.1, stamp: 'gml'},
                                                     '2026|C|D': {home: 'C', away: 'D', H: 0.1, stamp: 'gml'}}});
        // Datajobben
        const dj = min => { const f = start(); const n = F.oppdaterPrekick(f, rad(0.5), [], avspark, a - min * M, iso(a - min * M), 'uten-vindu'); return {f, n}; };
        const d81 = dj(81), d80 = dj(80), d40 = dj(40), d5 = dj(5);
        check('datajobben skriver raden 81 minutter før avspark',
          d81.f.matches['2026|A|B'].H === 0.5 && d81.n.vinduHoppet === 0, JSON.stringify(d81.f.matches['2026|A|B']));
        check('datajobben lar raden være fra 80 minutter før avspark (80, 40 og 5 min), men skriver kampen tre timer senere',
          [d80, d40, d5].every(x => x.f.matches['2026|A|B'].H === 0.1 && x.n.vinduHoppet === 1 && x.f.matches['2026|C|D'].H === 0.5),
          [d80, d40, d5].map(x => JSON.stringify(x.n)).join(' '));
        const df = start(); F.oppdaterPrekick(df, {}, ['2026|A|B'], avspark, a + 3 * 3600e3, iso(a + 3 * 3600e3), 'uten-vindu');
        check('datajobben fryser fortsatt raden når resultatet kommer', df.matches['2026|A|B'].frosset === true && df.matches['2026|A|B'].stamp === 'gml',
          JSON.stringify(df.matches['2026|A|B']));
        // "Odds nær avspark": oddstid (porten) og klokken når raden skrives
        const pk = (odds, ekte, spilte = []) => { const f = start(); const n = F.oppdaterPrekick(f, rad(0.5), spilte, avspark, a - odds * M, iso(a - odds * M), 'bare-vindu', a - ekte * M); return {f, n, r: f.matches['2026|A|B']}; };
        const skrevet = x => x.r.H === 0.5, urort = x => x.r.H === 0.1 && x.r.stamp === 'gml';
        const tilfeller = [[71, 71, false], [70, 70, true], [40, 40, true], [16, 16, true], [15, 15, true], [14, 14, false],
                           [16, 14, true], [16, 10, true], [16, 9, false], [40, 41, false], [5, 5, false], [-1, -1, false]];
        const feil = tilfeller.filter(([o, e, ja]) => { const x = pk(o, e); return ja ? !(skrevet(x) && x.r.stamp === iso(a - o * M)) : !urort(x); });
        check('"Odds nær avspark" skriver raden bare når oddsen ble hentet 70 til 15 min før avspark, og senest 10 min før',
          feil.length === 0, feil.map(([o, e, ja]) => `odds ${o} min, skrevet ${e} min: ${ja ? 'skulle skrives' : 'skulle ikke'}`).join('; '));
        const strad = pk(16, 14);
        check('odds hentet 16 min før, skrevet 14 min før: raden får oddsen, med stempelet fra hentingen',
          skrevet(strad) && strad.r.stamp === iso(a - 16 * M), JSON.stringify(strad.r));
        const pkAnnen = pk(40, 40, ['2026|C|D']);
        check('"Odds nær avspark" rører ikke rader utenfor vinduet og fryser ingenting',
          pkAnnen.f.matches['2026|C|D'].H === 0.1 && pkAnnen.f.matches['2026|C|D'].stamp === 'gml' && !pkAnnen.f.matches['2026|C|D'].frosset && pkAnnen.n.frosne === 0,
          JSON.stringify(pkAnnen.f.matches['2026|C|D']));
        // De to skriverne tar aldri samme rad tett i tid: regner datajobben
        // raden dMin minutter før avspark, kan "Odds nær avspark" tidligst
        // skrive den over ti minutter senere (bufferen). Da rekker datajobben
        // å pushe først (målt: under ti sekunder fra snapshot til push), og
        // rebasen går rent. Uten bufferen (BUFFER_MIN = 0) feiler denne.
        const kollisjon = [];
        for (let dMin = 300; dMin > 0; dMin--) {
          if (F.datajobbenHopperOver(a, a - dMin * M)) continue;
          for (let s = 0; s <= 10; s++) {
            const o = dMin - s;
            if (F.prekickSkriver(a, a - o * M, a - o * M)) kollisjon.push(`datajobb ${dMin} min, odds ${o} min før`);
          }
        }
        check('datajobben og "Odds nær avspark" skriver aldri samme rad innen ti minutter av hverandre', kollisjon.length === 0,
          kollisjon.slice(0, 5).join('; '));
        const fx = [{matches: [{home: 'A', away: 'B', date: '2026-10-02', time: '19:00', played: false},
                               {home: 'C', away: 'D', date: '2026-10-02', time: '22:00', played: false},
                               {home: 'E', away: 'F', date: '2026-10-02', time: '19:00', played: true}]}];
        check('kamperIVinduet finner de uspilte kampene "Odds nær avspark" skal skrive',
          JSON.stringify(F.kamperIVinduet(fx, a - 40 * M)) === '["A|B"]' && F.kamperIVinduet(fx, a - 16 * M, a - 14 * M).length === 1
            && F.kamperIVinduet(fx, a - 16 * M, a - 9 * M).length === 0 && F.kamperIVinduet(fx, a - 90 * M).length === 0,
          JSON.stringify(F.kamperIVinduet(fx, a - 40 * M)));
        // Grensene er de samme som i porten og sluttoddsvinduet (Python).
        const {execFileSync} = require('child_process');
        const [fra, til, cFra, cTil] = execFileSync('python3', ['-c',
          'import sys; sys.path.insert(0, "scripts"); import prekick_vindu as v, oddswindow as w; print(v.FRA_MIN, v.TIL_MIN, w.CLOSE_FROM_MIN, w.CLOSE_TO_MIN)'],
          {cwd: ROOT, encoding: 'utf8'}).trim().split(' ').map(Number);
        check('grensene følger porten og sluttoddsvinduet: 70 = FRA_MIN, 15 = CLOSE_TO_MIN, 10 = TIL_MIN, og vinduet dekker 60 = CLOSE_FROM_MIN',
          F.VINDU_MIN === fra && F.SLUTT_MIN === cTil && F.SKRIVESTOPP_MIN === til && F.VINDU_MIN >= cFra && F.BUFFER_MIN >= 5,
          `VINDU_MIN ${F.VINDU_MIN}/${fra}, SLUTT_MIN ${F.SLUTT_MIN}/${cTil}, SKRIVESTOPP_MIN ${F.SKRIVESTOPP_MIN}/${til}, CLOSE_FROM_MIN ${cFra}`);
        // Hentingen av oddsen er uendret: prekick_odds.py velger kampene med
        // sluttoddsvinduet (60 til 15 min), ikke med noe fra frysregelen.
        const po = fs.readFileSync(path.join(ROOT, 'scripts', 'prekick_odds.py'), 'utf8');
        check('prekick_odds.py henter fortsatt oddsen 60 til 15 minutter før avspark, uavhengig av når raden skrives',
          po.includes('fra = now + timedelta(minutes=oddswindow.CLOSE_TO_MIN)') && po.includes('til = now + timedelta(minutes=oddswindow.CLOSE_FROM_MIN)')
            && po.includes('if ko and fra <= ko <= til:') && !/prekick_frys|SKRIVESTOPP|SLUTT_MIN|prekick\.json/.test(po), '');
      }

      // Samme skript for begge ligaer: snapshot_probs.js bruker regelen og
      // leser terminlisten i ligaens egen mappe, og OBOS-jobben kjører det.
      const snap = fs.readFileSync(path.join(ROOT, 'scripts', 'snapshot_probs.js'), 'utf8');
      const obosWf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'obos-results.yml'), 'utf8');
      check('snapshot_probs.js bruker frysregelen og ligaens egen terminliste',
        /require\('\.\/prekick_frys'\)/.test(snap) && /const naa = BARE_PREKICK \? ODDSTID : Date\.now\(\);/.test(snap)
          && /oppdaterPrekick\(old, pre, spilte, avspark, naa, isoSek\(naa\), PREKICK_MODUS, BARE_PREKICK \? Date\.now\(\) : naa\)/.test(snap)
          && /path\.join\(DATA, 'fixtures\.json'\)/.test(snap) && !/old\.matches\[k\] = \{\.\.\.v, stamp/.test(snap),
        'koblingen mangler, eller den gamle oppdateringen står igjen');
      check('OBOS-jobben kjører det samme skriptet (snapshot_probs.js obos)', /snapshot_probs\.js obos/.test(obosWf));
    }

    // ---- Prekick: «Odds nær avspark» regner raden med de nyeste lagstyrkene ----
    // Prognosen før avspark er 30 prosent modell. Blir en tidligere kamp samme
    // dag ferdig mens en senere er i vinduet, skal neste kjøring av «Odds nær
    // avspark» (snapshot_probs.js --bare-prekick) regne raden med lagstyrkene
    // etter den kampen, også når prisen for den senere kampen er den samme.
    // Testen kjører det ekte skriptet i en kopi av repoet med falsk klokke
    // (tests/falsk_klokke.js). Resultatet legges inn slik OBOS-jobben gjør
    // (matches.json, fixtures.json), og modellen tilpasses på nytt med samme
    // tilpasning som den (fit_fast med parameterne i obos_build_data.py).
    // At hjelperen gir samme modell som jobben, sjekkes først mot siste
    // commit som bygde model.json, med filene fra den commiten: sluttoddsen
    // kan ha blitt hentet på nytt etterpå uten at modellen er bygget igjen
    // (28.9: odds_closing.json skrevet om 14:46Z, modellen bygget 09:02Z).
    // Før kjøring A tilpasses modellen derfor på nytt med dagens filer, så A
    // og B skiller seg BARE i resultatet.
    setGroup('Prekick: «Odds nær avspark» bruker de nyeste lagstyrkene');
    if (!live) {
      const os = require('os'), {execFileSync, spawnSync} = require('child_process');
      const F = require(path.join(ROOT, 'scripts', 'prekick_frys.js'));
      const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'prekick-'));
      let tmpServer = null;
      try {
        kopierRepo(TMP);
        const D = path.join(TMP, 'obos', 'data');
        const tekst = f => fs.existsSync(path.join(D, f)) ? fs.readFileSync(path.join(D, f), 'utf8') : null;
        const les = f => JSON.parse(tekst(f));
        const skriv = (f, d) => fs.writeFileSync(path.join(D, f), JSON.stringify(d, null, 1) + '\n');
        const iso = ms => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
        const M = 60e3;
        const py = fs.existsSync(path.join(ROOT, '.venv', 'bin', 'python3')) ? path.join(ROOT, '.venv', 'bin', 'python3') : 'python3';
        const TILPASS = [
          'import json, sys',
          'sys.path.insert(0, "scripts")',
          'import fit_fast, obos_build_data as B',
          'from pathlib import Path',
          'D = sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith("--") else "obos/data/"',
          'B.ODDS_PATH = Path(D) / "odds_closing.json"',
          'spilte = json.load(open(D + "matches.json", encoding="utf-8"))',
          'model = json.load(open(D + "model.json", encoding="utf-8"))',
          'lag = model["teams"]; TI = {t: i for i, t in enumerate(lag)}',
          'closing = B.load_closing_odds()',
          'fm = [{"date": m["date"], "home": m["home"], "away": m["away"], "hg": m["hg"], "ag": m["ag"], "odds": closing.get((m["home"], m["away"]))} for m in spilte]',
          'n = sum(1 for m in fm if m["odds"])',
          'res = fit_fast.fit_model_fast(fm, lag, TI, odds_weight=B.ODDS_WEIGHT if n else 0.0, half_life_goals=B.HALF_LIFE, half_life_odds=B.HALF_LIFE, l1=B.L1, l2=B.L2, ref_date=max(m["date"] for m in spilte), isolate_global=False)',
          'ny = dict(model, mu=res["mu"], H=res["H"], att=list(res["att"]), con=list(res["con"]), ha=list(res["ha"]), hc=list(res["hc"]))',
          'if "--skriv" in sys.argv: open(D + "model.json", "w", encoding="utf-8").write(json.dumps(ny, ensure_ascii=False, indent=1) + "\\n")',
          'print(json.dumps({k: ny[k] for k in ("mu", "H", "att", "con", "ha", "hc")}))'].join('\n');
        const tilpass = (...a) => JSON.parse(execFileSync(py, ['-c', TILPASS, ...a], {cwd: TMP, encoding: 'utf8'}));

        // Hjelperen gir samme modell som OBOS-jobben: filene fra siste commit
        // som skrev model.json, tilpasset på nytt, gir den samme model.json.
        const rev = execFileSync('git', ['log', '-1', '--format=%h', '--', 'obos/data/model.json'], {cwd: ROOT, encoding: 'utf8'}).trim();
        const REV = path.join(TMP, 'rev', 'obos', 'data');
        fs.mkdirSync(REV, {recursive: true});
        for (const f of ['matches.json', 'model.json', 'odds_closing.json'])
          fs.writeFileSync(path.join(REV, f), execFileSync('git', ['show', `${rev}:obos/data/${f}`], {cwd: ROOT}));
        const jobb = JSON.parse(fs.readFileSync(path.join(REV, 'model.json'), 'utf8')), gjen = tilpass(REV + path.sep);
        const avvik = (x, y) => Math.max(Math.abs(x.mu - y.mu), Math.abs(x.H - y.H),
          ...['att', 'con', 'ha', 'hc'].flatMap(f => x[f].map((v, i) => Math.abs(v - y[f][i]))));
        check(`tilpasningen i testen gir samme modell som OBOS-jobben (filene fra ${rev})`, avvik(gjen, jobb) < 1e-9,
          `største avvik ${avvik(gjen, jobb)}`);
        const naaModell = les('model.json');
        const modellA = tilpass('--skriv');

        // To kamper i samme runde samme dag: E kl. 15 og S kl. 19, norsk tid.
        const fx = les('fixtures.json');
        const runde = fx.find(r => r.matches.filter(m => !m.played).length >= 2);
        const [E, S] = runde.matches.filter(m => !m.played);
        E.date = S.date; E.time = '15:00'; S.time = '19:00';
        skriv('fixtures.json', fx);
        const a = F.avsparkUtcMs(S.date, '19:00');
        // Pinnacle-prisen for S slik «Odds nær avspark» skrev den. Den står
        // uendret gjennom hele testen.
        const opp = les('odds_upcoming.json');
        opp.matches = (opp.matches || []).filter(m => !(m.home === S.home && m.away === S.away));
        opp.matches.push({home: S.home, away: S.away, commence_time: new Date(a).toISOString(), H: 0.4, D: 0.27, A: 0.33,
          odds: {H: 2.4, U: 3.55, B: 2.9}, n_bookmakers: 1, bookmaker: 'pinnacle', priced_at: iso(a - 45 * M), prekick: true, minutter_for: 45});
        skriv('odds_upcoming.json', opp);
        const oddsTekst = tekst('odds_upcoming.json');
        const andre = ['keymatch.json', 'lastmatch.json', 'history.json'].map(f => [f, tekst(f)]);
        const foer = les('prekick.json');
        const k = `${naaModell.meta.season}|${S.home}|${S.away}`;
        const pp = require.resolve('puppeteer-core');
        const nodePath = [pp.slice(0, pp.lastIndexOf(`${path.sep}puppeteer-core${path.sep}`)), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
        const kjor = (oddsMin, klokkeMin) => {
          const r = spawnSync(process.execPath, ['--require', path.join(TMP, 'tests', 'falsk_klokke.js'), path.join(TMP, 'scripts', 'snapshot_probs.js'),
            'obos', '--bare-prekick', '--oddstid', iso(a - oddsMin * M)],
            {cwd: TMP, encoding: 'utf8', timeout: 300000,
             env: {...process.env, NODE_PATH: nodePath, FALSK_KLOKKE: new Date(a - klokkeMin * M).toISOString()}});
          return {kode: r.status, ut: `${r.stdout || ''}${r.stderr || ''}`.trim(), rad: les('prekick.json').matches[k]};
        };
        // Sidens egne tall for S med filene slik de står nå: modellen alene
        // (lagstyrkene fra model.json), og prognosen siden viser.
        tmpServer = await serve(TMP);
        const sidenNaa = async () => {
          const pg = await browser.newPage();
          pg.on('pageerror', e => errors.push(`prekick-kopi: ${e.message}`));
          await pg.goto(`http://127.0.0.1:${tmpServer.address().port}/obos/`, {waitUntil: 'networkidle0'});
          await pg.waitForFunction('typeof lastMCFinal!=="undefined" && lastMCFinal===true && lastMC', {timeout: 180000});
          const r = await pg.evaluate((h, b) => {
            const mf = MODEL, ih = mf.teams.indexOf(h), ib = mf.teams.indexOf(b);
            // Rett fra model.json, uten sidens tilstand: samme formel som stateRate.
            const lh = Math.exp(Math.min(MAX_LAMBDA_LOG, mf.mu + mf.H + mf.att[ih] + mf.ha[ih] + mf.con[ib] - mf.hc[ib]));
            const lb = Math.exp(Math.min(MAX_LAMBDA_LOG, mf.mu + mf.att[ib] - mf.ha[ib] + mf.con[ih] + mf.hc[ih]));
            const md = outcome(lh, lb), o = outcome(...rateFor(h, b));
            // Lagenes sjanser slik tabellen viser dem (7.10.2026).
            const soner = Object.keys(LEAGUE.zones).filter(z => LEAGUE.zones[z]);
            const sj = t => Object.fromEntries(soner.map(z => [z, zoneSum(lastMC[t], z)]));
            return {md: {H: md.H, U: md.U, B: md.B}, o: {H: o.H, U: o.U, B: o.B}, sj: {[h]: sj(h), [b]: sj(b)}};
          }, S.home, S.away);
          await pg.close();
          return r;
        };
        const likt = (rad, tall) => rad && ['H', 'U', 'B'].every(x => Math.abs(rad[x] - tall[x]) <= 0.00005 + 1e-12);
        // Sjansene i raden (sjanser) mot tabellen: samme lag, samme soner, samme tall.
        const likeSjanser = (rad, side) => !!(rad && rad.sjanser) && Object.keys(side.sj).every(t => rad.sjanser[t]
          && Object.keys(side.sj[t]).length === Object.keys(rad.sjanser[t]).length
          && Object.keys(side.sj[t]).every(z => Math.abs(rad.sjanser[t][z] - side.sj[t][z]) <= 0.00005 + 1e-12));

        // 1) 18.20: E er ferdig, men resultatet er ikke inne ennå.
        const A = kjor(40, 40), sideA = await sidenNaa();
        check(`kjøring 40 min før avspark skriver raden for ${S.home} - ${S.away}, med stempelet fra hentingen`,
          A.kode === 0 && A.rad && A.rad.stamp === iso(a - 40 * M) && A.rad.odds && A.rad.odds.bookmaker === 'pinnacle',
          `kode ${A.kode}, rad ${JSON.stringify(A.rad)}\n${A.ut.slice(-600)}`);
        check('modelldelen er modellen fra model.json, og prognosen er den siden viser',
          likt(A.rad && A.rad.modell, sideA.md) && likt(A.rad, sideA.o), `rad ${JSON.stringify(A.rad)}, siden ${JSON.stringify(sideA)}`);
        check(`raden har lagenes sjanser slik tabellen viste dem, per sone (sjanser, 7.10.2026): ${S.home} ${JSON.stringify(A.rad && A.rad.sjanser && A.rad.sjanser[S.home])}`,
          likeSjanser(A.rad, sideA), `rad ${JSON.stringify(A.rad && A.rad.sjanser)}, tabellen ${JSON.stringify(sideA.sj)}`);
        check('raden har prisens tidspunkt og minutter før avspark fra «Odds nær avspark» (priced_at, minutter_for)',
          A.rad && A.rad.odds && A.rad.odds.priced_at === iso(a - 45 * M) && A.rad.odds.minutter_for === 45,
          JSON.stringify(A.rad && A.rad.odds));

        // 2) Resultatet i E kommer inn (OBOS-jobben): matches.json,
        // fixtures.json og ny modell. Oddsen for S er den samme.
        const ms = les('matches.json');
        ms.push({date: E.date, time: '15:00', round: runde.round, home: E.home, away: E.away, hg: 5, ag: 0});
        skriv('matches.json', ms);
        Object.assign(E, {played: true, hg: 5, ag: 0});
        skriv('fixtures.json', fx);
        tilpass('--skriv');
        const B = kjor(30, 30), sideB = await sidenNaa();
        const flytt = A.rad && B.rad ? Math.max(...['H', 'U', 'B'].map(x => Math.abs(B.rad.modell[x] - A.rad.modell[x]))) : 0;
        check(`neste kjøring (30 min før) bruker lagstyrkene etter ${E.home} - ${E.away} 5-0: modelldelen flytter seg (${flytt.toFixed(4)})`,
          B.kode === 0 && B.rad && B.rad.stamp === iso(a - 30 * M) && flytt >= 0.001,
          `flyttet ${flytt.toFixed(4)}; A ${JSON.stringify(A.rad && A.rad.modell)}, B ${JSON.stringify(B.rad && B.rad.modell)}\n${B.ut.slice(-600)}`);
        const modellB = les('model.json');
        check('... med modellen fra den nye model.json, og prognosen siden viser nå',
          likt(B.rad && B.rad.modell, sideB.md) && likt(B.rad, sideB.o) && !likt(B.rad && B.rad.modell, sideA.md) && avvik(modellA, modellB) > 0,
          `rad ${JSON.stringify(B.rad)}, siden ${JSON.stringify(sideB)}`);
        check('... og sjansene er tabellens etter resultatet (sjanser oppdatert med raden)',
          likeSjanser(B.rad, sideB) && JSON.stringify(B.rad.sjanser) !== JSON.stringify(A.rad && A.rad.sjanser),
          `rad ${JSON.stringify(B.rad && B.rad.sjanser)}, tabellen ${JSON.stringify(sideB.sj)}`);
        check('... selv om prisen for kampen er den samme (odds_upcoming.json uendret, samme odds i raden)',
          tekst('odds_upcoming.json') === oddsTekst && A.rad && B.rad && JSON.stringify(A.rad.odds) === JSON.stringify(B.rad.odds),
          `${JSON.stringify(A.rad && A.rad.odds)} mot ${JSON.stringify(B.rad && B.rad.odds)}`);

        // 3) Oddsen hentet 16 min før, raden skrevet 14 min før: skrives,
        // med stempelet fra hentingen. Senere enn 10 min før, eller odds
        // hentet 14 min før: ingenting.
        const C = kjor(16, 14);
        check('odds hentet 16 min før og skrevet 14 min før: raden skrives, stempel 16 min før',
          C.kode === 0 && C.rad && C.rad.stamp === iso(a - 16 * M), `kode ${C.kode}, ${JSON.stringify(C.rad)}\n${C.ut.slice(-400)}`);
        const etterC = tekst('prekick.json');
        const Dk = kjor(16, 9), Ek = kjor(14, 14);
        check('skrevet 9 min før, eller odds hentet 14 min før: ingenting skrives',
          Dk.kode === 0 && Ek.kode === 0 && tekst('prekick.json') === etterC && /ingen kamp i vinduet/.test(Dk.ut) && /ingen kamp i vinduet/.test(Ek.ut),
          `${Dk.ut}\n${Ek.ut}`);

        // Uten priced_at og minutter_for i oddsraden (samme priser): heller
        // ikke i den frosne raden.
        const uten = les('odds_upcoming.json');
        uten.matches.filter(m => m.home === S.home && m.away === S.away).forEach(m => { delete m.priced_at; delete m.minutter_for; });
        skriv('odds_upcoming.json', uten);
        const F2 = kjor(20, 20);
        check('uten priced_at og minutter_for i oddsraden står de heller ikke i den frosne raden, med samme priser',
          F2.kode === 0 && F2.rad && F2.rad.odds && !('priced_at' in F2.rad.odds) && !('minutter_for' in F2.rad.odds)
            && ['H', 'U', 'B', 'bookmaker'].every(x => F2.rad.odds[x] === B.rad.odds[x]) && F2.rad.stamp === iso(a - 20 * M),
          `${JSON.stringify(F2.rad && F2.rad.odds)}\n${F2.ut.slice(-300)}`);

        // 4) Ingenting annet er rørt: bare raden for S, og verken keymatch,
        // lastmatch eller historikken.
        const etter = les('prekick.json');
        const endret = [...new Set([...Object.keys(foer.matches), ...Object.keys(etter.matches)])]
          .filter(x => JSON.stringify(foer.matches[x]) !== JSON.stringify(etter.matches[x]));
        check('bare raden i vinduet er endret i prekick.json', endret.length === 1 && endret[0] === k, endret.join(', '));
        check('keymatch, lastmatch og historikken er urørt', andre.every(([f, t]) => tekst(f) === t),
          andre.filter(([f, t]) => tekst(f) !== t).map(([f]) => f).join(', '));
      } finally {
        if (tmpServer) tmpServer.close();
        fs.rmSync(TMP, {recursive: true, force: true});
      }
    }

    // ---- Grunnlagsfilen: fingeravtrykket, oppgavene og regningen ----
    // Del 2, steg 2: grunnlag.json regnes i CI med sidens egne funksjoner
    // (grunnlagRegn, grunnlagAvtrykk), av scripts/lag_grunnlag.js. Siden
    // bruker ikke filen ennå. Testene krever at avtrykket er det samme ved hver
    // lasting og endres med hver inndata, at oppgavene dekker det svarene
    // faktisk sender til poolen (samme id, kamp, resultat og frø), at
    // regningen er bit for bit poolens, og at skriptet bare skriver en fil
    // når alt stemmer. Alle tre sidene; på testsiden går de låste utfallene
    // gjennom eloTaskOver, og ELO-modellen og -koden er med i avtrykket.
    setGroup('Grunnlagsfilen: fingeravtrykket, oppgavene og regningen');
    for (const [url, liga] of [[base, 'eliteserien'], [base.replace('/eliteserien/', '/obos/'), 'obos']]) {
      const s1 = await open(1400, 900, url), s2 = await open(1400, 900, url);
      const a1 = await s1.evaluate(() => grunnlagAvtrykk()), a2 = await s2.evaluate(() => grunnlagAvtrykk());
      await s2.close();
      check(`${liga}: avtrykket er det samme ved to lastinger (SHA-256), og avhenger av N`,
        /^[0-9a-f]{64}$/.test(a1) && a1 === a2 && (await s1.evaluate(() => grunnlagAvtrykk(1000))) !== a1, `${a1} / ${a2}`);
      // Hver inndata endrer avtrykket; tilstanden settes tilbake etterpå.
      const endr = await s1.evaluate(async () => {
        const f = await grunnlagAvtrykk(), ut = {};
        const prov = async (navn, gjor, angre) => { gjor(); ut[navn] = (await grunnlagAvtrykk()) !== f; angre(); };
        const m = matches.find(x => x.hg == null);
        await prov('et resultat fylt inn', () => { m.hg = 1; m.ag = 0; }, () => { m.hg = null; m.ag = null; });
        const a0 = MODEL.att[0];
        await prov('lagstyrke i modellen', () => { MODEL.att[0] = a0 + 1e-12; }, () => { MODEL.att[0] = a0; });
        const mu0 = MODEL.mu;
        await prov('mu i modellen', () => { MODEL.mu = mu0 + 1e-12; }, () => { MODEL.mu = mu0; });
        const k = Object.keys(ODDS_UP)[0], h0 = k && ODDS_UP[k].H;
        if (k) await prov('en oddspris', () => { ODDS_UP[k].H = h0 + 1e-6; }, () => { ODDS_UP[k].H = h0; });
        else ut['en oddspris'] = 'ingen odds';
        const inn = grunnlagInndata(GRUNNLAG_N);
        ut['Worker-koden, FORM_K og ODDS_W er med'] = inn.worker === WORKER_SRC && inn.FORM_K === FORM_K && inn.ODDS_W === ODDS_W;
        ut['tilbake til utgangspunktet'] = (await grunnlagAvtrykk()) === f;
        return ut;
      });
      check(`${liga}: avtrykket endres med et resultat, modellen og oddsen, og har Worker-koden og konstantene`,
        Object.values(endr).every(v => v === true), JSON.stringify(endr));

      // Oppgavene svarene sender til poolen (runZoneTasks byttes ut og
      // fanger dem), for alle 16 lag: "Heie på", "Hva betyr neste kamp?",
      // "Hvilke kamper betyr mest?" (grov- og finsiling), "Hva betydde
      // forrige kamp?" og "Rundens viktigste kamp". Hver av dem skal finnes i
      // filens oppgaver med samme kamp og resultat, og frøet skal være filens.
      // Forrige kamp har sin egen utgangsstilling (over), som også skal være
      // filens. Testsiden har ikke forrige kamp i filen (grunnlagMedForrige):
      // der skal filen heller ikke ha slike oppgaver. Unntak (5.10.2026):
      // uavgjort i "Hvilke kamper betyr mest?" ligger i tillegget, som
      // bestemmes av filens egne tall. Her gir den byttede poolen 0,5 for alt,
      // så kampene svaret velger er tilfeldige; at tillegget dekker dem, viser
      // gruppen "uavgjort" med ekte tall.
      const dekn = await s1.evaluate(async () => {
        const {openMatches, scenarioKey} = buildQaOpen();
        const fil = new Map(grunnlagOppgaver(openMatches).map(t => [t.id, t])), seed = hashStr(scenarioKey + '|impact');
        const n = TEAMS.length, sett = [], ekte = runZoneTasks;
        let iKey = false;
        runZoneTasks = (payload, tasks, onTask, gruppe) => {
          tasks.forEach(t => sett.push({t, seed: payload.seed, gruppe, tillegg: iKey && /:U$/.test(t.id)}));
          const res = {};
          tasks.forEach(t => { res[t.id] = {prob: 0.5, pos: new Array(n * n).fill(1 / n)}; });
          if (onTask) tasks.forEach(t => onTask(t.id, res));
          return Promise.resolve(res);
        };
        try {
          for (const lag of TEAMS) { await qaCheerFor(lag); await qaNextMatch(lag); iKey = true; await qaKeyMatches(lag); iKey = false; if (grunnlagMedForrige()) await qaLastMatchData(lag); }
          await qaKeyRoundData();
        } finally { runZoneTasks = ekte; }
        const mangler = sett.filter(x => { if (x.tillegg) return false; const f = fil.get(x.t.id);
          return !f || f.idx !== x.t.idx || (f.utfall ?? null) !== (x.t.utfall ?? null) || JSON.stringify(f.score) !== JSON.stringify(x.t.score) || JSON.stringify(f.over) !== JSON.stringify(x.t.over); });
        return {antall: sett.length, grupper: [...new Set(sett.map(x => x.gruppe.split(':')[0]))].sort(),
                mangler: mangler.slice(0, 5).map(x => `${x.gruppe} ${x.t.id} ${x.t.utfall || JSON.stringify(x.t.score)}`), nMangler: mangler.length,
                feilFro: sett.filter(x => x.seed !== seed).length, oppgaver: fil.size, medOver: sett.filter(x => x.t.over).length,
                medForrige: grunnlagMedForrige(), filForrige: [...fil.keys()].filter(id => id.startsWith('f:')).length,
                tillegg: sett.filter(x => x.tillegg).length};
      });
      check(`${liga}: filens ${dekn.oppgaver} oppgaver dekker alle ${dekn.antall} oppgavene svarene sender (${dekn.medOver} med egen utgangsstilling), med samme frø`,
        dekn.antall > 100 && dekn.nMangler === 0 && dekn.feilFro === 0 && ['heie', 'impact', 'runde'].every(g => dekn.grupper.includes(g))
          && dekn.medForrige && dekn.medOver >= 2 * 16 && dekn.filForrige >= 2 * 8 && dekn.grupper.includes('forrige'),
        JSON.stringify(dekn));

      // Regningen er poolens, bit for bit: samme oppgave med samme frø og N
      // rett i runZoneTasks gir samme antall. Hver fordeling går opp.
      const regn = await s1.evaluate(async () => {
        const N = 300, r = await grunnlagRegn(N);
        const {P0, G0, F0, open, openMatches, oddsOverride, scenarioKey} = buildQaOpen();
        // Utgangspunktet, et uavgjort og et utfall av en forrige kamp (egen
        // utgangsstilling, t.over).
        const alle = grunnlagOppgaver(openMatches), utvalg = [alle[0], alle.find(t => t.id.endsWith(':U')), alle.find(t => t.over)].filter(Boolean);
        const res = await runZoneTasks({mu: MODEL.mu, H: MODEL.H, k: FORM_K,
          ...simStilling(open),
          P0: Array.from(P0), G0: Array.from(G0), F0: Array.from(F0), open, oddsOverride,
          N, ti: 3, zone: QA_KEY_ZONES[1], seed: hashStr(scenarioKey + '|impact'), wantAll: true}, utvalg, null, 'grunnlag-test');
        const n = TEAMS.length;
        const like = utvalg.every(t => JSON.stringify(res[t.id].pos.map(p => Math.round(p * N))) === JSON.stringify(r.utfall[t.id]));
        const summer = r.oppgaver.every(([id]) => { const u = r.utfall[id];
          for (let i = 0; i < n; i++) { let a = 0, b = 0; for (let j = 0; j < n; j++) { a += u[i * n + j]; b += u[j * n + i]; } if (a !== N || b !== N) return false; }
          return true; });
        let avvist = null;
        const m = matches.find(x => x.hg == null); m.hg = 2; m.ag = 1;
        try { await grunnlagRegn(N); } catch (e) { avvist = e.message; } finally { m.hg = null; m.ag = null; }
        return {like, summer, utvalg: utvalg.map(t => t.id), avtrykk: r.fingeravtrykk === await grunnlagAvtrykk(N), avvist, n: r.oppgaver.length, medForrige: grunnlagMedForrige()};
      });
      check(`${liga}: grunnlagRegn gir poolens tall bit for bit (${regn.utvalg.join(', ')}), fordelingene går opp, og avtrykket er sidens`,
        regn.like && regn.summer && regn.avtrykk && (regn.medForrige ? regn.utvalg.length === 3 && regn.utvalg[2].startsWith('f:') : regn.utvalg.length === 2),
        JSON.stringify(regn));
      check(`${liga}: grunnlagRegn nekter å regne med et resultat fylt inn`, /resultater er fylt inn/.test(regn.avvist || ''), String(regn.avvist));
      await s1.close();
    }

    // Skriptet (scripts/lag_grunnlag.js) i en kopi av repoet, med liten N:
    // filen skrives med sidens avtrykk og én linje per oppgave; med et avtrykk
    // som er ulikt fra lasting til lasting, eller en side som ikke finnes,
    // skrives ingenting og den forrige filen står.
    setGroup('Grunnlagsfilen: skriptet skriver bare når alt stemmer');
    if (!live) {
      const os = require('os'), {execFileSync, spawnSync} = require('child_process');
      const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grunnlag-'));
      let tmpServer = null;
      try {
        kopierRepo(TMP);
        const pp = require.resolve('puppeteer-core');
        const nodePath = [pp.slice(0, pp.lastIndexOf(`${path.sep}puppeteer-core${path.sep}`)), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
        const kjor = (...a) => spawnSync(process.execPath, [path.join(TMP, 'scripts', 'lag_grunnlag.js'), ...a],
          {cwd: TMP, encoding: 'utf8', timeout: 300000, env: {...process.env, NODE_PATH: nodePath}});
        const FIL = path.join(TMP, 'obos', 'data', 'grunnlag.json');
        const r = kjor('obos', '--n', '300', '--inndata', 'abc123');
        const tekst = fs.existsSync(FIL) ? fs.readFileSync(FIL, 'utf8') : '';
        const g = tekst ? JSON.parse(tekst) : {};
        tmpServer = await serve(TMP);
        const pg = await open(1400, 900, `http://127.0.0.1:${tmpServer.address().port}/obos/`);
        const sidens = await pg.evaluate(() => grunnlagAvtrykk(300)), sidensN = await pg.evaluate(() => grunnlagAvtrykk());
        const oppg = await pg.evaluate(() => grunnlagOppgaver(buildQaOpen().openMatches).map(t => [t.id, t.idx, t.utfall]));
        await pg.close();
        check('lag_grunnlag.js skriver filen med sidens avtrykk for N = 300, inndata og alle oppgavene',
          r.status === 0 && g.versjon === 3 && g.side === 'obos' && g.sesonger === 300 && g.fingeravtrykk === sidens && g.inndata === 'abc123'
            && JSON.stringify(g.oppgaver) === JSON.stringify(oppg) && Object.keys(g.utfall || {}).length === oppg.length,
          `kode ${r.status}: ${(r.stdout + r.stderr).slice(-400)}`);
        check('... og siden godtar den ikke som en fil for N = 100 000 (annet avtrykk)', g.fingeravtrykk !== sidensN, '');
        const utfallLinjer = (tekst.split(' "utfall": {\n')[1] || '').split('\n }')[0].split('\n');
        check('... med én linje per oppgave', utfallLinjer.filter(l => /^  "[^"]+": \[/.test(l)).length === oppg.length && utfallLinjer.length === oppg.length,
          `${utfallLinjer.length} linjer under "utfall", ${oppg.length} oppgaver`);
        check('... og innsiktsblokken med én linje per lag, i lagenes rekkefølge',
          !!g.innsikt && Array.isArray(g.innsikt.lag) && g.innsikt.lag.length === g.lag.length
            && tekst.split('\n').filter(l => /^   \{"fra":/.test(l)).length === g.lag.length
            && g.innsikt.lag.every(x => x.poeng.reduce((s, v) => s + v, 0) === 300), JSON.stringify(g.innsikt || null).slice(0, 200));
        // Avtrykk som er ulikt fra lasting til lasting: kontrollen med en ny
        // lasting skal stoppe skrivingen.
        const sideFil = path.join(TMP, 'obos', 'index.html'), sideTekst = fs.readFileSync(sideFil, 'utf8');
        fs.writeFileSync(sideFil, sideTekst.replace('function grunnlagEkstra(){ return null; }',
          'const EKSTRA_TILF = Math.random(); function grunnlagEkstra(){ return EKSTRA_TILF; }'));
        const foer = fs.readFileSync(FIL, 'utf8');
        const r2 = kjor('obos', '--n', '300');
        check('et avtrykk som endres fra lasting til lasting: ingen fil skrives, den forrige står',
          r2.status === 1 && fs.readFileSync(FIL, 'utf8') === foer && /IKKE skrevet.*annet avtrykk/s.test(r2.stderr) && !fs.existsSync(FIL + '.tmp'),
          `kode ${r2.status}: ${r2.stderr.slice(-300)}`);
        fs.writeFileSync(sideFil, sideTekst);
        const r3 = kjor('finnes-ikke', '--n', '300', '--ut', 'obos/data');
        check('en side som ikke finnes: exit 1, den forrige filen står', r3.status === 1 && fs.readFileSync(FIL, 'utf8') === foer,
          `kode ${r3.status}: ${r3.stderr.slice(-300)}`);
        const KM = path.join(TMP, 'obos', 'data', 'keymatch.json');
        const kmFoer = fs.existsSync(KM) ? fs.readFileSync(KM, 'utf8') : null;
        check('i testmodus (--n) prøves ikke filen på siden, og banneret skrives ikke',
          /Testmodus/.test(r.stdout) && (fs.existsSync(KM) ? fs.readFileSync(KM, 'utf8') : null) === kmFoer, r.stdout.slice(-300));

        // Hele veien, billig: siden i kopien regner med GRUNNLAG_N = 300.
        // Filen prøves på siden med den nye filen, og banneret skrives fra den.
        const N300 = sideTekst.replace(/const GRUNNLAG_VERSJON = (\d+), GRUNNLAG_N = 100000;/, 'const GRUNNLAG_VERSJON = $1, GRUNNLAG_N = 300;');
        check('kopien av siden regner med GRUNNLAG_N = 300', N300 !== sideTekst && N300.includes('GRUNNLAG_N = 300;'));
        fs.writeFileSync(sideFil, N300);
        const r4 = kjor('obos', '--inndata', 'def456');
        const g4 = JSON.parse(fs.readFileSync(FIL, 'utf8')), km4 = fs.existsSync(KM) ? JSON.parse(fs.readFileSync(KM, 'utf8')) : null;
        check('siden godtar den nye filen, og banneret (keymatch.json) skrives fra den, med filens sesonger',
          r4.status === 0 && g4.sesonger === 300 && g4.inndata === 'def456' && !!km4 && km4.sesonger === 300 && /keymatch\.json/.test(r4.stdout),
          `kode ${r4.status}: ${(r4.stdout + r4.stderr).slice(-400)}`);
        // Banneret er svaret: siden med de to filene kårer det samme, og viser
        // banneret som det står.
        GRUNNLAG_MODUS = {};
        const pb = await open(1400, 900, `http://127.0.0.1:${tmpServer.address().port}/obos/`);
        await pb.waitForFunction('GRUNNLAG_STATUS!=="venter"', {timeout: 60000, polling: 50});
        const b4 = await pb.evaluate(async () => ({status: GRUNNLAG_STATUS, key: keymatchFra(await qaKeyRoundData()),
          vist: document.getElementById('qaHighlight') ? document.getElementById('qaHighlight').textContent : null, gammelt: qaKeyBannerStale()}));
        await pb.close();
        GRUNNLAG_MODUS = null;
        const felt = k => k && JSON.stringify([k.banner, k.round, k.match, k.zone, k.teams, k.sesonger, k.grense]);
        check('svaret på siden med filen kårer det samme som banneret, og banneret vises som det står',
          b4.status === 'i bruk' && felt(b4.key) === felt(km4) && (b4.gammelt || b4.vist === km4.banner), JSON.stringify({b4, km4}).slice(0, 700));
        // Godtar ikke siden filen, skrives verken filen eller banneret.
        const g4tekst = fs.readFileSync(FIL, 'utf8'), km4tekst = fs.readFileSync(KM, 'utf8');
        fs.writeFileSync(sideFil, N300.replace("if(avtrykk!==g.fingeravtrykk){ GRUNNLAG_STATUS='feil avtrykk'; return; }",
          "if(true){ GRUNNLAG_STATUS='feil avtrykk'; return; }"));
        const r5 = kjor('obos', '--inndata', 'ghi789');
        check('godtar ikke siden den nye filen: exit 1, og verken filen eller banneret er endret',
          r5.status === 1 && /godtok ikke den nye filen/.test(r5.stderr) && fs.readFileSync(FIL, 'utf8') === g4tekst && fs.readFileSync(KM, 'utf8') === km4tekst,
          `kode ${r5.status}: ${r5.stderr.slice(-300)}`);
        fs.writeFileSync(sideFil, sideTekst);
      } finally {
        if (tmpServer) tmpServer.close();
        fs.rmSync(TMP, {recursive: true, force: true});
      }
    }

    // ---- Grunnlagsfilen på siden (del 2, steg 3) ----
    // Siden henter grunnlag.json samtidig med de andre datafilene, venter
    // ikke på den, og bytter til filens tall når den er lastet og avtrykket
    // stemmer. Da kommer tabellen og svarene fra filen, uten simulering, også
    // for en annen sone enn lagets egen (qaWhyZoneOverride). Med et resultat
    // fylt inn, feil avtrykk, en ødelagt eller manglende fil regner siden selv.
    setGroup('Grunnlagsfilen på siden: tabellen og svarene fra filen');
    if (!live) {
      const {execFileSync, spawnSync} = require('child_process'), os = require('os');
      // Siden med tellere for alt som sendes til Workerne (modus 'tabell' er
      // tabellsimuleringen, 'zoneTask' oppgavene i poolen).
      const aapneMaalt = async url => {
        const pg = await browser.newPage();
        pg.on('pageerror', e => errors.push(`${url}: ${e.message}`));
        await pg.evaluateOnNewDocument(() => {
          // Hver melding til og fra en Worker, med Workerens nummer og tidspunkt,
          // og hvor mange Workere som er stoppet (avbrutt innsikt).
          window.__poster = []; window.__svar = []; window.__avsluttet = 0;
          const W = window.Worker; let nr = 0;
          window.Worker = function (u, o) { const w = new W(u, o), id = ++nr, post = w.postMessage.bind(w), stopp = w.terminate.bind(w);
            w.postMessage = m => { window.__poster.push({mode: (m && m.mode) || 'tabell', N: m && m.N, w: id, t: performance.now()}); return post(m); };
            w.addEventListener('message', e => window.__svar.push({mode: e.data && e.data.mode, w: id, t: performance.now()}));
            w.terminate = () => { window.__avsluttet++; return stopp(); };
            return w; };
        });
        await pg.setViewport({width: 1400, height: 900});
        await pg.goto(url, {waitUntil: 'domcontentloaded'});
        return pg;
      };
      const ferdig = pg => pg.waitForFunction('typeof GRUNNLAG_STATUS!=="undefined" && GRUNNLAG_STATUS!=="venter" && lastMC && lastMCFinal',
        {timeout: 120000, polling: 50});
      const lagMedSone = `TEAMS.find(t => { const z = qaTargetZone(t); return z && !qaSettled(t, z) && z.pct > 0.05 && z.pct < 0.95; }) || TEAMS[0]`;
      // Filen for hver side (grunnlagFilFor): den i repoet når siden godtar
      // den, ellers regnet på nytt med lag_grunnlag.js i en kopi.
      const SIDENE = ['eliteserien', 'obos'];
      const filer = {};
      for (const liga of SIDENE) filer[liga] = await grunnlagFilFor(liga);

      for (const liga of SIDENE) {
        const url = base.replace('/eliteserien/', `/${liga}/`), g = JSON.parse(filer[liga]);
        GRUNNLAG_MODUS = {innhold: {[liga]: filer[liga]}};
        const pg = await aapneMaalt(url);
        await ferdig(pg);
        const tab = await pg.evaluate(g => {
          const n = TEAMS.length, N = g.sesonger, fra = (t, i) => g.utfall.base.slice(i * n, i * n + n).map(c => c / N);
          const celler = [...document.querySelectorAll('#tbl tbody tr')].map(tr => {
            const d = lastMC[tr.dataset.team], v = zoneSum(d, 'gull'), s = soneStatus(tr.dataset.team, 'gull');
            return tr.querySelector('td.gull').textContent === (s === -1 ? '–' : pctTxt(v, s)); });
          return {status: GRUNNLAG_STATUS, N: lastMCN,
            tabell: TEAMS.every((t, i) => JSON.stringify(lastMC[t]) === JSON.stringify(fra(t, i))),
            basis: TEAMS.every((t, i) => JSON.stringify(BASE_MC[t]) === JSON.stringify(fra(t, i))),
            celler: celler.length === n && celler.every(Boolean)};
        }, g);
        check(`${liga}: med gyldig fil og uten scenario er tabellen filens (100 000 sesonger), også grunnlaget for delingsteksten`,
          tab.status === 'i bruk' && tab.N === 100000 && tab.tabell && tab.basis && tab.celler, JSON.stringify(tab));

        // Svarene fra filen: ingen oppgaver til poolen og ingen ny
        // tabellsimulering. Kortet "Neste kamp" for et valgt lag også.
        const sv = await pg.evaluate(async lagKode => {
          const lag = eval(lagKode), z0 = __poster.filter(p => p.mode === 'zoneTask').length, t0 = __poster.filter(p => p.mode === 'tabell').length;
          const tekster = {heie: await qaCheerFor(lag), neste: await qaNextMatch(lag), betyr: await qaKeyMatches(lag), runde: await qaKeyRound()};
          const kd = await qaKeyRoundData();
          const sel = document.getElementById('teamSelect'); sel.value = lag; sel.dispatchEvent(new Event('change'));
          await new Promise(r => setTimeout(r, 600));
          const kort = document.getElementById('nmImpact');
          return {lag, tekster, sesonger: kd.sesonger, kort: kort && !kort.hidden ? kort.textContent : null,
                  zoneTask: __poster.filter(p => p.mode === 'zoneTask').length - z0, tabell: __poster.filter(p => p.mode === 'tabell').length - t0};
        }, lagMedSone);
        const kg = await pg.evaluate(async () => { const d = await qaKeyRoundData();
          return {sesonger: d.sesonger, grense: d.grense, CI: QA_KEY_CLOSE_CI, holder: d.close.every(x => x.total >= d.best.total * QA_KEY_CLOSE_CI)}; });
        check(`${liga}: rundens viktigste kamp fra filen bruker 100 000 sesonger og den strammere grensa (0,93)`,
          kg.sesonger === 100000 && kg.grense === 0.93 && kg.CI === 0.93 && kg.holder, JSON.stringify(kg));
        check(`${liga}: svarene og kortet kommer fra filen, uten simulering (0 oppgaver til poolen, ingen ny tabellsimulering), for ${sv.lag}`,
          sv.zoneTask === 0 && sv.tabell === 0 && sv.sesonger === 100000 && Object.values(sv.tekster).every(t => t && t.length > 20) && !!sv.kort,
          JSON.stringify({zoneTask: sv.zoneTask, tabell: sv.tabell, sesonger: sv.sesonger, kort: sv.kort}));

        // Innsiktssvarene ("Hvorfor har ...?", "Hva må ... gjøre?", "Når kan
        // det være avgjort?", "Hvem kjemper ... mot?") kommer fra filens blokk,
        // uten kjøring i Workeren. Blokken er bit for bit det siden regner selv
        // med samme frø og N, og suksessen i den går opp mot tabellen (de
        // samme sesongene).
        const ins = await pg.evaluate(async (lagKode, g) => {
          const lag = eval(lagKode), tell = () => __poster.filter(p => p.mode === 'insightsAlle').length, i0 = tell();
          const tekster = {why: await qaWhy(lag), howto: await qaHowTo(lag), decided: await qaWhenDecided(lag), rivals: await qaRivals(lag)};
          const fraFil = tell() - i0;
          const live = await innsiktKjor(innsiktPayload(g.sesonger));
          const bitlik = JSON.stringify(innsiktPakk(live)) === JSON.stringify(g.innsikt);
          const n = TEAMS.length, soner = innsiktSoner();
          const motTabell = TEAMS.every((t, ti) => soner.every((z, zi) => {
            const lo = z.dir === 'front' ? z.lo : 1, hi = z.dir === 'front' ? z.hi : z.boundary;
            let tab = 0; for (let k = lo; k <= hi; k++) tab += g.utfall.base[ti * n + k - 1];
            return g.innsikt.lag[ti].suksess[zi].reduce((s, v) => s + v, 0) === tab; }));
          return {lag, fraFil, bitlik, motTabell, N: GRUNNLAG.innsikt.N, tekster};
        }, lagMedSone, g);
        check(`${liga}: innsiktssvarene kommer fra filens blokk (100 000 sesonger), uten kjøring i Workeren, for ${ins.lag}`,
          ins.fraFil === 0 && ins.N === 100000 && Object.values(ins.tekster).every(t => t && t.length > 20), JSON.stringify(ins).slice(0, 600));
        check(`${liga}: blokken er bit for bit det siden regner selv med samme frø og N, og suksessen går opp mot tabellen`,
          ins.bitlik && ins.motTabell, JSON.stringify({bitlik: ins.bitlik, motTabell: ins.motTabell}));

        // Teksten er bygget av de samme funksjonene: med poolen byttet ut med
        // en som gir filens tall, og filen slått av, blir teksten den samme.
        const tk = await pg.evaluate(async lag => {
          const kjor = async () => ({heie: await qaCheerFor(lag), neste: await qaNextMatch(lag), betyr: await qaKeyMatches(lag), runde: await qaKeyRound()});
          const medFil = await kjor(), G = GRUNNLAG, ekte = runZoneTasks;
          // Samme tall som filen, også hvor mange sesonger de bygger på (som
          // poolen oppgir sin N): da velger svaret samme grense.
          runZoneTasks = (payload, tasks) => { GRUNNLAG = G; try { const r = grunnlagSvar(payload, tasks, 'test');
            Object.defineProperty(r, 'sesonger', {value: G.N}); return Promise.resolve(r); } finally { GRUNNLAG = null; } };
          GRUNNLAG = null;
          let utenFil;
          try { utenFil = await kjor(); } finally { runZoneTasks = ekte; GRUNNLAG = G; }
          return {medFil, utenFil};
        }, sv.lag);
        check(`${liga}: teksten i svarene er den samme med filen og med poolen som gir samme tall`,
          JSON.stringify(tk.medFil) === JSON.stringify(tk.utenFil), JSON.stringify(tk).slice(0, 600));

        // Filens tall mot siden selv: bit for bit med samme frø og N, og
        // innenfor 3 standardfeil mot en regning med annet frø og N = 20 000,
        // for en kamp i neste runde (Brann mot Viking når den er der): H, U, B
        // og utgangspunktet, for de to lagene og ett til.
        const st = await pg.evaluate(async g => {
          const n = TEAMS.length, N = g.sesonger;
          const {P0, G0, F0, open, openMatches, oddsOverride, scenarioKey} = buildQaOpen();
          const nr = qaNextRoundMatches(openMatches), m = nr.list.find(x => x.home === 'Brann' && x.away === 'Viking') || nr.list[0], idx = openMatches.indexOf(m);
          const tasks = grunnlagOppgaver(openMatches).filter(t => t.id === 'base' || t.idx === idx);
          const payload = (N, seed) => ({mu: MODEL.mu, H: MODEL.H, k: FORM_K, ...simStilling(open), P0: Array.from(P0), G0: Array.from(G0), F0: Array.from(F0), open, oddsOverride,
            N, ti: 0, zone: QA_KEY_ZONES[0], seed, wantAll: true});
          const utvalg = tasks.filter(t => t.id === 'base' || t.id.endsWith(':U'));
          const samme = await runZoneTasks(payload(N, hashStr(scenarioKey + '|impact')), utvalg, null, 'grunnlag-test');
          const bitlik = utvalg.every(t => samme[t.id].pos.every((p, i) => Math.round(p * N) === g.utfall[t.id][i]));
          const NL = 20000, annen = await runZoneTasks(payload(NL, hashStr(scenarioKey + '|kontroll')), tasks, null, 'grunnlag-test');
          const tredje = TEAMS.map((t, i) => i).filter(i => i !== TI[m.home] && i !== TI[m.away] && qaTargetZone(TEAMS[i]))
            .sort((a, b) => Math.abs(qaTargetZone(TEAMS[a]).pct - 0.5) - Math.abs(qaTargetZone(TEAMS[b]).pct - 0.5))[0];
          const rader = [];
          for (const t of tasks) for (const ti of [TI[m.home], TI[m.away], tredje]) {
            const zone = qaTargetZone(TEAMS[ti]); if (!zone) continue;
            const pf = qaZoneFromPos(g.utfall[t.id].map(c => c / N), n, zone)[ti], pl = qaZoneFromPos(annen[t.id].pos, n, zone)[ti];
            const pp = (pf * N + pl * NL) / (N + NL), se = Math.sqrt(pp * (1 - pp) * (1 / N + 1 / NL));
            rader.push({id: t.id, lag: TEAMS[ti], sone: zone.key, fil: +pf.toFixed(4), live: +pl.toFixed(4), z: se > 0 ? +(Math.abs(pf - pl) / se).toFixed(2) : (pf === pl ? 0 : 99)});
          }
          return {kamp: `${m.home} mot ${m.away}`, bitlik, utvalg: utvalg.map(t => t.id), rader};
        }, g);
        check(`${liga}: filen er bit for bit det siden regner selv med samme frø og N (${st.utvalg.join(', ')})`, st.bitlik, JSON.stringify(st.utvalg));
        check(`${liga}: filen og siden selv med annet frø (N = 20 000) ligger innenfor 3 standardfeil: ${st.kamp}, ${st.rader.length} tall, største ${Math.max(...st.rader.map(r => r.z))} SE`,
          st.rader.length >= 9 && st.rader.every(r => r.z <= 3), JSON.stringify(st.rader.filter(r => r.z > 3)));

        // Et resultat fylt inn: siden regner selv, innsikten med like mange
        // sesonger som tabellen, én gang for alle spørsmålene i scenarioet.
        // Nullstill: filen igjen, uten ny simulering. En annen sone
        // (qaWhyZoneOverride): også fra filen.
        const sc = await pg.evaluate(async lagKode => {
          const lag = eval(lagKode), vent = f => new Promise(r => { const i = setInterval(() => { if (f()) { clearInterval(i); r(); } }, 20); });
          // Som vent, men gir opp etter ms (så en manglende forhåndsregning feiler i stedet for å henge).
          const ventMaks = (f, ms) => new Promise(r => { const s = performance.now(), i = setInterval(() => { if (f() || performance.now() - s > ms) { clearInterval(i); r(!!f()); } }, 20); });
          const tell = modus => __poster.filter(p => p.mode === modus).length;
          const ferdigFor = () => lastMCFinal && lastMCScenarioKey !== '' && lastMCScenarioKey === qaScenarioKey();
          // Med færre enn fire kjerner starter innsikten når tabellen er ferdig
          // (INNSIKT_SAMTIDIG_KJERNER); antall kjerner settes her, så testen ikke
          // avhenger av maskinen den kjører på.
          const kjerner = k => Object.defineProperty(navigator, 'hardwareConcurrency', {get: () => k, configurable: true});
          kjerner(2);
          const m = matches.find(x => x.hg == null), t0 = tell('tabell'), z0 = tell('zoneTask'), i0 = tell('insightsAlle');
          m.hg = 2; m.ag = 0; mcStraks = true; render();
          await vent(ferdigFor);
          // Innsikten regnes i bakgrunnen uten at noen spør, når poolen er ledig
          // etter tabellen (kortet "Neste kamp" regnes da), i sin egen Worker.
          const startet = await ventMaks(() => tell('insightsAlle') > i0, 20000);
          const forhand = __poster.filter(p => p.mode === 'insightsAlle').slice(-1)[0] || {};
          const zoneFoer = __poster.filter(p => p.mode === 'zoneTask' && p.t < forhand.t).length,
                zoneSvarFoer = __svar.filter(s => s.mode === 'zoneTask' && s.t <= forhand.t).length;
          const innsiktW = new Set(__poster.filter(p => p.mode === 'insightsAlle').map(p => p.w));
          const bareInnsikt = __poster.filter(p => innsiktW.has(p.w)).every(p => p.mode === 'insightsAlle');
          await qaCheerFor(lag);
          const med = {tabell: tell('tabell') - t0, zoneTask: tell('zoneTask') - z0, N: lastMCN, MC_N};
          await qaHowTo(lag); await qaWhy(TEAMS.find(t => t !== lag)); await qaRivals(lag); await qaWhenDecided(lag);
          const innsikt = {startet, N: forhand.N, antall: tell('insightsAlle') - i0, poolLedig: zoneFoer === zoneSvarFoer, zoneFoer, zoneSvarFoer, bareInnsikt};
          // Et nytt resultat mens innsikten for det forrige regnes: den gamle
          // regningen stoppes, og svaret gjelder det nye scenarioet.
          const a0 = __avsluttet, j0 = tell('insightsAlle'), m2 = matches.find(x => x.hg == null);
          m2.hg = 1; m2.ag = 1; mcStraks = true; render();
          await vent(ferdigFor);
          const startet2 = await ventMaks(() => tell('insightsAlle') > j0, 20000);
          const m3 = matches.find(x => x.hg == null);
          m3.hg = 0; m3.ag = 3; mcStraks = true; render();
          const avbrutt = __avsluttet - a0;
          await vent(ferdigFor);
          await ventMaks(() => tell('insightsAlle') > j0 + 1, 20000);
          const A = await innsiktData(), P0naa = Array.from(buildQaOpen().P0);
          const j1 = tell('insightsAlle'); await qaHowTo(lag);
          const avbrudd = {startet2, avbrutt, kjoringer: tell('insightsAlle') - j0, gjelderNye: JSON.stringify(A.P0) === JSON.stringify(P0naa), etterpa: tell('insightsAlle') - j1};
          // Med fire kjerner starter innsikten samtidig med tabellen: rett etter
          // at tabellen er sendt, før den er ferdig, én gang for scenarioet.
          kjerner(4);
          const k0 = __poster.length, m4 = matches.find(x => x.hg == null);
          m4.hg = 3; m4.ag = 3; mcStraks = true; render();
          await vent(ferdigFor);
          const nye = __poster.slice(k0), tabP = nye.find(p => p.mode === 'tabell'), innP = nye.filter(p => p.mode === 'insightsAlle');
          const tabSlutt = tabP ? __svar.filter(s => s.mode === 'prob' && s.t > tabP.t).slice(-1)[0] : null;
          const j2 = tell('insightsAlle'); await qaHowTo(lag);
          const fire = {kjerner: navigator.hardwareConcurrency, jobber: innP.length, N: innP[0] && innP[0].N,
            etterTabellen: !!tabP && !!innP[0] && innP[0].t >= tabP.t, forTabellenErFerdig: !!innP[0] && !!tabSlutt && innP[0].t < tabSlutt.t,
            gjenbruk: tell('insightsAlle') - j2 === 0};
          delete navigator.hardwareConcurrency;
          m2.hg = null; m2.ag = null; m3.hg = null; m3.ag = null; m4.hg = null; m4.ag = null;
          m.hg = null; m.ag = null; mcStraks = true; render();
          await vent(() => lastMCScenarioKey === '' && lastMCFinal);
          const t1 = tell('tabell'), g = GRUNNLAG.fil, n = TEAMS.length;
          const tilbake = lastMCN === g.sesonger && TEAMS.every((t, i) => lastMC[t].every((v, k) => v === g.utfall.base[i * n + k] / g.sesonger));
          await new Promise(r => setTimeout(r, 400));
          // Et lag og en annen sone enn lagets egen som ikke er avgjort
          // (ellers svarer spørsmålet med en fast tekst uten å regne).
          let lagA = null, andre = null;
          for (const t of TEAMS) for (const k of Object.keys(LEAGUE.zones)) {
            const z = !lagA && qaTargetZone(t) && k !== qaTargetZone(t).key && qaZoneByKey(t, k);
            if (z && !qaSettled(t, z) && z.pct > 0.02 && z.pct < 0.98) { lagA = t; andre = k; }
          }
          const iT = tell('insightsAlle'); await qaHowTo(lag); const utenScenario = tell('insightsAlle') - iT;
          const z1 = tell('zoneTask'), i2 = tell('insightsAlle');
          qaWhyZoneOverride = andre;
          const nesteAnnen = await qaNextMatch(lagA), hvorforAnnen = await qaWhy(lagA);
          qaWhyZoneOverride = null;
          const zN = tell('zoneTask') - z1, iA = tell('insightsAlle') - i2; await qaNextMatch(lagA);
          return {med, innsikt, avbrudd, fire, utenScenario, tilbake, nyTabell: tell('tabell') - t1, annenSone: zN, annenInnsikt: iA,
                  egenSone: tell('zoneTask') - z1 - zN, lagA, andre, pctAnnen: (z => pctTxt(z.pct, z.mat))(qaZoneByKey(lagA, andre)), hvorforAnnen, nesteAnnen};
        }, lagMedSone);
        check(`${liga}: med ett resultat fylt inn regner siden selv (tabellsimulering og oppgaver til poolen)`,
          sc.med.tabell >= 1 && sc.med.zoneTask > 0 && sc.med.N === sc.med.MC_N, JSON.stringify(sc.med));
        check(`${liga}: med to kjerner regnes innsikten i bakgrunnen (uten at noen spør) når tabellen er ferdig og poolen ledig, i sin egen Worker`,
          sc.innsikt.startet && sc.innsikt.poolLedig && sc.innsikt.zoneFoer > 0 && sc.innsikt.bareInnsikt, JSON.stringify(sc.innsikt));
        check(`${liga}: innsikten regnes én gang med MC_N sesonger, og spørsmålene etterpå gjenbruker den`,
          sc.innsikt.N === sc.med.MC_N && sc.innsikt.antall === 1, JSON.stringify(sc.innsikt));
        check(`${liga}: et nytt resultat mens innsikten regnes, stopper den gamle regningen, og svaret gjelder det nye scenarioet`,
          sc.avbrudd.startet2 && sc.avbrudd.avbrutt >= 1 && sc.avbrudd.kjoringer === 2 && sc.avbrudd.gjelderNye && sc.avbrudd.etterpa === 0, JSON.stringify(sc.avbrudd));
        check(`${liga}: med fire kjerner starter innsikten samtidig med tabellen (etter at tabellen er sendt, før den er ferdig), én gang, og svarene gjenbruker den`,
          sc.fire.kjerner === 4 && sc.fire.jobber === 1 && sc.fire.N === sc.med.MC_N && sc.fire.etterTabellen && sc.fire.forTabellenErFerdig && sc.fire.gjenbruk,
          JSON.stringify(sc.fire));
        check(`${liga}: tømmes scenarioet, gjelder filen igjen, uten ny simulering`, sc.tilbake && sc.nyTabell === 0 && sc.utenScenario === 0, JSON.stringify(sc));
        check(`${liga}: svar for en annen sone enn lagets egen (qaWhyZoneOverride) kommer fra filen, med den sonens sjanse (${sc.lagA}, ${sc.andre})`,
          !!sc.andre && sc.annenSone === 0 && sc.annenInnsikt === 0 && sc.egenSone === 0 && sc.hvorforAnnen.includes(` ${sc.pctAnnen} av dem`),
          JSON.stringify(sc).slice(0, 900));
        await pg.close();

        // Filen gjelder ikke: siden regner selv, uten JS-feil.
        const feil0 = errors.length;
        const tilfeller = {
          'feil avtrykk': JSON.stringify({...g, fingeravtrykk: g.fingeravtrykk.replace(/.$/, c => c === '0' ? '1' : '0')}),
          'ugyldig': JSON.stringify({...g, sesonger: 1000}),
          'mangler (ødelagt JSON)': filer[liga].slice(0, 5000),
          'mangler (404)': null,
        };
        const utfall = {};
        for (const [navn, inn] of Object.entries(tilfeller)) {
          GRUNNLAG_MODUS = inn == null ? null : {innhold: {[liga]: inn}};
          const pf = await aapneMaalt(url);
          await ferdig(pf);
          utfall[navn] = await pf.evaluate(async lagKode => {
            const lag = eval(lagKode), z0 = __poster.filter(p => p.mode === 'zoneTask').length;
            await qaCheerFor(lag);
            return {status: GRUNNLAG_STATUS, N: lastMCN, MC_N, zoneTask: __poster.filter(p => p.mode === 'zoneTask').length - z0};
          }, lagMedSone);
          await pf.close();
        }
        check(`${liga}: feil avtrykk, feil N, ødelagt eller manglende fil: siden regner selv, uten JS-feil`,
          Object.entries(utfall).every(([navn, u]) => navn.startsWith(u.status) && u.N === u.MC_N && u.zoneTask > 0) && errors.length === feil0,
          JSON.stringify(utfall) + errors.slice(feil0).join('; '));

        // Filen kommer sent (2,5 s): tabellen og et svar som står, regnes
        // først av siden selv, og byttes til filens når den kommer.
        GRUNNLAG_MODUS = {innhold: {[liga]: filer[liga]}, forsinkelse: 2500};
        const ps = await aapneMaalt(url);
        await ps.waitForFunction('typeof lastMC!=="undefined" && lastMC && lastMCFinal', {timeout: 120000, polling: 50});
        const sen = await ps.evaluate(async lagKode => {
          const lag = eval(lagKode), foer = {status: GRUNNLAG_STATUS, N: lastMCN};
          const sel = document.getElementById('teamSelect'); sel.value = lag; sel.dispatchEvent(new Event('change'));
          runQaQuestion('cheer', false, true);
          const vent = f => new Promise(r => { const i = setInterval(() => { if (f()) { clearInterval(i); r(); } }, 20); });
          // Selve svarteksten, uten kopiknappene (og merkelappen "Simulert").
          const svarTekst = () => { const el = document.getElementById('qaAnswer'); return el && !el.className.includes('loading')
            ? [...el.childNodes].filter(n => !(n.nodeType === 1 && n.matches('.qa-kopi, .qa-merke'))).map(n => n.textContent).join('') : null; };
          await vent(() => svarTekst());
          const svarFoer = svarTekst();
          await vent(() => GRUNNLAG_STATUS !== 'venter');
          await vent(() => { const el = document.getElementById('qaAnswer'); return el && !el.className.includes('loading') && qaAnswerKey === qaStateKey(); });
          await new Promise(r => setTimeout(r, 300));
          // Svaret vises som rader (5.10.2026): teksten er den "Kopier tekst"
          // gir, og visningen er HTML-en for akkurat den teksten.
          const svarEtter = qaKopi ? qaKopi.svar : null, h = QA_HTML.get(svarEtter);
          // Gjennom nettleseren, så de harde mellomrommene skrives likt (&nbsp;).
          const lest = document.createElement('div'); if (h) lest.innerHTML = h;
          // Et svar uten rader (ren tekst, som "Ingen av de andre kampene ...")
          // har ingen HTML i QA_HTML: da er det teksten som skal vises. Med
          // grunnlagsfilen versjon 3 ble Brynes svar i OBOS slik (19.10.2026).
          const norm = t => (t || '').replace(/\s+/g, ' ').trim();
          const visEtter = h ? document.getElementById('qaAnswer').innerHTML.includes(lest.innerHTML) : norm(svarTekst()) === norm(svarEtter);
          return {foer, etter: {status: GRUNNLAG_STATUS, N: lastMCN}, svarFoer, svarEtter, visEtter, fraFil: await qaCheerFor(lag)};
        }, lagMedSone);
        await ps.close();
        check(`${liga}: kommer filen sent, regner siden selv først, og bytter tabellen og svaret som står til filens når den kommer`,
          sen.foer.status === 'venter' && sen.foer.N === 10000 && sen.etter.status === 'i bruk' && sen.etter.N === 100000
            && sen.svarEtter === sen.fraFil && sen.visEtter, JSON.stringify(sen).slice(0, 800));
      }

      // Tid til første prosenter i tabellen: ikke lengre med filen enn uten,
      // heller ikke når den er treg. Median av fem lastinger per tilfelle.
      const tidTil = async (liga, modus) => {
        const tider = [];
        for (let i = 0; i < 5; i++) {
          GRUNNLAG_MODUS = modus;
          const pg = await browser.newPage();
          await pg.setViewport({width: 1400, height: 900});
          const t0 = Date.now();
          await pg.goto(base.replace('/eliteserien/', `/${liga}/`), {waitUntil: 'domcontentloaded'});
          await pg.waitForFunction(() => { const c = document.querySelector('#tbl tbody tr td.gull'); return c && c.textContent.trim() !== ''; }, {timeout: 60000, polling: 10});
          tider.push(Date.now() - t0);
          await pg.close();
        }
        return tider.sort((a, b) => a - b)[2];
      };
      for (const liga of SIDENE) {
        const uten = await tidTil(liga, null), med = await tidTil(liga, {innhold: {[liga]: filer[liga]}}),
              treg = await tidTil(liga, {innhold: {[liga]: filer[liga]}, forsinkelse: 3000});
        const grense = uten * 1.15 + 30;
        check(`${liga}: tid til første prosenter i tabellen er ikke lengre med filen (${med} ms) eller en treg fil (${treg} ms) enn uten (${uten} ms)`,
          med <= grense && treg <= grense, `grense ${Math.round(grense)} ms`);
      }
      GRUNNLAG_MODUS = null;
    }

    await hvaMaaTekst();

    await kamperTilGode();
    await kamperBetyrMest();
    await knappenStaar();
    await svarstil();
    await uavgjortBetyrMest();
    await trekning();
    await forKampen();
    await blandetRunde();
    await stempel();
    await innbyrdes();
    await samsvar();
    await avgjort();
    await tilstander();
    await statisk();
    await cls();

    // ---- Svarene: vist nivå minus vist nå = vist differanse ----
    // Svarene viser nivået avrundet og differansen i parentes. Ble differansen
    // regnet før avrunding, gikk tallene i samme setning ikke opp ("til 15 %
    // (+8) ... er 8 % nå"). Testen er DETERMINISTISK: simuleringen byttes ut
    // med valgte tall, og nå-nivået settes direkte (0,3 %, 1,2 %, 2,4 %, 50 %,
    // 98,8 %, 99,7 %), for én fremre og én bakre sone i hver liga. Da dekkes
    // "<1 %" -> lite tall og tilbake, ">99 %" og ned, og "reduserer ... med N".
    setGroup('Svarene: vist nivå minus vist nå = vist differanse');
    for (const [url, liga] of [[base, 'Eliteserien'], [base.replace('/eliteserien/', '/obos/'), 'OBOS']]) {
      const sp = await open(1400, 900, url);
      const r = await sp.evaluate(async () => {
        const tall = s => s === '<1 %' ? 0 : s === '>99 %' ? 100 : parseInt(s, 10);
        const vis = x => { const y = Math.min(1, Math.max(0, x)); return y < 0.005 ? 0 : y > 0.995 ? 100 : Math.round(y * 100); };
        const PCT = '(<1 %|>99 %|\\d+ %)';
        const orig = {runMatchImpactAsync, runZoneTasks, qaTargetZone, qaZoneByKey, qaSettled};
        const t = TEAMS[0];
        const fremre = ['europa', 'gull'].find(k => LEAGUE.zones[k]), bakre = ['nedrykk', 'kvalik'].find(k => LEAGUE.zones[k]);
        const brudd = [], eks = {}; let n = 0, nBakre = 0;
        for (const key of [fremre, bakre]) {
          const ekte = orig.qaZoneByKey(t, key);
          for (const P of [0.003, 0.012, 0.024, 0.5, 0.988, 0.997]) {
            // Nivået settes her, så sonen er åpen (mat 0): den ekte statusen
            // gjelder lagets virkelige stilling, ikke det valgte nivået.
            const z = {...ekte, pct: P, mat: 0};
            qaTargetZone = () => z; qaZoneByKey = () => z; qaSettled = () => null; qaWhyZoneOverride = null;
            for (const d of [0.0249, -0.009, 0.009, -0.02, -0.022, 0.0760, -0.0760, 0.0351, -0.0449, 0.9, -0.9]) {
              runMatchImpactAsync = async (team, zone, specs) => ({results: specs.map(c => ({
                idx: c.idx, baseProb: 0.5, homeProb: 0.5 + d, awayProb: 0.5 - d / 2, drawProb: 0.5 + d / 3, diff: Math.abs(1.5 * d)}))});
              runZoneTasks = async (payload, tasks) => { const res = {};
                tasks.forEach(k => { res[k.id] = {prob: k.id === 'base' ? 0.5 : 0.5 + (k.id.endsWith(':H') ? d : k.id.endsWith(':U') ? d / 3 : -d / 2), pos: null}; });
                return res; };
              const nm = await qaNextMatch(t), naa = nm.match(new RegExp(`er ${PCT} nå`));
              for (const m of nm.matchAll(new RegExp(`til ${PCT} \\(([+−]\\d+|±0) prosentpoeng\\)`, 'g'))) {
                n++; const a = tall(m[1]), b = m[2] === '±0' ? 0 : parseInt(m[2].replace('−', '-'), 10), N = tall(naa[1]);
                if (a - N !== b) brudd.push(`neste kamp (${key}, nå ${naa[1]}): ${m[1]} − ${naa[1]} ≠ ${m[2]}`);
                const s = nm.split('. ')[0] + '. … ' + nm.match(/[^.]* er [^.]* nå\./)[0];
                if (naa[1] === '<1 %' && a > 0 && !eks.fraUnder1) eks.fraUnder1 = s;
                if (m[1] === '<1 %' && N > 0 && !eks.tilUnder1) eks.tilUnder1 = s;
                if (naa[1] === '>99 %' && a < 100 && !eks.fraOver99) eks.fraOver99 = s;
              }
              // Teksten (det "Kopier tekst" gir): "Nå: 56 %" og "Seier: 83 % (+27 prosentpoeng)".
              const km = await qaKeyMatches(t), naa2 = km.match(new RegExp(`Nå: ${PCT}`));
              if (naa2) for (const m of km.matchAll(new RegExp(`${PCT} \\(([+−]\\d+) prosentpoeng\\)`, 'g'))) {
                n++; if (key === bakre) nBakre++;
                if (tall(m[1]) - tall(naa2[1]) !== parseInt(m[2].replace('−', '-'), 10)) brudd.push(`kamper som betyr mest (${key}): ${m[1]} − ${naa2[1]} ≠ ${m[2]}`);
                if (key === bakre && !eks.kmBakre && tall(naa2[1]) !== tall(m[1])) eks.kmBakre = km.split('\n').filter(Boolean).slice(0, 2).join(' | ');
              }
              // Heie på: sjansen etter utfallet og endringen, "43 % (+21
              // prosentpoeng)" (5.10.2026). Endringen er vist nivå minus vist
              // nå, og den er ett av de tre utfallene.
              const ch = await qaCheerFor(t);
              const kand = [d, d / 3, -d / 2].map(dd => vis(P + dd) - vis(P));
              for (const m of ch.matchAll(new RegExp(`: ${PCT} \\(([+−]\\d+) prosentpoeng\\)`, 'g'))) {
                n++; if (key === bakre) nBakre++;
                const v = parseInt(m[2].replace('−', '-'), 10);
                if (tall(m[1]) - vis(P) !== v) brudd.push(`heie på (${key}, nå ${vis(P)}): ${m[1]} − ${vis(P)} ≠ ${m[2]}`);
                if (!kand.includes(v)) brudd.push(`heie på (${key}, nå ${vis(P)}): ${m[2]} er ikke ett av utfallene (${kand.join('/')})`);
                if (key === bakre && !eks.cheerBakre) eks.cheerBakre = `nå ${P < 0.005 ? '<1' : P > 0.995 ? '>99' : Math.round(P * 100)} %: ` + ch.split('\n')[1];
              }
            }
          }
        }
        Object.assign(window, {}); runMatchImpactAsync = orig.runMatchImpactAsync; runZoneTasks = orig.runZoneTasks;
        qaTargetZone = orig.qaTargetZone; qaZoneByKey = orig.qaZoneByKey; qaSettled = orig.qaSettled; qaWhyZoneOverride = null;
        return {soner: [fremre, bakre], n, nBakre, brudd, eks,
                bruddBakre: brudd.filter(b => b.includes(`(${bakre}`) || b.includes('reduserer'))};
      });
      for (const [k, v] of Object.entries(r.eks)) console.log(`      ${liga} ${k}: ${v}`);
      check(`${liga}: vist nivå minus vist nå = vist differanse i ${r.n} tall (${r.soner.join(' og ')}, nå fra <1 % til >99 %)`,
        r.n > 100 && r.brudd.length === 0, `${r.brudd.length} brudd: ${r.brudd.slice(0, 4).join('; ')}`);
      check(`${liga}: overgangene er med: <1 % -> lite tall, lite tall -> <1 %, >99 % og ned`,
        r.eks.fraUnder1 && r.eks.tilUnder1 && r.eks.fraOver99, JSON.stringify(r.eks));
      check(`${liga}: bakre sone (${r.soner[1]}): differansene i heie på og i kamper som betyr mest går opp (${r.nBakre} tall)`,
        r.nBakre > 10 && r.eks.cheerBakre && r.eks.kmBakre && r.bruddBakre.length === 0,
        `${r.bruddBakre.length} brudd: ${r.bruddBakre.slice(0, 3).join('; ')}`);
      // Og uten utbytting: ekte simulering for to lag.
      const ekte = await sp.evaluate(async () => {
        const tall = s => s === '<1 %' ? 0 : s === '>99 %' ? 100 : parseInt(s, 10);
        const PCT = '(<1 %|>99 %|\\d+ %)', brudd = []; let n = 0;
        for (const t of TEAMS.slice(0, 2)) {
          qaWhyZoneOverride = null;
          const nm = await qaNextMatch(t), naa = nm.match(new RegExp(`er ${PCT} nå`));
          if (naa) for (const m of nm.matchAll(new RegExp(`til ${PCT} \\(([+−]\\d+|±0) prosentpoeng\\)`, 'g'))) {
            n++; if (tall(m[1]) - tall(naa[1]) !== (m[2] === '±0' ? 0 : parseInt(m[2].replace('−', '-'), 10))) brudd.push(nm.slice(0, 120));
          }
        }
        return {n, brudd};
      });
      check(`${liga}: ekte simulering, neste kamp: tallene går opp`, ekte.brudd.length === 0, ekte.brudd.join('; '));
      await sp.close();
    }

    // ---- Forrige kamp: kildeordet i svaret følger kilden ----
    // Sjansen for resultatet før kampen er en frosset prognose eller, som
    // reserve, sluttoddsen. Svaret sier hvilken: "Sluttoddsen ga ..." eller
    // "Før kampen ga siden ..." (7.10.2026; før "Modellen ga ..."), i
    // avsnittet etter endringen. Linja i lagboksen nevner
    // ingen kilde (29.9.2026; før sto "enn markedet/modellen ventet" begge
    // steder).
    setGroup('Forrige kamp: kildeordet følger kilden');
    for (const [url, liga] of [[base, 'Eliteserien'], [base.replace('/eliteserien/', '/obos/'), 'OBOS']]) {
      const sp = await open(1400, 900, url);
      const r = await sp.evaluate(async () => {
        const ut = {odds: 0, modell: 0, feil: []};
        const ordet = pk => pk && pk.kilde === 'sluttoddsen' ? 'Sluttoddsen ga' : 'Før kampen ga siden';
        const kildeOrd = tx => (tx.split('\n\n')[1] || '').match(/^(Sluttoddsen ga|Før kampen ga siden) /);
        const gml = PREKICK;
        for (const t of TEAMS.slice(0, 6)) {
          const d = await qaLastMatchData(t);
          if (!d || d.noMatch || !d.preKick) continue;
          // 1) Som dataene står (i dag: sluttoddsen).
          let txt = await qaLastMatch(t);
          let m = kildeOrd(txt);
          const f = ordet(d.preKick);
          if (!m || m[1] !== f) ut.feil.push(`${t}: «${m && m[1]}» med kilde ${d.preKick.kilde}`); else ut[f === 'Sluttoddsen ga' ? 'odds' : 'modell']++;
          if (/Modellen ga/.test(txt)) ut.feil.push(`${t}: «Modellen ga» står fortsatt`);
          // 2) Med en frosset prognose for kampen: da er det modellen.
          const k = `${LEAGUE.season}|${d.m.home}|${d.m.away}`;
          PREKICK = Object.assign({}, gml || {}, {[k]: {H: 0.2, U: 0.3, B: 0.5, kilde: 'odds+modell', frosset: true}});
          txt = await qaLastMatch(t);
          m = kildeOrd(txt);
          if (!m || m[1] !== 'Før kampen ga siden' || !txt.includes(`Før kampen ga siden ${t} `)) ut.feil.push(`${t} med frosset prognose: «${m && m[1]}»`); else ut.modell++;
          PREKICK = gml;
        }
        // Linja i lagboksen: ingen kilde, for alle lagene.
        for (const t of TEAMS) {
          const l = qaLastMatchLine(t, lastMatchEntry(t));
          if (l && /ventet|markedet|modellen|Sluttoddsen|sluttodds/.test(l.html)) ut.feil.push(`lagboksen, ${t}: ${l.html}`);
        }
        return ut;
      });
      check(`${liga}: sluttodds gir «Sluttoddsen ga», frosset prognose «Før kampen ga siden <lag>», aldri «Modellen ga», lagboksen ingen kilde (${r.odds} sluttodds, ${r.modell} prognose)`,
        r.feil.length === 0 && r.odds > 0 && r.modell > 0, r.feil.slice(0, 4).join('; ') || `sluttodds ${r.odds}, modell ${r.modell}`);
      await sp.close();
    }
    await page.bringToFront();

    await treffsikkerhetTekst();
    await sesongstart();
    await delKnapp();

    setGroup('JS-feil');
    check('ingen feil i konsollen', errors.length === 0, errors.join('\n      '));
    await page.close();
    }
  } finally {
    await browser.close();
    if (server) server.close();
  }

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length} av ${results.length} tester gikk gjennom.`);
  if (failed.length) {
    console.log('\nFeilet:');
    failed.forEach(f => console.log(`  ${f.group} · ${f.name}`));
  }
  return failed.length ? 1 : 0;
}

main().then(c => process.exit(c)).catch(e => { console.error(e); process.exit(1); });
