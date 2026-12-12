#!/system/bin/sh
# 开机时若上次开着自动/搜寻，则续跑守护进程
F=/data/adb/nrsignal/state
{ [ -f "$F/auto" ] || [ -f "$F/hunt" ]; } && setsid /data/adb/modules/nr_signal_monitor/bin/nrd.sh >/dev/null 2>&1 &
