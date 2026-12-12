#!/bin/sh
# 推送模块到手机：sh deploy.sh
set -e
cd "$(dirname "$0")/module"
M=/data/adb/modules/nr_signal_monitor
for f in bin/nrctl.sh bin/nrd.sh bin/parse.awk bin/status.awk webroot/app.js webroot/index.html webroot/style.css module.prop service.sh; do
  adb push "$f" "/data/local/tmp/$(basename "$f")" >/dev/null
done
adb shell "su -c 'cp /data/local/tmp/nrctl.sh /data/local/tmp/nrd.sh /data/local/tmp/parse.awk /data/local/tmp/status.awk $M/bin/ && cp /data/local/tmp/app.js /data/local/tmp/index.html /data/local/tmp/style.css $M/webroot/ && cp /data/local/tmp/module.prop $M/ && cp /data/local/tmp/service.sh $M/ && chmod 755 $M/bin/*.sh $M/service.sh && chmod 644 $M/bin/*.awk $M/webroot/* $M/module.prop'"
for f in bin/nrctl.sh bin/nrd.sh bin/parse.awk bin/status.awk webroot/app.js webroot/index.html webroot/style.css; do
  a=$(md5sum "$f" | cut -d' ' -f1)
  b=$(adb shell "su -c 'md5sum $M/$f'" | cut -d' ' -f1)
  [ "$a" = "$b" ] && echo "OK   $f" || echo "FAIL $f"
done