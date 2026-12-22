#!/usr/bin/env python3
"""Fryser en avsluttet sesong til en stabil, selvstendig adresse.

HVORFOR DET MÅ GJØRES SLIK: siden regner ut prosentene i nettleseren fra
model.json og matches.json hver gang den åpnes. En frossen kopi av bare
datafilene er derfor ikke nok -- en senere endring i JavaScript gir andre
tall fra de samme dataene.

Derfor fryses KODEN OG DATAENE SAMMEN. Alle fetch-kall i index.html er
relative ("data/..."), så en kopi av index.html ved siden av en kopi av
data/ laster de frosne filene av seg selv. Ingen stier skrives om.

I tillegg lagres de FERDIG UTREGNEDE tallene i frosset.json, lest ut av
siden i Chrome. Det er kontrakten: en test kan siden lese den frosne siden
på nytt og bekrefte at den fortsatt viser de samme tallene.

Bruk:
    python3 frys_sesong.py <rot> <liga> [<sesong>]
    python3 frys_sesong.py <rot> <liga> <sesong> --tin --grunn "..."  (nodutgang)
    python3 frys_sesong.py <rot> <liga> <sesong> --frys-paa-nytt      (etter tining)
      rot      repo-rot (eller en sandkasse-kopi)
      liga     eliteserien | obos
      sesong   f.eks. 2026
"""
import json, shutil, signal, subprocess, sys, os, tempfile
from datetime import datetime, timezone
from pathlib import Path

HER = Path(__file__).resolve().parent
# Filene som utgjør sesongtilstanden. Alt annet er avledet eller irrelevant.
DATAFILER = ["matches.json", "fixtures.json", "model.json", "odds.json",
             "odds_closing.json", "odds_fd.json", "accuracy.json", "history.json",
             "lastmatch.json", "keymatch.json", "prekick.json", "status.json",
             "justeringer.json"]


def kjor_med_frist(cmd, env, frist):
    """Som subprocess.run(capture_output, text, timeout), men i egen
    prosessgruppe: ved tidsavbrudd stoppes hele gruppen, også Chrome som
    node har startet. subprocess.run stopper bare node (22.12.2026)."""
    p = subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         text=True, start_new_session=True)
    try:
        out, err = p.communicate(timeout=frist)
    except BaseException:
        # Tidsavbrudd, Ctrl-C eller SIGINT fra Actions: hele gruppen stoppes.
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        p.communicate()
        raise
    return subprocess.CompletedProcess(cmd, p.returncode, out, err)


def les_side(rot, sti, ut):
    pp = os.environ.get("NODE_PATH") or str(  # samme faste mappe som tests/puppeteer_sti.sh
        Path(os.environ.get("TABELLKALKULATOR_PP") or Path.home() / ".local/share/tabellkalkulator/pp") / "node_modules")
    # Henger Chrome, gir lesingen opp her i stedet for at jobben dør på
    # timeout-minutes uten melding (22.12.2026).
    frist = float(os.environ.get("LES_SIDE_TIMEOUT") or 300)
    try:
        r = kjor_med_frist(["node", str(HER / "les_side.js"), str(rot), sti, str(ut)],
                           {**os.environ, "NODE_PATH": pp}, frist)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"kunne ikke lese siden: tidsavbrudd etter {frist:g} s")
    if r.returncode != 0:
        raise RuntimeError(f"kunne ikke lese siden: {r.stderr.strip()[:300]}")
    return json.loads(Path(ut).read_text(encoding="utf-8"))


# Karenstid etter siste kamp. Fjorten dager, ikke tre: en protest eller en
# kamp som dommes i etterkant kan ta uker, og en frysing som skjer for tidlig
# laser inn feilen for godt.
#
# Marginen er trang for Eliteserien. Siste kamp i 2026 er 13. desember, saa
# sesongen kan tidligst fryses 27. desember -- fem dager for byttet. OBOS har
# 40 dager. Rekker ikke frysingen, bytter ikke sesongen heller (det er et
# vilkaar), og kjoringen blir rod hver dag til den er gjort.
KARENS_DAGER = 14


def ikke_ferdig(rot, liga, sesong, naa=None, sesongmappe=False):
    """Hva som gjenstaar for sesongen kan kalles FERDIG. Tom liste = ferdig.

    "Ferdig" er tre ting, ikke bare at kampene er spilt:

      1. alle kampene i serien er spilt: antall lag ganger antall lag minus
         en, regnet fra lagene som faktisk er med (trekkes et lag og kampene
         strykes, er det faerre), og ingen gjenstaar i terminlisten
      2. det har gaatt minst 14 dager siden siste kamp
      3. en tabellkontroll etter siste kamp der alle lag stemmer, ogsaa
         poengene (tabellkontroll.py, mot tabellen paa ligasiden, eller mot
         fotball.no ved reparasjon for haand): fra SAMME KJORING, eller -- naar
         denne kjoringen ikke kunne sammenligne, fordi ligasiden har byttet
         til neste sesong -- den siste vellykkede, saa lenge resultatene og
         justeringene er uendret siden

    fotball.no er ikke et krav (regelen fra 1.10.2026, se nff_source.py).

    naa kan settes for aa prove et forlop paa en simulert kalender.

    Karenstiden og kontrollen er der fordi resultater kan endres i etterkant
    -- en kamp som domme 3-0 etter protest, et poengtrekk. En frysing som
    skjer for tidlig laser inn feilen for godt, og det er nettopp det
    frysingen skal hindre. En frossen sesong kan aapnes igjen (tin) hvis NFF
    vedtar noe etterpaa.
    """
    import json as _json
    from datetime import datetime, timedelta, timezone
    from zoneinfo import ZoneInfo
    oslo = ZoneInfo("Europe/Oslo")
    # sesongmappe=True leser <liga>/<sesong>/data i stedet for <liga>/data.
    # Brukes ved reparasjon av en avsluttet sesong, der den aktive sesongens
    # data ikke har noe med saken aa gjore.
    data = (Path(rot) / liga / str(sesong) / "data" if sesongmappe
            else Path(rot) / liga / "data")
    naa = naa or datetime.now(timezone.utc)
    ut = []

    # 1) alle kamper spilt: ingen igjen i terminlisten, og n*(n-1) kamper
    # med resultat for de n lagene som faktisk er med
    try:
        fx = _json.loads((data / "fixtures.json").read_text(encoding="utf-8"))
        uspilt = [m for r in fx for m in r["matches"] if not m.get("played")]
        if uspilt:
            ut.append(f"{len(uspilt)} kamp(er) mangler fortsatt resultat")
    except Exception as e:
        ut.append(f"kunne ikke lese fixtures.json ({type(e).__name__})")
    try:
        _sp = _json.loads((data / "matches.json").read_text(encoding="utf-8"))
        _lag = {x["home"] for x in _sp} | {x["away"] for x in _sp}
        _spilt = sum(1 for x in _sp if x.get("hg") is not None)
        if _spilt != len(_lag) * (len(_lag) - 1):
            ut.append(f"{_spilt} kamper har resultat, men {len(_lag)} lag gir "
                      f"{len(_lag) * (len(_lag) - 1)} kamper")
    except Exception as e:
        ut.append(f"kunne ikke telle kampene i matches.json ({type(e).__name__})")

    # 2) karenstid etter siste kamp
    siste = None
    try:
        m = _json.loads((data / "matches.json").read_text(encoding="utf-8"))
        tider = []
        for x in m:
            if x.get("date") and x.get("time"):
                try:
                    tider.append(datetime.fromisoformat(
                        f"{x['date']}T{x['time']}:00").replace(tzinfo=oslo))
                except ValueError:
                    continue
        if tider:
            siste = max(tider)
            dager = (naa - siste).total_seconds() / 86400
            if dager < KARENS_DAGER:
                ut.append(f"bare {dager:.1f} dager siden siste kamp "
                          f"(karenstiden er {KARENS_DAGER})")
    except Exception as e:
        ut.append(f"kunne ikke lese matches.json ({type(e).__name__})")

    # 3) tabellkontrollen: alle lag stemmer, etter siste kamp. Helst fra
    # SAMME kjoring. Kunne ikke denne kjoringen sammenligne (ligasiden har
    # byttet til neste sesong, eller ga ingen tabell), duger den siste
    # vellykkede kontrollen etter siste kamp, saa lenge resultatene og
    # justeringene er uendret siden (tabellkontroll.py, siste_like).
    rev = data / "audit_tabell.json"
    if not rev.exists():
        ut.append("ingen tabellkontroll er kjørt")
    else:
        try:
            import sesong as _s2
            import tabellkontroll as _tk
            d = _json.loads(rev.read_text(encoding="utf-8"))
            sett = datetime.fromisoformat(d["checked_at"])
            if int(d.get("errors") or 0):
                ut.append(f"{d['errors']} åpne kritiske avvik i tabellkontrollen")
            elif d.get("sammenlignet") and not d.get("alle_like"):
                ut.append("tabellkontrollen fant ikke at alle lag stemmer")
            elif d.get("sammenlignet") and d.get("kjoring") == _s2.kjoring_id():
                # Kontrollen er fra denne kjoringen, og alle lag stemmer. Den
                # maa vaere utfort ETTER siste kamp.
                if siste and sett < siste:
                    ut.append(f"tabellkontrollen er fra {sett:%Y-%m-%d}, før siste kamp "
                              f"{siste:%Y-%m-%d}")
            else:
                s = d.get("siste_like")
                grunn = (f" (siste kontroll: {d['advarsler'][0]})"
                         if not d.get("sammenlignet") and d.get("advarsler") else "")
                if not s:
                    ut.append(f"ingen vellykket tabellkontroll der alle lag stemte{grunn}")
                else:
                    s_tid = datetime.fromisoformat(s["checked_at"])
                    if siste and s_tid < siste:
                        ut.append(f"den siste vellykkede tabellkontrollen er fra {s_tid:%Y-%m-%d}, "
                                  f"før siste kamp {siste:%Y-%m-%d}{grunn}")
                    elif s.get("avtrykk") != _tk.data_avtrykk(data, sesong):
                        ut.append(f"resultatene eller justeringene er endret siden den siste "
                                  f"vellykkede tabellkontrollen ({s_tid:%Y-%m-%d}){grunn}")
        except Exception as e:
            ut.append(f"kunne ikke lese tabellkontrollen ({type(e).__name__})")
    return ut


def tin(rot, liga, sesong, grunn, log=print):
    """NODUTGANG: tiner en frossen sesong. Ikke del av den automatiske flyten.

    Frysing er ment aa vaere endelig. Men et resultat KAN endres etter at vi
    har frosset -- en protest som fores, en kamp som dommes 3-0 uker etterpaa.
    Da er det frosne bildet feil, og et feil historisk bilde er verre enn
    ingen frysing.

    Begrunnelsen er PAAKREVD og lagres i tint.json ved siden av sesongen.
    Det er hele poenget: en tining skal etterlate et spor som forklarer
    hvorfor historikken ble endret. Uten den logges ingenting, og om et aar
    vet ingen hvorfor tallene ikke stemmer med det folk husker.

    Etter tining kjorer den daglige kjeden igjen som normalt, og frysingen
    skjer paa nytt naar kriteriene er oppfylt.

    Bruk:  python3 scripts/frys_sesong.py <rot> <liga> <sesong> --tin \
               --grunn "Sarpsborg-Brann dommet 3-0 etter protest 12. januar"
    """
    from datetime import datetime, timezone
    mal = Path(rot) / liga / str(sesong)
    markor = mal / "data" / "frosset.json"
    if not markor.exists():
        log(f"{liga}/{sesong} er ikke frosset -- ingenting aa tine.")
        return 1
    if not (grunn or "").strip():
        log("NEKTER: --grunn er paakrevd. En tining som ikke forklarer seg "
            "etterlater en historikk ingen kan stole paa.")
        return 2

    tint = mal / "data" / "tint.json"
    tidligere = []
    if tint.exists():
        try:
            tidligere = json.loads(tint.read_text(encoding="utf-8")).get("tininger", [])
        except Exception:
            tidligere = []
    frosset_at = None
    try:
        frosset_at = json.loads(markor.read_text(encoding="utf-8")).get("frosset_at")
    except Exception:
        pass
    tidligere.append({"tint_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                      "grunn": grunn.strip(), "var_frosset_at": frosset_at})
    tint.write_text(json.dumps({"liga": liga, "sesong": str(sesong),
                                "note": ("Sporet etter hver tining av denne sesongen. "
                                         "Frysing er ment aa vaere endelig; staar det "
                                         "noe her, er historikken endret etter at den "
                                         "var laast, og grunnen skal staa nedenfor."),
                                "tininger": tidligere},
                               ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    markor.unlink()
    log(f"TINT {liga}/{sesong}. Grunn: {grunn.strip()}")
    log(f"  logget i {tint.relative_to(Path(rot))} ({len(tidligere)} tining(er) totalt)")
    log(f"  den daglige kjeden kjorer naa igjen, og fryser paa nytt naar "
        f"kriteriene er oppfylt.")
    return 0


def frys_paa_nytt(rot, liga, sesong, log=print, naa=None):
    """Revisjon OG frysing av EN BESTEMT sesong, alt i samme prosess.

    HVORFOR DEN TRENGS: kommer en rettelse etter at neste sesong er aktiv,
    kjorer ingen daglig kjede for den gamle sesongen lenger. Den blir
    staaende tint. Og frysingen krever at revisjonen skjedde i SAMME
    kjoring, saa to separate kommandoer ville aldri matchet. Revisjonen
    sammenligner ogsaa tabellen paa samme fotball.no-side (tabellkontroll.py),
    legger et nytt trekk inn i sesongens justeringer.json og skriver
    audit_tabell.json, som frysingen krever.

    SESONGEN OPPGIS EKSPLISITT. Kommandoen bruker aldri aktiv sesong: etter
    byttet er 2027 aktiv, mens det er 2026 som skal repareres.

    Alt leses og skrives i <liga>/<sesong>/data, aldri i <liga>/data. Ellers
    ville reparasjonen overskrevet den aktive sesongens revisjon, bekreftede
    avvik og stempel.

    fotball.no viser den aktive sesongen, saa 2026 hentes med sin egen
    turnerings-id (se nff_source.turnering_url). Hentingen gaar direkte,
    ikke gjennom den daglige 20-timersgrensen -- en manuell reparasjon skal
    ikke stoppes av at kjeden hentet tidligere samme dag. Dette er
    reparasjon for haand, ikke automatisk henting, og derfor unntaket i
    regelen for fotball.no (se nff_source.py).

    FRAMGANGSMAATE ved en rettelse etter byttet:

      1. Tin:  frys_sesong.py . <liga> <sesong> --tin --grunn "..."
      2. Rett dataene i <liga>/<sesong>/data/ (matches.json, og bygg
         model.json paa nytt om resultatet endret seg)
      3. Frys: frys_sesong.py . <liga> <sesong> --frys-paa-nytt
    """
    import daglig_revisjon
    if not sesong:
        log("NEKTER: sesongen maa oppgis eksplisitt. Etter byttet er det den "
            "AVSLUTTEDE sesongen som skal repareres, ikke den aktive.")
        return 2
    kat = Path(rot) / liga / str(sesong) / "data"
    if not kat.exists():
        log(f"Finner ikke {kat} -- er sesongen frosset en gang?")
        return 1

    log(f"1. Reviderer {liga}/{sesong} i sin egen mappe ...")
    kode = daglig_revisjon.revider_sesong(liga, sesong, naa=naa, log=log)
    if kode != 0:
        log(f"   revisjonen fant kritiske avvik -- fryser ikke. "
            f"Rett dem forst, se {liga}/{sesong}/data/audit_fixtures.json og audit_tabell.json.")
        return 1

    log(f"2. Fryser {liga}/{sesong} paa nytt ...")
    hindre = ikke_ferdig(Path(rot), liga, sesong, naa=naa, sesongmappe=True)
    if hindre:
        log("   NEKTER:")
        for h in hindre:
            log(f"     - {h}")
        return 1
    markor = kat / "frosset.json"
    markor.write_text(json.dumps({
        "sesong": str(sesong), "liga": liga,
        "frosset_at": (naa or datetime.now(timezone.utc)).isoformat(timespec="seconds"),
        "note": ("Frosset paa nytt etter en rettelse. Se tint.json for "
                 "hvorfor sesongen ble tint."),
    }, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    log(f"   {liga}/{sesong} er frosset paa nytt.")
    return 0


def main():
    if len(sys.argv) < 3:
        print(__doc__.strip(), file=sys.stderr); return 2
    rot, liga = Path(sys.argv[1]).resolve(), sys.argv[2]
    if "--frys-paa-nytt" in sys.argv:
        # Ingen reserve til aktiv sesong: den ville pekt paa 2027 mens det er
        # 2026 som skal repareres.
        ses = next((a for a in sys.argv[3:] if a[:1].isdigit()), None)
        return frys_paa_nytt(rot, liga, ses)
    if "--tin" in sys.argv:
        ses = next((a for a in sys.argv[3:] if a[:1].isdigit()), None)
        grunn = (sys.argv[sys.argv.index("--grunn") + 1]
                 if "--grunn" in sys.argv else "")
        if not ses:
            import sesong as _s
            ses = _s.aktiv_sesong(rot, liga, log=lambda m: None)
        return tin(rot, liga, ses, grunn)
    if len(sys.argv) > 3 and sys.argv[3][:1].isdigit():
        sesong = sys.argv[3]
    else:
        # Sesongen leses fra registeret naar den ikke er oppgitt. Da slipper
        # workflowen aa regne den ut i en shell-substitusjon.
        import sesong as _ses
        sesong = _ses.aktiv_sesong(rot, liga, log=lambda s: print(f"  {s}"))
        if not sesong:
            print("Ingen aktiv sesong i registeret -- fryser ingenting.",
                  file=sys.stderr)
            return 0
    kilde = rot / liga
    mal = kilde / sesong
    # En frosset sesong fryses ikke på nytt av den daglige kjøringen
    # (22.12.2026). Etter frysingen hopper byggingen over tabellkontrollen,
    # så sperren under ville sluppet gjennom hver dag og kopiert dagens kode
    # inn i den frosne mappa. Ny frysing går bare via --tin og
    # --frys-paa-nytt.
    import sesong as _ses_f
    if _ses_f.er_frosset(rot, liga, sesong):
        print(f"{liga}/{sesong} er allerede frosset: ingenting å gjøre.")
        return 0
    if not (kilde / "index.html").exists():
        print(f"finner ikke {kilde}/index.html", file=sys.stderr); return 1

    # NAAR ER SESONGEN FERDIG?
    #
    # Frysing er irreversibel i praksis. Kommer det en utsatt kamp, et rettet
    # resultat eller en protest ETTER at vi har frosset, er det frosne bildet
    # feil -- og det er nettopp bildet som ikke skal kunne endres.
    #
    # Tidligere ventet vi paa at neste sesongs terminliste skulle dukke opp,
    # som en ERSTATNING for aa vite om sesongen var over. Den er fjernet:
    # ikke_ferdig() svarer paa sporsmaalet direkte -- alle kamper spilt,
    # karenstiden etter siste kamp, og en tabellkontroll fra samme kjoring
    # der alle lag stemmer.
    #
    # Erstatningen var dessuten skadelig. Den utsatte frysingen til ETTER at
    # NTF publiserte neste sesong, altsaa til kildene hadde begynt aa vise
    # 2027. Naa fryses sesongen mens kildene fortsatt er enige om den.
    #
    # --uten-sperre finnes bare for testing i sandkasse.
    hindre = ikke_ferdig(rot, liga, sesong)
    if hindre and "--uten-sperre" not in sys.argv:
        print(f"NEKTER Å FRYSE {sesong}:", file=sys.stderr)
        for h in hindre:
            print(f"  - {h}", file=sys.stderr)
        print(f"  Frysing skal ikke låse inn en feil. Prøver igjen ved neste "
              f"daglige kjøring.", file=sys.stderr)
        print(f"  (--uten-sperre kan brukes i sandkasse.)", file=sys.stderr)
        return 3

    return main_frys(rot, liga, sesong)


def main_frys(rot, liga, sesong, log=print, naa=None):
    # Mellomfilene i en egen mappe, ikke i scripts/ (22.12.2026).
    with tempfile.TemporaryDirectory(prefix="frys_") as tmp:
        return _main_frys(rot, liga, sesong, Path(tmp), naa)


def _flytt(fra, til):
    """Egen funksjon, så testen kan se rekkefølgen."""
    os.rename(fra, til)


def _main_frys(rot, liga, sesong, tmp, naa):
    """Bygger kopien i <liga>/<sesong>.ny/, leser den der, og flytter den til
    <liga>/<sesong>/ først når kontrakten består. frosset.json skrives sist,
    etter flyttingen (22.12.2026). Avvik, JS-feil eller en lesing som feiler
    gir kode 1 og ingen frossen sesong: .ny slettes, og <liga>/<sesong>/ er
    som før. .ny er stengt ute i .gitignore og kommer aldri med i en commit."""
    kilde = rot / liga
    mal = kilde / sesong
    ny = kilde / f"{sesong}.ny"
    gammel = kilde / f"{sesong}.gammel"
    # Rester fra en avbrutt kjøring ryddes før neste forsøk. Ble kjøringen
    # avbrutt mellom de to flyttene under, settes den gamle mappa tilbake.
    if ny.exists():
        print(f"   rydder {ny.name}/ fra en avbrutt kjøring")
        shutil.rmtree(ny)
    if gammel.exists():
        if mal.exists():
            shutil.rmtree(gammel)
        else:
            _flytt(gammel, mal)

    # 1) Les hva siden viser NÅ, før noe fryses. Dette er fasiten.
    print(f"1. Leser hva {liga}/ viser nå ...")
    foer = les_side(rot, f"{liga}/", tmp / "foer.json")
    print(f"   {len(foer['rader'])} rader, tittel {foer['tittel']!r}")

    try:
        # 2) Frys koden og dataene sammen, i .ny
        print(f"2. Fryser til {liga}/{ny.name}/ ...")
        (ny / "data").mkdir(parents=True)
        shutil.copy2(kilde / "index.html", ny / "index.html")
        tatt = []
        for f in DATAFILER:
            s = kilde / "data" / f
            if s.exists():
                shutil.copy2(s, ny / "data" / f)
                tatt.append(f)
        # Sporet etter en tining følger med til den nye frysingen.
        if (mal / "data" / "tint.json").exists():
            shutil.copy2(mal / "data" / "tint.json", ny / "data" / "tint.json")
        # Filer siden henter men som ikke skal fryses: odds for KOMMENDE kamper.
        # Sesongen er over, så det finnes ingen. Tom fil hindrer 404 i konsollen.
        (ny / "data" / "odds_upcoming.json").write_text(
            json.dumps({"fetched_at": None, "matches": []}) + "\n", encoding="utf-8")
        print(f"   index.html + {len(tatt)} datafiler")

        # 3) Les den frosne kopien og bekreft at den viser det samme
        print(f"3. Leser den frosne kopien ...")
        etter = les_side(rot, f"{liga}/{ny.name}/", tmp / "etter.json")
    except BaseException:
        shutil.rmtree(ny, ignore_errors=True)
        raise

    # 4) Kontrakten
    avvik = []
    if len(foer["rader"]) != len(etter["rader"]):
        avvik.append(f"ulikt antall rader: {len(foer['rader'])} mot {len(etter['rader'])}")
    for i, (a, b) in enumerate(zip(foer["rader"], etter["rader"])):
        if a != b:
            avvik.append(f"rad {i+1}: {a} != {b}")
    if avvik or etter["feil"]:
        shutil.rmtree(ny, ignore_errors=True)
        if avvik:
            print(f"\n   AVVIK ({len(avvik)}):")
            for a in avvik[:6]:
                print(f"     {a}")
        if etter["feil"]:
            print(f"   JS-feil på den frosne kopien: {etter['feil']}")
        print(f"   {liga}/{sesong} er IKKE frosset. Prøver igjen ved neste daglige kjøring.")
        return 1

    # 5) Flytt .ny på plass, og skriv frosset.json sist
    if mal.exists():
        _flytt(mal, gammel)
    _flytt(ny, mal)
    if gammel.exists():
        shutil.rmtree(gammel)
    (mal / "data" / "frosset.json").write_text(json.dumps({
        "sesong": sesong, "liga": liga,
        "frosset_at": (naa or datetime.now(timezone.utc)).isoformat(timespec="seconds"),
        "note": ("Ferdig utregnede tall, lest ut av siden i Chrome ved frysing. "
                 "Kontrakt: den frosne siden skal alltid vise disse tallene. "
                 "Avviker den, er noe i den frosne kopien endret."),
        "hoder": etter["hoder"], "rader": etter["rader"],
        "datafiler": tatt,
    }, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"4. Kontrakt lagret i {liga}/{sesong}/data/frosset.json")
    print(f"\n   BESTATT: den frosne siden viser NOYAKTIG samme tall "
          f"({len(foer['rader'])} rader, {len(foer['hoder'])} kolonner).")
    return 0

if __name__ == "__main__":
    sys.exit(main())
