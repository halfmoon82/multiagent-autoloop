#!/bin/bash
# LaunchAgent wrapper: refresh GitHub release stats, then publish the site summary.
set -euo pipefail

NODE=/opt/homebrew/bin/node
GH=/opt/homebrew/bin/gh
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$HOME/.config/nomoto-site-stats.env"
LOG="$HOME/Library/Logs/nomoto-site-stats.log"

mkdir -p "$(dirname "$LOG")"
exec >>"$LOG" 2>&1

fail() {
  printf '%s ERROR github-site-stats %s\n' "$(date -u +%FT%TZ)" "$1"
  exit 1
}

command -v "$NODE" >/dev/null 2>&1 || fail "node 不存在：$NODE"
command -v "$GH" >/dev/null 2>&1 || fail "gh 不存在：$GH"
test -r "$ENV_FILE" || fail "统计配置不可读：$ENV_FILE"

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export GITHUB_STATS_STATE_PATH="$HOME/Library/Application Support/nomoto-site-stats/github-stats-cache.json"
export GITHUB_STATS_HISTORY_PATH="$HOME/Library/Application Support/nomoto-site-stats/github-stats-history.jsonl"
set -a
source "$ENV_FILE"
set +a

cd "$REPO_ROOT"
printf '%s START github-site-stats interval=600s\n' "$(date -u +%FT%TZ)"
"$GH" auth status >/dev/null 2>&1 || fail 'gh 登录状态不可用；本轮未上传 GitHub 统计'
NODE_USE_ENV_PROXY=1 "$NODE" "$SCRIPT_DIR/github-stats-sync.mjs" --publish --json || fail 'GitHub 统计上传/回读失败；本轮未刷新页面'
NODE_USE_ENV_PROXY=1 "$NODE" "$SCRIPT_DIR/site-stats-sync.mjs" --publish --json || fail '站点统计页面同步失败'
printf '%s OK github-site-stats GitHub 摘要与官网统计同步完成\n' "$(date -u +%FT%TZ)"
