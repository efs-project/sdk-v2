#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# DEV ONLY: compare two fold data files table by table, by meaning rather than by row shape (the run form and the
# list form of nfkcCasefold expand to the same per-code-point map). Prints every difference.
#   python3 -I compare.py <a.json> <b.json>
import json, sys

def expand_cf(rows):
    m = {}
    for r in rows:
        lo, hi, to = r[0], r[1], r[2]
        if len(r) == 4:
            for c in range(lo, hi + 1, r[3]): m[c] = (to[0] + c - lo,)
        else:
            for c in range(lo, hi + 1): m[c] = tuple(to)
    return m
def cps(ranges): return {c for lo, hi in ranges for c in range(lo, hi + 1)}
def ccc(rows): return {c: k for lo, hi, k in rows for c in range(lo, hi + 1)}
def show(cs): return ", ".join(f"U+{c:04X}" for c in sorted(cs)[:12]) + (" …" if len(cs) > 12 else "")

a, b = (json.load(open(p)) for p in sys.argv[1:3])
diffs = 0
def report(name, only_a, only_b, differ=()):
    global diffs
    if not (only_a or only_b or differ): print(f"{name}: same"); return
    diffs += 1
    print(f"{name}: DIFFERS")
    if only_a: print(f"  only in A ({len(only_a)}): {show(only_a)}")
    if only_b: print(f"  only in B ({len(only_b)}): {show(only_b)}")
    for c, x, y in sorted(differ)[:12]: print(f"  U+{c:04X}: A {x}  B {y}")
    if len(differ) > 12: print(f"  … {len(differ)} code points in all")

ma, mb = expand_cf(a["nfkcCasefold"]), expand_cf(b["nfkcCasefold"])
report("nfkcCasefold", set(ma) - set(mb), set(mb) - set(ma), [(c, ma[c], mb[c]) for c in ma.keys() & mb.keys() if ma[c] != mb[c]])
da, db = dict((c, tuple(t)) for c, t in a["decomposition"]), dict((c, tuple(t)) for c, t in b["decomposition"])
ka, kb = ccc(a["ccc"]), ccc(b["ccc"])
report("decomposition", set(da) - set(db), set(db) - set(da), [(c, da[c], db[c]) for c in da.keys() & db.keys() if da[c] != db[c]])
report("ccc", set(ka) - set(kb), set(kb) - set(ka), [(c, ka[c], kb[c]) for c in ka.keys() & kb.keys() if ka[c] != kb[c]])
pa, pb = {tuple(r) for r in a["composition"]}, {tuple(r) for r in b["composition"]}
report("composition", {r[2] for r in pa - pb}, {r[2] for r in pb - pa})
for k in ("whiteSpace", "refusedWord", "refusedText", "unassigned"):
    if k in a and k in b: x, y = cps(a[k]), cps(b[k]); report(k, x - y, y - x)
    else: print(f"{k}: missing in {'A' if k not in a else 'B'}")
x, y = set(a["leftToSdk"]), set(b["leftToSdk"]); report("leftToSdk", x - y, y - x)
for g in sorted(set(a.get("never", {})) | set(b.get("never", {}))):
    x, y = cps(a.get("never", {}).get(g, [])), cps(b.get("never", {}).get(g, [])); report(f"never.{g}", x - y, y - x)
print(f"{diffs} table(s) differ")
