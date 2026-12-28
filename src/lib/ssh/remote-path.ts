/**
 * `PATH` for commands run on a server (or this host) without a login shell,
 * which may start with a minimal one. The usual folders come first; then NixOS,
 * which keeps programs such as rsync and docker in its system profile, and
 * finally whatever the server already had (user profiles, NAS add-ons).
 */
export const REMOTE_STANDARD_PATH =
  'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/run/current-system/sw/bin:$PATH"';
