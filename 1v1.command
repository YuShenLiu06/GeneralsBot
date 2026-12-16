#!/bin/zsh -f
unsetopt XTRACE VERBOSE
set -eu
cd -- "${0:A:h}"
if (( $# )) || [[ ! -t 0 || ! -t 1 ]]; then
  print -u2 '请在本机终端直接运行 1v1.command，无需参数。'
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
if /usr/sbin/lsof -nP -t -iTCP:5180 -sTCP:LISTEN >/dev/null; then
  print -u2 '5180 已被占用。若已启动了 1v1，请打开 http://127.0.0.1:5180/ 查看。'
  exit 1
fi
print '北辰 · 官方机器人服 1v1 · 仅一局'
print '请使用已命名的 [Bot] BEICHEN 身份。此入口不注册、不改名、不加入 FFA。'
print '仅在你决定入队时输入。回车会由本机客户端通过加密连接向 botws.generals.io 发送入队请求。'
print '观战 http://127.0.0.1:5180/  ·  留在本窗口运行，Ctrl+C 停止。'
(
  print -nu2 'user_id（隐藏输入，直接回车取消）> '
  IFS= read -rs private_input </dev/tty || exit 1
  print -u2 ''
  [[ -n "$private_input" ]] || exit 1
  builtin print -rn -- "$private_input"
) | node app.mjs --duel --pipe --port 5180
