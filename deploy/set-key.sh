#!/bin/sh
# Saves the API key that agents use and restarts the app. Give ArkPrompt its own key with a spending limit.
#   set-key.sh             an Anthropic key
#   set-key.sh deepseek    a DeepSeek key: agents then use the models in deploy/deepseek.env
# The key is asked for, or read from standard input when that is not a terminal.
set -eu
provider=${1-anthropic}
case $provider in
    anthropic | deepseek) ;;
    *) echo "Use: set-key.sh [deepseek]" >&2; exit 2 ;;
esac
if [ -t 0 ]; then
    trap 'stty echo' EXIT
    printf 'API key for %s (hidden): ' "$provider"
    stty -echo
fi
read -r key || true
if [ -t 0 ]; then echo; fi
[ -n "$key" ] || { echo "Nothing was saved."; exit 1; }
printf 'ARKPROMPT_PROVIDER=%s\nARKPROMPT_KEY=%s\n' "$provider" "$key" | \
    sudo sh -c 'umask 077 && cat > /etc/arkprompt.env.new && mv /etc/arkprompt.env.new /etc/arkprompt.env'
sudo systemctl restart arkprompt
echo "Saved. Agents can run now."
