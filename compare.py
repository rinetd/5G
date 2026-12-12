#!/usr/bin/env python3
"""对比多个位置的采样结果，排序出信号最好的点。用法: compare.py a.csv b.csv ..."""
import csv, glob, statistics as st, sys

def load(path):
    rows = list(csv.DictReader(open(path)))
    num = lambda r, k: int(r[k]) if r.get(k) not in (None, "") else None
    return rows, num

def score(rows, num):
    nr = [r for r in rows if r["rat"].startswith("NR")]
    share = len(nr) / len(rows) if rows else 0
    rsrp = [num(r, "nr_rsrp") for r in nr if num(r, "nr_rsrp") is not None]
    sinr = [num(r, "nr_sinr") for r in nr if num(r, "nr_sinr") is not None]
    lte = [num(r, "lte_rsrp") for r in rows if num(r, "lte_rsrp") is not None]
    f_rsrp = min(max(((st.median(rsrp) if rsrp else -130) + 120) / 30, 0), 1)
    f_sinr = min(max(((st.median(sinr) if sinr else -10) + 10) / 30, 0), 1)
    bands = {}
    for r in rows:
        key = f'{r["rat"]}:{r["band"]}' if r["band"] else r["rat"]
        bands[key] = bands.get(key, 0) + 1
    return dict(label=rows[0]["label"] or "?", n=len(rows), nr_share=share,
                rsrp=st.median(rsrp) if rsrp else None, sinr=st.median(sinr) if sinr else None,
                lte=st.median(lte) if lte else None, bands=bands,
                score=round(share * (f_rsrp * 0.6 + f_sinr * 0.4) * 100, 1))

def main():
    files = sys.argv[1:] or sorted(glob.glob("*.csv"))
    res = []
    for f in files:
        rows, num = load(f)
        if rows: res.append(score(rows, num))
    res.sort(key=lambda x: -x["score"])
    print(f'{"排名":<4}{"位置":<12}{"得分":>6}{"5G驻留":>8}{"NR-RSRP":>9}{"NR-SINR":>9}{"LTE-RSRP":>9}  小区分布')
    for i, r in enumerate(res, 1):
        print(f'{i:<5}{r["label"]:<12}{r["score"]:>6}{r["nr_share"]*100:>7.0f}%'
              f'{str(r["rsrp"] or "-"):>9}{str(r["sinr"] or "-"):>9}{str(r["lte"] or "-"):>9}  {r["bands"]}')

if __name__ == "__main__":
    main()