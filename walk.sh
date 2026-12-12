#!/bin/bash
# 走动找最佳位置：每到一个点起个名，回车开始采样
cd "$(dirname "$0")" || exit 1
i=0
while :; do
  read -rp "位置名称（直接回车结束并出排名）: " label
  [ -z "$label" ] && break
  i=$((i+1))
  read -rp "站到「$label」后按回车，开始 45 秒采样..." _
  python3 nrlog.py "pos$i.csv" 45 "$label"
done
echo
python3 compare.py pos*.csv 2>/dev/null
