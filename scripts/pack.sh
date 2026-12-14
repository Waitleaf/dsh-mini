#!/usr/bin/env bash
# 生成部署包 artifacts/dsh-mini.tar.gz。
#
# 包内只含源码与配置模板，不含 node_modules / dist / .env / .git：
#   - node_modules 体积大且目标机要按平台重装
#   - dist 由 `npm start` 自动编译，放进去反而会和源码不同步
#   - .env 含密钥，绝对不能进包（本项目的 .env 从来不落盘到版本库）
#
# 用法：
#   bash scripts/pack.sh               # 输出 artifacts/dsh-mini.tar.gz
#   bash scripts/pack.sh /tmp/x.tar.gz # 指定输出路径
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
name="$(basename "$root")"
out="${1:-$root/artifacts/dsh-mini.tar.gz}"

mkdir -p "$(dirname "$out")"
out="$(cd "$(dirname "$out")" && pwd)/$(basename "$out")"

# 在上一级目录打包，包内路径为 dsh-mini/...，解开后是一个完整项目目录
cd "$root/.."
tar \
  --exclude="$name/node_modules" \
  --exclude="$name/dist" \
  --exclude="$name/artifacts" \
  --exclude="$name/.env" \
  --exclude="$name/.git" \
  --exclude="$name/.DS_Store" \
  -czf "$out" "$name"

echo "已生成 $out（$(du -h "$out" | cut -f1)）"
