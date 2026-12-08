# chrome-headless-shell for de lokale testene (7.12.2026). Leses inn av
# tests/run.sh og tests/for_push.sh etter tests/puppeteer_sti.sh:
#
#   . tests/chrome_sti.sh || exit 1
#
# Den vanlige Google Chrome.app (headless 'new') er et macOS-program: under
# for_push nr. 4 la den seg fremst når testene åpnet sider (målt med
# lsappinfo), skrivefeltet i programmet brukeren jobbet i mistet markøren, og
# emojivelgeren åpnet seg av seg selv. chrome-headless-shell er Googles egen
# Chrome for testkjøring: et rent kommandolinjeprogram uten app-pakke,
# Dock-ikon eller menylinje.
#
# Den hentes én gang til en fast mappe (TABELLKALKULATOR_CHS overstyrer), i
# samme versjon som Chrome på maskinen, med @puppeteer/browsers som følger
# med puppeteer-core. scripts/chrome_valg.js finner den der selv; denne
# filen setter også CHROME_PATH. Er CHROME_PATH satt fra før, gjøres
# ingenting. Bare på macOS; CI leser ikke denne filen.
#
# En avbrutt henting kan etterlate binærfila uten resten. Den godtas ikke:
# starter ikke «chrome-headless-shell --version», slettes versjonsmappa og
# hentes på nytt (reviewer 7.12.2026).
CHS_VERSJON="158.0.8127.108"
CHS_DIR="${TABELLKALKULATOR_CHS:-$HOME/.local/share/tabellkalkulator/chs}"
if [ -z "${CHROME_PATH:-}" ] && [ "$(uname)" = "Darwin" ]; then
  CHS="$CHS_DIR/chrome-headless-shell/mac_arm-$CHS_VERSJON/chrome-headless-shell-mac-arm64/chrome-headless-shell"
  CHS_VERSJONSMAPPE="$CHS_DIR/chrome-headless-shell/mac_arm-$CHS_VERSJON"
  if [ -x "$CHS" ] && ! "$CHS" --version >/dev/null 2>&1; then
    echo "chrome-headless-shell i $CHS_VERSJONSMAPPE starter ikke (avbrutt henting?) -- sletter og henter på nytt ..."
    rm -rf "$CHS_VERSJONSMAPPE"
  fi
  if [ ! -x "$CHS" ]; then
    echo "chrome-headless-shell $CHS_VERSJON mangler i $CHS_DIR -- henter ..."
    CHS_CLI="$(dirname "$(node -p "require.resolve('@puppeteer/browsers')")")/main-cli.js"
    node "$CHS_CLI" install "chrome-headless-shell@$CHS_VERSJON" --path "$CHS_DIR"
  fi
  if [ -x "$CHS" ] && "$CHS" --version >/dev/null 2>&1; then
    export CHROME_PATH="$CHS"
  else
    echo "FEIL: fant ikke en chrome-headless-shell som starter, i $CHS etter henting."
    return 1 2>/dev/null || exit 1
  fi
fi
