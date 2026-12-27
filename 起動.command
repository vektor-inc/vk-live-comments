#!/bin/zsh
cd -- "$(dirname "$0")" || exit 1
export PATH="$HOME/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v npm >/dev/null 2>&1; then
  echo 'Node.jsをインストールしてから起動してください。'
  read -r '?Enterキーで閉じます。'
  exit 1
fi
if [[ ! -d node_modules/electron || ! -d node_modules/ws ]]; then
  npm install || exit 1
fi
npm start
