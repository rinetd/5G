#!/system/bin/sh
# nrctl: 信号采样 / 网络模式切换 / 自动模式开关 / 干扰搜寻记录
# 子命令: sample status set5g setlte auto(on|off) hunt(on|off) mark(名称) export
MOD=$(cd "$(dirname "$0")/.." && pwd)
DATA=/data/adb/nrsignal/data
STATE=/data/adb/nrsignal/state
MASK_LTE=01000001000000000000          # LTE + LTE_CA
mkdir -p "$DATA" "$STATE"

# 名称串("GPRS|EDGE|...") → 20 位二进制掩码；cmd phone 只认二进制
to_mask() {
  awk -v s="$1" 'BEGIN{
    n=split("GPRS:1 EDGE:2 UMTS:3 CDMA:4 EVDO_0:5 EVDO_A:6 1xRTT:7 HSDPA:8 HSUPA:9 HSPA:10 iDEN:11 EVDO_B:12 LTE:13 EHRPD:14 HSPAP:15 GSM:16 TD_SCDMA:17 IWLAN:18 LTE_CA:19 NR:20",t," ")
    for(i=1;i<=n;i++){split(t[i],kv,":"); bit[kv[1]]=kv[2]}
    m=split(s,a,"|"); v=0
    for(i=1;i<=m;i++) if(a[i] in bit) v+=2^(bit[a[i]]-1)
    out=""; for(i=19;i>=0;i--) out=out int(v/2^i)%2; print out }'
}

MASK_5G_DEFAULT=11011101001110000111   # 本机出厂掩码，读不到时兜底（绝不能写全 0）
mask_ok() { case "$1" in ""|*[!01]*) return 1 ;; esac; [ ${#1} -eq 20 ] && [ "$1" != 00000000000000000000 ]; }

orig_mask() {   # 首次运行记住出厂掩码，切回 5G 时用
  m=$(cat "$STATE/orig.mask" 2>/dev/null)
  mask_ok "$m" || {
    m=$(cmd phone get-allowed-network-types-for-users -s 0 2>/dev/null | to_mask)
    mask_ok "$m" && echo "$m" > "$STATE/orig.mask" || m=$MASK_5G_DEFAULT
  }
  echo "$m"
}

sample() { dumpsys telephony.registry 2>/dev/null | awk -f "$MOD/bin/parse.awk"; }

loc() {  # lat,lon,hAcc,alt —— 取 hAcc 最小（≤10 分钟内）的定fix；alt 取最近 gps 的海拔
  dumpsys location 2>/dev/null | awk -v up=$(cut -d. -f1 /proc/uptime) '
    function etms(s,   t,v,c) {
      if (!match(s, /et=\+[0-9dhms]+/)) return -1
      s = substr(s, RSTART + 4, RLENGTH - 4); gsub(/ms/, "M", s); t = 0
      while (match(s, /^[0-9]+[dhmsM]/)) {
        v = substr(s, 1, RLENGTH - 1) + 0; c = substr(s, RLENGTH, 1)
        t += v * (c == "d" ? 86400000 : c == "h" ? 3600000 : c == "m" ? 60000 : c == "s" ? 1000 : 1)
        s = substr(s, RLENGTH + 1)
      }
      return t
    }
    function num(s, key,   x) {
      if (!match(s, key "=[0-9.-]+")) return ""
      x = substr(s, RSTART + length(key) + 1, RLENGTH - length(key) - 1)
      return (x == "") ? "" : x
    }
    /last location=Location\[/ {
      prov = "network"
      if (match($0, /Location\[[a-z]+/)) prov = substr($0, RSTART + 9, RLENGTH - 9)
      if (!match($0, /-?[0-9]+\.[0-9]+,-?[0-9]+\.[0-9]+/)) next
      p = substr($0, RSTART, RLENGTH); split(p, c, ",")
      acc = num($0, "hAcc") + 0; if (acc <= 0) next
      et = etms($0); age = (et < 0) ? 999999 : up - int(et / 1000)
      # 海拔：只信 gps 的 mslAlt，不强求新鲜（楼层不会瞬间变）
      if (prov == "gps") {
        a = num($0, "mslAlt"); if (a == "") a = num($0, "alt")
        if (a != "" && age <= 3600 && (!have_alt || age < alt_age)) { have_alt = 1; alt_age = age; alt = a }
      }
      if (age > 1800) next
      # 新鲜且准的 gps fix 优先（人一动，30 分钟前的 3.8 m 反而是错的房间）
      if (prov == "gps" && acc <= 15 && age <= 600 && (!have_fresh || acc < fresh_acc)) {
        have_fresh = 1; fresh_acc = acc; fla = c[1]; flo = c[2]
      }
      # 否则取 30 分钟内 hAcc 最小（network 125 m 基本不可用）
      if (!have_pos || acc < pos_acc) { have_pos = 1; pos_acc = acc; plat = c[1]; plon = c[2] }
    }
    END {
      if (have_fresh) printf "%s,%s,%s,%s\n", fla, flo, fresh_acc, alt
      else printf "%s,%s,%s,%s\n", plat, plon, (have_pos ? pos_acc : ""), alt
    }'
}

# 从 "lat,lon,acc,alt" 里取整数精度米（解析失败当 999）
acc_of() { a=$(printf '%s' "$1" | cut -d, -f3); case "$a" in ''|*[!0-9.]*) echo 999 ;; *) echo "${a%%.*}" ;; esac; }
pres() {  # 气压 hPa, 数据年龄秒 —— 读系统传感器最近事件（App 在用时才有新值）
  dumpsys sensorservice 2>/dev/null | awk -v up=$(cut -d. -f1 /proc/uptime) '
    /Pressure Sensor.*last [0-9]+ events/ { inp = 1; next }
    inp && /\(ts=/ {
      n = split($0, a, ")"); if (n >= 2) {
        if (match(a[1], /ts=[0-9.]+/)) ts = substr(a[1], RSTART + 3, RLENGTH - 3) + 0
        v = a[2] + 0
      }
      next
    }
    inp && /last [0-9]+ events/ { inp = 0 }
    END {
      if (ts == "" || v == "") { print "," ; exit }
      printf "%.2f,%d\n", v, up - int(ts)
    }'
}

wifi_fp() {  # 周边 Wi-Fi 指纹："BSSID:RSSI;BSSID:RSSI;..."
  cmd wifi list-scan-results 2>/dev/null | awk '
    NR>1 && $1 ~ /:/ && $2 ~ /^[0-9]+$/ {
      r = $3; sub(/\(.*/, "", r); if (r != "" && !(seen[$1]++)) printf "%s=%s;", $1, r
    }'
}

running() { [ -s "$STATE/daemon.pid" ] && kill -0 "$(cat "$STATE/daemon.pid")" 2>/dev/null; }

start_daemon() { running || { setsid "$MOD/bin/nrd.sh" >/dev/null 2>&1 & sleep 1; }; }

status() {   # 一行 JSON，WebUI 每秒拉一次
  auto=0; [ -f "$STATE/auto" ] && auto=1
  hunt=0; [ -f "$STATE/hunt" ] && hunt=1
  run=0; running && run=1
  mode=$(cat "$STATE/mode" 2>/dev/null); [ -z "$mode" ] && mode=off
  why=$(cat "$STATE/why" 2>/dev/null)
  rate=$(cat "$STATE/rate" 2>/dev/null); [ -z "$rate" ] && rate=0
  fh=$(cat "$STATE/floorh" 2>/dev/null)
  [ -z "$fh" ] && fh=3.0
  scene=$(cat "$STATE/scene" 2>/dev/null)   # 场景/区域名（切换时归档上一条轨迹）
  pf="$STATE/pres.cache"    # 气压 5s 缓存（dumpsys sensorservice 很贵）
  [ -s "$pf" ] && [ $(( $(date +%s) - $(stat -c %Y "$pf" 2>/dev/null || echo 0) )) -le 5 ] || pres > "$pf"
  pr=$(cut -d, -f1 "$pf" 2>/dev/null); pa=$(cut -d, -f2 "$pf" 2>/dev/null)
  case "$pr" in ''|*[!0-9.]*) pr=null ;; esac
  case "$pa" in ''|*[!0-9]*) pa=null ;; esac
  fbase=$(cat "$STATE/floor" 2>/dev/null)   # "楼层号,基准海拔"，手动指定
  [ -z "$fbase" ] && fbase="0,"
  # 罗盘：WebView 常收不到 deviceorientation，改用系统“旋转矢量”传感器算方位角（实时、含磁北）
  azim=$(dumpsys sensorservice 2>/dev/null | awk '
    /^rotation vector  Non-wakeup: last/ { inp=1; next }
    inp && /\(ts=/ { l=$0; next }
    inp && /^[A-Za-z]/ && !/rotation vector/ { inp=0 }
    END {
      if (l == "") { print ""; exit }
      sub(/.*\) /, "", l); split(l, a, ",")
      x=a[1]+0; y=a[2]+0; z=a[3]+0
      w2=1-x*x-y*y-z*z; if (w2<0) w2=0; w=sqrt(w2)
      R10=2*(x*y+z*w); R11=1-2*(x*x+z*z)
      az=atan2(R10,R11)*57.2957795; if (az<0) az+=360
      print az
    }')
  case "$azim" in ''|*[!0-9.]*) azim=null ;; esac
  # 周边 Wi-Fi 指纹缓存（12s，仅在校准存在时刷新，避免频繁扫描）
  wc="$STATE/wifi.cache"
  CS0="$STATE/calib"; sc0=$(cat "$STATE/scene" 2>/dev/null); [ -n "$sc0" ] && CS0="$STATE/calib.$sc0"
  if [ -f "$CS0.wifi" ]; then
    [ -s "$wc" ] && [ $(( $(date +%s) - $(stat -c %Y "$wc" 2>/dev/null || echo 0) )) -le 12 ] || wifi_fp > "$wc"
  fi
  # 定位校准：按场景隔离（每场景独立校准，互不影响）
  CS="$STATE/calib"; [ -n "$scene" ] && CS="$STATE/calib.$scene"
  [ -f "$STATE/calib_wifi" ] && [ ! -f "$CS.wifi" ] && cp -f "$STATE/calib_wifi" "$CS.wifi" 2>/dev/null
  # 定位校准：wifi 指纹（匹配度）+ anchor 人工平移校正（文件 "trueLat trueLon acc dx dy"）
  cal=$(awk -v wf="$CS.wifi" -v af="$CS.anchor" -v cfp="$CS.wifi.fp" \
            -v scan="$(cat "$wc" 2>/dev/null)" 'BEGIN{
    w="null"; a="null"; wa="null"; aa="null"; wm="null";
    if ((getline lw < wf) > 0) { split(lw, x, " "); if (x[1] != "") { w="{\"lat\":" x[1] ",\"lon\":" x[2] "}"; wa=x[3] } }
    if ((getline la < af) > 0) { split(la, y, " "); if (y[1] != "") { a="{\"lat\":" y[1] ",\"lon\":" y[2] ",\"dx\":" y[4] + 0 ",\"dy\":" y[5] + 0 "}"; aa=y[3] } }
    if (w != "null" && scan != "") {
      fp=""; while ((getline fl < cfp) > 0) fp=fp fl; close(cfp)
      np=0; ns=split(fp, sa, ";")
      for (i=1;i<=ns;i++) { if (sa[i]=="") continue; split(sa[i], kv, "="); stor[kv[1]]=kv[2]; np++ }
      if (np > 0) {
        ok=0; nt=split(scan, ca, ";")
        for (j=1;j<=nt;j++) { if (ca[j]=="") continue; split(ca[j], cv, "="); b=cv[1];
          if (b in stor) { d=cv[2]-stor[b]; if (d<0) d=-d; if (d<=12) ok++ } }
        wm=sprintf("%.2f", ok/np)
      }
    }
    printf "{\"wifi\":%s,\"anchor\":%s,\"accWifi\":%s,\"accAnchor\":%s,\"wifiMatch\":%s}\n", w, a, wa, aa, wm }')
  [ -z "$cal" ] && cal=null
  lf="$STATE/loc.cache"   # 5s 缓存：WebUI 每秒拉一次，dumpsys location 很贵
  [ -s "$lf" ] && [ $(( $(date +%s) - $(stat -c %Y "$lf" 2>/dev/null || echo 0) )) -le 5 ] || loc > "$lf"
  sample | awk -v ts="$(date '+%F %T')" -v auto=$auto -v hunt=$hunt -v run=$run \
                 -v mode="$mode" -v why="$why" -v loc="$(cat "$lf" 2>/dev/null)" \
                 -v rate=$rate -v fh=$fh -v scene="$scene" -v fbase="$fbase" \
                 -v pres=$pr -v prage=$pa -v azim="$azim" -v cal="$cal" \
                 -v jam="$(tail -4 "$DATA/jam.csv" 2>/dev/null | tr '\n' ';')" \
                 -f "$MOD/bin/status.awk"
}

case "$1" in
  sample) sample ;;
  loc) loc ;;
  status) status ;;
  rate)   # rate 0|1|2|3|5：采样间隔（秒），0=自适应
    v=${2:-0}; case "$v" in ''|*[!0-9]*) v=0 ;; esac; [ "$v" -gt 30 ] && v=30
    echo "$v" > "$STATE/rate"; start_daemon; status ;;
  floor)  # floor N：手动指定“我在 N 楼”（B1=-1，B2=-2…）；floor off 清除
    case "$2" in
      off|clear) rm -f "$STATE/floor" ;;
      ''|*[!0-9-]*) ;;
      *)  old=$(cat "$STATE/floor" 2>/dev/null)
          if [ -n "$old" ]; then   # 已有基准：只改楼层号，海拔/气压基准不动
            echo "$2,${old#*,}" > "$STATE/floor"
          else
            p0=$(pres | cut -d, -f1)
            case "$p0" in ''|*[!0-9.]*) p0=0 ;; esac
            echo "$2,$(loc | awk -F, '{print $4}'),$p0" > "$STATE/floor"
          fi ;;
    esac
    status ;;
  fix)    # fix [秒]：拿 GPS。系统只在 App 请求定位时才开卫星，所以必要时拉起地图再切回
    t=${2:-8}; case "$t" in ''|*[!0-9]*) t=8 ;; esac; [ "$t" -gt 30 ] && t=30
    [ "$(settings get secure location_mode 2>/dev/null)" = "0" ] && cmd location set-location-enabled true 2>/dev/null
    rm -f "$STATE/loc.cache"
    cur=$(loc); hit=0
    [ "$(acc_of "$cur")" -le 12 ] && hit=1
    if [ "$hit" = 0 ]; then
      prev=$(dumpsys activity activities 2>/dev/null | grep -m1 topResumedActivity |
             sed -n 's/.*u0 \([^ ]*\) .*/\1/p')
      am start -a android.intent.action.VIEW -d 'geo:0,0?q=0,0' >/dev/null 2>&1
      i=0
      while [ $i -lt $t ]; do
        sleep 2; i=$((i+2)); cur=$(loc)
        [ "$(acc_of "$cur")" -le 12 ] && { hit=1; break; }
      done
      # 回切：优先回到原来的前台；拿不到就按 BACK（否则用户被留在导航里）
      if [ -n "$prev" ]; then am start -n "$prev" >/dev/null 2>&1; else input keyevent KEYCODE_BACK >/dev/null 2>&1; fi
    fi
    printf '%s\n' "$cur" > "$STATE/loc.cache"
    status ;;
  floorh)  # floorh 米：层高（住宅 3.0 / 商铺 4.5 / 商场 5.0 / 地库 3.5…）
    v=${2:-3.0}; case "$v" in ''|*[!0-9.]*) v=3.0 ;; esac; awk -v v="$v" 'BEGIN{printf "%.1f", v}' > "$STATE/floorh"
    status ;;
  stop)   # 停用：关自动/记录，停守护进程，恢复出厂网络掩码（停用后后台不再采样）
    rm -f "$STATE/auto" "$STATE/hunt" "$STATE/why" "$STATE/best"
    p=$(cat "$STATE/daemon.pid" 2>/dev/null); [ -n "$p" ] && kill "$p" 2>/dev/null
    rm -f "$STATE/daemon.pid"
    sh "$0" set5g >/dev/null 2>&1; echo off > "$STATE/mode"
    status ;;
  scene)  # scene 名：切换场景/区域（归档旧轨迹、重置楼层基准）；scene off 清除名字
    case "$2" in
      "") cat "$STATE/scene" 2>/dev/null ;;
      off|clear) rm -f "$STATE/scene"; status ;;
      *)
        old=$(cat "$STATE/scene" 2>/dev/null)
        if [ -s "$DATA/hunt.csv" ]; then
          mkdir -p "$DATA/scenes"
          mv "$DATA/hunt.csv" "$DATA/scenes/${old:-scene}-$(date '+%m%d-%H%M').csv" 2>/dev/null
        fi
        rm -f "$STATE/best" "$STATE/floor"
        printf '%s\n' "$2" > "$STATE/scene"
        status ;;
    esac ;;
  pres) pres ;;   # 供 nrd.sh 刷新气压缓存
  wifi) wifi_fp; echo ;;
  anchor)  # anchor <lat> <lon> | anchor off —— 人工基准点（按场景隔离）
    CS="$STATE/calib"; sc=$(cat "$STATE/scene" 2>/dev/null); [ -n "$sc" ] && CS="$STATE/calib.$sc"
    case "$2" in
      off|clear) rm -f "$CS.anchor"; status ;;
      cur) loc | awk -F, 'NF>=2 && $1!="" {printf "%s %s 4 0 0\n", $1, $2}' > "$CS.anchor"; status ;;
      ''|*[!0-9.-]*) echo "用法: anchor <lat> <lon> | anchor off" ;;
      *) case "$3" in ''|*[!0-9.-]*) echo "用法: anchor <lat> <lon>" ;;
           *) loc | awk -F, -v tl="$2" -v to="$3" 'NF>=2 && $1!="" && $1>0 {printf "%s %s 4 %.8f %.8f\n", tl, to, tl-$1, to-$2}' > "$CS.anchor"; status ;; esac ;;
    esac ;;
  calib)  # calib <lat> <lon> —— 校准：按场景隔离；坐标以最后一次为准；Wi-Fi 指纹累积学习
    sc=$(cat "$STATE/scene" 2>/dev/null); [ -z "$sc" ] && sc=default
    CS="$STATE/calib"; [ "$sc" != "default" ] && CS="$STATE/calib.$sc"
    cw=$(wifi_fp)
    # 指纹累积：旧库 + 新扫描，同 BSSID 取新值（越校准越准）
    printf '%s\n' "$cw" | awk -v old="$CS.wifi.fp" -v newfp="$cw" 'BEGIN{
      while ((getline l < old) > 0) { n=split(l, a, ";");
        for (i=1;i<=n;i++) { if (a[i]=="") continue; split(a[i], kv, "="); m[kv[1]]=kv[2] } }
      close(old)
      n=split(newfp, b, ";")
      for (i=1;i<=n;i++) { if (b[i]=="") continue; split(b[i], kv, "="); m[kv[1]]=kv[2] }
      out=""; for (k in m) out = out (out==""?"":";") k "=" m[k]
      print out
    }' > "$CS.wifi.fp.new" && mv "$CS.wifi.fp.new" "$CS.wifi.fp"
    # 坐标：始终覆盖为最后一次校准（场景内唯一真值）
    printf "%s %s 6\n" "$2" "$3" > "$CS.wifi"
    status ;;
  caloff)  # 清除当前场景的校准
    CS="$STATE/calib"; sc=$(cat "$STATE/scene" 2>/dev/null); [ -n "$sc" ] && CS="$STATE/calib.$sc"
    rm -f "$CS.wifi" "$CS.anchor" "$CS.wifi.fp"; status ;;
  set5g)  cmd phone set-allowed-network-types-for-users -s 0 "$(orig_mask)" && echo 5g > "$STATE/mode" ;;
  setlte) cmd phone set-allowed-network-types-for-users -s 0 "$MASK_LTE" && echo lte > "$STATE/mode" ;;
  auto)
    if [ "$2" = off ]; then rm -f "$STATE/auto" "$STATE/why"; sh "$0" set5g; else touch "$STATE/auto"; start_daemon; fi
    status ;;
  hunt)
    if [ "$2" = off ]; then rm -f "$STATE/hunt" "$STATE/best"; else touch "$STATE/hunt"; start_daemon; fi
    { [ -f "$STATE/auto" ] || [ -f "$STATE/hunt" ]; } || kill "$(cat "$STATE/daemon.pid")" 2>/dev/null
    status ;;
  mark)   # 标记当前点位: mark 客厅
    echo "$(date '+%F %T'),${2:-点},$(loc),$(sample | awk -F'|' '{printf "卡%s:%s/%sdBm;", $1, $2, $5}')" >> "$DATA/pos.csv"
    echo ok ;;
  export)
    d=/sdcard/Download/nrsignal-$(date +%Y%m%d-%H%M)
    mkdir -p "$d" && cp "$DATA"/*.csv "$d"/ 2>/dev/null && echo "$d" || echo "导出失败" ;;
  *) echo "用法: nrctl.sh sample|status|set5g|setlte|auto on|off|hunt on|off|rate N|floor N|off|floorh 米|fix 秒|scene 名|stop|mark 名称|export|wifi|calib lat lon|anchor lat lon|caloff" ;;
esac