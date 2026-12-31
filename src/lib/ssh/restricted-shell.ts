/**
 * Recognise SSH accounts that have no real shell (Hetzner Storage Box,
 * rsync.net, or a ForceCommand wrapper): the login works, but shell syntax
 * such as pipes and arithmetic expansion is rejected or ignored.
 *
 * The marker is never written literally in the probe command, so an error
 * message that echoes the command cannot look like a successful run.
 */
import type { SshCommandResult, SshExecOptions } from './session';
import { RESTRICTED_SHELL_MESSAGE } from './restricted-shell-text';

export type RestrictedShellVerdict = 'shell' | 'restricted' | 'unknown';

type ProbeSession = {
  execCommand(command: string, options?: SshExecOptions): Promise<SshCommandResult>;
};

const PROBE_MARKER = 'LB_SHELL_42';
export const RESTRICTED_SHELL_PROBE_TIMEOUT_MS = 10_000;

/**
 * POSIX sh (bash, dash, ash, BusyBox sh), then fish, then csh/tcsh. Each
 * probe prints the marker only when shell syntax actually ran. A real server
 * with a noisy login banner/profile still prints the marker somewhere in
 * stdout; fish and csh are valid shells (today's commands are sent to the
 * login shell) and must not be called restricted.
 */
const SHELL_PROBES = [
  `printf 'LB_SHELL_%s\\n' "$((40+2))" | cat`,
  `printf 'LB_SHELL_%s\\n' (math 40 + 2)`,
  `@ _lbprobe = 40 + 2; echo LB_SHELL_$_lbprobe`,
];

const CONNECTION_FAILURE_RE =
  /(connection (?:closed|reset|refused|timed out|to .+ (?:closed|reset))|broken pipe|client_loop|kex_exchange|permission denied|host key verification failed|remote host identification|timed out|timeout, server|no route to host|network is unreachable|could not resolve|mux_client|disconnected|not connected to server)/i;

function isConnectionFailure(result: SshCommandResult): boolean {
  if (result.code === null && result.signal) return true;
  const stderr = result.stderr || '';
  if (CONNECTION_FAILURE_RE.test(stderr)) return true;
  // OpenSSH returns 255 for transport/auth errors; a wrapper can also exit 255
  // with a real rejection message, so only an empty stderr is treated as one.
  if (result.code === 255 && !stderr.trim()) return true;
  return false;
}

type ProbeOutcome = 'match' | 'rejected' | 'no-output' | 'connection-failure';

async function runProbe(
  ssh: ProbeSession,
  command: string,
  timeoutMs: number
): Promise<ProbeOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('probe timed out')), timeoutMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  let result: SshCommandResult;
  try {
    result = await ssh.execCommand(command, { signal: controller.signal });
  } catch {
    return 'connection-failure';
  } finally {
    clearTimeout(timer);
  }
  if (isConnectionFailure(result)) return 'connection-failure';
  if ((result.stdout || '').includes(PROBE_MARKER)) return 'match';
  const hadOutput = Boolean((result.stderr || '').trim() || (result.stdout || '').trim());
  const failed = result.code !== 0 && result.code !== null;
  return hadOutput || failed ? 'rejected' : 'no-output';
}

export async function detectRestrictedShell(
  ssh: ProbeSession,
  options: { timeoutMs?: number } = {}
): Promise<RestrictedShellVerdict> {
  const timeoutMs = options.timeoutMs ?? RESTRICTED_SHELL_PROBE_TIMEOUT_MS;
  let rejected = 0;
  for (const command of SHELL_PROBES) {
    const outcome = await runProbe(ssh, command, timeoutMs);
    if (outcome === 'match') return 'shell';
    // Never call a dropped connection or a timeout a restricted shell.
    if (outcome === 'connection-failure') return 'unknown';
    if (outcome === 'rejected') rejected += 1;
  }
  // Some real shell or wrapper we do not know: keep today's behaviour.
  return rejected > 0 ? 'restricted' : 'unknown';
}

export function assertNotRestrictedShell(restrictedShell: boolean | undefined): void {
  if (restrictedShell) throw new Error(RESTRICTED_SHELL_MESSAGE);
}
