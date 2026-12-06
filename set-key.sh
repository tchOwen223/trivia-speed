#!/bin/zsh
# Saves an API key in the Mac Keychain. You type it, nothing is shown.
# Usage: ./set-key.sh gemini   |   ./set-key.sh groq   |   ./set-key.sh openrouter
P=${1:-gemini}
case $P in gemini|groq|openrouter) ;; *) echo "Use: ./set-key.sh gemini | groq | openrouter"; exit 1;; esac
echo "Paste your $P API key when asked (twice). It stays hidden."
security add-generic-password -U -a "$USER" -s "trivia-speed-$P" -w && echo "Saved. Now run ./start.sh --selftest"
