#!/bin/bash
# slot-run.sh — 在「N 路并发槽」里找一个空槽执行命令；全占则轮询等待。
#
# 为什么需要它：桥的问答（node 进程）要和 cron 跑批（bash, lib.sh 的 acquire_lock）
# 共用同一套槽文件 locks/slot-N.lock —— 只有共用，两边才在「几路并发」上互相可见、
# 真互斥。锁的语义与 lib.sh 完全一致：
#   · 拿到空槽 → 写 slot-N.txt 登记（跑批侧日志/死线哨兵能看出是谁在占）
#   · 拿不到   → 试下一个槽；全占则每 5s 重试，总时长超过 wait_sec 放弃
#   · 退出码   ：命令的退出码透传；等不到空槽 75；参数错 64
# 「锁被占」用 125 这个中间码区分（flock 惯例），不会与命令自身的退出码混淆。
# 等锁超时时另写独占标记 launch-state=not-started；调用方必须同时认标记，不能只认 75，
# 因为被执行的命令本身也允许退出 75，那代表“已经启动后失败”，绝不能被当成未启动重跑。
#
# 用法: slot-run.sh <slots> <lock_dir> <wait_sec> <label> <cmd...>
#   cmd 是完整命令串，内部经 bash -c 执行；label 写进槽登记文件（给人看的任务名）。
set -u
slots="${1:?slots}" dir="${2:?lock_dir}" wait="${3:?wait_sec}" label="${4:?label}"
[ "$#" -ge 5 ] || { echo "slot-run.sh: 缺命令参数" >&2; exit 64; }
shift 4
mkdir -p "$dir" 2>/dev/null || { echo "slot-run.sh: lock_dir 不可创建: $dir" >&2; exit 64; }
inner="$*"

run_in_slot() {  # run_in_slot <slot编号> → 0/命令rc=已执行；125=该槽被占
  local s="$1" fd rc
  # exec 不带命令时重定向会永久生效；用分组只屏蔽本次打开错误，不能把后续等锁标记和 agent stderr 全关掉。
  { exec {fd}>"$dir/slot-$s.lock"; } 2>/dev/null || return 125
  if ! flock -n "$fd"; then
    eval "exec $fd>&-" 2>/dev/null
    return 125
  fi
  echo "$label pid=$$ slot=$s since=$(date '+%F %T')" >"$dir/slot-$s.txt" 2>/dev/null || true
  bash -c "$inner"
  rc=$?
  rm -f "$dir/slot-$s.txt" 2>/dev/null
  eval "exec $fd>&-" 2>/dev/null
  return "$rc"
}

deadline=$(( $(date +%s) + wait ))
while :; do
  for ((s = 1; s <= slots; s++)); do
    run_in_slot "$s"
    rc=$?
    [ "$rc" -eq 125 ] && continue
    exit "$rc"
  done
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "slot-run: launch-state=not-started" >&2
    echo "slot-run: ${wait}s 内无空槽（共 ${slots} 路，label=${label}）" >&2
    exit 75
  fi
  sleep 5
done
