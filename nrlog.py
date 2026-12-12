#!/usr/bin/env python3
"""5G NR 信号采样（adb dumpsys telephony.registry）→ CSV + 本次统计。
用法: nrlog.py 输出.csv [秒数] [位置标签]"""
import re, statistics as st, subprocess, sys, time

UNKNOWN = 2147483647
NR_BANDS = {"n28": (758, 803), "n41": (2515, 2675), "n77": (3300, 4200),
            "n78": (3300, 3800), "n79": (4400, 5000), "n1": (2110, 2170),
            "n3": (1805, 1880), "n5": (869, 894), "n8": (925, 960)}

# E-UTRA 下行 EARFCN 区间 → (频段, 起始频点MHz, 起始EARFCN)，只列国内在用的
EARFCN_RANGES = [(0, 599, "b1", 2110, 0), (1200, 1949, "b3", 1805, 1200),
                 (2400, 2649, "b5", 869, 2400), (3450, 3799, "b8", 925, 3450),
                 (36200, 36349, "b34", 2010, 36200), (37750, 38249, "b38", 2570, 37750),
                 (38250, 38649, "b39", 1880, 38250), (38650, 39649, "b40", 2300, 38650),
                 (39650, 41589, "b41", 2496, 39650)]

def lte_band(arfcn):
    if arfcn is None: return "", None
    for lo, hi, name, f_low, n_off in EARFCN_RANGES:
        if lo <= arfcn <= hi:
            return name, f_low + 0.1 * (arfcn - n_off)
    return "", None

def nr_freq(arfcn):
    if arfcn < 600000: return arfcn * 0.005
    if arfcn < 2016667: return 3000 + (arfcn - 600000) * 0.015
    return 24250 + (arfcn - 2016667) * 0.06

def band_of(arfcn, rat):
    if arfcn is None: return ""
    if rat == "LTE": return lte_band(arfcn)[0] or f"earfcn{arfcn}"
    f = nr_freq(arfcn)
    for name, (lo, hi) in NR_BANDS.items():
        if lo <= f <= hi: return name
    return f"{f:.0f}MHz"

def num(text, key):
    m = re.search(rf"{key}\s*=\s*(-?\d+)", text)
    if not m: return None
    v = int(m.group(1))
    return None if v == UNKNOWN else v

def sample():
    out = subprocess.run(["adb", "shell", "dumpsys", "telephony.registry"],
                         capture_output=True, text=True, timeout=20).stdout
    parts = re.split(r"\n\s*Phone Id=(\d+)\n", out)
    for i in range(1, len(parts) - 1, 2):
        phone, body = parts[i], parts[i + 1]
        svc = body.split("mServiceState=")[-1].split("mSignalStrength")[0]
        ss = body.split("mSignalStrength=SignalStrength:")[-1]
        nr = ss.split("mNr=CellSignalStrengthNr")[-1]
        lte = ss.split("mLte=CellSignalStrengthLte")[-1]
        rat = (re.search(r"getRilDataRadioTechnology=\d+\((\w+)\)", svc) or [None, ""])[1]
        arfcn = num(svc, "mChannelNumber")
        yield dict(phone=phone, rat=rat, arfcn=arfcn, band=band_of(arfcn, rat),
                   nr_rsrp=num(nr, "ssRsrp"), nr_rsrq=num(nr, "ssRsrq"),
                   nr_sinr=num(nr, "ssSinr"), nr_level=num(nr, "level"),
                   lte_rsrp=num(lte, "rsrp"), lte_snr=num(lte, "rssnr"))

FIELDS = ["ts", "label", "phone", "rat", "band", "arfcn", "nr_rsrp", "nr_rsrq",
          "nr_sinr", "nr_level", "lte_rsrp", "lte_snr"]

def summarize(rows, path):
    """一次采样结束打印判读，避免事后再算。"""
    print(f"\n== {path} 共 {len(rows)} 行 ==")
    for phone in sorted({r["phone"] for r in rows}):
        sub = [r for r in rows if r["phone"] == phone]
        bands = {}
        for r in sub: bands[f'{r["rat"]}:{r["band"]}'] = bands.get(f'{r["rat"]}:{r["band"]}', 0) + 1
        nrs = [r["nr_rsrp"] for r in sub if r["nr_rsrp"] is not None]
        sinrs = [r["nr_sinr"] for r in sub if r["nr_sinr"] is not None]
        ltes = [r["lte_rsrp"] for r in sub if r["lte_rsrp"] is not None]
        print(f"卡{phone}: 小区分布 {bands}")
        for name, vals, unit in (("NR-RSRP", nrs, "dBm"), ("NR-SINR", sinrs, "dB"), ("LTE-RSRP", ltes, "dBm")):
            if vals:
                print(f"  {name}: 中位 {st.median(vals):.0f}{unit} 最好 {max(vals)}{unit} 最差 {min(vals)}{unit} 抖动 {max(vals)-min(vals)}dB")

def main():
    path = sys.argv[1] if len(sys.argv) > 1 else "nr.csv"
    dur = int(sys.argv[2]) if len(sys.argv) > 2 else 60
    label = sys.argv[3] if len(sys.argv) > 3 else ""
    rows = []
    with open(path, "w", buffering=1) as fh:
        fh.write(",".join(FIELDS) + "\n")
        end = time.time() + dur
        while time.time() < end:
            ts = time.strftime("%H:%M:%S")
            try:
                for r in sample():
                    r.update(ts=ts, label=label)
                    rows.append(r)
                    fh.write(",".join(str(r.get(k) if r.get(k) is not None else "") for k in FIELDS) + "\n")
            except Exception as e:
                print("采样失败:", e, file=sys.stderr)
            time.sleep(1)
    summarize(rows, path)

if __name__ == "__main__":
    main()