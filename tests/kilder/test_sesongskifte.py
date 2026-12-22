"""Ende-til-ende: sesongskiftet paa simulert kalender. Kjør: python3 tests/kilder/test_sesongskifte.py

Hele veien fra "bare 2026 finnes" til "2027 er aktiv", uten at noe gjores
manuelt. Kildene er simulert, klokken er simulert, og hvert steg bruker de
samme funksjonene som workflowene kaller.

Tre forlop testes:

  A. Normalt: siste kamp -> 72 timers karens -> fersk revisjon -> frysing ->
     daglige kjoringer fram til nyttaar uten at frosne data endres -> bytte
     1. januar.
  B. Et kritisk revisjonsavvik etter 72 timer gir INGEN frysing. Naar avviket
     er lost og en fersk revisjon er gronn, skjer frysingen.
  C. Neste terminliste blir forst klar 10. januar: 1.-9. januar varsler rodt
     uten aa endre data, og 10. januar skjer byttet automatisk.
"""
import json
import json as _json
import shutil
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

ROT = Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(ROT / "scripts"))

# ETT sted hindrer at testene skriver i produksjonsdataene. Se tests/conftest.py.
sys.path.insert(0, str(ROT / "tests"))
import conftest as _vern
_VERN = _vern.vern()
import frys_sesong
import oppdag_sesong
import sesong
from ligaer import ANTALL_KAMPER, ANTALL_RUNDER, LIGAER

_json_dumps = _json.dumps
feil, antall = [], [0]


def sjekk(navn, betingelse, detalj=""):
    antall[0] += 1
    if betingelse:
        print(f"  ✓ {navn}")
    else:
        print(f"  ✗ {navn}  {detalj}")
        feil.append(navn)


# ------------------------------------------------------------- simulert verden
def terminliste(aar, lag, spilt=False):
    """Full dobbel serie: 240 kamper, 30 runder, 15 hjemme og 15 borte."""
    par = sorted((h, b) for h in lag for b in lag if h != b)
    ut = []
    for i, (h, b) in enumerate(par):
        ut.append({"round": i // 8 + 1,
                   "date": f"{aar}-{3 + (i // 8) // 4:02d}-{(i % 28) + 1:02d}",
                   "time": "18:00", "home": h, "away": b,
                   "hg": 1 if spilt else None, "ag": 0 if spilt else None})
    return ut


def sett_opp(sb, liga, aar, lag):
    """Ligamappe med ferdigspilt sesong, som etter siste runde."""
    d = sb / LIGAER[liga]["data"]
    d.mkdir(parents=True, exist_ok=True)
    rader = terminliste(aar, lag, spilt=True)
    d.joinpath("matches.json").write_text(json.dumps(rader), encoding="utf-8")
    d.joinpath("fixtures.json").write_text("[]", encoding="utf-8")
    (sb / liga).joinpath("index.html").write_text("<html></html>", encoding="utf-8")
    return rader


def skriv_revisjon(sb, liga, naa, errors=0, alle_like=True, sammenlignet=True,
                   kjoring=None):
    """Tabellkontrollens resultat (audit_tabell.json), som frysingen krever:
    tabellen paa ligasiden mot vaar, fra samme kjoring. Den ekte kontrollen
    provnes lenger ned (kjor_ekte_kontroll og hele kjeden)."""
    import tabellkontroll as _tkh
    d = sb / LIGAER[liga]["data"] / "audit_tabell.json"
    gronn = bool(alle_like and sammenlignet and not errors)
    kj = kjoring if kjoring is not None else sesong.kjoring_id()
    d.write_text(json.dumps({
        "checked_date": naa.date().isoformat(),
        "checked_at": naa.isoformat(timespec="seconds"),
        "sammenlignet": sammenlignet, "errors": errors, "warnings": 0,
        "alle_like": gronn, "nye": [], "kjoring": kj, "sesong": "2026",
        # Den siste vellykkede kontrollen, med avtrykket av dataene den gjaldt.
        "siste_like": ({"checked_at": naa.isoformat(timespec="seconds"), "kjoring": kj,
                        "avtrykk": _tkh.data_avtrykk(sb / LIGAER[liga]["data"], "2026")} if gronn else None),
    }), encoding="utf-8")


def frys(sb, liga, sesong_, naa):
    """Kaller frysingens EGEN sperre, og utforer bare hvis den slipper."""
    # Neste sesong er IKKE lenger et vilkaar -- ikke_ferdig() svarer direkte
    # paa om sesongen er over.
    hindre = frys_sesong.ikke_ferdig(sb, liga, sesong_, naa=naa)
    if hindre:
        return False, hindre
    # Selve frysingen leser siden i Chrome. Her simuleres resultatet: koden
    # og dataene kopieres, og frosset.json legges ved som kontrakt.
    mal = sb / liga / sesong_
    (mal / "data").mkdir(parents=True, exist_ok=True)
    for f in (sb / LIGAER[liga]["data"]).glob("*.json"):
        shutil.copy2(f, mal / "data" / f.name)
    shutil.copy2(sb / liga / "index.html", mal / "index.html")
    (mal / "data" / "frosset.json").write_text(json.dumps(
        {"sesong": sesong_, "liga": liga,
         "frosset_at": naa.isoformat(timespec="seconds"),
         "rader": [["1", "Lag", "73"]]}), encoding="utf-8")
    return True, []


def ny_sandkasse(lag_2026):
    sb = Path(tempfile.mkdtemp())
    (sb / "data").mkdir()
    for liga in LIGAER:
        sett_opp(sb, liga, "2026", lag_2026)
        sesong.init(sb, liga, "2026", log=lambda _s: None)
    return sb


def siste_kamp(lag):
    """Avspark for den siste kampen i den genererte 2026-sesongen.

    Utledes av dataene, ikke hardkodet: karenstiden regnes fra den faktiske
    siste kampen, og en hardkodet dato ville gjort testen til en test av
    datoen framfor av regelen."""
    from zoneinfo import ZoneInfo
    r = terminliste("2026", lag, spilt=True)
    sist = max(f"{x['date']}T{x['time']}" for x in r)
    return datetime.fromisoformat(sist + ":00").replace(
        tzinfo=ZoneInfo("Europe/Oslo")).astimezone(timezone.utc)


# Lagene i Eliteserien 2026, faste her: testene er et oppdiktet skifte
# 2026 -> 2027 (Start ut, Bryne inn) og skal ikke avhenge av hvilke lag
# ligaer.py har naar de kjores.
LAG26 = sorted(["Bodø/Glimt", "Brann", "Fredrikstad", "HamKam", "KFUM Oslo", "Kristiansund", "Lillestrøm",
                "Molde", "Rosenborg", "Sandefjord", "Sarpsborg 08", "Start", "Tromsø", "Viking",
                "Vålerenga", "Aalesund"])
LAG27 = sorted(set(LAG26) - {"Start"} | {"Bryne"})
SISTE_KAMP = siste_kamp(LAG26)


# =============================================================== 1. september
print("=== 1. September 2026: bare 2026 finnes ===")
sb = ny_sandkasse(LAG26)
naa = datetime(2026, 9, 25, 12, 0, tzinfo=timezone.utc)
se, neste, hvorfor = oppdag_sesong.bor_se_etter(sb, "eliteserien", naa, log=lambda _s: None)
sjekk("ser ikke etter neste sesong i september", not se, hvorfor)
sjekk("og begrunnelsen nevner november", "november" in hvorfor, hvorfor)
sjekk("2027 er ikke registrert",
      "2027" not in sesong.les(sb)["ligaer"]["eliteserien"]["sesonger"])
sjekk("aktiv er fortsatt 2026", sesong.aktiv_sesong(sb, "eliteserien") == "2026")

# =========================================================== 2. halv liste
print("\n=== 2. Ufullstendig 2027-terminliste dukker opp ===")
naa = datetime(2026, 11, 20, 8, 0, tzinfo=timezone.utc)
halv = terminliste("2027", LAG27)[:120]
sesong.oppdag(sb, "eliteserien", "2027", halv, log=lambda _s: None)
blokk = sesong.les(sb)["ligaer"]["eliteserien"]
sjekk("halv liste gir status «oppdaget», ikke «klar»",
      blokk["sesonger"]["2027"]["status"] == "oppdaget",
      str(blokk["sesonger"]["2027"]["status"]))
sjekk("og valideringen sier hvorfor",
      any("kamper" in f for f in blokk["sesonger"]["2027"]["validering"]["funn"]),
      str(blokk["sesonger"]["2027"]["validering"]["funn"]))
sjekk("aktiv sesong er urørt", sesong.aktiv_sesong(sb, "eliteserien") == "2026")
sjekk("og 1. januar ville ikke byttet",
      not sesong.skal_bytte(blokk, date(2027, 1, 1))[0])

# =========================================================== 3. hel liste
print("\n=== 3. Komplett og gyldig 2027-liste ===")
hel = terminliste("2027", LAG27)
sjekk("den simulerte listen er en hel sesong",
      len(hel) == ANTALL_KAMPER
      and len({r["round"] for r in hel}) == ANTALL_RUNDER,
      f"{len(hel)} kamper, {len({r['round'] for r in hel})} runder")
sesong.oppdag(sb, "eliteserien", "2027", hel, log=lambda _s: None)
blokk = sesong.les(sb)["ligaer"]["eliteserien"]
sjekk("hel liste gir status «klar»", blokk["sesonger"]["2027"]["status"] == "klar",
      str(blokk["sesonger"]["2027"]))
sjekk("lagendringene rapporteres",
      any("Bryne" in f for f in blokk["sesonger"]["2027"]["validering"]["funn"]),
      str(blokk["sesonger"]["2027"]["validering"]["funn"]))
sjekk("men aktiv er fortsatt 2026", sesong.aktiv_sesong(sb, "eliteserien") == "2026")

# ===================================================== A. normalt forlop
print("\n=== A. Karens, frysing, ro fram til nyttår, bytte ===")
# Rett etter siste kamp: karenstiden ikke ute
skriv_revisjon(sb, "eliteserien", SISTE_KAMP + timedelta(days=1))
hindre = frys_sesong.ikke_ferdig(sb, "eliteserien", "2026",
                                 naa=SISTE_KAMP + timedelta(days=1))
sjekk("én dag etter siste kamp: fryser ikke (karenstid)",
      any("karenstiden er 14" in h for h in hindre), str(hindre))

# 72 timer senere, fersk revisjon uten avvik
naa = SISTE_KAMP + timedelta(days=15)
skriv_revisjon(sb, "eliteserien", naa)
ok, hindre = frys(sb, "eliteserien", "2026", naa)
sjekk("etter 14 dager med ren revisjon: fryses", ok, str(hindre))
sjekk("frosset.json finnes", sesong.er_frosset(sb, "eliteserien", "2026"))
sjekk("men sesongen er FORTSATT aktiv",
      sesong.aktiv_sesong(sb, "eliteserien") == "2026")

# Daglige kjoringer fram til nyttaar skal ikke roere frosne data
frosset_for = (sb / "eliteserien" / "2026" / "data" / "matches.json").read_bytes()
for dag in (25, 30):
    d = datetime(2026, 12, dag, 6, 0, tzinfo=timezone.utc)
    sjekk(f"{dag}. desember: kjeden ser at sesongen er frosset",
          sesong.er_frosset(sb, "eliteserien", sesong.aktiv_sesong(sb, "eliteserien")))
    sjekk(f"{dag}. desember: bytter ikke",
          not sesong.skal_bytte(sesong.les(sb)["ligaer"]["eliteserien"], d.date())[0])
sjekk("frosne data er uendret gjennom desember",
      (sb / "eliteserien" / "2026" / "data" / "matches.json").read_bytes() == frosset_for)

# 1. januar: byttet skjer
kode = sesong.bytt(sb, date(2027, 1, 1), utfor=True, log=lambda _s: None,
                   ligaer=["eliteserien"])
sjekk("1. januar: aktiv blir 2027", sesong.aktiv_sesong(sb, "eliteserien") == "2027")
sjekk("og exitkoden er 0", kode == 0)
sjekk("2026 er merket frosset i registeret",
      sesong.les(sb)["ligaer"]["eliteserien"]["sesonger"]["2026"]["status"] == "frosset")
sjekk("frosne data er fortsatt uendret",
      (sb / "eliteserien" / "2026" / "data" / "matches.json").read_bytes() == frosset_for)

# ===================================================== 6. ligaene uavhengige
print("\n=== 6. Eliteserien klar, OBOS ikke ===")
sjekk("OBOS står fortsatt på 2026", sesong.aktiv_sesong(sb, "obos") == "2026")
sjekk("OBOS er ikke frosset", not sesong.er_frosset(sb, "obos", "2026"))
kode_obos = sesong.bytt(sb, date(2027, 1, 1), utfor=True, log=lambda _s: None,
                        ligaer=["obos"])
sjekk("OBOS bytter ikke uten klar 2027", sesong.aktiv_sesong(sb, "obos") == "2026")
sjekk("og gir exit 1, så kjøringen ender rødt", kode_obos == 1)
sjekk("Eliteserien er upåvirket", sesong.aktiv_sesong(sb, "eliteserien") == "2027")

# ===================================================== B. avvik utsetter frysing
print("\n=== B. Kritisk avvik i tabellkontrollen utsetter frysingen ===")
sb2 = ny_sandkasse(LAG26)
sesong.oppdag(sb2, "obos", "2027", terminliste("2027", LAG27), log=lambda _s: None)
naa = SISTE_KAMP + timedelta(days=15)
skriv_revisjon(sb2, "obos", naa, errors=1)
ok, hindre = frys(sb2, "obos", "2026", naa)
sjekk("åpent kritisk avvik: fryser ikke",
      not ok and any("kritiske avvik" in h for h in hindre), str(hindre))
sjekk("og sesongen er ikke frosset", not sesong.er_frosset(sb2, "obos", "2026"))

# Ingen avvik, men ikke alle lag sammenlignet (ulikt antall kamper hos et
# lag): heller ingen frysing.
skriv_revisjon(sb2, "obos", naa, errors=0, alle_like=False)
ok, hindre = frys(sb2, "obos", "2026", naa)
sjekk("ikke alle lag stemmer (ulikt antall kamper): fryser heller ikke",
      not ok and any("ikke at alle lag stemmer" in h for h in hindre), str(hindre))

# Avviket loses, fersk gronn revisjon
skriv_revisjon(sb2, "obos", naa, errors=0)
ok, hindre = frys(sb2, "obos", "2026", naa)
sjekk("når avviket er løst og revisjonen er grønn: fryses", ok, str(hindre))
sjekk("frosset.json finnes nå", sesong.er_frosset(sb2, "obos", "2026"))

# En vellykket kontroll fra en annen kjoring (etter siste kamp) duger, saa
# lenge resultatene og justeringene er uendret siden ...
sb3 = ny_sandkasse(LAG26)
sesong.oppdag(sb3, "obos", "2027", terminliste("2027", LAG27), log=lambda _s: None)
skriv_revisjon(sb3, "obos", naa - timedelta(days=2), kjoring="i-forgaars")
hindre = frys_sesong.ikke_ferdig(sb3, "obos", "2026", naa=naa)
sjekk("en vellykket tabellkontroll fra en annen kjøring, med uendrede resultater: duger",
      not hindre, str(hindre))
# ... men ikke naar et resultat er endret etterpaa
_m3 = sb3 / LIGAER["obos"]["data"] / "matches.json"
_m3_gml = _m3.read_text("utf-8")
_m3_ny = json.loads(_m3_gml); _m3_ny[0] = {**_m3_ny[0], "hg": 3, "ag": 0}
_m3.write_text(json.dumps(_m3_ny), encoding="utf-8")
hindre = frys_sesong.ikke_ferdig(sb3, "obos", "2026", naa=naa)
sjekk("men ikke når et resultat er endret siden",
      any("endret siden den siste vellykkede tabellkontrollen" in h for h in hindre), str(hindre))
_m3.write_text(_m3_gml, encoding="utf-8")

# En kontroll uten tabell (ligasiden ga ingen tabell) duger ikke alene: den
# har errors=0 uten aa ha kontrollert noe. Uten en tidligere vellykket
# kontroll: ingen frysing.
skriv_revisjon(sb3, "obos", naa, sammenlignet=False)
hindre = frys_sesong.ikke_ferdig(sb3, "obos", "2026", naa=naa)
sjekk("tabellkontroll uten tabell, og ingen tidligere vellykket: ingen frysing",
      any("ingen vellykket tabellkontroll" in h for h in hindre), str(hindre))

# Og en REN revisjon fra FOR siste kamp sier ingenting om sluttresultatene.
skriv_revisjon(sb3, "obos", SISTE_KAMP - timedelta(days=30))
hindre = frys_sesong.ikke_ferdig(sb3, "obos", "2026", naa=naa)
sjekk("ren tabellkontroll fra før siste kamp åpner ikke for frysing",
      any("før siste kamp" in h for h in hindre), str(hindre))

# ===================================================== C. sen terminliste
print("\n=== C. 2027-listen blir først klar 10. januar ===")
sb4 = ny_sandkasse(LAG26)
naa = SISTE_KAMP + timedelta(days=15)
skriv_revisjon(sb4, "eliteserien", naa)
# Sesongen er ferdig og fryses i desember. Det er BARE 2027-listen som er
# sen -- frysingen venter ikke lenger paa den.
ok, hindre = frys(sb4, "eliteserien", "2026", naa)
sjekk("2026 fryses selv om 2027 ikke er oppdaget", ok, str(hindre))
data_for = (sb4 / "eliteserien" / "data" / "matches.json").read_bytes()

for dag in range(1, 10):
    d = date(2027, 1, dag)
    kode = sesong.bytt(sb4, d, utfor=True, log=lambda _s: None,
                       ligaer=["eliteserien"])
    if dag in (1, 5, 9):
        sjekk(f"{dag}. januar: varsler rødt (exit 1)", kode == 1)
        sjekk(f"{dag}. januar: aktiv er fortsatt 2026",
              sesong.aktiv_sesong(sb4, "eliteserien") == "2026")
sjekk("og ingen data er endret gjennom de ni dagene",
      (sb4 / "eliteserien" / "data" / "matches.json").read_bytes() == data_for)

# 10. januar: listen kommer, valideres, og byttet skjer i SAMME kjede
sesong.oppdag(sb4, "eliteserien", "2027", terminliste("2027", LAG27),
              log=lambda _s: None)
sjekk("10. januar: 2027 blir klar",
      sesong.les(sb4)["ligaer"]["eliteserien"]["sesonger"]["2027"]["status"] == "klar")
kode = sesong.bytt(sb4, date(2027, 1, 10), utfor=True, log=lambda _s: None,
                   ligaer=["eliteserien"])
sjekk("og byttet skjer automatisk, uten manuell inngripen",
      sesong.aktiv_sesong(sb4, "eliteserien") == "2027")
sjekk("med exit 0", kode == 0)

# ===================================================== 7. kilden forsvinner
print("\n=== 7. Kilden forsvinner eller parseren feiler ===")
sb5 = ny_sandkasse(LAG26)
naa = datetime(2026, 11, 20, 8, 0, tzinfo=timezone.utc)
for_reg = json.dumps(sesong.les(sb5), sort_keys=True)
_ekte = oppdag_sesong.ntf_source.fetch_all
_spurt = []
oppdag_sesong.ntf_source.fetch_all = lambda *a, **k: (_spurt.append(a), (_ for _ in ()).throw(
    RuntimeError("403 Forbidden")))[1]
_ekte_rot = oppdag_sesong.ROT
oppdag_sesong.ROT = sb5
# naa er satt (20. november, etter at oppdagelsen begynner 1. oktober), ikke
# klokka: foer 1. oktober ville main() hoppet over hentingen og gitt exit 0
# uten at feilgrenen ble provd i det hele tatt.
kode = oppdag_sesong.main(["eliteserien"], naa=naa)
oppdag_sesong.ntf_source.fetch_all = _ekte
oppdag_sesong.ROT = _ekte_rot
sjekk("kilden ble faktisk spurt (feilgrenen ble prøvd)", len(_spurt) == 1, str(_spurt))
sjekk("en kilde som feiler gir exit 0", kode == 0)
sjekk("registeret er ikke korrumpert",
      json.dumps(sesong.les(sb5), sort_keys=True) == for_reg)
sjekk("aktiv sesong er urørt", sesong.aktiv_sesong(sb5, "eliteserien") == "2026")

# ===================================================== 8. idempotent
print("\n=== 8. Flere kjøringer: idempotent ===")
sb6 = ny_sandkasse(LAG26)
hel27 = terminliste("2027", LAG27)
sesong.oppdag(sb6, "obos", "2027", hel27, log=lambda _s: None)
etter_en = json.loads(json.dumps(sesong.les(sb6)))
for _ in range(3):
    sesong.oppdag(sb6, "obos", "2027", hel27, log=lambda _s: None)
naa_reg = sesong.les(sb6)
del etter_en["ligaer"]["obos"]["sesonger"]["2027"]["validering"]["sett"]
d2 = json.loads(json.dumps(naa_reg))
del d2["ligaer"]["obos"]["sesonger"]["2027"]["validering"]["sett"]
sjekk("fire oppdagelser gir samme register (bortsett fra tidsstempel)",
      json.dumps(etter_en, sort_keys=True) == json.dumps(d2, sort_keys=True))

naa = SISTE_KAMP + timedelta(days=15)
skriv_revisjon(sb6, "obos", naa)
frys(sb6, "obos", "2026", naa)
frosset1 = (sb6 / "obos" / "2026" / "data" / "matches.json").read_bytes()
for _ in range(3):
    sesong.bytt(sb6, date(2027, 1, 1), utfor=True, log=lambda _s: None, ligaer=["obos"])
sjekk("tre bytter etter hverandre: aktiv er 2027, ikke 2029",
      sesong.aktiv_sesong(sb6, "obos") == "2027")
sjekk("og frosne data er uendret",
      (sb6 / "obos" / "2026" / "data" / "matches.json").read_bytes() == frosset1)

# ============================================ 2/3. frysing som vilkaar for bytte
print("\n=== Frysing er vilkår for bytte ===")
for frosset in (False, True):
    sb7 = ny_sandkasse(LAG26)
    sesong.oppdag(sb7, "obos", "2027", terminliste("2027", LAG27), log=lambda _s: None)
    naa7 = SISTE_KAMP + timedelta(days=15)
    skriv_revisjon(sb7, "obos", naa7)
    if frosset:
        frys(sb7, "obos", "2026", naa7)
    reg_for = json.dumps(sesong.les(sb7), sort_keys=True)
    lg7 = []
    kode7 = sesong.bytt(sb7, date(2027, 1, 1), utfor=True, log=lg7.append, ligaer=["obos"])
    if frosset:
        sjekk("1. januar, 2027 klar OG 2026 frosset: bytter",
              sesong.aktiv_sesong(sb7, "obos") == "2027" and kode7 == 0,
              f"aktiv={sesong.aktiv_sesong(sb7, 'obos')} kode={kode7}")
    else:
        sjekk("1. januar, 2027 klar men 2026 IKKE frosset: bytter ikke",
              sesong.aktiv_sesong(sb7, "obos") == "2026")
        sjekk("og exitkoden er 1", kode7 == 1)
        sjekk("og registeret er uendret",
              json.dumps(sesong.les(sb7), sort_keys=True) == reg_for)
        sjekk("og alarmen sier at sesongen ikke er frosset",
              any("IKKE FROSSET" in m for m in lg7), str(lg7))

# ================================ 4. avvik stopper frysing OG dermed bytte
print("\n=== Uløst avvik stopper frysingen, og dermed byttet ===")
sb8 = ny_sandkasse(LAG26)
sesong.oppdag(sb8, "eliteserien", "2027", terminliste("2027", LAG27), log=lambda _s: None)
naa8 = SISTE_KAMP + timedelta(days=15)
skriv_revisjon(sb8, "eliteserien", naa8, errors=1)
ok, hindre = frys(sb8, "eliteserien", "2026", naa8)
sjekk("uløst avvik: fryser ikke", not ok, str(hindre))
kode8 = sesong.bytt(sb8, date(2027, 1, 1), utfor=True, log=lambda _s: None,
                    ligaer=["eliteserien"])
sjekk("og 1. januar bytter derfor ikke",
      sesong.aktiv_sesong(sb8, "eliteserien") == "2026" and kode8 == 1)

# 10. januar: avviket loses, fersk gronn revisjon -- frysing OG bytte i SAMME kjede
naa8b = datetime(2027, 1, 10, 6, 0, tzinfo=timezone.utc)
skriv_revisjon(sb8, "eliteserien", naa8b)
ok, hindre = frys(sb8, "eliteserien", "2026", naa8b)
sjekk("10. januar: avviket løst, 2026 fryses", ok, str(hindre))
kode8b = sesong.bytt(sb8, date(2027, 1, 10), utfor=True, log=lambda _s: None,
                     ligaer=["eliteserien"])
sjekk("og 2027 aktiveres i samme kjøring",
      sesong.aktiv_sesong(sb8, "eliteserien") == "2027" and kode8b == 0,
      f"aktiv={sesong.aktiv_sesong(sb8, 'eliteserien')} kode={kode8b}")

# ============================== 5. fotball.no viser 2027 for frysingen
print("\n=== fotball.no viser 2027 før frysingen har skjedd ===")
import daglig_revisjon as _dr
vaare_2026 = {(r["home"], r["away"]): r for r in terminliste("2026", LAG26, spilt=True)}
nff_2027 = terminliste("2027", LAG27)
_f, _a = _dr.revider(vaare_2026, nff_2027, ferskt=True, sesong="2026")
sjekk("kamper fra 2027 gir ingen kritiske avvik", not _f, str(_f[:2]))
sjekk("men de rapporteres som advarsel",
      any("annen sesong enn 2026" in x for x in _a), str(_a[:2]))

sb9 = ny_sandkasse(LAG26)
naa9 = SISTE_KAMP + timedelta(days=15)
skriv_revisjon(sb9, "obos", naa9)          # ren, fordi 2027 ikke sammenlignes
ok, hindre = frys(sb9, "obos", "2026", naa9)
sjekk("frysingen går likevel gjennom etter karenstiden", ok, str(hindre))

# ============================================ nodutgangen for aa tine
print("\n=== Nødutgang: tine en frossen sesong ===")
sjekk("tining uten begrunnelse nektes",
      frys_sesong.tin(sb9, "obos", "2026", "", log=lambda _s: None) == 2)
sjekk("sesongen er fortsatt frosset", sesong.er_frosset(sb9, "obos", "2026"))
sjekk("med begrunnelse går den gjennom",
      frys_sesong.tin(sb9, "obos", "2026", "Kamp dømt 3-0 etter protest",
                      log=lambda _s: None) == 0)
sjekk("og sesongen er ikke lenger frosset", not sesong.er_frosset(sb9, "obos", "2026"))
_tint = json.loads((sb9 / "obos" / "2026" / "data" / "tint.json").read_text("utf-8"))
sjekk("begrunnelsen er logget",
      _tint["tininger"][0]["grunn"] == "Kamp dømt 3-0 etter protest", str(_tint))
sjekk("og byttet blokkeres igjen etter tining",
      sesong.bytt(sb9, date(2027, 1, 1), utfor=True, log=lambda _s: None,
                  ligaer=["obos"]) == 1)

# ================== Bindingen til kjoringen, mot EKTE tabellkontroll.py
print("\n=== Frysingen krever tabellkontroll fra SAMME kjøring ===")
import daglig_revisjon as _dr2
import nff_source as _nff2
import tabellkontroll as _tk2
import os as _os2

# Sesongen ligger i fortiden, saa karenstiden er ute naar ikke_ferdig()
# bruker klokken naa.
sb10 = ny_sandkasse(LAG26)
_i_fjor = [{**r, "date": f"2026-0{1 + (r['round'] - 1) // 8}-{(r['round'] % 28) + 1:02d}"}
           for r in terminliste("2026", LAG26, spilt=True)]
(sb10 / LIGAER["obos"]["data"] / "matches.json").write_text(
    _json.dumps(_i_fjor), encoding="utf-8")
vaart = _i_fjor


def ligasidens_tabell(kamper, lag):
    """Tabellen slik ligasiden ville vist den for disse kampene."""
    return [{"lag": l, **r} for l, r in _tk2.vaar_tabell(kamper, lag).items()]


def kjor_ekte_kontroll(sb, liga, tabell, run_id):
    """Kjorer den EKTE tabellkontroll.kontroller() i kjoring run_id, mot
    tabellen fra ligasiden (None: ligasiden ga ingen tabell)."""
    kamper = _json.loads((sb / LIGAER[liga]["data"] / "matches.json").read_text("utf-8"))
    with _vern.miljo(GITHUB_RUN_ID=str(run_id), GITHUB_RUN_ATTEMPT="1"):
        r = _tk2.kontroller(liga, "2026", kamper, tabell, data_dir=sb / LIGAER[liga]["data"],
                            kjoring=sesong.kjoring_id(), log=lambda _s: None)
    return 1 if r["errors"] else 0


def hindre_naa(sb, liga, run_id):
    with _vern.miljo(GITHUB_RUN_ID=str(run_id), GITHUB_RUN_ATTEMPT="1"):
        return frys_sesong.ikke_ferdig(sb, liga, "2026")


_lag_o = sorted(LIGAER["obos"]["lag"])
# 1) Gronn kontroll i kjoring 100
kode = kjor_ekte_kontroll(sb10, "obos", ligasidens_tabell(vaart, _lag_o), 100)
sjekk("ekte tabellkontroll mot ligasidens tabell for de samme kampene: ingen avvik", kode == 0)
sjekk("frysing tillatt i SAMME kjøring", not hindre_naa(sb10, "obos", 100),
      str(hindre_naa(sb10, "obos", 100)))
sjekk("og i en senere kjøring uten ny kontroll, så lenge resultatene er uendret",
      not hindre_naa(sb10, "obos", 999), str(hindre_naa(sb10, "obos", 999)))

# 2) Ny kjoring der ligasiden ikke ga noen tabell. Den siste vellykkede
#    kontrollen (kjoring 100) staar, og resultatene er uendret: frysing.
kode = kjor_ekte_kontroll(sb10, "obos", None, 101)
h = hindre_naa(sb10, "obos", 101)
_a101 = _json.loads((sb10 / LIGAER["obos"]["data"] / "audit_tabell.json").read_text("utf-8"))
sjekk("ingen tabell i ny kjøring: den siste vellykkede kontrollen (kjøring 100) står, og frysing er tillatt",
      not h and _a101["sammenlignet"] is False and (_a101["siste_like"] or {}).get("kjoring") == "100-1", f"{h} {_a101.get('siste_like')}")

# 3) Tabellen hentes, men den viser et annet resultat enn vaart
feil_tab = ligasidens_tabell(vaart, _lag_o)
feil_tab[0] = {**feil_tab[0], "v": feil_tab[0]["v"] - 1, "u": feil_tab[0]["u"] + 1, "poeng": feil_tab[0]["poeng"] - 2}
kode = kjor_ekte_kontroll(sb10, "obos", feil_tab, 102)
sjekk("kritisk avvik i tabellen: kontrollen feiler kjøringen", kode == 1)
h = hindre_naa(sb10, "obos", 102)
sjekk("og ingen frysing", any("kritiske avvik" in x for x in h), str(h))
sjekk("og den siste vellykkede kontrollen er slettet: et nyere avvik overstyres ikke av en eldre grønn kontroll",
      _json.loads((sb10 / LIGAER["obos"]["data"] / "audit_tabell.json").read_text("utf-8"))["siste_like"] is None)

# 4) Ligasiden har byttet til neste sesong (ingen spilte kamper)
null_tab = [{**r, "k": 0, "v": 0, "u": 0, "t": 0, "mf": 0, "mm": 0, "poeng": 0} for r in ligasidens_tabell(vaart, _lag_o)]
kode = kjor_ekte_kontroll(sb10, "obos", null_tab, 103)
h = hindre_naa(sb10, "obos", 103)
sjekk("ligasiden viser en ny sesong etter avviket: ingen avvik og intet rødt stempel, men heller ingen frysing",
      kode == 0 and any("ingen vellykket tabellkontroll" in x for x in h), str(h))
sjekk("og det sies at tabellen ser ut til å være fra en ny sesong",
      "ny sesong" in " ".join(_json.loads((sb10 / LIGAER["obos"]["data"] / "audit_tabell.json").read_text("utf-8"))["advarsler"]))

# 5) Gront igjen
kode = kjor_ekte_kontroll(sb10, "obos", ligasidens_tabell(vaart, _lag_o), 104)
sjekk("grønn kontroll i ny kjøring: frysing tillatt igjen",
      kode == 0 and not hindre_naa(sb10, "obos", 104),
      f"kode={kode} {hindre_naa(sb10, 'obos', 104)}")

# 6) Antallet kamper regnes fra lagene som faktisk er med: trekkes et lag og
#    kampene deres strykes, er 15 lag ferdig etter 210 kamper.
_uten = [m for m in vaart if "Raufoss" not in (m["home"], m["away"])]
(sb10 / LIGAER["obos"]["data"] / "matches.json").write_text(_json.dumps(_uten), encoding="utf-8")
kode = kjor_ekte_kontroll(sb10, "obos", ligasidens_tabell(_uten, [l for l in _lag_o if l != "Raufoss"]), 105)
h = hindre_naa(sb10, "obos", 105)
sjekk("15 lag og 210 kamper (Raufoss trukket): ferdig, ikke \"240\"",
      kode == 0 and not any("kamper har resultat" in x for x in h), str(h))
(sb10 / LIGAER["obos"]["data"] / "matches.json").write_text(_json.dumps(vaart[:-1]), encoding="utf-8")
h = hindre_naa(sb10, "obos", 105)
sjekk("og 16 lag med 239 kamper er ikke ferdig", any("239 kamper har resultat, men 16 lag gir 240" in x for x in h), str(h))
(sb10 / LIGAER["obos"]["data"] / "matches.json").write_text(_json.dumps(vaart), encoding="utf-8")

# ============ Nyttaar: ligasiden bytter til neste sesong foer karenstiden er ute
print("\n=== Nyttår: ligasiden viser 2027 før karenstiden er ute ===")
# Siste kamp D. Tabellkontrollen er gronn D+1. Fra D+6 viser ligasiden 2027
# (andre lag, ingen kamper), saa ingen ny kontroll kan vaere vellykket.
# Frysingen skal likevel skje automatisk etter karenstiden, paa den siste
# vellykkede kontrollen -- men bare saa lenge resultatene og justeringene er
# uendret siden, og bare naar ingen nyere kontroll har funnet avvik.
LIGASIDEN_2027 = [{"lag": l, "plass": i + 1, "k": 0, "v": 0, "u": 0, "t": 0, "mf": 0, "mm": 0, "poeng": 0}
                  for i, l in enumerate(sorted(LAG27))]


def kontroll_dag(sb, tabell, naa, run_id, liga="eliteserien"):
    d = sb / LIGAER[liga]["data"]
    kamper = _json.loads((d / "matches.json").read_text("utf-8"))
    with _vern.miljo(GITHUB_RUN_ID=str(run_id), GITHUB_RUN_ATTEMPT="1"):
        return _tk2.kontroller(liga, "2026", kamper, tabell, naa=naa, data_dir=d,
                               kjoring=sesong.kjoring_id(), log=lambda _s: None, lag=LAG26)


def ligasiden_2026(sb, liga="eliteserien"):
    return ligasidens_tabell(_json.loads((sb / LIGAER[liga]["data"] / "matches.json").read_text("utf-8")), LAG26)


def frys_dag(sb, naa, run_id, liga="eliteserien"):
    with _vern.miljo(GITHUB_RUN_ID=str(run_id), GITHUB_RUN_ATTEMPT="1"):
        return frys(sb, liga, "2026", naa)


D = SISTE_KAMP
sbn = ny_sandkasse(LAG26)
r1 = kontroll_dag(sbn, ligasiden_2026(sbn), D + timedelta(days=1), 601)
sjekk("D+1: tabellkontrollen er grønn, og lagres som den siste vellykkede, med tidspunkt",
      r1["alle_like"] and r1["siste_like"]["checked_at"] == (D + timedelta(days=1)).isoformat(timespec="seconds"),
      str(r1.get("siste_like")))
r2 = kontroll_dag(sbn, LIGASIDEN_2027, D + timedelta(days=6), 602)
sjekk("D+6: ligasiden viser 2027 -- ikke sammenlignet, ingen avvik, og den siste vellykkede kontrollen står",
      r2["sammenlignet"] is False and r2["errors"] == 0 and "andre lag" in r2["advarsler"][0]
      and r2["siste_like"] == r1["siste_like"], str(r2))
kontroll_dag(sbn, LIGASIDEN_2027, D + timedelta(days=10), 603)
ok, h = frys_dag(sbn, D + timedelta(days=10), 603)
sjekk("D+10: bare karenstiden står i veien", not ok and len(h) == 1 and "karenstiden er 14" in h[0], str(h))
kontroll_dag(sbn, LIGASIDEN_2027, D + timedelta(days=15), 604)
ok, h = frys_dag(sbn, D + timedelta(days=15), 604)
sjekk("D+15: fryses automatisk på kontrollen fra D+1, selv om ligasiden viser 2027",
      ok and sesong.er_frosset(sbn, "eliteserien", "2026"), str(h))

# Et resultat endres etter den gronne kontrollen (kamp dommes 3-0)
sbn2 = ny_sandkasse(LAG26)
kontroll_dag(sbn2, ligasiden_2026(sbn2), D + timedelta(days=1), 611)
_mn = sbn2 / LIGAER["eliteserien"]["data"] / "matches.json"
_kn = _json.loads(_mn.read_text("utf-8")); _kn[5] = {**_kn[5], "hg": 0, "ag": 3}
_mn.write_text(_json.dumps(_kn), encoding="utf-8")
kontroll_dag(sbn2, LIGASIDEN_2027, D + timedelta(days=9), 612)
ok, h = frys_dag(sbn2, D + timedelta(days=15), 613)
sjekk("et resultat endret etter den grønne kontrollen: ingen frysing",
      not ok and any("endret siden den siste vellykkede tabellkontrollen" in x for x in h), str(h))

# Et poengtrekk legges inn etter den gronne kontrollen
sbn3 = ny_sandkasse(LAG26)
kontroll_dag(sbn3, ligasiden_2026(sbn3), D + timedelta(days=1), 621)
(sbn3 / LIGAER["eliteserien"]["data"] / "justeringer.json").write_text(_json.dumps({"justeringer": [
    {"sesong": 2026, "lag": LAG26[0], "poeng": -1, "dato": "2026-12-20", "kilde": "test", "årsak": "test"}]}), encoding="utf-8")
kontroll_dag(sbn3, LIGASIDEN_2027, D + timedelta(days=9), 622)
ok, h = frys_dag(sbn3, D + timedelta(days=15), 623)
sjekk("en justering lagt inn etter den grønne kontrollen: ingen frysing",
      not ok and any("endret siden den siste vellykkede tabellkontrollen" in x for x in h), str(h))

# Den siste gronne kontrollen er fra FOER siste kamp
sbn4 = ny_sandkasse(LAG26)
kontroll_dag(sbn4, ligasiden_2026(sbn4), D - timedelta(days=1), 631)
kontroll_dag(sbn4, LIGASIDEN_2027, D + timedelta(days=6), 632)
ok, h = frys_dag(sbn4, D + timedelta(days=15), 633)
sjekk("den siste grønne kontrollen er fra før siste kamp: ingen frysing",
      not ok and any("den siste vellykkede tabellkontrollen er fra" in x and "før siste kamp" in x for x in h), str(h))

# En nyere kontroll fant avvik foer ligasiden byttet sesong
sbn5 = ny_sandkasse(LAG26)
kontroll_dag(sbn5, ligasiden_2026(sbn5), D + timedelta(days=1), 641)
_feil = ligasiden_2026(sbn5); _feil[0] = {**_feil[0], "v": _feil[0]["v"] - 1, "u": _feil[0]["u"] + 1, "poeng": _feil[0]["poeng"] - 2}
r = kontroll_dag(sbn5, _feil, D + timedelta(days=3), 642)
kontroll_dag(sbn5, LIGASIDEN_2027, D + timedelta(days=6), 643)
ok, h = frys_dag(sbn5, D + timedelta(days=15), 644)
sjekk("avvik i en nyere kontroll før byttet: den eldre grønne kontrollen duger ikke, ingen frysing",
      r["errors"] == 1 and not ok and any("ingen vellykket tabellkontroll" in x for x in h), str(h))

# ====================== Reparasjon ETTER byttet
print("\n=== Tining og ny frysing etter at 2027 er aktiv ===")
sb11 = ny_sandkasse(LAG26)
naa11 = SISTE_KAMP + timedelta(days=15)
sesong.oppdag(sb11, "obos", "2027", terminliste("2027", LAG27), log=lambda _s: None)
skriv_revisjon(sb11, "obos", naa11)
frys(sb11, "obos", "2026", naa11)
sesong.bytt(sb11, date(2027, 1, 1), utfor=True, log=lambda _s: None, ligaer=["obos"])
sjekk("2027 er aktiv", sesong.aktiv_sesong(sb11, "obos") == "2027")
sjekk("og 2026 er frosset", sesong.er_frosset(sb11, "obos", "2026"))

# 2027 far sin egen tilstand, som IKKE skal roeres av reparasjonen
_akt = sb11 / LIGAER["obos"]["data"]
_akt.joinpath("audit_fixtures.json").write_text(_json_dumps({
    "checked_date": "2027-01-02", "errors": 0, "ferskt": True,
    "kjoring": "2027-kjoring", "bekreftet": {}}), encoding="utf-8")
_akt.joinpath("status.json").write_text(_json_dumps({"ok": True, "sesong": "2027"}),
                                        encoding="utf-8")
_2027_rev = _akt.joinpath("audit_fixtures.json").read_bytes()
_2027_st = _akt.joinpath("status.json").read_bytes()
_2027_data = _akt.joinpath("matches.json").read_bytes()
_2027_tab = _akt.joinpath("audit_tabell.json").read_bytes() if _akt.joinpath("audit_tabell.json").exists() else None

# En rettelse kommer inn. Ingen daglig kjede rorer 2026 lenger.
sjekk("tining av 2026 krever begrunnelse",
      frys_sesong.tin(sb11, "obos", "2026", "", log=lambda _s: None) == 2)
sjekk("med begrunnelse tines den",
      frys_sesong.tin(sb11, "obos", "2026", "Moss-Lyn dømt 3-0 etter protest",
                      log=lambda _s: None) == 0)
sjekk("2026 er ikke lenger frosset", not sesong.er_frosset(sb11, "obos", "2026"))
sjekk("men 2027 er fortsatt aktiv", sesong.aktiv_sesong(sb11, "obos") == "2027")

# Rett en kamp i 2026-dataene
_m2026 = sb11 / "obos" / "2026" / "data" / "matches.json"
_r26 = _json.loads(_m2026.read_text("utf-8"))
_r26[0] = {**_r26[0], "hg": 3, "ag": 0}
_m2026.write_text(_json.dumps(_r26), encoding="utf-8")
# turnerings-id maa ligge i sesongens egen revisjon
_rev26 = sb11 / "obos" / "2026" / "data" / "audit_fixtures.json"
_d26 = _json.loads(_rev26.read_text("utf-8")) if _rev26.exists() else {}
_d26["turnering"] = "206093"
_rev26.write_text(_json.dumps(_d26), encoding="utf-8")

# --frys-paa-nytt: henter 2026 fra sin EGEN turneringsadresse
_ekte_hent = _nff2.hent
_ekte_rot_dr = _dr2.ROT
_dr2.ROT = sb11
_hentet_url = []


def _fake_hent(url):
    _hentet_url.append(url)
    return "x"


_nff2.hent = _fake_hent
_ekte_parse, _ekte_parse_tab = _nff2.parse_side, _nff2.parse_tabell
_nff2.parse_side = lambda *a, **k: _r26
# Tabellen paa samme fotball.no-side, med det rettede resultatet.
_nff2.parse_tabell = lambda *a, **k: ligasidens_tabell(_r26, sorted({m["home"] for m in _r26}))
_kode11 = frys_sesong.frys_paa_nytt(sb11, "obos", "2026", log=lambda _s: None,
                                    naa=naa11)
_nff2.hent, _nff2.parse_side, _nff2.parse_tabell, _dr2.ROT = _ekte_hent, _ekte_parse, _ekte_parse_tab, _ekte_rot_dr

sjekk("--frys-paa-nytt henter sesongens EGEN turneringsadresse",
      any("fiksId=206093" in u for u in _hentet_url), str(_hentet_url))
sjekk("2026 er frosset på nytt", sesong.er_frosset(sb11, "obos", "2026"), f"kode={_kode11}")
sjekk("etter en tabellkontroll mot fotball.no-siden i sesongens egen mappe, der alle lag stemmer",
      _json.loads((sb11 / "obos" / "2026" / "data" / "audit_tabell.json").read_text("utf-8"))["alle_like"] is True
      and (_akt.joinpath("audit_tabell.json").read_bytes() if _akt.joinpath("audit_tabell.json").exists() else None) == _2027_tab)
sjekk("det rettede resultatet står i den frosne sesongen",
      _json.loads(_m2026.read_text("utf-8"))[0]["hg"] == 3)
sjekk("og tint.json beholder sporet",
      len(_json.loads((sb11 / "obos" / "2026" / "data" / "tint.json")
                      .read_text("utf-8"))["tininger"]) == 1)

# 2027 skal vaere HELT urort
sjekk("2027 sin revisjon er uendret",
      _akt.joinpath("audit_fixtures.json").read_bytes() == _2027_rev)
sjekk("2027 sitt stempel er uendret",
      _akt.joinpath("status.json").read_bytes() == _2027_st)
sjekk("2027 sine data er uendret",
      _akt.joinpath("matches.json").read_bytes() == _2027_data)
sjekk("og 2027 er fortsatt aktiv", sesong.aktiv_sesong(sb11, "obos") == "2027")

sjekk("uten eksplisitt sesong nektes kommandoen",
      frys_sesong.frys_paa_nytt(sb11, "obos", None, log=lambda _s: None) == 2)

# ============ Sesongslutt: tom terminliste, hele kjeden fram til frysing
print("\n=== Sesongslutt: tom terminliste, hele kjeden fram til frysing ===")
import ntf_source as _ntf3

# Datoen ligger INNE i frysevinduet: Eliteseriens siste kamp er 13. desember,
# karenstiden er 14 dager, og byttet skjer 1. januar. En test utenfor vinduet
# ville ikke provd det som faktisk skal skje.
_SISTE_DES = "2026-12-13"
_NAA_DES = datetime(2026, 12, 28, 12, 0, tzinfo=timezone.utc)

_RAD_MAL = '''<tr class="schedule__match schedule__match--{kl}">
 <td class="schedule__match__item schedule__match__item--round"><span>#{r}</span></td>
 <td class="schedule__match__item schedule__match__item--teams">
   {h} - <span class="results__team--opponent">{b}</span></td>
 {res}
 <td class="schedule__match__item schedule__match__item--date">{dag}.<span
   class="schedule__match__item--date__year">2026</span> 18:00</td>
 <td class="schedule__match__item schedule__match__item--league"><img alt="Eliteserien"/></td>
</tr>'''


def _des_sesong(lag, utsatt=0):
    """Hele sesongen, siste runde 13. desember. utsatt=N lar N kamper staa
    uspilt -- altsaa etter siste oppsatte runde, slik en utsatt kamp gjor."""
    par = sorted((h, b) for h in lag for b in lag if h != b)
    ut = []
    for i, (h, b) in enumerate(par):
        runde = i // 8 + 1
        # Siste runde havner paa 13. desember, de andre fordelt bakover.
        dag = 13 - (30 - runde)
        mnd, dato = (12, f"{dag:02d}.12") if dag >= 1 else (11, f"{30 + dag:02d}.11")
        ut.append({"round": runde, "date": f"2026-{mnd:02d}-{dato[:2]}",
                   "time": "18:00", "home": h, "away": b,
                   "spilt": i < len(par) - utsatt})
    return ut


def _res_rad(r):
    return _RAD_MAL.format(
        kl="played", r=r["round"], h=r["home"], b=r["away"],
        dag=r["date"][8:10] + "." + r["date"][5:7],
        res='<td class="schedule__match__item schedule__match__item--result">2 - 1</td>')


# En terminliste med rader som FINNES, men ikke kan tolkes: lagnavnet er
# ukjent. Da skal parse_rad kaste, og det er en ekte feil -- ikke en tom
# side vi kan godta.
_UTOLKELIG = _RAD_MAL.format(
    kl="upcoming", r=30, h="Et Lag Som Ikke Finnes", b="Brann", dag="20.12",
    res="")


def _ntf_tabell_html(kamper, lag):
    """Tabellen paa resultatsiden, i ligasidens markup, for de ferdige kampene."""
    t = _tk2.vaar_tabell(kamper, lag)
    full = lambda x, y: f'<span class="table__typo--full">{x}</span><span class="table__typo--short">{y}</span>'
    hode = ('<th colspan="2" class="table__brand"></th>'
            + "".join(f"<th>{full(n, n[0])}</th>" for n in ("Spilt", "Vunnet", "Uavgjort", "Tap"))
            + f'<th>+</th><th>-</th><th>+/-</th><th>{full("Poeng", "P")}</th><th class="table__form">Form</th>')
    rader = "".join(
        f'<tr class="table__row"><td>{r["plass"]}</td><td>{full(l, l)}</td><td>{r["k"]}</td><td>{r["v"]}</td>'
        f'<td>{r["u"]}</td><td>{r["t"]}</td><td>{r["mf"]}</td><td>{r["mm"]}</td><td>{r["mf"] - r["mm"]}</td>'
        f'<td>{r["poeng"]}</td><td class="table__form"></td></tr>'
        for l, r in sorted(t.items(), key=lambda x: x[1]["plass"]))
    return (f'<div class="league-table league-table--full"><table><thead><tr>{hode}</tr></thead>'
            f'<tbody>{rader}</tbody></table></div>')


def _des_sider(rader, term="tom", dupliser=0, uspilt_rad=0):
    """(resultater-HTML, terminliste-HTML).

    term: "tom" (ingen gjenkjennelige rader) eller "utolkelig".
    dupliser: N rader gjentas, saa radtallet stemmer men parene ikke er unike.
    uspilt_rad: N rader staar med resultatcellen fjernet -- kampen finnes paa
    resultatsiden, men er ikke ferdig."""
    spilte = [r for r in rader if r["spilt"]]
    html_rader = [_res_rad(r) for r in spilte]
    for i in range(uspilt_rad):
        html_rader[i] = _RAD_MAL.format(
            kl="upcoming", r=spilte[i]["round"], h=spilte[i]["home"],
            b=spilte[i]["away"],
            dag=spilte[i]["date"][8:10] + "." + spilte[i]["date"][5:7], res="")
    for i in range(dupliser):
        html_rader.append(html_rader[i])
    term_html = ("<html><body><table></table></body></html>" if term == "tom"
                 else "<table>" + _UTOLKELIG + "</table>")
    # Tabellen staar paa resultatsiden, som paa den ekte siden: for de
    # kampene som er ferdige der (de foerste uspilt_rad er det ikke).
    ferdige = [{"home": r["home"], "away": r["away"], "hg": 2, "ag": 1} for r in spilte[uspilt_rad:]]
    tabell = _ntf_tabell_html(ferdige, sorted({r["home"] for r in rader}))
    return "<table>" + "".join(html_rader) + "</table>" + tabell, term_html


def _kjed_til_frysing(lag, utsatt, run_id, **sider):
    """Kjorer den FAKTISKE kjeden: ligasiden -> matches/fixtures -> ekte
    tabellkontroll mot tabellen paa resultatsiden fra samme henting, i samme
    kjoring -> ikke_ferdig.

    Returnerer (feilmelding fra fetch_all eller None, loggrader, gjenstaar)."""
    rader = _des_sesong(lag, utsatt=utsatt)
    res_html, term_html = _des_sider(rader, **sider)
    sb = ny_sandkasse(lag)
    import hentelogg as _hl3
    _hl3.KATALOG = Path(tempfile.mkdtemp()) / "hentelogg"

    # Sesongautoriteten skal leses fra SANDKASSEN, ikke fra repoet: regelen
    # for "komplett sesong" er sesong.valider(), og den trenger aarstallet
    # fra data/sesonger.json.
    ekte_hent3, ekte_rot3 = _ntf3.hent, _ntf3.ROT
    _ntf3.ROT = sb
    _ntf3.hent = lambda url, **kw: (res_html if url.endswith("resultater")
                                    else term_html)
    hentet, kastet = None, None
    try:
        with _vern.miljo(GITHUB_RUN_ID=str(run_id), GITHUB_RUN_ATTEMPT="1"):
            try:
                hentet = _ntf3.fetch_all("eliteserien", log=lambda _s: None,
                                         naa=_NAA_DES)
            except Exception as e:
                kastet = f"{type(e).__name__}: {e}"
    finally:
        _ntf3.hent, _ntf3.ROT = ekte_hent3, ekte_rot3
    # hentelogg.logg stempler med den EKTE klokken, ikke _NAA_DES. Leses
    # loggen med desemberdatoen, faller alle linjene utenfor vinduet.
    logg = list(_hl3.les())
    if kastet:
        return kastet, logg, None, sb

    # Kjeden skriver dataene, slik produksjonen gjor.
    d = sb / LIGAER["eliteserien"]["data"]
    _spilte = [{"home": r["home"], "away": r["away"], "date": r["date"],
                "time": r["time"], "round": r["round"],
                "hg": 2 if r["spilt"] else None, "ag": 1 if r["spilt"] else None}
               for r in rader]
    d.joinpath("matches.json").write_text(_json.dumps(_spilte), encoding="utf-8")
    # MERK: vaare_kamper() leser matches.json FORST og lar fixtures.json
    # overstyre. Radene her maa derfor ha dato og avspark, ellers ser
    # revisjonen "dato None hos oss" for hver kamp.
    _runder = {}
    for r in _spilte:
        _runder.setdefault(r["round"], []).append(
            {"home": r["home"], "away": r["away"], "date": r["date"],
             "time": r["time"], "hg": r["hg"], "ag": r["ag"],
             "played": r["hg"] is not None})
    d.joinpath("fixtures.json").write_text(_json.dumps(
        [{"round": k, "matches": v} for k, v in sorted(_runder.items())]),
        encoding="utf-8")

    # Ekte tabellkontroll, med tabellen fra resultatsiden i hentingen over.
    # Frysingen krever kontrollen fra SAMME kjoring, saa ikke_ferdig maa ligge
    # inne i den samme miljo()-blokken.
    with _vern.miljo(GITHUB_RUN_ID=str(run_id), GITHUB_RUN_ATTEMPT="1"):
        _t = _ntf3.siste_tabell("eliteserien")
        _r = _tk2.kontroller("eliteserien", "2026", _spilte, _t.get("tabell") if _t and "tabell" in _t else _t,
                             naa=_NAA_DES, data_dir=d, kjoring=sesong.kjoring_id(), log=lambda _s: None)
        kode = 1 if _r["errors"] else 0
        gjenstaar = frys_sesong.ikke_ferdig(sb, "eliteserien", "2026", naa=_NAA_DES)
    return None, logg, (kode, gjenstaar), sb


# --- 1) 240 unike ferdige resultater + tom terminliste
_kastet1, _logg1, _res1, _sb1 = _kjed_til_frysing(LAG26, utsatt=0, run_id=300)
sjekk("240 unike ferdige + tom terminliste: kjeden går videre",
      _kastet1 is None, str(_kastet1))
_r1 = [r for r in _logg1 if r["kilde"] == "ntf-resultater"]
sjekk("resultatsiden ga 240 kamper",
      _r1 and _r1[-1]["kamper"] == 240, str(_r1))
_t1 = [r for r in _logg1 if r["kilde"] == "ntf-terminliste"]
sjekk("den tomme terminlisten logges som «ok» med kamper=0",
      _t1 and _t1[-1]["utfall"] == "ok" and _t1[-1]["kamper"] == 0, str(_t1))
sjekk("og meldingen sier at sesongen er ferdigspilt",
      _t1 and "ferdigspilt" in _t1[-1].get("melding", ""), str(_t1))
sjekk("ingen falsk feilrekke bygges",
      _logg1 and all(r["utfall"] == "ok" for r in _logg1),
      str([(r["kilde"], r["utfall"]) for r in _logg1]))
sjekk("tabellkontrollen er ren", _res1 and _res1[0] == 0, str(_res1))
sjekk("og frysing er tillatt", _res1 and not _res1[1], str(_res1 and _res1[1]))

# --- 2) 239 unike ferdige resultater + tom terminliste
_kastet2, _logg2, _res2, _sb2 = _kjed_til_frysing(LAG26, utsatt=1, run_id=301)
sjekk("239 unike ferdige + tom terminliste: kjeden stopper",
      _kastet2 is not None, str(_kastet2))
_t2 = [r for r in _logg2 if r["kilde"] == "ntf-terminliste"]
sjekk("og det logges som feil", _t2 and _t2[-1]["utfall"] == "feil", str(_t2))
sjekk("med den manglende kampen i meldingen, ikke en dato",
      _t2 and "ikke ferdigspilt" in _t2[-1].get("melding", "")
      and "239" in _t2[-1].get("melding", ""), str(_t2))

# --- 3) 240 resultatrader, men EN kamp er ikke ferdig
_kastet3, _logg3, _res3, _sb3 = _kjed_til_frysing(
    LAG26, utsatt=0, run_id=302, uspilt_rad=1)
sjekk("240 rader der én ikke er ferdig + tom terminliste: feil",
      _kastet3 is not None, str(_kastet3))
_t3 = [r for r in _logg3 if r["kilde"] == "ntf-terminliste"]
sjekk("antall RADER er ikke nok -- det må være ferdigspilte par",
      _t3 and _t3[-1]["utfall"] == "feil", str(_t3))

# --- 4) Komplett sesong, men terminlisten har rader som ikke kan tolkes
_kastet4, _logg4, _res4, _sb4 = _kjed_til_frysing(
    LAG26, utsatt=0, run_id=303, term="utolkelig")
sjekk("terminliste med utolkelige rader: feil, ikke «tom»",
      _kastet4 is not None and "EsDataError" in _kastet4, str(_kastet4))
_t4 = [r for r in _logg4 if r["kilde"] == "ntf-terminliste"]
sjekk("og det logges som feil med tolkningsfeilen",
      _t4 and _t4[-1]["utfall"] == "feil"
      and "ukjent lagnavn" in _t4[-1].get("melding", ""), str(_t4))

# --- 5) Tom resultatside
_kastet5, _logg5, _res5, _sb5 = _kjed_til_frysing(LAG26, utsatt=240, run_id=304)
sjekk("tom resultatside: feil", _kastet5 is not None, str(_kastet5))
_r5 = [r for r in _logg5 if r["kilde"] == "ntf-resultater"]
sjekk("resultatsiden kan aldri være tom",
      _r5 and _r5[-1]["utfall"] == "feil"
      and "aldri være tom" in _r5[-1].get("melding", ""), str(_r5))
sjekk("og terminlisten ble aldri hentet",
      not [r for r in _logg5 if r["kilde"] == "ntf-terminliste"], str(_logg5))

# --- 6) 239 unike par + EN duplikat = 240 rader
_kastet6, _logg6, _res6, _sb6 = _kjed_til_frysing(
    LAG26, utsatt=1, run_id=305, dupliser=1)
_r6 = [r for r in _logg6 if r["kilde"] == "ntf-resultater"]
sjekk("239 unike par + én duplikat gir også 240 rader",
      _r6 and _r6[-1]["kamper"] == 240, str(_r6))
sjekk("men det godtas ikke som komplett sesong", _kastet6 is not None,
      str(_kastet6))
_t6 = [r for r in _logg6 if r["kilde"] == "ntf-terminliste"]
sjekk("sesong.valider() fanger duplikatet eller det manglende oppgjøret",
      _t6 and _t6[-1]["utfall"] == "feil"
      and ("forekommer flere ganger" in _t6[-1].get("melding", "")
           or "mangler" in _t6[-1].get("melding", "")), str(_t6))

# ============ Sesonggrensen: 2027 publisert mens 2026 er aktiv
print("\n=== Sesonggrensen i produksjonskjeden ===")
# Grensen laa fram til naa INDIREKTE i slaa_sammen() sin duplikatregel. Den
# gjorde to ting galt: oppdagelsen ble blind (alle 2027-rader kastet), og
# etter at kildene flippet ble 2027-datoer skrevet OG pushet for kjoringen
# ble rod. Naa staar grensen eksplisitt i kjeden.
import update_data as _ud
from reconcile_ny import (bare_aktiv_sesong as _bas, FeilSesong as _FS,
                          behold_eksisterende as _bh, rimelige_datoer as _rd2)

_par27 = sorted((h, b) for h in LAG26 for b in LAG26 if h != b)


def _sider27(res_aar="2026", mangler=0, res_har_resultat=True):
    """(resultater-HTML, terminliste-HTML): terminlisten er alltid 2027."""
    res = [_RAD_MAL.format(
        kl="played" if res_har_resultat else "upcoming",
        r=i // 8 + 1, h=h, b=b, dag=f"{1 + (i // 8) % 28:02d}.11",
        res=('<td class="schedule__match__item schedule__match__item--result">2 - 1</td>'
             if res_har_resultat else "")).replace(">2026<", f">{res_aar}<")
        for i, (h, b) in enumerate(_par27[:len(_par27) - mangler])]
    term = [_RAD_MAL.format(kl="upcoming", r=i // 8 + 1, h=h, b=b,
                            dag="05.04", res="").replace(">2026<", ">2027<")
            for i, (h, b) in enumerate(_par27)]
    return "<table>" + "".join(res) + "</table>", "<table>" + "".join(term) + "</table>"


_EKS26 = [{"home": h, "away": b, "date": f"2026-11-{1 + (i // 8) % 28:02d}",
           "time": "18:00", "round": i // 8 + 1, "hg": 2, "ag": 1, "src": "ntf"}
          for i, (h, b) in enumerate(_par27)]


def _hent(res_html, term_html, sb, naa=None):
    ekte_hent, ekte_rot = _ntf3.hent, _ntf3.ROT
    _ntf3.ROT = sb
    _ntf3.hent = lambda url, **kw: (res_html if url.endswith("resultater")
                                    else term_html)
    try:
        return _ntf3.fetch_all("eliteserien", log=lambda _s: None,
                               naa=naa or _NAA_DES)
    finally:
        _ntf3.hent, _ntf3.ROT = ekte_hent, ekte_rot


def _bit_for_bit(m):
    lagret = {(r["home"], r["away"]): (r["date"], r["time"], r["round"],
                                       r["hg"], r["ag"]) for r in _EKS26}
    return all(lagret.get((r["home"], r["away"]))
               == (r["date"], r["time"], r["round"], r["hg"], r["ag"])
               for r in m) and len(m) == len(_EKS26)


# --- 1) 240 ferdige 2026 + komplett publisert 2027
_sb27 = ny_sandkasse(LAG26)
_res, _term = _sider27()
_alle = _hent(_res, _term, _sb27)
sjekk("fetch_all ser BEGGE sesongene (480 rader)", len(_alle) == 480,
      str(len(_alle)))
_logg27 = []
_aktive, _ford = _bas(_alle, "2026", log=_logg27.append)
sjekk("sesonggrensen slipper bare 2026 gjennom", len(_aktive) == 240
      and all(r["date"].startswith("2026") for r in _aktive), str(len(_aktive)))
sjekk("og logger antall og år ÉN gang",
      len(_logg27) == 1 and "240" in _logg27[0] and "2027" in _logg27[0],
      str(_logg27))
_m1 = _rd2(_bh(_ud.reconcile(_aktive, [], [], [], log=lambda _s: None), _EKS26,
               log=lambda _s: None), _EKS26, "2026", log=lambda _s: None)[0]
sjekk("2026-dataene er bit for bit uendret", _bit_for_bit(_m1))
sjekk("ingen 2027-dato kommer inn",
      all(r["date"].startswith("2026") for r in _m1))
sjekk("ingen duplikatadvarsler lenger -- året er med i nøkkelen",
      not [1 for _r in _alle
           if sum(1 for _x in _alle if (_x["date"][:4], _x["home"], _x["away"])
                  == (_r["date"][:4], _r["home"], _r["away"])) > 1])

# --- 2) 239 aktive 2026-rader: 2027 skal ALDRI erstatte den manglende
_res2, _term2 = _sider27(mangler=1)
_aktive2, _ = _bas(_hent(_res2, _term2, _sb27), "2026", log=lambda _s: None)
sjekk("239 aktive rader går gjennom", len(_aktive2) == 239, str(len(_aktive2)))
_mangler_par = _par27[-1]
sjekk("og den manglende kampen er IKKE erstattet av 2027-raden",
      not [r for r in _aktive2
           if (r["home"], r["away"]) == _mangler_par], str(_mangler_par))
_m2 = _rd2(_bh(_ud.reconcile(_aktive2, [], [], [], log=lambda _s: None), _EKS26,
               log=lambda _s: None), _EKS26, "2026", log=lambda _s: None)[0]
sjekk("behold_eksisterende tar den tilbake med LAGRET 2026-dato",
      _bit_for_bit(_m2))

# --- 3) Bare 2027-rader mens aktiv er 2026
_res3, _term3 = _sider27(res_aar="2027")
_alle3 = _hent(_res3, _term3, _sb27)
sjekk("kildene viser bare 2027",
      {r["date"][:4] for r in _alle3} == {"2027"},
      str({r["date"][:4] for r in _alle3}))
try:
    _bas(_alle3, "2026", log=lambda _s: None)
    _kastet3 = None
except _FS as e:
    _kastet3 = str(e)
sjekk("sesonggrensen kaster FeilSesong", _kastet3 is not None)
sjekk("og sier hvilke år den fant",
      _kastet3 and "2027" in _kastet3 and "2026" in _kastet3, str(_kastet3))
sjekk("og at ingenting skrives", _kastet3 and "ingenting" in _kastet3.lower())

# --- 4) Samme etter 1. januar: fortsatt rødt, og byttets alarm har sin grunn
_sb28 = ny_sandkasse(LAG26)
_kode_jan = sesong.bytt(_sb28, date(2027, 1, 5), utfor=True,
                        log=lambda _s: None, ligaer=["eliteserien"])
sjekk("5. januar med ufrosset 2026: bytt() gir exit 1", _kode_jan == 1)
sjekk("og aktiv sesong er fortsatt 2026",
      sesong.aktiv_sesong(_sb28, "eliteserien") == "2026")
try:
    _bas(_hent(_res3, _term3, _sb28, naa=datetime(2027, 1, 5, tzinfo=timezone.utc)),
         "2026", log=lambda _s: None)
    _kastet4 = None
except _FS as e:
    _kastet4 = str(e)
sjekk("og sesonggrensen stopper databyggingen også i januar",
      _kastet4 is not None)

# --- Ordningen som gjor at ingenting KAN skrives: kontrollen ligger for
# write_json i kilden. Testen leser kildekoden, for det er en
# rekkefolge-invariant, ikke en verdi.
_kilde_ud = (ROT / "scripts" / "update_data.py").read_text(encoding="utf-8").splitlines()
_l_filter = next(i for i, l in enumerate(_kilde_ud) if "bare_aktiv_sesong(" in l and "import" not in l)
_l_skifte = next(i for i, l in enumerate(_kilde_ud) if 'DATOVAKT_BESKJED["sesongskifte_mangler"]' in l)
_l_write = next(i for i, l in enumerate(_kilde_ud) if "write_json(data_dir" in l)
sjekk("update_data: sesonggrensen ligger FØR write_json",
      _l_filter < _l_write, f"filter={_l_filter+1} write={_l_write+1}")
sjekk("update_data: sesongskifte_mangler ligger FØR write_json",
      _l_skifte < _l_write, f"skifte={_l_skifte+1} write={_l_write+1}")

_kilde_ob = (ROT / "scripts" / "obos_build_data.py").read_text(encoding="utf-8").splitlines()
_o_filter = next(i for i, l in enumerate(_kilde_ob) if "bare_aktiv_sesong(" in l and "import" not in l)
_o_skifte = next(i for i, l in enumerate(_kilde_ob) if 'DATOVAKT_BESKJED["sesongskifte_mangler"]' in l)
_o_write = next(i for i, l in enumerate(_kilde_ob) if "write_json(DATA" in l)
sjekk("obos_build_data: sesonggrensen ligger FØR write_json",
      _o_filter < _o_write, f"filter={_o_filter+1} write={_o_write+1}")
sjekk("obos_build_data: sesongskifte_mangler ligger FØR write_json",
      _o_skifte < _o_write, f"skifte={_o_skifte+1} write={_o_write+1}")

# ============ OBOS: ingen CSV-fallback som skjuler kildefeilen
print("\n=== OBOS: 0 aktive rader gir ikke CSV-fallback ===")
# Dagens except-blokk rundt fetch_all faller tilbake til CSV-en. Den er
# riktig naar KILDEN ER NEDE, men ikke naar den svarer med en annen sesong:
# da ville kjeden bygget et datasett som ser helt riktig ut, fra fasiten,
# og kildefeilen ville vaert usynlig.
import obos_build_data as _obd

_sb_obos = ny_sandkasse(LAG26)
_lag_obos = sorted(LIGAER["obos"]["lag"])
_par_obos = sorted((h, b) for h in _lag_obos for b in _lag_obos if h != b)

# En GYLDIG 2026-CSV -- reserven er altsaa i orden, og ville blitt brukt.
_csv_rader = ["sesong,runde,dato,tid,hjemme,borte,hjemmemaal,bortemaal"]
for _i, (_h, _b) in enumerate(_par_obos):
    _csv_rader.append(f"2026,{_i // 8 + 1},2026-11-{1 + (_i // 8) % 28:02d},"
                      f"18:00,{_h},{_b},2,1")
_csv_sti = _sb_obos / "obos" / "data" / "obos_2012-2026.csv"
_csv_sti.parent.mkdir(parents=True, exist_ok=True)
_csv_sti.write_text("\n".join(_csv_rader) + "\n", encoding="utf-8")

# Ligasiden viser BARE 2027.
_res_o = [_RAD_MAL.format(kl="played", r=i // 8 + 1, h=h, b=b, dag="05.04",
          res='<td class="schedule__match__item schedule__match__item--result">1 - 0</td>')
          .replace(">2026<", ">2027<").replace('alt="Eliteserien"', 'alt="OBOS-ligaen"')
          for i, (h, b) in enumerate(_par_obos)]
_term_o = [_RAD_MAL.format(kl="upcoming", r=i // 8 + 1, h=h, b=b, dag="20.04", res="")
           .replace(">2026<", ">2027<").replace('alt="Eliteserien"', 'alt="OBOS-ligaen"')
           for i, (h, b) in enumerate(_par_obos)]

_filer_for = {n: (_sb_obos / "obos" / "data" / n).read_bytes()
              for n in ("matches.json", "fixtures.json")}
_ekte = (_obd.ROOT, _obd.DATA, _obd.CSV_PATH, _ntf3.hent, _ntf3.ROT)
_obd.ROOT, _obd.DATA = _sb_obos, _sb_obos / "obos" / "data"
_obd.CSV_PATH = _csv_sti
_ntf3.ROT = _sb_obos
_ntf3.hent = lambda url, **kw: ("<table>" + "".join(_res_o) + "</table>"
                                if url.endswith("resultater")
                                else "<table>" + "".join(_term_o) + "</table>")
try:
    _obd.rows_for(log=lambda _s: None)
    _obos_kastet = None
except _FS as e:
    _obos_kastet = f"FeilSesong: {e}"
except SystemExit as e:
    _obos_kastet = f"SystemExit: {e}"
finally:
    _obd.ROOT, _obd.DATA, _obd.CSV_PATH, _ntf3.hent, _ntf3.ROT = _ekte
sjekk("rows_for() stopper i stedet for å bygge fra CSV-en",
      _obos_kastet is not None and "FeilSesong" in _obos_kastet,
      str(_obos_kastet))
sjekk("og eksisterende filer er bit for bit urørt",
      all((_sb_obos / "obos" / "data" / n).read_bytes() == b
          for n, b in _filer_for.items()))

# ============ obos_results: et 2027-resultat paa en utsatt 2026-kamp
print("\n=== obos_results: utsatt 2026-kamp, 2027-resultat på ligasiden ===")
# Den verste veien inn, og den var uvoktet: ligaside_results() nokler paa
# (hjemme, borte) uansett sesong, decide() lar ligasiden ALENE publisere, og
# rows tar dato og runde fra VAR egen terminliste. Et 2027-resultat ville
# altsaa blitt publisert som resultatet paa 2026-kampen, uten at noe saa
# galt ut -- og behold_eksisterende() holder et publisert resultat for godt.
# Rekkevidden er en UTSATT kamp: decide() hopper over alt som alt er
# publisert, men en kamp uten resultat ville fatt neste sesongs.
import obos_results as _obr

_sb_res = ny_sandkasse(LAG26)
_d_res = _sb_res / "obos" / "data"
_d_res.mkdir(parents=True, exist_ok=True)
_utsatt = _par_obos[-1]

# Terminlisten: hele 2026. Publisert: alt UNNTATT den utsatte kampen.
_csv_res = ["sesong,runde,dato,tid,hjemme,borte,hjemmemaal,bortemaal"]
for _i, (_h, _b) in enumerate(_par_obos):
    _csv_res.append(f"2026,{_i // 8 + 1},2026-11-{1 + (_i // 8) % 28:02d},"
                    f"18:00,{_h},{_b},2,1")
(_d_res / "obos_2012-2026.csv").write_text("\n".join(_csv_res) + "\n",
                                           encoding="utf-8")
_publisert = [{"date": f"2026-11-{1 + (_i // 8) % 28:02d}", "time": "18:00",
               "round": _i // 8 + 1, "home": _h, "away": _b, "hg": 2, "ag": 1}
              for _i, (_h, _b) in enumerate(_par_obos) if (_h, _b) != _utsatt]
(_d_res / "matches.json").write_text(_json.dumps(_publisert, indent=1) + "\n",
                                     encoding="utf-8")
_matches_for = (_d_res / "matches.json").read_bytes()
sjekk("den utsatte kampen er IKKE publisert fra før",
      len(_publisert) == len(_par_obos) - 1)

# Ligasiden viser BARE 2027 -- inkludert et resultat for det utsatte lagparet.
_ekte_res = (_obr.ROOT, _obr.DATA, _obr.CSV_PATH, _obr.MATCHES, _obr.STATE,
             _ntf3.hent, _ntf3.ROT)
_obr.ROOT, _obr.DATA = _sb_res, _d_res
_obr.CSV_PATH = _d_res / "obos_2012-2026.csv"
_obr.MATCHES, _obr.STATE = _d_res / "matches.json", _d_res / "results_state.json"
_ntf3.ROT = _sb_res
_ntf3.hent = lambda url, **kw: ("<table>" + "".join(_res_o) + "</table>"
                                if url.endswith("resultater")
                                else "<table>" + "".join(_term_o) + "</table>")
try:
    _obr.offisielle_resultater()
    _res_kastet = None
except _FS as e:
    _res_kastet = str(e)
finally:
    (_obr.ROOT, _obr.DATA, _obr.CSV_PATH, _obr.MATCHES, _obr.STATE,
     _ntf3.hent, _ntf3.ROT) = _ekte_res
sjekk("offisielle_resultater() kaster FeilSesong i stedet for å levere 2027-resultater",
      _res_kastet is not None, str(_res_kastet))
sjekk("den returnerer altså IKKE {} -- da ville Wikipedia skjult kildefeilen",
      _res_kastet is not None)
sjekk("ingenting er publisert på den utsatte kampen",
      (_d_res / "matches.json").read_bytes() == _matches_for)
sjekk("og results_state.json ble aldri skrevet",
      not (_d_res / "results_state.json").exists())

# Rekkefolgen i kilden: stoppet maa ligge for begge skrivingene.
_kilde_or = (ROT / "scripts" / "obos_results.py").read_text(encoding="utf-8").splitlines()
_r_filter = next(i for i, l in enumerate(_kilde_or) if "bare_aktiv_sesong(" in l and "import" not in l)
_r_state = next(i for i, l in enumerate(_kilde_or) if "STATE.write_text" in l)
_r_match = next(i for i, l in enumerate(_kilde_or) if "MATCHES.write_text" in l)
sjekk("obos_results: sesonggrensen ligger FØR results_state.json",
      _r_filter < _r_state, f"filter={_r_filter+1} state={_r_state+1}")
sjekk("obos_results: og FØR matches.json",
      _r_filter < _r_match, f"filter={_r_filter+1} matches={_r_match+1}")
sjekk("obos_results har nå frysevakten de to andre kjedene har hatt",
      any("er_frosset" in l for l in _kilde_or))

# ============ Oppdagelsen: den som var blind
print("\n=== Oppdagelsen ser 2027 gjennom fetch_all ===")
# Med noekkelen (hjemme, borte) kastet slaa_sammen ALLE 240 2027-radene, og
# oppdag_sesong fant 0. Sesongen ble aldri "klar", og bytt() kunne aldri
# bytte 1. januar -- hele det selvkjorende sesongskiftet sto paa en
# duplikatregel som slo det av.
_sb_opp = ny_sandkasse(LAG26)
_res_opp, _term_opp = _sider27()
_alle_opp = _hent(_res_opp, _term_opp, _sb_opp)
_n2027 = [r for r in _alle_opp if (r.get("date") or "").startswith("2027")]
sjekk("fetch_all gir oppdagelsen alle 240 2027-kampene",
      len(_n2027) == 240, str(len(_n2027)))
_ok_opp, _funn_opp = sesong.valider(_n2027, "2027")
sjekk("og de validerer som en hel sesong", _ok_opp,
      str([t for a, t in _funn_opp if a == "feil"]))
sesong.oppdag(_sb_opp, "eliteserien", "2027", _n2027, log=lambda _s: None)
_blokk_opp = sesong.les(_sb_opp)["ligaer"]["eliteserien"]["sesonger"].get("2027", {})
sjekk("oppdag() registrerer 2027 som «klar»",
      _blokk_opp.get("status") == "klar", str(_blokk_opp.get("status")))
sjekk("og aktiv sesong er fortsatt 2026 til 1. januar",
      sesong.aktiv_sesong(_sb_opp, "eliteserien") == "2026")

# ============ Workflow: sesongmaskineriet kjores selv om databyggingen feiler
print("\n=== Workflow: byttets alarm nås selv om databyggingen feiler ===")
# Uten always() ble Sesongskifte SKIPPED naar databygging-steget feilet, og
# da utloses ikke sluttsteget som gjor kjoringen rod paa byttets alarm -- et
# hoppet steg har outcome "skipped", ikke "failure". Verre: byttet ville
# aldri kjort, altsaa vranglaas 1. januar.
import yaml as _yaml
for _wf, _byggsteg in (("update-data", "Kjør oppdateringsscript"),
                       ("obos-results", "Bygg tabell og modell på nytt")):
    _d = _yaml.safe_load((ROT / ".github" / "workflows" / f"{_wf}.yml")
                         .read_text(encoding="utf-8"))
    # Alle jobbene: obos-results har en egen klokkejobb foran den som bygger.
    _steg = {(s.get("name") or ""): s for j in _d["jobs"].values() for s in j.get("steps", [])}
    _bygg = [n for n in _steg if n.startswith(_byggsteg)]
    sjekk(f"{_wf}: databygging-steget finnes", bool(_bygg), str(_byggsteg))
    for _navn in ("Se etter neste sesongs terminliste", "Frys sesongen hvis den er ferdig",
                  "Sesongskifte"):
        _treff = [n for n in _steg if n.startswith(_navn)]
        sjekk(f"{_wf}: «{_navn[:28]}» kjører også når databyggingen feiler",
              _treff and "always()" in str(_steg[_treff[0]].get("if", "")),
              str(_treff and _steg[_treff[0]].get("if")))
    _rod = [n for n in _steg if "rød hvis sesongskiftet" in n]
    sjekk(f"{_wf}: sluttsteget gjør kjøringen rød på byttets alarm",
          _rod and "steps.sesongskifte.outcome == 'failure'" in str(_steg[_rod[0]]["if"])
          and "always()" in str(_steg[_rod[0]]["if"]),
          str(_rod and _steg[_rod[0]].get("if")))

print("\n=== Frysingen finner les_side.js (8.12.2026) ===")
# frys_sesong.py og sjekk_frosset.py kalte scripts/les_side.js, som aldri har
# funnets (fila lå i tests/kilder/). Testene over erstatter lesingen, så det
# ble ikke sett. Her fanges kallet: skriptet node får, skal finnes.
import subprocess as _sub_ls, os as _os_ls
_ls_kall = []
_ls_ekte_run = frys_sesong.kjor_med_frist
def _ls_falsk_run(cmd, *a, **kw):
    _ls_kall.append(list(cmd))
    Path(cmd[4]).write_text(json.dumps({"rader": [["1", "Lag"]], "tittel": "t"}), encoding="utf-8")
    return _sub_ls.CompletedProcess(cmd, 0, "", "")
_ls_d = Path(tempfile.mkdtemp(prefix="les_side_"))
frys_sesong.kjor_med_frist = _ls_falsk_run
try:
    frys_sesong.les_side(_ls_d, "eliteserien/", _ls_d / "ut.json")
finally:
    frys_sesong.kjor_med_frist = _ls_ekte_run
_ls_skript = Path(_ls_kall[0][1]) if _ls_kall else None
sjekk("frys_sesong.les_side kaller et les_side.js som finnes",
      _ls_skript is not None and _ls_skript.name == "les_side.js" and _ls_skript.is_file(), str(_ls_skript))
# sjekk_frosset.py kjøres som i workflowene, med en falsk node i PATH som
# logger skriptet og skriver tilbake kontraktens rader.
_ls_rot = _ls_d / "rot"; (_ls_rot / "eliteserien" / "2026" / "data").mkdir(parents=True)
_ls_rad = [str(i) for i in range(12)]
(_ls_rot / "eliteserien" / "2026" / "data" / "frosset.json").write_text(
    json.dumps({"frosset_at": "2026-12-27T00:00:00+00:00", "rader": [_ls_rad]}), encoding="utf-8")
_ls_bin = _ls_d / "bin"; _ls_bin.mkdir()
(_ls_bin / "node").write_text(f"""#!/bin/sh
echo "$1" > "{_ls_d}/skript"
printf '%s' '{json.dumps({"rader": [_ls_rad]})}' > "$4"
""")
(_ls_bin / "node").chmod(0o755)
_ls_sjekk_json = ROT / "scripts" / "_sjekk.json"
_ls_fantes = _ls_sjekk_json.exists()
_ls_foer = _ls_sjekk_json.read_bytes() if _ls_fantes else None
_r = _sub_ls.run([sys.executable, str(ROT / "scripts" / "sjekk_frosset.py"), str(_ls_rot), "eliteserien", "2026"],
                 env={**_os_ls.environ, "PATH": f"{_ls_bin}:{_os_ls.environ['PATH']}"}, capture_output=True, text=True)
# Mellomfila sjekk_frosset skriver i scripts/: fjernes, eller settes tilbake
# slik den var (reviewer 8.12.: en ekte _sjekk.json ble overskrevet).
if not _ls_fantes and _ls_sjekk_json.exists():
    _ls_sjekk_json.unlink()
elif _ls_fantes:
    _ls_sjekk_json.write_bytes(_ls_foer)
_ls_skript2 = Path((_ls_d / "skript").read_text().strip()) if (_ls_d / "skript").exists() else None
sjekk("sjekk_frosset.py kaller et les_side.js som finnes, og kontrakten består",
      _ls_skript2 is not None and _ls_skript2.name == "les_side.js" and _ls_skript2.is_file() and _r.returncode == 0,
      f"{_ls_skript2} kode {_r.returncode} {(_r.stdout + _r.stderr)[-200:]}")
shutil.rmtree(_ls_d, ignore_errors=True)
sjekk("testen etterlater scripts/_sjekk.json slik den var",
      (_ls_sjekk_json.read_bytes() == _ls_foer) if _ls_fantes else not _ls_sjekk_json.exists())
# les_side.js lastes med ekte node (require-stien til chrome_valg.js): uten
# argumenter skal den svare med bruksteksten og kode 2, ikke en modulfeil.
_r = _sub_ls.run(["node", str(ROT / "scripts" / "les_side.js")], capture_output=True, text=True)
sjekk("scripts/les_side.js lastes uten modulfeil (uten argumenter: bruksteksten, kode 2)",
      _r.returncode == 2 and "bruk:" in _r.stderr, f"kode {_r.returncode} {_r.stderr[-200:]}")

print("\n=== Frysingen hele veien, som i CI (22.12.2026) ===")
# Testene over simulerer selve frysingen (frys() kopierer filene selv). Derfor
# ble det ikke sett at OBOS aldri ble frosset: i CI fant les_side.js ikke
# puppeteer-core (NODE_PATH manglet i steget), main_frys stoppet på en
# udefinert naa, og lagringen tok ikke med <liga>/<sesong>/ eller
# data/sesonger.json. Her kjøres hvert ledd som det kjøres i workflowen.
import os as _os_fh, subprocess as _sub_fh, time as _tid_fh
_fh = Path(tempfile.mkdtemp(prefix="frys_hele_"))
shutil.copytree(ROT / "obos", _fh / "obos",
                ignore=lambda _d, _n: [x for x in _n if x.isdigit()])
def _fh_avtrykk():
    return {n: ((ROT / "scripts" / n).stat().st_mtime_ns if (ROT / "scripts" / n).exists() else None)
            for n in ("_foer.json", "_etter.json")}
_fh_skr = _fh_avtrykk()
_r = _sub_fh.run([sys.executable, str(ROT / "scripts" / "frys_sesong.py"), str(_fh), "obos", "2026",
                  "--uten-sperre"], capture_output=True, text=True, timeout=600)
_k = _fh / "obos" / "2026" / "data" / "frosset.json"
_kd = json.loads(_k.read_text(encoding="utf-8")) if _k.exists() else {}
sjekk("ekte frysing av OBOS (Chrome): kode 0 og frosset.json med 16 rader og tidspunkt",
      _r.returncode == 0 and len(_kd.get("rader") or []) == 16 and bool(_kd.get("frosset_at")),
      f"kode {_r.returncode} {(_r.stdout + _r.stderr)[-300:]}")
_r2 = _sub_fh.run([sys.executable, str(ROT / "scripts" / "sjekk_frosset.py"), str(_fh), "obos", "2026"],
                  capture_output=True, text=True, timeout=600)
sjekk("den frosne OBOS-siden består kontrakten (sjekk_frosset.py)", _r2.returncode == 0,
      f"kode {_r2.returncode} {(_r2.stdout + _r2.stderr)[-300:]}")
sjekk("frysingen skriver ikke mellomfiler i scripts/",
      _fh_avtrykk() == _fh_skr, f"{_fh_skr} -> {_fh_avtrykk()}")
shutil.rmtree(_fh, ignore_errors=True)

# Tidsavbrudd: henger Chrome, skal lesingen gi opp, ikke vente til jobben dør.
_ta = Path(tempfile.mkdtemp(prefix="frys_tid_")); (_ta / "bin").mkdir()
# node starter et barn (som Chrome) og henger; barnet skriver pid-fila.
(_ta / "bin" / "node").write_text(f"#!/bin/sh\nsleep 25 &\necho $! >> {_ta}/barn\nsleep 20\n")
(_ta / "bin" / "node").chmod(0o755)
def _ta_barn_lever():
    ut = []
    for l in ((_ta / "barn").read_text().split() if (_ta / "barn").exists() else []):
        try: _os_fh.kill(int(l), 0); ut.append(l)
        except OSError: pass
    return ut
_ta_env = {"PATH": f"{_ta / 'bin'}:{_os_fh.environ['PATH']}", "LES_SIDE_TIMEOUT": "2"}
with _vern.miljo(**_ta_env):
    _t0 = _tid_fh.monotonic()
    try:
        frys_sesong.les_side(_ta, "obos/", _ta / "ut.json"); _ta_feil = ""
    except Exception as e:
        _ta_feil = f"{type(e).__name__}: {e}"
    _ta_s = _tid_fh.monotonic() - _t0
sjekk("frys_sesong.les_side gir opp etter LES_SIDE_TIMEOUT (henger node)",
      _ta_s < 10 and "tidsavbrudd" in _ta_feil, f"{_ta_s:.1f} s, {_ta_feil[:120]}")
_tid_fh.sleep(0.5)
sjekk("og stopper barneprosessene til node (Chrome blir ikke liggende)",
      bool((_ta / "barn").exists()) and not _ta_barn_lever(), str(_ta_barn_lever()))
# Avbrytes Python (Ctrl-C, eller Actions ved timeout-minutes), skal node og
# barna stoppes også, ikke bli liggende som foreldreløse.
(_ta / "barn").unlink(missing_ok=True)
_ta_py = _sub_fh.Popen([sys.executable, "-c",
    # Vanlig SIGINT-håndtering: under nohup (for_push) arves «ignorer SIGINT».
    f"import signal, sys; signal.signal(signal.SIGINT, signal.default_int_handler); "
    f"sys.path.insert(0, {str(ROT / 'scripts')!r}); import frys_sesong; "
    f"frys_sesong.les_side({str(_ta)!r}, 'obos/', {str(_ta / 'ut.json')!r})"],
    env={**_os_fh.environ, **_ta_env, "LES_SIDE_TIMEOUT": "30"},
    stdout=_sub_fh.DEVNULL, stderr=_sub_fh.DEVNULL)
for _i in range(50):
    if (_ta / "barn").exists(): break
    _tid_fh.sleep(0.1)
_tid_fh.sleep(0.3)
import signal as _sig_fh
_ta_py.send_signal(_sig_fh.SIGINT)
try: _ta_py.wait(timeout=10)
except _sub_fh.TimeoutExpired: _ta_py.kill()
_tid_fh.sleep(0.5)
_ta_rest = _ta_barn_lever()
sjekk("avbrytes frysingen (SIGINT), stoppes også node og barna",
      bool((_ta / "barn").exists()) and not _ta_rest, str(_ta_rest))
for _pid in _ta_rest:
    try: _os_fh.kill(int(_pid), 9)
    except OSError: pass
(_ta / "obos" / "2026" / "data").mkdir(parents=True)
(_ta / "obos" / "2026" / "data" / "frosset.json").write_text(
    json.dumps({"frosset_at": "x", "rader": [["1"]]}), encoding="utf-8")
_t0 = _tid_fh.monotonic()
_r = _sub_fh.run([sys.executable, str(ROT / "scripts" / "sjekk_frosset.py"), str(_ta), "obos", "2026"],
                 capture_output=True, text=True, timeout=60, env={**_os_fh.environ, **_ta_env})
_ta_s = _tid_fh.monotonic() - _t0
sjekk("sjekk_frosset.py gir opp etter LES_SIDE_TIMEOUT (henger node)",
      _ta_s < 10 and _r.returncode == 1 and "tidsavbrudd" in _r.stderr, f"{_ta_s:.1f} s, {_r.stderr[-120:]}")
_tid_fh.sleep(0.5)
sjekk("og sjekk_frosset.py stopper barneprosessene til node", not _ta_barn_lever(), str(_ta_barn_lever()))
shutil.rmtree(_ta, ignore_errors=True)

# Stegene i workflowene kjøres i bash -e i en sandkasse, med falsk npm, python3
# og git i PATH. Frysesteget skal installere puppeteer-core der NODE_PATH peker,
# og lagringen skal ta med den frosne mappa og sesongregisteret.
for _wf, _liga, _lagre in (("update-data", "eliteserien", "Committer og pusher"),
                           ("obos-results", "obos", "Lagre hvis noe endret")):
    _d = _yaml.safe_load((ROT / ".github" / "workflows" / f"{_wf}.yml").read_text(encoding="utf-8"))
    _steg = {(s.get("name") or ""): s for j in _d["jobs"].values() for s in j.get("steps", [])}
    _fs = next(s for n, s in _steg.items() if n.startswith("Frys sesongen"))
    _ls = next(s for n, s in _steg.items() if n.startswith(_lagre))
    sjekk(f"{_wf}: frysesteget har timeout-minutes (høyst 15)",
          0 < int(_fs.get("timeout-minutes") or 0) <= 15, str(_fs.get("timeout-minutes")))
    # To lesinger med frys_sesong sin standardfrist, pluss npm og kopiering,
    # skal rekke å gi opp i skriptet før Actions dreper steget.
    _frist = float(dict(_fs.get("env") or {}).get("LES_SIDE_TIMEOUT") or 300)
    sjekk(f"{_wf}: steget rekker to lesinger med tidsavbrudd (2 x {_frist:g} s + 120 s)",
          int(_fs.get("timeout-minutes") or 0) * 60 >= 2 * _frist + 120, f"{_fs.get('timeout-minutes')} min")
    _sb = Path(tempfile.mkdtemp(prefix="wf_steg_")); _bin = _sb / "bin"; _bin.mkdir()
    _logg = _sb / "logg"
    (_bin / "npm").write_text(f"""#!/bin/sh
p=""; while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && p="$2"; shift; done
[ -n "$FALSK_NPM_FEIL" ] && {{ echo "npm feilet" >> "{_logg}"; exit 1; }}
mkdir -p "$p/node_modules/puppeteer-core"; echo "npm $p" >> "{_logg}"
""")
    (_bin / "python3").write_text(f"""#!/bin/sh
if [ -n "$NODE_PATH" ] && [ -d "$NODE_PATH/puppeteer-core" ]; then echo "py pp-ok $*" >> "{_logg}"
else echo "py pp-mangler NODE_PATH=$NODE_PATH $*" >> "{_logg}"; fi
echo "chrome=${{CHROME_PATH-ikke-eksportert}}" >> "{_logg}"
exit ${{FALSK_KODE:-0}}
""")
    (_bin / "google-chrome").write_text("#!/bin/sh\nexit 0\n")
    (_bin / "git").write_text(f"""#!/bin/sh
echo "git $*" >> "{_logg}"
[ "$1 $2" = "diff --cached" ] && exit 1
exit 0
""")
    for _f in ("npm", "python3", "git", "google-chrome"): (_bin / _f).chmod(0o755)
    _arb = _sb / "arb"; (_arb / "scripts").mkdir(parents=True)
    (_arb / "scripts" / "push_med_rebase.sh").write_text("exit 0\n")
    (_arb / _liga / "2026" / "data").mkdir(parents=True)
    (_arb / _liga / "2026" / "data" / "frosset.json").write_text("{}")
    (_arb / "data").mkdir(); (_arb / "data" / "sesonger.json").write_text("{}")
    _env = {**_os_fh.environ, "PATH": f"{_bin}:{_os_fh.environ['PATH']}",
            "RUNNER_TEMP": str(_sb / "runner"), "GITHUB_REF_NAME": "main"}
    # Testprosessen har selv NODE_PATH (for_push): runneren har den ikke.
    for _v in ("NODE_PATH", "TABELLKALKULATOR_PP", "CHROME_PATH"): _env.pop(_v, None)
    _r = _sub_fh.run(["bash", "-e", "-c", _fs["run"]], cwd=_arb, env=_env, capture_output=True, text=True, timeout=60)
    _l = _logg.read_text() if _logg.exists() else ""
    sjekk(f"{_wf}: frysesteget kjører frys_sesong.py med puppeteer-core i NODE_PATH",
          _r.returncode == 0 and "py pp-ok" in _l and "frys_sesong.py" in _l, f"kode {_r.returncode} {_l[-200:]} {_r.stderr[-200:]}")
    sjekk(f"{_wf}: frysesteget eksporterer CHROME_PATH til frys_sesong.py",
          f"chrome={_bin / 'google-chrome'}" in _l, _l[-200:])
    # En npm-feil skal ikke gjøre kjøringen rød når det ikke er noe å fryse
    # (kode 3) eller alt er frosset (kode 0). Skal det fryses, feiler
    # lesingen selv (kode 1) og gir rødt der.
    for _kode, _rodt in ((3, False), (0, False), (1, True)):
        _r = _sub_fh.run(["bash", "-e", "-c", _fs["run"]], cwd=_arb,
                         env={**_env, "FALSK_KODE": str(_kode), "FALSK_NPM_FEIL": "1"},
                         capture_output=True, text=True, timeout=60)
        sjekk(f"{_wf}: npm feiler, frysingen gir {_kode}: {'rødt' if _rodt else 'grønt'} steg",
              (_r.returncode != 0) == _rodt, f"steget ga {_r.returncode} {_r.stderr[-120:]}")
    _logg.unlink(missing_ok=True)
    _r = _sub_fh.run(["bash", "-e", "-c", _ls["run"]], cwd=_arb, env=_env, capture_output=True, text=True, timeout=60)
    _adds = [l.split()[2:] for l in (_logg.read_text() if _logg.exists() else "").splitlines() if l.startswith("git add")]
    _lagt = {a for x in _adds for a in x}
    sjekk(f"{_wf}: lagringen tar med {_liga}/2026/ og data/sesonger.json",
          _r.returncode == 0 and any(a.rstrip("/") == f"{_liga}/2026" for a in _lagt) and "data/sesonger.json" in _lagt,
          f"kode {_r.returncode} {sorted(a for a in _lagt if '2026' in a or 'sesong' in a)} {_r.stderr[-200:]}")
    # En .ny-mappe fra en avbrutt frysing skal aldri med i en commit.
    (_arb / _liga / "2026.ny" / "data").mkdir(parents=True)
    (_arb / _liga / "2026.ny" / "data" / "frosset.json").write_text("{}")
    _logg.unlink(missing_ok=True)
    _sub_fh.run(["bash", "-e", "-c", _ls["run"]], cwd=_arb, env=_env, capture_output=True, text=True, timeout=60)
    _lagt = {a for l in (_logg.read_text() if _logg.exists() else "").splitlines() if l.startswith("git add")
             for a in l.split()[2:]}
    sjekk(f"{_wf}: lagringen tar aldri med {_liga}/2026.ny/", not [a for a in _lagt if ".ny" in a], str(sorted(_lagt))[:200])
    shutil.rmtree(_arb / _liga / "2026.ny")
    # Frysesteget: 3 (ikke ferdig ennå) og 0 er grønt, alt annet rødt.
    for _kode, _rodt in ((0, False), (3, False), (1, True), (2, True)):
        _r = _sub_fh.run(["bash", "-e", "-c", _fs["run"]], cwd=_arb, env={**_env, "FALSK_KODE": str(_kode)},
                         capture_output=True, text=True, timeout=60)
        sjekk(f"{_wf}: frysingen med kode {_kode} gir {'rødt' if _rodt else 'grønt'} steg",
              (_r.returncode != 0) == _rodt, f"steget ga {_r.returncode}")
    _rs = [s_ for n, s_ in _steg.items() if "rød hvis frysingen" in n]
    _rr = _sub_fh.run(["bash", "-e", "-c", _rs[0]["run"]], capture_output=True, text=True) if _rs else None
    sjekk(f"{_wf}: et eget steg gjør kjøringen rød når frysingen feilet",
          bool(_rs) and "steps.frys.outcome == 'failure'" in str(_rs[0].get("if")) and "always()" in str(_rs[0].get("if"))
          and _rr.returncode != 0, str(_rs and _rs[0].get("if")))
    shutil.rmtree(_arb / _liga / "2026"); (_logg).unlink(missing_ok=True)
    _r = _sub_fh.run(["bash", "-e", "-c", _ls["run"]], cwd=_arb, env=_env, capture_output=True, text=True, timeout=60)
    sjekk(f"{_wf}: lagringen går også uten frossen mappe", _r.returncode == 0, _r.stderr[-200:])
    shutil.rmtree(_sb, ignore_errors=True)

print("\n=== Frysingen: avvik, ny frysing og halv frysing (funn 22.12., venter på ja) ===")
# les_side byttes ut: første lesing er den levende siden, andre den frosne.
def _ff_sb():
    d = Path(tempfile.mkdtemp(prefix="frys_funn_"))
    (d / "obos" / "data").mkdir(parents=True)
    (d / "obos" / "index.html").write_text("<p>levende</p>")
    for f in ("matches.json", "fixtures.json", "model.json"):
        (d / "obos" / "data" / f).write_text("[]")
    return d
_ff_rad = {"hoder": ["#", "Lag"], "rader": [["1", "Bryne"]], "tittel": "t", "feil": []}
_ff_ekte = frys_sesong.les_side
def _ff_les(svar):
    kø = list(svar)
    def les(rot, sti, ut):
        x = kø.pop(0)
        if isinstance(x, Exception): raise x
        return x
    return les
# 1) Avvik mellom levende og frossen side: kode 1, og INGEN frosset.json
_d = _ff_sb()
frys_sesong.les_side = _ff_les([_ff_rad, {**_ff_rad, "rader": [["1", "Moss"]]}])
try: _k1 = frys_sesong.main_frys(_d, "obos", "2026", log=lambda _s: None)
finally: frys_sesong.les_side = _ff_ekte
sjekk("frysing med avvik: kode 1 og ingen frosset.json (sesongen regnes ikke som frosset)",
      _k1 == 1 and not (_d / "obos" / "2026" / "data" / "frosset.json").exists()
      and not sesong.er_frosset(_d, "obos", "2026"), f"kode {_k1}")
sjekk("og verken obos/2026/ eller obos/2026.ny/ ligger igjen",
      not (_d / "obos" / "2026").exists() and not (_d / "obos" / "2026.ny").exists(),
      str(sorted(x.name for x in (_d / "obos").iterdir())))
_d = _ff_sb()
frys_sesong.les_side = _ff_les([_ff_rad, {**_ff_rad, "feil": ["TypeError: x"]}])
try: _k1b = frys_sesong.main_frys(_d, "obos", "2026", log=lambda _s: None)
finally: frys_sesong.les_side = _ff_ekte
sjekk("frysing med JS-feil på den frosne siden: kode 1 og ingen frosset.json",
      _k1b == 1 and not (_d / "obos" / "2026" / "data" / "frosset.json").exists(), f"kode {_k1b}")
# 3) Andre lesing feiler: ingen halv mappe igjen
_d = _ff_sb()
frys_sesong.les_side = _ff_les([_ff_rad, RuntimeError("kunne ikke lese siden: tidsavbrudd")])
try:
    try: frys_sesong.main_frys(_d, "obos", "2026", log=lambda _s: None)
    except Exception: pass
finally: frys_sesong.les_side = _ff_ekte
sjekk("feiler den andre lesingen, ligger ingen obos/2026/ eller 2026.ny/ igjen",
      not (_d / "obos" / "2026").exists() and not (_d / "obos" / "2026.ny").exists(),
      str(sorted(p.name for p in (_d / "obos" / "2026").rglob("*"))[:5]) if (_d / "obos" / "2026").exists() else "")
# 2) En frosset sesong fryses ikke på nytt av den daglige kjøringen
_d = _ff_sb()
frys_sesong.les_side = _ff_les([_ff_rad, _ff_rad])
try: frys_sesong.main_frys(_d, "obos", "2026", log=lambda _s: None)
finally: frys_sesong.les_side = _ff_ekte
_k = _d / "obos" / "2026" / "data" / "frosset.json"; _k_foer = _k.read_bytes() if _k.exists() else b""
(_d / "obos" / "index.html").write_text("<p>ny kode etter frysingen</p>")
_ekte_ikke_ferdig = frys_sesong.ikke_ferdig
frys_sesong.ikke_ferdig = lambda *a, **k: []          # sperren slipper (siste_like fra frysedagen)
frys_sesong.les_side = _ff_les([_ff_rad, _ff_rad])
_ekte_argv = sys.argv
sys.argv = ["frys_sesong.py", str(_d), "obos", "2026"]
try:
    import contextlib as _cl, io as _io
    with _cl.redirect_stdout(_io.StringIO()), _cl.redirect_stderr(_io.StringIO()):
        _k2 = frys_sesong.main()
finally:
    sys.argv, frys_sesong.les_side, frys_sesong.ikke_ferdig = _ekte_argv, _ff_ekte, _ekte_ikke_ferdig
sjekk("en frosset sesong fryses ikke på nytt (index.html og frosset.json urørt, kode 0)",
      _k2 == 0 and (_d / "obos" / "2026" / "index.html").read_text() == "<p>levende</p>"
      and _k.exists() and _k.read_bytes() == _k_foer, f"kode {_k2}")

# frosset.json skrives sist, etter flyttingen til obos/2026/
_d = _ff_sb()
_ff_flytt = []
_ekte_flytt = getattr(frys_sesong, "_flytt", None)
def _ff_logg_flytt(fra, til):
    _ff_flytt.append((Path(fra).name, Path(til).name, sorted(str(x.relative_to(_d)) for x in _d.rglob("frosset.json"))))
    return _ekte_flytt(fra, til)
frys_sesong._flytt = _ff_logg_flytt
frys_sesong.les_side = _ff_les([_ff_rad, _ff_rad])
try: _k5 = frys_sesong.main_frys(_d, "obos", "2026", log=lambda _s: None)
finally:
    frys_sesong.les_side = _ff_ekte
    if _ekte_flytt: frys_sesong._flytt = _ekte_flytt
    else: del frys_sesong._flytt
sjekk("kopien flyttes fra 2026.ny til 2026 før frosset.json finnes, og frosset.json står der etterpå",
      _k5 == 0 and ("2026.ny", "2026", []) in _ff_flytt and not any(f for _a, _b, f in _ff_flytt)
      and (_d / "obos" / "2026" / "data" / "frosset.json").exists(), f"kode {_k5} {_ff_flytt}")
# En 2026.ny fra en avbrutt kjøring ryddes før neste forsøk
_d = _ff_sb()
(_d / "obos" / "2026.ny" / "data").mkdir(parents=True)
(_d / "obos" / "2026.ny" / "rest.txt").write_text("fra en avbrutt kjøring")
frys_sesong.les_side = _ff_les([_ff_rad, _ff_rad])
try: _k6 = frys_sesong.main_frys(_d, "obos", "2026", log=lambda _s: None)
finally: frys_sesong.les_side = _ff_ekte
sjekk("en gammel 2026.ny ryddes: ingen rest.txt i 2026/, og 2026.ny er borte",
      _k6 == 0 and not (_d / "obos" / "2026" / "rest.txt").exists() and not (_d / "obos" / "2026.ny").exists(),
      f"kode {_k6} {sorted(x.name for x in (_d / 'obos').iterdir())}")
# Etter tining fryses det på nytt, og tint.json følger med
_d = _ff_sb()
frys_sesong.les_side = _ff_les([_ff_rad, _ff_rad, _ff_rad, _ff_rad])
try:
    frys_sesong.main_frys(_d, "obos", "2026", log=lambda _s: None)
    frys_sesong.tin(_d, "obos", "2026", "Kamp dømt 3-0 etter protest", log=lambda _s: None)
    _k7 = frys_sesong.main_frys(_d, "obos", "2026", log=lambda _s: None)
finally: frys_sesong.les_side = _ff_ekte
sjekk("ny frysing etter tining beholder tint.json og skriver frosset.json",
      _k7 == 0 and (_d / "obos" / "2026" / "data" / "tint.json").exists()
      and (_d / "obos" / "2026" / "data" / "frosset.json").exists(), f"kode {_k7}")
# .ny kan aldri committes: .gitignore stenger den ute, ikke den frosne mappa
_gi = [_sub_fh.run(["git", "check-ignore", "-q", x], cwd=ROT).returncode
       for x in ("obos/2026.ny/data/frosset.json", "eliteserien/2026.ny/index.html", "obos/2026/data/frosset.json")]
sjekk(".gitignore stenger ute <liga>/<år>.ny/, men ikke <liga>/<år>/", _gi == [0, 0, 1], str(_gi))
# Livstegnet: en feilet frysing får sin egen kategori
import livstegn as _lt
_kat = _lt.hva_feilet("failure", {"frys": {"outcome": "failure"}}, {})
sjekk("livstegn: rød kjøring med feilet frysing får kategorien «frysing feilet»",
      bool(_kat) and _kat[0] == "frysing feilet", str(_kat))

print("\n=== Ligasiden viser 2027 med opprykkslag (lagret HTML 22.12.2026) ===")
# NTF kan legge 2027 ut på ligasiden når som helst. Terminlisten bygges her av
# den lagrede resultatsiden (240 ekte rader), med året 2027, uten resultat, og
# to lag byttet ut som i NFFs oppsett 22.12.2026. Før rettingen kastet tolkeren
# EsDataError på første ukjente lag, hentingsloggen fikk «feil» for
# ntf-terminliste, og kildevakten (hentelogg.sjekk, i hver kjøring) ble rød
# etter tre feil på rad: i hver kjøring, også etter frysingen, fordi
# oppdagelsen henter ligasiden hver dag.
import gzip as _gz_l, re as _re_l, hentelogg as _hl_l, ntf_source as _ntf_l, os as _os_l
from datetime import date as _date_l
_LS = ROT / "tests" / "data" / "ligaside-2026-12-22"
_ls_les = lambda n: _gz_l.decompress((_LS / f"{n}.html.gz").read_bytes()).decode("utf-8")
_BYTT27 = {"eliteserien": {"Aalesund": "Strømsgodset", "Start": "Haugesund"},
           "obos": {"Strømsgodset": "Aalesund", "Haugesund": "Start"}}
_RADX = _re_l.compile(r'(<tr[^>]*class="[^"]*schedule__match[^"]*"[^>]*>.*?</tr>)', _re_l.S)
def _terminliste27(liga):
    rader = []
    for r in _RADX.findall(_ls_les(f"{liga}_resultater")):
        r = r.replace("schedule__match--played", "schedule__match--upcoming")
        r = _re_l.sub(r'<td class="schedule__match__item schedule__match__item--result">.*?</td>', "", r, flags=_re_l.S)
        r = _re_l.sub(r'<span class="schedule__match__score">.*?</span>', "", r, flags=_re_l.S)
        r = r.replace('date__year">2026<', 'date__year">2027<')
        for a, b in _BYTT27[liga].items():
            r = _re_l.sub(rf'(?<![\wæøåÆØÅ]){_re_l.escape(a)}(?![\wæøåÆØÅ])', b, r)
        rader.append(r)
    side = _ls_les(f"{liga}_terminliste")
    assert "Kamper for ny sesong kommer" in side
    return side.replace("Kamper for ny sesong kommer så snart dette er klart",
                        "<table><tbody>" + "".join(rader) + "</tbody></table>", 1)
def _sb27(liga):
    sb = Path(tempfile.mkdtemp(prefix="ligaside27_"))
    (sb / "data").mkdir()
    for l in LIGAER:
        (sb / LIGAER[l]["data"]).mkdir(parents=True)
        for f in ("matches.json", "fixtures.json"):
            shutil.copy2(ROT / LIGAER[l]["data"] / f, sb / LIGAER[l]["data"] / f)
        sesong.init(sb, l, "2026", log=lambda _s: None)
    return sb
for _liga in ("eliteserien", "obos"):
    _t27, _r26 = _terminliste27(_liga), _ls_les(f"{_liga}_resultater")
    _sb = _sb27(_liga)
    _e = (_ntf_l.hent, _ntf_l.ROT, _hl_l.KATALOG, oppdag_sesong.ROT)
    _ntf_l.hent = lambda url, **kw: _r26 if url.endswith("resultater") else _t27
    _ntf_l.ROT, _hl_l.KATALOG, oppdag_sesong.ROT = _sb, _sb / "data" / "hentelogg", _sb
    _kast, _rader = [], []
    try:
        with _vern.miljo(GITHUB_ACTIONS=None, GITHUB_WORKFLOW=None):
            for _i in range(3):           # tre kjøringer på rad
                try:
                    _rader = _ntf_l.fetch_all(_liga, log=lambda _s: None)
                except Exception as e:
                    _kast.append(f"{type(e).__name__}: {e}")
            import io as _io_ls, contextlib as _cl_ls
            with _cl_ls.redirect_stdout(_io_ls.StringIO()), _cl_ls.redirect_stderr(_io_ls.StringIO()):
                _vakt = _hl_l.sjekk()
            _r27 = [r for r in _rader if (r.get("date") or "").startswith("2027")]
            _nye = set(_BYTT27[_liga].values())
            sjekk(f"{_liga}: ligasiden med 2027 og to nye lag kaster ikke ukjent lagnavn",
                  not _kast, (_kast or [""])[0][:160])
            sjekk(f"{_liga}: kildevakten er grønn etter tre slike hentinger (ikke rødt i hver kjøring)",
                  _vakt == 0, f"hentelogg.sjekk() = {_vakt}")
            sjekk(f"{_liga}: alle 240 2027-kampene kommer med, med de nye lagene",
                  len(_r27) == 240 and _nye <= {r["home"] for r in _r27}, f"{len(_r27)}")
            try:
                _akt, _ford = __import__("reconcile_ny").bare_aktiv_sesong(_rader, "2026")
            except Exception as e:
                _akt, _ford = [], f"{type(e).__name__}: {str(e)[:100]}"
            sjekk(f"{_liga}: den vanlige kjøringen holder 2027 utenfor (bare 2026-rader går videre)",
                  _akt and all(r["date"].startswith("2026") for r in _akt), str(_ford))
            # Et ukjent lag i AKTIV sesong er fortsatt en feil.
            _t26feil = _t27.replace('date__year">2027<', 'date__year">2026<')
            _ntf_l.hent = lambda url, **kw: _r26 if url.endswith("resultater") else _t26feil
            try:
                _ntf_l.fetch_all(_liga, log=lambda _s: None); _k26 = ""
            except _ntf_l.EsDataError as e:
                _k26 = str(e)
            sjekk(f"{_liga}: et ukjent lag i aktiv sesong (2026) gir fortsatt EsDataError",
                  "ukjent lagnavn" in _k26, _k26[:120])
            # Frosset 2026: update_data henter ikke, men oppdagelsen gjør det
            # hver dag. Den skal registrere 2027 som klar, ikke logge feil.
            _ntf_l.hent = lambda url, **kw: _r26 if url.endswith("resultater") else _t27
            (_sb / _liga / "2026" / "data").mkdir(parents=True)
            (_sb / _liga / "2026" / "data" / "frosset.json").write_text("{}")
            with _cl_ls.redirect_stdout(_io_ls.StringIO()):
                _ko = oppdag_sesong.main([_liga], naa=datetime(2026, 12, 28, 10, tzinfo=timezone.utc))
                _vakt2 = _hl_l.sjekk()
            _b27 = sesong.les(_sb)["ligaer"][_liga]["sesonger"].get("2027", {})
            sjekk(f"{_liga}: frosset 2026, oppdagelsen ser 2027: status «klar», kildevakten grønn",
                  _ko == 0 and _b27.get("status") == "klar" and _vakt2 == 0,
                  f"kode {_ko}, status {_b27.get('status')}, vakt {_vakt2}")
            # Sperret: 2. januar byttes ikke, og det er advarsel, ikke rødt.
            if not hasattr(sesong, "sperr"):
                sjekk(f"{_liga}: sesong.sperr finnes", False, "mangler"); continue
            sesong.sperr(_sb, _liga, "2027-planen er ikke ferdig", log=lambda _s: None)
            _ut_b = []
            _kb = sesong.bytt(_sb, _date_l(2027, 1, 2), True, log=_ut_b.append, ligaer=[_liga])
            sjekk(f"{_liga}: klar og frosset, men sperret: ikke byttet 2.1., kode 0 og SPERRET i loggen",
                  _kb == 0 and sesong.aktiv_sesong(_sb, _liga) == "2026" and any("SPERRET" in x for x in _ut_b),
                  f"kode {_kb} {_ut_b}")
            sesong.aapne(_sb, _liga, log=lambda _s: None)
            _kb2 = sesong.bytt(_sb, _date_l(2027, 1, 2), True, log=lambda _s: None, ligaer=[_liga])
            sjekk(f"{_liga}: etter aapne byttes det 2.1.", _kb2 == 0 and sesong.aktiv_sesong(_sb, _liga) == "2027",
                  f"kode {_kb2} aktiv {sesong.aktiv_sesong(_sb, _liga)}")
    finally:
        _ntf_l.hent, _ntf_l.ROT, _hl_l.KATALOG, oppdag_sesong.ROT = _e
        shutil.rmtree(_sb, ignore_errors=True)

print("\n=== Frysingen når ligasiden har byttet til 2027-tabellen (22.12.2026) ===")
# Brukerens spørsmål 22.12.: hindrer parse_tabell frysingen når ligasiden
# viser 2027-tabellen? Nei: fetch_all fanger EsDataError fra parse_tabell og
# gir {"feil": ...}; tabellkontroll.kontroller regner det som «ikke
# sammenlignet» og beholder siste_like; frys_sesong.ikke_ferdig godtar den
# siste vellykkede kontrollen så lenge resultatene og justeringene er
# uendret. Det samme når tabellen kan leses, men gjelder en annen sesong
# (annen_sesong), og når update_data stopper før kontrollen (FeilSesong,
# ligasiden uten 2026-rader). Frysesteget går med always().
# Eliteserien: siste kamp 13.12.2026, karenstiden ute 27.12. Grunnlaget er
# den frosne 2026-mappa når den finnes, ellers dataene i eliteserien/data.
import tabellkontroll as _tk_f, frys_sesong as _fs_f
import io as _io_f, contextlib as _cl_f
from datetime import datetime as _dt_f, timezone as _tz_f
_LF = "eliteserien"
_KILDE_F = (ROT / _LF / "2026" / "data") if (ROT / _LF / "2026" / "data" / "matches.json").exists() \
    else (ROT / LIGAER[_LF]["data"])
def _tabell27(side, bytt):
    """Resultatsiden med tabellen byttet: alle tall 0 (plassen står), formen
    tom og lagene i bytt skiftet ut. Kamplista på siden er urørt."""
    tab = _ntf_l.TABELL_RE.search(side).group(0)
    def _rad(mr):
        r = _re_l.sub(r'<td class="table__form">.*?</td>', '<td class="table__form"></td>', mr.group(0), flags=_re_l.S)
        n = [0]
        def _null(mt):
            n[0] += 1
            return mt.group(0) if n[0] == 1 else "<td>0</td>"
        r = _re_l.sub(r"<td>\s*[\u2212-]?\d+\s*</td>", _null, r)
        for a, b in bytt.items():
            r = _re_l.sub(rf'(?<![\wæøåÆØÅ]){_re_l.escape(a)}(?![\wæøåÆØÅ])', b, r)
        return r
    return side.replace(tab, _re_l.sub(r'<tr class="table__row[^"]*"[^>]*>.*?</tr>', _rad, tab, flags=_re_l.S), 1)
def _sb_frys():
    sb = Path(tempfile.mkdtemp(prefix="frys27_"))
    (sb / "data").mkdir()
    d = sb / LIGAER[_LF]["data"]
    d.mkdir(parents=True)
    for f in ("matches.json", "fixtures.json", "justeringer.json"):
        if (_KILDE_F / f).exists():
            shutil.copy2(_KILDE_F / f, d / f)
    (sb / _LF / "index.html").write_text("<!doctype html><title>sandkasse</title>", encoding="utf-8")
    sesong.init(sb, _LF, "2026", log=lambda _s: None)
    return sb, d
def _kjor_f(sb, d, res, term, rid, naa, kontroll=True):
    """Én kjøring: hent ligasiden (fetch_all) og kjør tabellkontrollen som
    update_data gjør. kontroll=False: kjøringen stopper før kontrollen."""
    _ntf_l.hent = lambda url, **kw: res if url.endswith("resultater") else term
    _ntf_l.ROT, _hl_l.KATALOG = sb, sb / "data" / "hentelogg"
    _ntf_l.SISTE_TABELL.pop(_LF, None)
    with _vern.miljo(GITHUB_RUN_ID=rid, GITHUB_RUN_ATTEMPT="1", GITHUB_ACTIONS=None, GITHUB_WORKFLOW=None):
        _ntf_l.fetch_all(_LF, log=lambda _s: None, naa=naa)
        if not kontroll:
            return None
        t = _ntf_l.siste_tabell(_LF)
        return _tk_f.kontroller(_LF, "2026", json.loads((d / "matches.json").read_text(encoding="utf-8")),
                                t.get("tabell") if t and "tabell" in t else t, naa=naa, data_dir=d,
                                kilde_url=t.get("kilde") if t else None, kjoring=sesong.kjoring_id(),
                                log=lambda _s: None)
def _frys_f(sb, rid, naa):
    """frys_sesong.main slik frysesteget kjører den, med ikke_ferdig på den
    simulerte datoen og selve frysingen (Chrome) byttet ut med en stubb."""
    kalt, ekte = [], (_fs_f.ikke_ferdig, _fs_f.main_frys, sys.argv)
    _fs_f.ikke_ferdig = lambda rot, liga, s, **kw: ekte[0](rot, liga, s, naa=naa)
    _fs_f.main_frys = lambda rot, liga, s, **kw: kalt.append(s) or 0
    sys.argv = ["frys_sesong.py", str(sb), _LF]
    feil_ut = _io_f.StringIO()
    try:
        with _vern.miljo(GITHUB_RUN_ID=rid, GITHUB_RUN_ATTEMPT="1"), \
                _cl_f.redirect_stdout(_io_f.StringIO()), _cl_f.redirect_stderr(feil_ut):
            kode = _fs_f.main()
    finally:
        _fs_f.ikke_ferdig, _fs_f.main_frys, sys.argv = ekte
    return kode, kalt, feil_ut.getvalue()
_e_f = (_ntf_l.hent, _ntf_l.ROT, _hl_l.KATALOG)
try:
    _r26f, _t26f = _ls_les(f"{_LF}_resultater"), _ls_les(f"{_LF}_terminliste")
    _t27f = _terminliste27(_LF)
    _A = _dt_f(2026, 12, 22, 4, 0, tzinfo=_tz_f.utc)      # vellykket kontroll etter siste kamp
    _B = _dt_f(2026, 12, 28, 9, 0, tzinfo=_tz_f.utc)      # daglig kjøring etter karenstiden
    _varianter = {
        "2027-tabellen med opprykkslagene (kan ikke leses)": (_tabell27(_r26f, _BYTT27[_LF]), True, "ukjent lagnavn"),
        "2027-tabellen med 2026-lagene, ingen kamper (annen sesong)": (_tabell27(_r26f, {}), True, "ny sesong"),
        "update_data stopper før kontrollen": (_tabell27(_r26f, _BYTT27[_LF]), False, None),
    }
    for _navn_f, (_res_f, _kontroll_f, _vei_f) in _varianter.items():
        _sb, _d = _sb_frys()
        _a = _kjor_f(_sb, _d, _r26f, _t26f, "901", _A)
        sjekk(f"frysing ({_navn_f}): kontrollen 22.12. etter siste kamp er vellykket (alle lag stemmer)",
              _a["sammenlignet"] and _a["alle_like"] and _a["siste_like"], str({k: _a.get(k) for k in ("sammenlignet", "alle_like", "advarsler")})[:300])
        _b = _kjor_f(_sb, _d, _res_f, _t27f, "902", _B, kontroll=_kontroll_f)
        if _b is not None:
            sjekk(f"frysing ({_navn_f}): kjøringen 28.12. sammenligner ikke, og beholder den vellykkede kontrollen",
                  not _b["sammenlignet"] and _b["siste_like"] == _a["siste_like"] and not _b["errors"]
                  and _vei_f in " ".join(_b.get("advarsler") or []),
                  str({k: _b.get(k) for k in ("sammenlignet", "advarsler", "errors")})[:300])
        _kode, _kalt, _err = _frys_f(_sb, "902", _B)
        sjekk(f"frysing ({_navn_f}): frys_sesong fryser 2026 28.12. (kode 0), stopper ikke",
              _kode == 0 and _kalt == ["2026"], f"kode {_kode} {_kalt} {_err[-300:]}")
        shutil.rmtree(_sb, ignore_errors=True)
    # Reserven er ikke for løs: endrede resultater etter den vellykkede
    # kontrollen, eller karenstiden ikke ute, gir fortsatt kode 3.
    _sb, _d = _sb_frys()
    _kjor_f(_sb, _d, _r26f, _t26f, "901", _A)
    _kjor_f(_sb, _d, _tabell27(_r26f, _BYTT27[_LF]), _t27f, "902", _B)
    _kode, _kalt, _err = _frys_f(_sb, "902", _dt_f(2026, 12, 26, 9, 0, tzinfo=_tz_f.utc))
    sjekk("frysing med 2027-tabellen 26.12. (karenstiden ikke ute): kode 3, ingen frysing",
          _kode == 3 and not _kalt and "karenstiden" in _err, f"kode {_kode} {_err[-200:]}")
    _m = json.loads((_d / "matches.json").read_text(encoding="utf-8"))
    _i = next(i for i, x in enumerate(_m) if x.get("hg") is not None)
    _m[_i]["hg"] += 1
    (_d / "matches.json").write_text(json.dumps(_m, ensure_ascii=False), encoding="utf-8")
    _kode, _kalt, _err = _frys_f(_sb, "902", _B)
    sjekk("frysing med 2027-tabellen, men et resultat endret etter kontrollen: kode 3, ingen frysing",
          _kode == 3 and not _kalt and "endret siden" in _err, f"kode {_kode} {_err[-200:]}")
    shutil.rmtree(_sb, ignore_errors=True)
finally:
    _ntf_l.hent, _ntf_l.ROT, _hl_l.KATALOG = _e_f
    _ntf_l.SISTE_TABELL.pop(_LF, None)

# Kalenderfeeden (daglig revisjon, reserve for terminlisten): samme lagpar i
# 2026 og 2027 er to kamper, og nye lag i 2027 er ikke en feil.
def _ics(rader, alt):
    h = "".join(f"BEGIN:VEVENT\nSUMMARY:{m['home']} - {m['away']}\nDESCRIPTION: {alt} (runde {m['round']})\n"
                f"DTSTART;TZID=Europe/Oslo:{m['date'].replace('-', '')}T180000\nEND:VEVENT\n" for m in rader)
    return "BEGIN:VCALENDAR\n" + h + "END:VCALENDAR\n"
_k26 = [{"home": h, "away": b_, "round": 1, "date": "2026-11-01"} for h, b_ in (("Brann", "Molde"), ("Start", "Viking"))]
_k27 = [{"home": h, "away": b_, "round": 1, "date": "2027-03-14"} for h, b_ in (("Brann", "Molde"), ("Strømsgodset", "Viking"))]
try:
    _kal = _ntf_l.parse_kalender(_ics(_k26 + _k27, "Eliteserien"), "eliteserien", aktiv="2026"); _kf = ""
except Exception as e:
    _kal, _kf = [], f"{type(e).__name__}: {e}"
sjekk("kalenderfeeden med 2026 og 2027 (samme lagpar, nytt lag i 2027) leses uten feil, bare 2026-kampene",
      not _kf and [(m["home"], m["date"]) for m in _kal] == [("Brann", "2026-11-01"), ("Start", "2026-11-01")],
      _kf[:160] or str(_kal))
# Datobekreftelsen i update_data slaar opp paa (hjemme, borte): 2026-kampen
# Brann-Molde skal ha 2026-datoen, ikke 2027-datoen med samme lagpar.
_fasit = {(r["home"], r["away"]): r["date"] for r in _kal}
sjekk("kalenderfeeden: Brann-Molde faar 2026-datoen i oppslaget, ikke 2027-datoen",
      _fasit.get(("Brann", "Molde")) == "2026-11-01", str(_fasit.get(("Brann", "Molde"))))
try:
    _kal27 = _ntf_l.parse_kalender(_ics(_k26 + _k27[:1], "Eliteserien"), "eliteserien", aktiv="2027"); _kf = ""
except Exception as e:
    _kal27, _kf = [], f"{type(e).__name__}: {e}"
sjekk("kalenderfeeden med aktiv 2027: bare 2027-kampen, 2026-kampene er utenfor",
      [(m["home"], m["date"]) for m in _kal27] == [("Brann", "2027-03-14")], _kf[:160] or str(_kal27))
# Reviewer runde 1, funn 3: en feed med bare 2027-kamper mens 2026 er aktiv
# er ikke en feil i feeden. Tom liste, og revisjonen gir sin rolige advarsel
# («ingen kamper i sesongen»), ikke «feil» i henteloggen.
_k27kjent = [{"home": "Brann", "away": "Molde", "round": 1, "date": "2027-03-14"}]
try:
    _tom = _ntf_l.parse_kalender(_ics(_k27kjent, "Eliteserien"), "eliteserien", aktiv="2026"); _kf = ""
except Exception as e:
    _tom, _kf = None, f"{type(e).__name__}: {e}"
sjekk("kalenderfeeden med bare 2027 mens 2026 er aktiv: tom liste, ikke EsDataError", _tom == [], _kf[:160] or str(_tom))
try:
    _ntf_l.parse_kalender("BEGIN:VCALENDAR\nEND:VCALENDAR\n", "eliteserien", aktiv="2026"); _kf = ""
except _ntf_l.EsDataError as e:
    _kf = str(e)
sjekk("kalenderfeeden helt uten kamper er fortsatt EsDataError", "ingen kamper" in _kf, _kf[:120])
# Lagsettet er fortsatt 2026-lagene (steg 5 i 2027-planen). Et bytte nå ville
# gitt ukjent lag i aktiv sesong: en grunn til at byttet er sperret.
try:
    _ntf_l.parse_kalender(_ics(_k27, "Eliteserien"), "eliteserien", aktiv="2027"); _kf = ""
except _ntf_l.EsDataError as e:
    _kf = str(e)
sjekk("kalenderfeeden med aktiv 2027 og 2026-lagsettet: nytt lag gir EsDataError (derfor sperren)",
      "ukjent lagnavn" in _kf, _kf[:120])
try:
    _ntf_l.parse_kalender(_ics([{"home": "Strømsgodset", "away": "Viking", "round": 1, "date": "2026-11-01"}],
                               "Eliteserien"), "eliteserien", aktiv="2026"); _kf = ""
except _ntf_l.EsDataError as e:
    _kf = str(e)
sjekk("kalenderfeeden: ukjent lag i aktiv sesong gir fortsatt EsDataError", "ukjent lagnavn" in _kf, _kf[:120])

print("\n=== Sperre for sesongbyttet (22.12.2026) ===")
# Byttet skal ikke skje før hele 2027-planen er inne (tomme datafiler,
# modellen uten kamper, 2026-hardkoding, navnekart, lagsett). En sperret liga
# gir advarsel i januar, ikke rødt. Den andre ligaen er urørt.
_sp = ny_sandkasse(LAG26)
sesong.oppdag(_sp, "eliteserien", "2027", terminliste("2027", LAG26), log=lambda _s: None)
sesong.oppdag(_sp, "obos", "2027", terminliste("2027", LAG26), log=lambda _s: None)
for _l in LIGAER:
    (_sp / _l / "2026" / "data").mkdir(parents=True, exist_ok=True)
    (_sp / _l / "2026" / "data" / "frosset.json").write_text("{}")
sesong.sperr(_sp, "eliteserien", "2027-planen er ikke ferdig", log=lambda _s: None)
_blokk = sesong.les(_sp)["ligaer"]["eliteserien"]
_g, _n, _h = sesong.skal_bytte(_blokk, _date_l(2027, 1, 2))
sjekk("skal_bytte: klar, men sperret, gir ikke bytte, med grunnen", not _g and "SPERRET" in _h and "2027-planen" in _h, _h)
_ut = []
_k = sesong.bytt(_sp, _date_l(2027, 1, 2), True, log=_ut.append)
sjekk("bytt 2.1.: sperret Eliteserien står, OBOS (ikke sperret) byttes, kode 0",
      _k == 0 and sesong.aktiv_sesong(_sp, "eliteserien") == "2026" and sesong.aktiv_sesong(_sp, "obos") == "2027",
      f"kode {_k} {_ut}")
_sp2 = ny_sandkasse(LAG26)
(_sp2 / "obos" / "2026" / "data").mkdir(parents=True, exist_ok=True)
(_sp2 / "obos" / "2026" / "data" / "frosset.json").write_text("{}")
sesong.sperr(_sp2, "obos", "2027-planen er ikke ferdig", log=lambda _s: None)
_ut = []
with _vern.miljo(GITHUB_ACTIONS="true"):
    import io as _io_sp, contextlib as _cl_sp
    _o = _io_sp.StringIO()
    with _cl_sp.redirect_stdout(_o):
        _k = sesong.bytt(_sp2, _date_l(2027, 1, 2), True, log=_ut.append, ligaer=["obos"])
sjekk("sperret og 2027 ikke klar 2.1.: advarsel, ikke rødt (kode 0), ::warning i Actions",
      _k == 0 and "::warning" in _o.getvalue() and not any(x.startswith("ALARM") for x in _ut), f"kode {_k} {_ut} {_o.getvalue()[:200]}")
_k = sesong.bytt(_sp2, _date_l(2027, 1, 2), True, log=lambda _s: None, ligaer=["eliteserien"])
sjekk("den andre ligaen (ikke sperret, ikke klar) er fortsatt rød 2.1.", _k == 1, f"kode {_k}")
# Reviewer runde 1, funn 1: sperren skal ikke skjule at den gamle sesongen
# aldri ble frosset (frys_sesong gir 3 «ikke ferdig» hver dag). Etter nyttår
# er det rødt, sperret eller ikke. OBOS har 2027 klar, men 2026 er ikke frosset.
_sp3 = ny_sandkasse(LAG26)
sesong.oppdag(_sp3, "obos", "2027", terminliste("2027", LAG26), log=lambda _s: None)
sesong.sperr(_sp3, "obos", "2027-planen er ikke ferdig", log=lambda _s: None)
for _klar in (True, False):
    if not _klar:
        _sp3 = ny_sandkasse(LAG26)
        sesong.sperr(_sp3, "obos", "2027-planen er ikke ferdig", log=lambda _s: None)
    _ut = []
    _k = sesong.bytt(_sp3, _date_l(2027, 1, 2), True, log=_ut.append, ligaer=["obos"])
    sjekk(f"sperret, men 2026 IKKE FROSSET 2.1. (2027 {'klar' if _klar else 'ikke klar'}): rødt (kode 1), ALARM om frysingen",
          _k == 1 and any(x.startswith("ALARM") and "FROSSET" in x for x in _ut), f"kode {_k} {_ut}")
    _k = sesong.bytt(_sp3, _date_l(2026, 12, 28), True, log=lambda _s: None, ligaer=["obos"])
    sjekk(f"sperret og ikke frosset før nyttår (2027 {'klar' if _klar else 'ikke klar'}): ikke rødt ennå", _k == 0, f"kode {_k}")
# Funn 4: håndredigert sperre (ikke et objekt) og CLI uten verdi krasjer ikke.
import subprocess as _sub_sp
_sp4 = ny_sandkasse(LAG26)
_d4 = sesong.les(_sp4); _d4["ligaer"]["obos"]["bytte_sperret"] = True; sesong.skriv(_sp4, _d4)
try:
    _g, _n, _h = sesong.skal_bytte(sesong.les(_sp4)["ligaer"]["obos"], _date_l(2027, 1, 2)); _f4 = ""
except Exception as e:
    _g, _h, _f4 = True, "", f"{type(e).__name__}: {e}"
sjekk("bytte_sperret: true (for hånd) regnes som sperret, uten krasj", not _f4 and not _g and "SPERRET" in _h, _f4 or _h)
for _args in (["sperr", "--liga", "obos", "--grunn"], ["sperr", "--liga"], ["aapne", "--liga"]):
    _r = _sub_sp.run([sys.executable, str(ROT / "scripts" / "sesong.py"), str(_sp4)] + _args, capture_output=True, text=True)
    sjekk(f"sesong.py {' '.join(_args)} (mangler verdi): kode 2, ingen traceback",
          _r.returncode == 2 and "Traceback" not in _r.stderr, f"{_r.returncode} {_r.stderr[-120:]}")
# Kommandolinja, som den kjøres for hånd
import subprocess as _sub_sp
_r = _sub_sp.run([sys.executable, str(ROT / "scripts" / "sesong.py"), str(_sp2), "sperr", "--liga", "eliteserien"],
                 capture_output=True, text=True)
sjekk("sesong.py sperr uten --grunn nekter (kode 2)", _r.returncode == 2, _r.stderr[-150:])
_r = _sub_sp.run([sys.executable, str(ROT / "scripts" / "sesong.py"), str(_sp2), "sperr", "--liga", "eliteserien",
                  "--grunn", "venter på 2027-planen"], capture_output=True, text=True)
_b = sesong.les(_sp2)["ligaer"]
sjekk("sesong.py sperr --liga eliteserien --grunn: bare Eliteserien sperret, med grunn og tidspunkt",
      _r.returncode == 0 and (_b["eliteserien"].get("bytte_sperret") or {}).get("grunn") == "venter på 2027-planen"
      and (_b["eliteserien"].get("bytte_sperret") or {}).get("satt") and "bytte_sperret" in _b["obos"], str(_b)[:300])
_r = _sub_sp.run([sys.executable, str(ROT / "scripts" / "sesong.py"), str(_sp2), "aapne", "--liga", "obos"],
                 capture_output=True, text=True)
_b = sesong.les(_sp2)["ligaer"]
sjekk("sesong.py aapne --liga obos: OBOS åpnet, Eliteserien fortsatt sperret",
      _r.returncode == 0 and "bytte_sperret" not in _b["obos"] and "bytte_sperret" in _b["eliteserien"], str(_b)[:300])
# Det publiserte registeret: begge ligaene er sperret til planen er ferdig.
_reg = json.loads((ROT / "data" / "sesonger.json").read_text(encoding="utf-8"))["ligaer"]
sjekk("data/sesonger.json: begge ligaene har bytte_sperret med grunn",
      all((_reg[l].get("bytte_sperret") or {}).get("grunn") for l in LIGAER), str({l: _reg[l].get("bytte_sperret") for l in LIGAER}))

# Hver suite vokter seg selv: en lekkasje herfra skal ikke vaere usynlig til
# noen tilfeldigvis kjorer failsafe etterpaa.
_vern.sjekk_urort(sjekk)

print(f"\n{antall[0] - len(feil)} av {antall[0]} tester gikk gjennom.")
if feil:
    print("FEILET: " + ", ".join(feil))
sys.exit(1 if feil else 0)
