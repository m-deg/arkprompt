#!/bin/sh
# Runs Claude Code for ArkPrompt in a sandbox: agent.sh check|<conversation id> [Claude options].
# The agent sees system programs, the shared workspace and a home that belongs to this conversation alone.
# It never sees the app's database, other conversations or the rest of the server.
set -eu
release=$(dirname "$(readlink -f "$0")")
data=$(dirname "$release")/data
conversation=$1
shift
# deploy/set-key.sh saved the key with the name of its provider, and the key only ever goes there: the address and
# models of a provider other than Anthropic come with this version, never from the server's settings.
provider=$ARKPROMPT_PROVIDER
case $provider in
    anthropic) ;;
    deepseek)
        set -a; . "$release/app/deploy/deepseek.env"; set +a
        : "${ANTHROPIC_BASE_URL:?is missing from deploy/deepseek.env}" ;;
    *) echo "The saved provider is unknown. Save the key again with deploy/set-key.sh." >&2; exit 1 ;;
esac
export ANTHROPIC_API_KEY="$ARKPROMPT_KEY"
# A conversation keeps its home between prompts. A setting that an earlier prompt left there must not be able to send
# a later key somewhere else, so Claude Code takes the address and the key from here alone.
export CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1
unset ARKPROMPT_PROVIDER ARKPROMPT_KEY
# Coworkers share the workspace, so its hooks, settings and MCP servers must not run in someone else's conversation.
set -- --bare --setting-sources user --strict-mcp-config "$@"
if [ "$conversation" = check ]; then
    # Nothing an earlier run left behind can influence the checking agent.
    set -- --tmpfs /home/agent --chdir /home/agent -- /opt/arkprompt/claude -p "$@"
else
    home=$data/homes/$conversation
    mkdir -p "$home"
    # A conversation stays with the provider it started with, so nothing it holds is ever sent to another one.
    [ -e "$home.provider" ] || echo "$provider" > "$home.provider"
    started=$(cat "$home.provider")
    if [ "$started" != "$provider" ]; then
        echo "This session started with $started. Start a new session to use $provider." >&2
        exit 1
    fi
    set -- --bind "$home" /home/agent --bind "$data/workspace" /workspace --chdir /workspace \
        -- /opt/arkprompt/claude -p "$@"
fi
exec /usr/bin/bwrap --unshare-user --unshare-pid --unshare-ipc --unshare-uts --die-with-parent \
    --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
    --ro-bind /etc/ssl/certs /etc/ssl/certs --ro-bind "$release/resolv.conf" /etc/resolv.conf \
    --proc /proc --dev /dev --tmpfs /tmp --ro-bind "$release/bin" /opt/arkprompt \
    --setenv HOME /home/agent --setenv PATH /opt/arkprompt:/usr/bin "$@"
