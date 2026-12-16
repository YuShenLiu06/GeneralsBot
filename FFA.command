#!/bin/zsh -f
# Run this yourself in macOS Terminal. The ID never goes in argv, a file, or the environment.
unsetopt XTRACE VERBOSE
set -eu
cd -- "${0:A:h}"
if ! command -v node >/dev/null; then
  for dir in "$HOME"/.nvm/versions/node/v24.*/bin(N) /opt/homebrew/bin /usr/local/bin; do
    if [[ -x "$dir/node" ]]; then export PATH="$dir:$PATH"; break; fi
  done
fi
if [[ ! -t 0 || ! -t 1 ]] || ! command -v node >/dev/null; then
  print '请在本机终端用 Node 24 运行。'; exit 1
fi
entry_flags=()
if [[ "${1:-}" == --first && $# -eq 1 ]]; then
  print '申请首次命名为 [Bot] BEICHEN，服务器确认成功后才排一局 FFA。'
  print '只能使用自己尚未命名的机器人身份。不能使用已命名的 SkydiveBot2026。'
  print '命名通常不能再更改。若遭拒将停止并提示联系官方。'
  IFS= read -r 'choice?确认首次命名并排队请输入 YES，其他输入退出 > '
  [[ "$choice" == YES ]] || exit 1
  entry_flags+=(--first)
elif [[ $# -gt 0 ]]; then
  print '仅支持 --first 或无参数。'; exit 1
else
  IFS= read -r 'choice?仅用于已有 [Bot] 身份。确认已注册并排一局 FFA 请输入 YES > '
  [[ "$choice" == YES ]] || exit 1
fi
print '输入后回车即由本机客户端通过加密连接向 botws.generals.io 提交入队。'
print '请勿在共享屏幕下操作。Ctrl+C 取消。观战 http://127.0.0.1:5179/'
(
  print -nu2 'user_id（隐藏输入）> '
  IFS= read -rs private_input </dev/tty
  print -u2 ''
  [[ -n "$private_input" ]] || exit 1
  builtin print -rn -- "$private_input"
) | node app.mjs --ffa --port 5179 --pipe "${entry_flags[@]}"
