#!/usr/bin/env python3
"""Viser den frosne sesongsiden fortsatt NØYAKTIG de tallene som ble frosset?

Dette er kontrakten. Avviker den, er noe i den frosne kopien endret -- og da
er historikken omskrevet, som er nettopp det frysingen skal hindre.
"""
import json, os, subprocess, sys, tempfile
from pathlib import Path
HER = Path(__file__).resolve().parent
sys.path.insert(0, str(HER))
from frys_sesong import kjor_med_frist

rot, liga, sesong = sys.argv[1], sys.argv[2], sys.argv[3]
kontrakt = Path(rot) / liga / sesong / "data" / "frosset.json"
if not kontrakt.exists():
    print(f"  ingen frosset.json i {liga}/{sesong}/data/", file=sys.stderr); sys.exit(1)
K = json.loads(kontrakt.read_text(encoding="utf-8"))
pp = os.environ.get("NODE_PATH") or str(  # samme faste mappe som tests/puppeteer_sti.sh
    Path(os.environ.get("TABELLKALKULATOR_PP") or Path.home() / ".local/share/tabellkalkulator/pp") / "node_modules")
frist = float(os.environ.get("LES_SIDE_TIMEOUT") or 300)   # som frys_sesong.les_side
with tempfile.TemporaryDirectory(prefix="sjekk_frosset_") as tmp:
    ut = Path(tmp) / "sjekk.json"
    try:
        r = kjor_med_frist(["node", str(HER / "les_side.js"), rot, f"{liga}/{sesong}/", str(ut)],
                           {**os.environ, "NODE_PATH": pp}, frist)
    except subprocess.TimeoutExpired:
        print(f"  kunne ikke lese den frosne siden: tidsavbrudd etter {frist:g} s", file=sys.stderr)
        sys.exit(1)
    if r.returncode != 0:
        print(f"  kunne ikke lese den frosne siden: {r.stderr.strip()[:200]}", file=sys.stderr)
        sys.exit(1)
    N = json.loads(ut.read_text(encoding="utf-8"))
avvik = [f"rad {i+1}: {a} != {b}" for i, (a, b) in enumerate(zip(K["rader"], N["rader"])) if a != b]
if len(K["rader"]) != len(N["rader"]):
    avvik.insert(0, f"ulikt antall rader: {len(K['rader'])} mot {len(N['rader'])}")
print(f"  frosset {K['frosset_at']}, {len(K['rader'])} rader")
if avvik:
    print(f"  AVVIK ({len(avvik)}):")
    for a in avvik[:5]: print(f"    {a}")
    sys.exit(1)
print(f"  BESTATT: alle {len(K['rader'])} rader identiske med kontrakten")
for rad in N["rader"][:3]:
    print(f"    {rad[0]}. {rad[1][:18]:<20}{rad[8]:>4} p   gull {rad[11]:>6}")
sys.exit(0)
