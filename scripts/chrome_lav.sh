#!/bin/sh
# Starter Chrome med lav prioritet lokalt (scripts/chrome_valg.js, 7.12.2026):
# nice 10, så programmene brukeren jobber i, går foran når maskinen har mye å
# gjøre. Renderer-prosessene Chrome starter, arver det. taskpolicy -c utility
# ble prøvd 7.12. og fjernet 8.12.: Chrome ble så treg at tidsfølsomme tester
# ble røde og et kall i regresjonen gikk over puppeteers 180 sekunder.
#
# exec: Chrome får prosess-ID-en til dette skriptet, så puppeteer stopper
# Chrome selv når testen avslutter, avbrytes (Ctrl-C) eller stoppes (kill).
# Puppeteer starter den som leder av egen prosessgruppe (detached).
#
# Vakten under dekker det puppeteer ikke rekker: drepes testen med kill -9,
# blir Chrome foreldreløs. Vakten ser etter testen (forelderen) hvert sekund;
# er den borte, får Chromes prosessgruppe TERM og etter 3 sekunder KILL.
# Avslutter Chrome først, går vakten ut av seg selv.
[ -n "$CHROME_LAV_BIN" ] || { echo "chrome_lav.sh: CHROME_LAV_BIN mangler" >&2; exit 1; }
forelder=$PPID
chrome=$$
(
  trap '' TERM
  while kill -0 "$forelder" 2>/dev/null && kill -0 "$chrome" 2>/dev/null; do sleep 1; done
  if kill -0 "$chrome" 2>/dev/null; then
    kill -TERM -"$chrome" 2>/dev/null || kill -TERM "$chrome" 2>/dev/null
    sleep 3
    kill -KILL -"$chrome" 2>/dev/null || kill -KILL "$chrome" 2>/dev/null
  fi
) </dev/null >/dev/null 2>&1 &
exec /usr/bin/nice -n 10 "$CHROME_LAV_BIN" "$@"
