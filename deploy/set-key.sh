#!/bin/sh
# Saves the Anthropic API key that agents use. Give ArkPrompt its own key with a spending limit.
set -eu
trap 'stty echo' EXIT
printf 'Anthropic API key (hidden): '
stty -echo
read -r key
echo
[ -n "$key" ] || { echo "Nothing was saved."; exit 1; }
printf 'ANTHROPIC_API_KEY=%s\n' "$key" | \
    sudo sh -c 'umask 077 && cat > /etc/arkprompt.env.new && mv /etc/arkprompt.env.new /etc/arkprompt.env'
sudo systemctl restart arkprompt
echo "Saved. Agents can run now."
