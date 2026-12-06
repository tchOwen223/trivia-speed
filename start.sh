#!/bin/zsh
# Start the bot. Usage: ./start.sh "<menti code or link>" "<team name>"   |   ./start.sh --mock   |   ./start.sh --selftest
cd "${0:A:h}"
if ! command -v node >/dev/null; then   # node from nvm or Homebrew when the shell has no PATH set up
  NODEBIN=$(ls -d $HOME/.nvm/versions/node/*/bin 2>/dev/null | tail -1)
  export PATH="$NODEBIN:/opt/homebrew/bin:$PATH"
fi
[ -d node_modules/playwright ] || npm install --silent
exec node bot.mjs "$@"
