#!/bin/zsh -f
unsetopt XTRACE VERBOSE
set -eu
cd -- "${0:A:h}"
if (( $# )) || [[ ! -t 0 || ! -t 1 ]]; then
  print -u2 '请在本机终端直接运行 mvpf.command，无需参数。'
  exit 1
fi
if ! command -v node >/dev/null; then
  for dir in "$HOME"/.nvm/versions/node/v24.*/bin(N) /opt/homebrew/bin /usr/local/bin; do
    if [[ -x "$dir/node" ]]; then export PATH="$dir:$PATH"; break; fi
  done
fi
if ! command -v node >/dev/null; then
  print -u2 '没有找到已安装的 Node，请从可运行 Node 的终端启动。'
  exit 1
fi
if /usr/sbin/lsof -nP -t -iTCP:5181 -sTCP:LISTEN >/dev/null; then
  print -u2 '5181 已被占用。请检查之前的私人房观战台，未连接。'
  exit 1
fi
print '北辰 · 官方机器人服私人房 mvpf · 支持多人和观众 · 仅一局'
print '请确认北辰没有在其他队列或对局中。偏好 Team 2，实际分队以房间为准。'
print '只使用已有的 [Bot] BEICHEN 身份。输入后按回车，经加密连接向 botws.generals.io 请求入房。'
print '不会注册、改名或排公共队列。等待 queue_update 确认入房，再输入 ready。'
print '可在 Chrome 原房间参战或观战，北辰视野见 http://127.0.0.1:5181/ 。Ctrl+C 退出。'
unset BOT_USER_ID private_input
(
  print -nu2 '北辰专用凭据（输入隐藏，直接回车取消）> '
  IFS= read -rs private_input </dev/tty || exit 1
  print -u2 ''
  [[ -n "$private_input" ]] || exit 1
  builtin print -rn -- "$private_input"
) | node app.mjs --room mvpf --team 2 --pipe --port 5181
