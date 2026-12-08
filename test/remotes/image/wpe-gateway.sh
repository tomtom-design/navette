#!/bin/bash
# sshd ForceCommand emulating WP Engine's SSH gateway (ssh-wp with SSH_GATEWAY=wpe).
#
# Observed on WP Engine (2026-12-07): the gateway parses the client's command once more than sshd + the
# login shell. It splits SSH_ORIGINAL_COMMAND shell-style (quote removal, NO variable/glob/command
# expansion), re-joins the words with single spaces and runs the result with `bash -c`. So
#   cd /sites/x && wp eval 'echo "a" . f(1);'
# reaches bash as
#   cd /sites/x && wp eval echo "a" . f(1);        -> syntax error near unexpected token `('
# Python's shlex.split (POSIX mode, no comments) does the same quote removal without expansion.
# Everything else is a normal session: same user, environment and stdin/stdout (rsync works through it).
set -u

if [ -z "${SSH_ORIGINAL_COMMAND+x}" ]; then
  exec bash -l   # interactive login: plain shell
fi

case "$SSH_ORIGINAL_COMMAND" in
  internal-sftp | */sftp-server) exec /usr/lib/openssh/sftp-server ;;   # sftp subsystem passes through
esac

joined="$(python3 -c 'import os, shlex, sys; sys.stdout.write(" ".join(shlex.split(os.environ["SSH_ORIGINAL_COMMAND"])))')" || {
  echo "gateway: cannot parse the command line" >&2
  exit 2
}
exec bash -c "$joined"
