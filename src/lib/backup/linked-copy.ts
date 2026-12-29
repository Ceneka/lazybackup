/**
 * Linked copies ("Also copy to…", the 3-2-1 rule).
 *
 * A copy has no source of its own: it re-lands the parent run's output to a
 * second destination right after the parent succeeds. These helpers are pure
 * (no DB / Node imports) so the form, API validation and tests can share them.
 */

import {
  destinationEndpointIdentity,
  destinationEndpointsMatch,
  normalizeDestinationPathForCompare,
  pathsNest,
  type DestinationEndpointOptions,
} from './destination';
import {
  buildRestoreSnapshot,
  type RestoreConfigSnapshot,
  type RestoreSnapshotConfigLike,
} from './restore-snapshot';

/**
 * Placeholder stored in `sourcePath` for a copy row. SQLite keeps the source
 * columns NOT NULL; the runner derives the real transfer source from the
 * parent run instead of reading these values.
 */
export const LINKED_COPY_SOURCE_PATH = 'linked-copy';

/**
 * Placeholder cron stored on a copy. Copies are triggered by their parent, never
 * by the scheduler; the value only has to be a valid 5-field expression.
 */
export const LINKED_COPY_SCHEDULE = '0 0 1 1 *';

export const LINKED_COPY_NO_CHAIN_MESSAGE =
  'A linked copy cannot be the parent of another copy (no chains)';
export const LINKED_COPY_PEER_PARENT_MESSAGE =
  'Cannot copy from a Bro Space destination yet; the parent destination must be local, server or S3';
export const LINKED_COPY_SAME_DESTINATION_MESSAGE =
  "Copy destination must differ from the parent's destination";
export const LINKED_COPY_NESTED_DESTINATION_MESSAGE =
  "Copy destination must not be inside the parent's destination (or contain it)";
export const LINKED_COPY_INSTANCE_PARENT_MESSAGE =
  'LazyBackup instance backups cannot be linked-copied yet: their archive is passphrase-wrapped, not age-vault encrypted. Create a separate instance backup for the second destination.';
export const LINKED_COPY_IMMUTABLE_MESSAGE =
  'copyOfConfigId cannot be changed after creation';

export type LinkedCopyParentLike = {
  id: string;
  name: string;
  copyOfConfigId?: string | null;
  /** Parent source type; `lazybackup_instance` parents are not supported (v1). */
  sourceType?: string | null;
  destinationKind?: string | null;
  destinationServerId?: string | null;
  destinationS3ProfileId?: string | null;
  destinationPeerId?: string | null;
  destinationPath: string;
  /** Physical endpoint details when known (non-secret fields). */
  destinationServer?: DestinationEndpointOptions['destinationServer'];
  destinationS3Profile?: DestinationEndpointOptions['destinationS3Profile'];
  /** SSH auth mode of the destination server, when the parent lands there. */
  destinationServerAuthType?: string | null;
};

export type LinkedCopyDestinationLike = {
  destinationKind?: string | null;
  destinationServerId?: string | null;
  destinationS3ProfileId?: string | null;
  destinationPeerId?: string | null;
  destinationPath: string;
  destinationServer?: DestinationEndpointOptions['destinationServer'];
  destinationS3Profile?: DestinationEndpointOptions['destinationS3Profile'];
};

export type LinkedCopyIssue = { path: string[]; message: string };

/**
 * Parent-only blockers, checked by the server before it looks at the copy
 * destination. Exported so the UI can disable **Add copy** with the same rule
 * instead of drifting from the API.
 */
export function linkedCopyParentIssue(
  parent: LinkedCopyParentLike | null,
  options?: {
    /**
     * Only creating a copy must reject an unsupported parent: an existing copy
     * of an instance backup must stay editable (e.g. paused) and deletable.
     */
    creating?: boolean;
  }
): LinkedCopyIssue | null {
  if (!parent) {
    return { path: ['copyOfConfigId'], message: 'Parent backup not found' };
  }
  if (parent.copyOfConfigId) {
    return { path: ['copyOfConfigId'], message: LINKED_COPY_NO_CHAIN_MESSAGE };
  }
  if (parent.sourceType === 'lazybackup_instance' && options?.creating !== false) {
    return { path: ['copyOfConfigId'], message: LINKED_COPY_INSTANCE_PARENT_MESSAGE };
  }
  if ((parent.destinationKind || 'local') === 'peer') {
    return { path: ['copyOfConfigId'], message: LINKED_COPY_PEER_PARENT_MESSAGE };
  }
  if (
    (parent.destinationKind || 'local') === 'server' &&
    parent.destinationServerAuthType === 'password'
  ) {
    return {
      path: ['copyOfConfigId'],
      message: `Parent destination server "${parent.name}" uses password authentication; copies need an SSH key on it`,
    };
  }
  return null;
}

/** Short heading for a parent blocker, used by the Add copy action and page. */
export function linkedCopyParentIssueTitle(issue: LinkedCopyIssue | null): string {
  if (!issue) return '';
  if (issue.message === LINKED_COPY_PEER_PARENT_MESSAGE) {
    return "Copies of Bro Space backups aren't supported yet";
  }
  if (issue.message === LINKED_COPY_INSTANCE_PARENT_MESSAGE) {
    return 'Instance backups cannot be copied yet';
  }
  if (issue.message === LINKED_COPY_NO_CHAIN_MESSAGE) {
    return 'That backup is already a copy';
  }
  if (issue.message.includes('SSH key')) {
    return 'Parent destination needs an SSH key';
  }
  return 'This backup cannot be a copy parent';
}

/** Shared validation for creating/updating a copy. Pure. */
export function linkedCopyRuleIssues(options: {
  parent: LinkedCopyParentLike | null;
  copy: LinkedCopyDestinationLike;
  /**
   * Only creating a copy must reject an unsupported parent: an existing copy
   * of an instance backup must stay editable (e.g. paused) and deletable.
   */
  creating?: boolean;
}): LinkedCopyIssue[] {
  const { parent, copy } = options;
  if (!parent) {
    return [{ path: ['copyOfConfigId'], message: 'Parent backup not found' }];
  }

  const issues: LinkedCopyIssue[] = [];
  const parentIssue = linkedCopyParentIssue(parent, { creating: options.creating });
  if (parentIssue) issues.push(parentIssue);
  if (isSameDestination(parent, copy)) {
    issues.push({
      path: ['destinationPath'],
      message: LINKED_COPY_SAME_DESTINATION_MESSAGE,
    });
  } else if (isDestinationNested(parent, copy)) {
    issues.push({
      path: ['destinationPath'],
      message: LINKED_COPY_NESTED_DESTINATION_MESSAGE,
    });
  }
  return issues;
}

function rulePath(value: LinkedCopyDestinationLike): string {
  return normalizeDestinationPathForCompare({
    destinationKind: (value.destinationKind || 'local') as
      | 'local'
      | 'server'
      | 's3'
      | 'peer',
    destinationPath: value.destinationPath,
  });
}

function endpointFields(value: LinkedCopyParentLike | LinkedCopyDestinationLike) {
  const kind = (value.destinationKind || 'local') as
    | 'local'
    | 'server'
    | 's3'
    | 'peer';
  return {
    destinationKind: kind,
    destinationServerId: value.destinationServerId,
    destinationS3ProfileId: value.destinationS3ProfileId,
    destinationPeerId: value.destinationPeerId,
    destinationPath: value.destinationPath,
    destinationServer: value.destinationServer ?? null,
    destinationS3Profile: value.destinationS3Profile ?? null,
  };
}

function sameEndpoint(
  a: LinkedCopyParentLike | LinkedCopyDestinationLike,
  b: LinkedCopyDestinationLike
): boolean {
  const fieldsA = endpointFields(a);
  const fieldsB = endpointFields(b);
  return (
    destinationEndpointIdentity(fieldsA) === destinationEndpointIdentity(fieldsB) ||
    destinationEndpointsMatch(fieldsA, fieldsB)
  );
}

/** True when the copy would land on exactly the parent's destination endpoint. */
export function isSameDestination(
  parent: LinkedCopyParentLike | LinkedCopyDestinationLike,
  copy: LinkedCopyDestinationLike
): boolean {
  return sameEndpoint(parent, copy) && rulePath(parent) === rulePath(copy);
}

/**
 * True when copy and parent share an endpoint and one path contains the other
 * (`/backups/web` vs `/backups/web/copy`). Dot segments and duplicate slashes
 * are normalized first, so `web/../web/copy` cannot slip through.
 */
export function isDestinationNested(
  parent: LinkedCopyParentLike | LinkedCopyDestinationLike,
  copy: LinkedCopyDestinationLike
): boolean {
  if (!sameEndpoint(parent, copy)) {
    return false;
  }
  return pathsNest(rulePath(parent), rulePath(copy));
}

/** Whether `copyOfConfigId` may be written: only on create, never changed. */
export function copyOfConfigIdChangeIssue(
  existing: string | null | undefined,
  incoming: string | null | undefined
): LinkedCopyIssue | null {
  if (incoming === undefined) return null;
  if ((existing ?? null) === (incoming ?? null)) return null;
  return { path: ['copyOfConfigId'], message: LINKED_COPY_IMMUTABLE_MESSAGE };
}

/**
 * True for configs that are copies (never scheduled, trigger from a parent).
 */
export function isLinkedCopyConfig(config: {
  copyOfConfigId?: string | null;
}): boolean {
  return Boolean(config.copyOfConfigId);
}

export class LinkedCopyValidationError extends Error {
  readonly issues: LinkedCopyIssue[];

  constructor(issues: LinkedCopyIssue[]) {
    super(issues[0]?.message ?? 'Invalid linked copy');
    this.name = 'LinkedCopyValidationError';
    this.issues = issues;
  }
}

export type LinkedCopyTransferSource = {
  sourceKind: 'local' | 'server' | 's3';
  serverId: string | null;
  sourceS3ProfileId: string | null;
  sourcePath: string;
};

function s3KeyFromArtifactPath(artifactPath: string): string {
  const match = /^s3:\/\/[^/]+\/(.*)$/.exec(artifactPath);
  return match?.[1] ?? artifactPath;
}

/**
 * Where a copy reads from, derived from the parent's destination and the run's
 * artifact path. For a versioned parent the artifact path already points at the
 * version folder/prefix, so both versioned and non-versioned runs use the same
 * value.
 */
export function deriveLinkedCopySource(
  parent: {
    destinationKind?: string | null;
    destinationServerId?: string | null;
    destinationS3ProfileId?: string | null;
  },
  artifactPath: string
): LinkedCopyTransferSource {
  const kind = parent.destinationKind || 'local';
  if (kind === 's3') {
    return {
      sourceKind: 's3',
      serverId: null,
      sourceS3ProfileId: parent.destinationS3ProfileId ?? null,
      sourcePath: s3KeyFromArtifactPath(artifactPath),
    };
  }
  if (kind === 'server') {
    return {
      sourceKind: 'server',
      serverId: parent.destinationServerId ?? null,
      sourceS3ProfileId: null,
      sourcePath: artifactPath,
    };
  }
  return {
    sourceKind: 'local',
    serverId: null,
    sourceS3ProfileId: null,
    sourcePath: artifactPath,
  };
}

export type LinkedCopyLogInfo = {
  parentConfigId: string;
  parentName: string;
  parentHistoryId: string;
  parentArtifactPath: string;
  /** Parent's original source path (stable catalog root name for path-tree copies). */
  parentSourcePath?: string;
  /** Parent's destination base path (stable catalog source key, not the version folder). */
  parentDestinationPath?: string;
  /** Parent run's `artifactSha256`: names the files of an S3 tree to copy. */
  parentArtifactSha256?: string | null;
};

/** First lines of a copy run's log (traceability back to the parent run). */
export function buildLinkedCopyLogHeader(info: LinkedCopyLogInfo): string {
  return [
    `Linked copy of "${info.parentName}" (run ${info.parentHistoryId})`,
    `Parent backup: ${info.parentConfigId}`,
    `Parent artifact: ${info.parentArtifactPath}`,
  ].join('\n');
}

/**
 * Restore snapshot for a copy run: the parent's *source* (what a restore should
 * target) merged with the copy's destination. Restoring a copy run therefore
 * restores to the original place exactly like restoring the parent run.
 */
export function buildLinkedCopySnapshot(options: {
  parentSnapshot: RestoreConfigSnapshot | null;
  parentConfig: RestoreSnapshotConfigLike;
  copyConfig: RestoreSnapshotConfigLike;
  parentHistoryId: string;
  copyOfConfigId: string;
  capturedAt?: Date;
}): RestoreConfigSnapshot {
  const parentRestore = options.parentSnapshot ?? buildRestoreSnapshot(options.parentConfig);
  const copyRestore = buildRestoreSnapshot(options.copyConfig);
  // The copy encrypts (or not) on its own: the parent's recipient fingerprint
  // says nothing about the copy's artifact and must not carry over.
  const { encryptionRecipientsHash: _parentRecipients, ...parentRestoreFields } = parentRestore;
  return {
    ...parentRestoreFields,
    capturedAt: (options.capturedAt ?? new Date()).toISOString(),
    destinationKind: copyRestore.destinationKind,
    destinationServerId: copyRestore.destinationServerId,
    destinationS3ProfileId: copyRestore.destinationS3ProfileId,
    destinationPeerId: copyRestore.destinationPeerId,
    destinationPath: copyRestore.destinationPath,
    enableEncryption:
      copyRestore.enableEncryption || copyRestore.destinationKind === 'peer',
    enableDedup: copyRestore.enableDedup,
    enableVersioning: copyRestore.enableVersioning,
    copyOfConfigId: options.copyOfConfigId,
    parentHistoryId: options.parentHistoryId,
  };
}
