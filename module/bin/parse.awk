# 从 dumpsys telephony.registry 提取每张卡的 NR/LTE 信号与注册状态
# 输出: phone|rat|arfcn|band|rsrp|rsrq|sinr|lvl|lte_rsrp|lte_snr|reg|call  (空串=无数据, reg 0=在网, call 0=空闲)

function num(line, key,   p, s) {
  sub(/[ =:]+$/, "", key)
  p = index(line, key); if (p == 0) return ""
  s = substr(line, p + length(key))
  if (match(s, /^[ ]*[=:][ ]*/) != 1) return ""
  s = substr(s, RLENGTH + 1)
  if (match(s, /^-?[0-9]+/) != 1) return ""
  return substr(s, 1, RLENGTH)
}
function unk(v) { return (v == "" || v == "2147483647") ? "" : v }

function nrband(a,   f) {
  if (a == "") return ""
  a = a + 0
  if (a < 600000) f = a * 0.005
  else if (a < 2016667) f = 3000 + (a - 600000) * 0.015
  else f = 24250 + (a - 2016667) * 0.06
  if (f >= 758 && f <= 803) return "n28"
  if (f >= 2515 && f <= 2675) return "n41"
  if (f >= 3300 && f <= 3800) return "n78"
  if (f >= 4400 && f <= 5000) return "n79"
  if (f >= 2110 && f <= 2170) return "n1"
  if (f >= 1805 && f <= 1880) return "n3"
  if (f >= 869 && f <= 894) return "n5"
  if (f >= 925 && f <= 960) return "n8"
  return sprintf("%.0fM", f)
}
function lteband(a) {
  if (a == "") return ""
  a = a + 0
  if (a <= 599) return "b1"
  if (a >= 1200 && a <= 1949) return "b3"
  if (a >= 2400 && a <= 2649) return "b5"
  if (a >= 3450 && a <= 3799) return "b8"
  if (a >= 36200 && a <= 36349) return "b34"
  if (a >= 37750 && a <= 38249) return "b38"
  if (a >= 38250 && a <= 38649) return "b39"
  if (a >= 38650 && a <= 39649) return "b40"
  if (a >= 39650 && a <= 41589) return "b41"
  return "e" a
}
function flush() {
  if (pid == "") return
  printf "%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s\n", pid, rat, arfcn, band,
         rsrp, rsrq, sinr, lvl, ltersrp, ltesnr, reg, call
}

/^last known state:/ { active = 1; next }
/^(local logs|listen logs|registrations):/ { exit }   # 之后是历史记录，不是当前值
!active { next }
/Phone Id=/ {
  flush()
  sub(/^.*Phone Id=/, ""); pid = $0 + 0
  rat = ""; arfcn = ""; band = ""; rsrp = ""; rsrq = ""; sinr = ""; lvl = ""
  ltersrp = ""; ltesnr = ""; reg = ""; call = ""
  next
}
/mServiceState=/ {
  r = num($0, "getRilDataRadioTechnology=")
  if (r == "") r = num($0, "getRilVoiceRadioTechnology=")
  rat = (r == "14") ? "LTE" : (r == "20") ? "NR" : (r == "" ? rat : "RAT" r)
  c = num($0, "mChannelNumber=")
  if (c != "") {
    arfcn = c
    band = (rat == "NR") ? nrband(c) : lteband(c)
  }
  v = num($0, "mVoiceRegState=")
  if (v == "") v = num($0, "mDataRegState=")
  if (v != "") reg = v
  next
}
/mCallState=/ { c = num($0, "mCallState="); if (c != "") call = c }
/mSignalStrength=SignalStrength:/ {
  nrs = ""; lts = ""
  if (index($0, "mNr=CellSignalStrengthNr") > 0) nrs = substr($0, index($0, "mNr=CellSignalStrengthNr"))
  if (index($0, "mLte=CellSignalStrengthLte") > 0) lts = substr($0, index($0, "mLte=CellSignalStrengthLte"))
  if (nrs != "") {
    rsrp = unk(num(nrs, "ssRsrp")); rsrq = unk(num(nrs, "ssRsrq"))
    sinr = unk(num(nrs, "ssSinr")); lvl = unk(num(nrs, "level"))
  }
  if (lts != "") {
    ltersrp = unk(num(lts, "rsrp")); ltesnr = unk(num(lts, "rssnr"))
  }
  next
}
END { flush() }