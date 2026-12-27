#!/bin/sh
# Runs Claude Code for ArkPrompt in a sandbox: agent.sh check|<conversation id> [Claude options].
# The agent sees system programs, the shared workspace and a home that belongs to this conversation alone.
# It never sees the app's database, other conversations or the rest of the server.
set -eu
release=$(dirname "$(readlink -f "$0")")
data=$(dirname "$release")/data
conversation=$1
shift
# Coworkers share the workspace, so its hooks, settings and MCP servers must not run in someone else's conversation.
set -- --bare --setting-sources user --strict-mcp-config "$@"
if [ "$conversation" = check ]; then
    # Nothing an earlier run left behind can influence the checking agent.
    set -- --tmpfs /home/agent --chdir /home/agent -- /opt/arkprompt/claude -p "$@"
else
    mkdir -p "$data/homes/$conversation"
    set -- --bind "$data/homes/$conversation" /home/agent --bind "$data/workspace" /workspace --chdir /workspace \
        -- /opt/arkprompt/claude -p "$@"
fi
exec /usr/bin/bwrap --unshare-user --unshare-pid --unshare-ipc --unshare-uts --die-with-parent \
    --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
    --ro-bind /etc/ssl/certs /etc/ssl/certs --ro-bind "$release/resolv.conf" /etc/resolv.conf \
    --proc /proc --dev /dev --tmpfs /tmp --ro-bind "$release/bin" /opt/arkprompt \
    --setenv HOME /home/agent --setenv PATH /opt/arkprompt:/usr/bin "$@"
