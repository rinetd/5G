# 把 sample 行(phone|rat|arfcn|band|rsrp|rsrq|sinr|lvl|lrsrp|lsnr|reg) 打包成一行 JSON
BEGIN { FS = "|" }
function q(v) { return (v == "") ? "null" : v }
{
  gsub(/"/, "", $2); gsub(/"/, "", $4)
  o  = "{\"i\":" $1
  o  = o ",\"rat\":\"" $2 "\""
  o  = o ",\"band\":\"" $4 "\""
  o  = o ",\"rsrp\":" q($5)
  o  = o ",\"rsrq\":" q($6)
  o  = o ",\"sinr\":" q($7)
  o  = o ",\"lvl\":" q($8)
  o  = o ",\"lrsrp\":" q($9)
  o  = o ",\"lsnr\":" q($10)
  o  = o ",\"reg\":" ($11 == "" ? "null" : $11) "}"
  rows = rows (n++ ? "," : "") o
}
END {
  split(fbase, fb, ",")
  fn = (fb[1] == "") ? 0 : fb[1]
  fa = (fb[2] == "") ? "null" : fb[2]
  fp = (fb[3] == "" || fb[3] == 0) ? "null" : fb[3]
  printf "{\"ts\":\"%s\",\"auto\":%s,\"hunt\":%s,\"run\":%s,\"mode\":\"%s\",\"why\":\"%s\",\"loc\":\"%s\",\"rate\":%s,\"fn\":%s,\"fa\":%s,\"fp\":%s,\"fh\":%s,\"scene\":\"%s\",\"pres\":%s,\"prage\":%s,\"azim\":%s,\"cal\":%s,\"jam\":\"%s\",\"p\":[%s]}\n",
         ts, auto, hunt, run, mode, why, loc, rate, fn, fa, fp, fh, scene, pres, prage, (azim==""?"null":azim), cal, jam, rows
}
