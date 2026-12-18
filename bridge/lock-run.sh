#!/bin/bash
# lock-run.sh — 在单个互斥文件上等待锁，拿到后才执行命令。
# 等锁失败与命令自身退出码必须可区分：只有前者写 launch-state=not-started 标记并退出 75。
# 用法: lock-run.sh <lock_file> <wait_sec> <label> <cmd...>
set -u
file="${1:?lock_file}" wait="${2:?wait_sec}" label="${3:?label}"
[ "$#" -ge 4 ] || { echo "lock-run: 缺命令参数" >&2; exit 64; }
shift 3
inner="$*"
mkdir -p "$(dirname "$file")" 2>/dev/null || { echo "lock-run: lock_file 目录不可创建: $file" >&2; exit 64; }
# 分组只屏蔽本次打开错误；不能把后续标记和被命命令的 stderr 一起关掉。
{ exec {fd}>"$file"; } 2>/dev/null || { echo "lock-run: lock_file 不可打开: $file" >&2; exit 64; }
if ! flock -w "$wait" "$fd"; then
  echo "lock-run: launch-state=not-started" >&2
  echo "lock-run: ${wait}s 内未拿到锁（label=${label}）" >&2
  exit 75
fi
# 保持 fd 到命令结束；命令退出码原样透传，包括命令自己的 75，且不补任何未启动标记。
bash -c "$inner"
