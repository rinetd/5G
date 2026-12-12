#!/system/bin/sh
# nrd: 常驻采样 + 自动选网 + 干扰记录
# 策略目标：省电（自适应采样/探测退避）、少抖动（中位数+滞回+预算+冷却）、低开销（单次 dumpsys、单次 date）
MOD=/data/adb/modules/nr_signal_monitor
CTL="$MOD/bin/nrctl.sh"
DATA=/data/adb/nrsignal/data
STATE=/data/adb/nrsignal/state
mkdir -p "$DATA" "$STATE"
old=$(cat "$STATE/daemon.pid" 2>/dev/null)
[ -n "$old" ] && [ "$old" != "$$" ] && kill -0 "$old" 2>/dev/null && exit 0   # 单实例：已有守护在跑就退
echo $$ > "$STATE/daemon.pid"
trap 'sh "$CTL" set5g >/dev/null 2>&1; [ "$(cat "$STATE/daemon.pid" 2>/dev/null)" = "$$" ] && rm -f "$STATE/daemon.pid"' EXIT

# ——— 可调参数 ———
W_BAD=${NR_W_BAD:-6}        # 连续 6 拍差 → 降级（时间由 sleep 决定，约 20~30s）
W_GOOD=${NR_W_GOOD:-5}       # 连续 5 拍好 → 升级
T_BAD_SINR=${NR_T_BAD_SINR:--1}
T_BAD_RSRP=${NR_T_BAD_RSRP:--108}
T_GOOD_SINR=${NR_T_GOOD_SINR:--2}
T_GOOD_RSRP=${NR_T_GOOD_RSRP:--100}
COOL=${NR_COOL:-180}       # 两次切网最小间隔（秒）
BUDGET=${NR_BUDGET:-4}       # 抖动窗口内允许的切换次数
JWIN=${NR_JWIN:-900}       # 抖动窗口/抖动保护时长（秒）
PROBE_EVAL=${NR_PROBE_EVAL:-70}  # 升到 5G 后的观察期（秒）
BACKOFF="${NR_BACKOFF:-300 600 1200 2400 3600}"   # 探测失败后的退避阶梯（秒）

CSV="$DATA/nr-$(date +%Y%m%d).csv"
log() { echo "$(date '+%F %T') $*" >> "$STATE/log"; tail -n 60 "$STATE/log" > "$STATE/log.t" && mv "$STATE/log.t" "$STATE/log"; }
med() { [ -z "$*" ] && return; printf '%s\n' $* | sort -n | awk '{a[NR]=$1} END{print a[int((NR+1)/2)]}'; }
tailn() { n=$2; set -- $1; [ $# -gt "$n" ] && shift $(($# - n)); echo "$*"; }
# 熄屏检测：优先读 fb blank（便宜），失败再问 power 服务
screen_off() {
  v=$(cat /sys/class/graphics/fb0/blank 2>/dev/null)
  [ -z "$v" ] && v=$(dumpsys power 2>/dev/null | awk -F= '/mWakefulness=/{print $2}')
  case "$v" in 1|Asleep|Dozing) return 0 ;; *) return 1 ;; esac
}

ok_rsrp=""; ok_ts=0; miss=0; last_jam=0; nonr=0
best_sig=$(cat "$STATE/best" 2>/dev/null)   # 搜寻期间迄今最强电平（持久化，重启不丢）
sinr_w=""; rsrp_w=""; bad=0; good=0; nonr=0
mode=$(cat "$STATE/mode" 2>/dev/null); [ -z "$mode" ] && mode=5g
probe_at=$(cat "$STATE/probe_at" 2>/dev/null); [ -z "$probe_at" ] && probe_at=0
bidx=$(cat "$STATE/bidx" 2>/dev/null); [ -z "$bidx" ] && bidx=0
hold_until=$(cat "$STATE/hold" 2>/dev/null); [ -z "$hold_until" ] && hold_until=0
last_switch=0
why=$(cat "$STATE/why" 2>/dev/null)
locc=""; lc=0; tick=0; off=0   # loc/熄屏缓存与轮次

nsw() { awk -v t="$now" -v w="$JWIN" '$1 > t - w' "$STATE/switches" 2>/dev/null | wc -l; }
switch_do() {   # $1 = lte | probe | 5g
  case "$1" in lte) "$CTL" setlte >/dev/null 2>&1 ;; *) "$CTL" set5g >/dev/null 2>&1 ;; esac
  mode=$1; echo "$now" >> "$STATE/switches"; last_switch=$now
  bad=0; good=0; sinr_w=""; rsrp_w=""
  probe_at=0
  [ "$1" = lte ] && probe_at=$((now + $(next_n)))
  [ "$1" = probe ] && probe_at=$((now + PROBE_EVAL))
  echo "$probe_at" > "$STATE/probe_at"
}
next_n() { set -- $BACKOFF; i=$((bidx + 1)); [ $i -gt $# ] && i=$#; eval echo \${$i}; }

while :; do
  set -- $(date '+%s;%F %T'); now=${1%;*}; ts=${1#*;}; ts="$ts ${2:-}"
  rows=$("$CTL" sample)
  [ -z "$rows" ] && { sleep 10; continue; }

  # 一次 awk 同时写 CSV 与取主卡（省 fork）
  main=$(printf '%s\n' "$rows" | awk -v t="$ts" -v f="$CSV" -F'|' 'NF>3{print t "," $0 >> f} $1==0 && !m {m=$0} END{if(m) print m}')
  # 副卡当前制式（纯 shell 解析，避免多 fork）：双卡 5G 常常射频分时
  rat2=""
  oifs=$IFS; IFS='
'
  for line in $rows; do case "$line" in 0\|*) ;; *) t=${line#*|}; rat2=${t%%|*} ;; esac; done
  IFS=$oifs
  IFS='|' read -r _ rat _ _ rsrp _ sinr _ _ _ reg call <<EOF
${main:-0|NA}
EOF

  case "$reg" in ""|0) healthy=1 ;; *) healthy=0 ;; esac
  [ -z "$rsrp" ] && [ -z "$sinr" ] && [ "$rat" != LTE ] && healthy=0

  # —— 干扰判定：短暂从有服务变整卡无服务，且此前不弱 ——
  if [ "$healthy" = 1 ]; then
    miss=0; ok_rsrp=${rsrp:-$ltersrp}; ok_ts=$now
  else
    miss=$((miss + 1))
    if [ "$miss" -ge 3 ] && [ -n "$ok_rsrp" ] && [ "$ok_rsrp" -gt -108 ] \
       && [ $((now - ok_ts)) -le 180 ] && [ $((now - last_jam)) -gt 300 ]; then
      last_jam=$now; loc=$("$CTL" loc 2>/dev/null)
      echo "$ts,${loc:-,,},${ok_rsrp},${sinr:-}" >> "$DATA/jam.csv"
      log "干扰: 落差记录 ok=$ok_rsrp"
    fi
  fi

  # —— 轨迹记录：ts,lat,lon,acc,alt,rsrp,sinr,reg,score （9 列）——
  if [ -f "$STATE/hunt" ]; then
    lc=$((lc + 1)); if [ $((lc % 3)) = 1 ] || [ -z "$locc" ]; then locc=$("$CTL" loc 2>/dev/null); fi
    la=""; lo=""; ac=""; al=""
    case "$locc" in *,*,*,*) la=${locc%%,*}; r=${locc#*,}; lo=${r%%,*}; r=${r#*,}; ac=${r%%,*}; al=${r#*,} ;; esac
    sig=${rsrp:-$ltersrp}   # 驻留 LTE 时无 NR 电平，回落到 LTE RSRP
    if [ -n "$sig" ] && { [ -z "$best_sig" ] || [ "$sig" -gt "$best_sig" ]; }; then
      best_sig=$sig; echo "$best_sig" > "$STATE/best"
    fi
    score=0
    if [ -n "$best_sig" ] && [ -n "$sig" ]; then
      score=$((best_sig - sig)); [ "$score" -lt 0 ] && score=0; [ "$score" -gt 25 ] && score=25
    fi
    # 第 10 列＝当时气压（hPa，仅供 WebUI 算真实楼层；无数据留空）
    pf="$STATE/pres.cache"; now=$(date +%s); mt=$(stat -c %Y "$pf" 2>/dev/null || echo 0)
    if [ ! -s "$pf" ] || [ $((now - mt)) -gt 30 ]; then "$CTL" pres > "$pf" 2>/dev/null; mt=$(date +%s); fi
    pv=$(cut -d, -f1 "$pf" 2>/dev/null); paged=$(cut -d, -f2 "$pf" 2>/dev/null)
    case "$pv" in ''|*[!0-9.]*) pv="" ;; esac
    case "$paged" in ''|*[!0-9]*) paged=0 ;; esac
    [ -n "$pv" ] && [ $((paged + now - mt)) -gt 90 ] && pv=""   # 气压过期就别写进轨迹，免得楼层算错
    echo "$ts,$la,$lo,$ac,$al,$sig,$sinr,$reg,$score,$pv" >> "$DATA/hunt.csv"
  fi

  # —— 自动选网：中位数判据 + 滞回 + 冷却 + 切换预算 + 探测退避 + 通话/熄屏避让 ——
  slp=10
  if [ -f "$STATE/auto" ]; then
    if [ "$rat" = NR ] && [ -n "$sinr" ]; then
      sinr_w=$(tailn "$sinr_w $sinr" $W_BAD); rsrp_w=$(tailn "$rsrp_w $rsrp" $W_BAD)
    fi
    ms=$(med "$sinr_w"); mr=$(med "$rsrp_w"); [ -z "$ms" ] && ms=0; [ -z "$mr" ] && mr=-200
    nr_seen=$([ -n "$sinr_w" ] && echo 1 || echo 0)
    tick=$((tick + 1))
    [ $((tick % 10)) = 1 ] && { if screen_off; then off=1; else off=0; fi; }
    cool_done=$((now - last_switch >= COOL))
    hold=$([ "$now" -lt "$hold_until" ] && echo 1 || echo 0)
    busy_call=0; [ "${call:-0}" != 0 ] && busy_call=1

    case "$mode" in
      5g)
        if [ "$rat" = NR ]; then nonr=0; else nonr=$((nonr + 1)); fi
        if [ "$rat" = NR ] && { [ "$ms" -lt "$T_BAD_SINR" ] || [ "$mr" -lt "$T_BAD_RSRP" ]; }
        then bad=$((bad + 1)); good=0
        else bad=0; good=$((good + 1)); fi
        if [ "$nonr" -ge 3 ] && [ "$rat2" != NR ] && [ "$cool_done" = 1 ] && [ "$hold" = 0 ]; then
          # 掩码允许 NR 却持续驻留 LTE：说明本处无 NR 覆盖，锁 LTE 省掉反复搜网
          if [ "$busy_call" = 1 ]; then why="通话中，推迟切网"; slp=5
          else why="驻留 LTE（无 NR 覆盖），锁 LTE 省电"; log "$why"; switch_do lte; fi
        elif [ "$nonr" -ge 3 ] && [ "$rat2" = NR ]; then
          why="副卡占着 5G（双卡射频分时）"
        elif [ "$bad" -ge $((W_BAD - 1)) ] && [ "$cool_done" = 1 ] && [ "$hold" = 0 ]; then
          if [ "$busy_call" = 1 ]; then
            why="通话中，推迟切网"; slp=5
          else
            if [ "$(nsw)" -ge "$BUDGET" ]; then
              hold_until=$((now + JWIN)); echo "$hold_until" > "$STATE/hold"
              why="抖动保护：${JWIN}s 内切网 $(nsw) 次，先锁 LTE"
            else
              why="5G 中位 SINR ${ms}/RSRP ${mr} 持续偏低"
            fi
            log "降级 LTE（$why）"; switch_do lte
          fi
        fi
        slp=$([ "$bad" -gt 0 ] && echo 3 || echo 10) ;;
      lte)
        if [ "$hold" = 1 ]; then slp=30
        elif [ "$now" -ge "$probe_at" ] && [ "$off" = 0 ] && [ "$cool_done" = 1 ] && [ "$busy_call" = 0 ]; then
          log "探测 5G（退避档 $((bidx + 1))）"; switch_do probe
        else
          slp=$([ "$off" = 1 ] && echo 30 || echo 15)
          # 熄屏时推迟探测：夜里没人用，反复折腾射频只费电
          [ "$off" = 1 ] && [ "$now" -ge "$probe_at" ] && { probe_at=$((now + 300)); echo "$probe_at" > "$STATE/probe_at"; }
        fi ;;
      probe)
        if [ "$rat" = NR ] && [ -n "$sinr" ]; then good=$((good + 1)); else good=0; fi
        slp=3
        if [ "$now" -ge "$probe_at" ]; then
          if [ "$busy_call" = 1 ]; then
            probe_at=$((now + 30)); echo "$probe_at" > "$STATE/probe_at"   # 通话中不评估，先别断
          elif [ "$good" -ge 3 ] && [ "$ms" -ge "$T_GOOD_SINR" ] && [ "$mr" -ge "$T_GOOD_RSRP" ]; then
            mode=5g; bidx=0; why=""; log "留在 5G（SINR ${ms} RSRP ${mr}）"
          else
            # 一次都没看到 NR = 5G 侧不可用，直接跳两档，别来回折腾
            if [ "$nr_seen" = 1 ]; then bidx=$((bidx + 1)); why="探测失败：SINR ${ms}/RSRP ${mr}"
            elif [ "$PROBE_EVAL" -ge 30 ]; then bidx=$((bidx + 2)); why="探测失败：5G 不可用"
            else bidx=$((bidx + 1)); why="探测失败：观察期未见 NR"; fi
            if [ "$(nsw)" -ge "$BUDGET" ]; then
              hold_until=$((now + JWIN)); echo "$hold_until" > "$STATE/hold"
              why="${why}（抖动保护，暂停试探）"
            fi
            log "$why"; switch_do lte
          fi
          good=0; sinr_w=""; rsrp_w=""
        fi ;;
    esac
    echo "$mode" > "$STATE/mode"; echo "$bidx" > "$STATE/bidx"
    [ "$hold" = 1 ] && [ "$now" -ge "$hold_until" ] && { why=""; log "抖动保护结束，恢复试探"; }
    echo "$why" > "$STATE/why"
    [ "$off" = 1 ] && [ "$slp" -lt 30 ] && slp=30
  elif [ -f "$STATE/hunt" ]; then
    slp=2
  else
    slp=5
  fi
  RATE=$(cat "$STATE/rate" 2>/dev/null)   # WebUI 指定刷新率（秒）；0/空 = 自适应
  case "$RATE" in ''|*[!0-9]*) ;; 0) ;; *) slp=$RATE; [ "$off" = 1 ] && [ "$slp" -lt 10 ] && slp=10 ;; esac
  sleep "$slp"
done