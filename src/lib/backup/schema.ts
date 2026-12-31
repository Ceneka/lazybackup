import { MIN_WRAP_PASSPHRASE_LENGTH } from '@/lib/crypto/constants';
import {
  MAX_BANDWIDTH_LIMIT_KBPS,
  MIN_BANDWIDTH_LIMIT_KBPS,
} from '@/lib/backup/bandwidth';
import {
  INSTANCE_PASSPHRASE_REQUIRED_MESSAGE,
  instanceBackupNeedsPassphrase,
} from '@/lib/backup/instance-passphrase';
import { getNextCronDate } from '@/lib/cron/next';
import { DOCKER_VOLUME_NAME_RE } from '@/lib/docker/volumes';
import { assertValidSqlitePath } from '@/lib/database';
import { LINKED_COPY_SCHEDULE, LINKED_COPY_SOURCE_PATH } from './linked-copy';
import { dedupDestinationPathIssue } from '@/lib/dedup/destination-path';
import { isValidRestoreTestImage } from './restore-test/image';
import { defaultEnableDedup } from './dedup-default';
import { defaultEnableVersioning } from './versioning-default';
import {
  sourceSupportsAllowEmptySource,
  sourceSupportsCommands,
  sourceSupportsExcludePatterns,
} from './source-support';
import {
  PRESERVE_METADATA_COPY_ISSUE,
  preserveMetadataCombinationIssue,
} from './preserve-metadata';
import { describeFields } from './schema-docs';
import {
  hasIncludePathLines,
  normalizeIncludePathsValue,
  parseIncludePaths,
} from './include-paths';
import { z } from 'zod';
import { validateHttpUrl } from '@/lib/net/url-guard';

/** Database name: alphanumeric start, then alnum / _ $ - */
export const DB_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_$-]*$/;

export const dbEngineSchema = z.enum(['postgres', 'mysql', 'mariadb', 'sqlite']);
export const dbClientSchema = z.enum(['native', 'docker']);
export const endpointKindSchema = z.enum(['local', 'server', 's3', 'peer']);

/** Trim, drop blanks and dedupe container names (null when none remain). */
export function normalizeStopContainerNames(
  values: string[] | null | undefined
): string[] | null {
  const names = [
    ...new Set((values ?? []).map((name) => name.trim()).filter(Boolean)),
  ];
  return names.length ? names : null;
}

function containerStopsSupported(sourceKind: string, sourceType: string): boolean {
  return (
    (sourceKind === 'local' || sourceKind === 'server') &&
    (sourceType === 'path' || sourceType === 'docker_volume')
  );
}

export const CRON_VALIDATION_MESSAGE =
  'Invalid cron expression — use 5 fields (minute hour day month weekday)';

/** True for a parseable 5-field cron expression (the scheduler's format). */
export function isValidCronExpression(expression: string): boolean {
  const trimmed = expression.trim();
  if (!trimmed || trimmed.split(/\s+/).length !== 5) return false;
  return getNextCronDate(trimmed) !== null;
}

/**
 * Base field map shared by create (POST) and update (PUT). Update semantics
 * differ only in defaults: an omitted key must stay omitted so the route can
 * keep the stored value, while create still materializes full defaults.
 */
const backupConfigFields = {
  name: z.string().min(1, 'Name is required'),
  sourceKind: z.enum(['local', 'server', 's3', 'git']),
  /** Source server when sourceKind === 'server' (legacy field name) */
  serverId: z.string().nullable().optional(),
  sourceS3ProfileId: z.string().nullable().optional(),
  sourceGitRepoId: z.string().nullable().optional(),
  destinationKind: endpointKindSchema,
  destinationServerId: z.string().nullable().optional(),
  destinationS3ProfileId: z.string().nullable().optional(),
  destinationPeerId: z.string().nullable().optional(),
  sourceType: z.enum([
    'path',
    'docker_volume',
    'database',
    'lazybackup_instance',
    'git_repo',
  ]),
  sourcePath: z.string(),
  destinationPath: z.string().min(1, 'Destination path is required'),
  schedule: z
    .string()
    .min(1, 'Schedule is required')
    .refine(isValidCronExpression, { message: CRON_VALIDATION_MESSAGE })
    // Linked copies have no cron of their own; omitted schedule gets a
    // placeholder in the transform below (required for normal configs).
    .optional(),
  // GET returns null for unset fields; the form sends null when a field is
  // cleared. null = clear explicitly, undefined = field omitted (keep stored).
  excludePatterns: z.string().nullable().optional(),
  /** Only these paths under the source folder, one per line (path local/server). */
  includePaths: z.string().nullable().optional(),
  preBackupCommands: z.string().nullable().optional(),
  /** Run after a successful run; a non-zero exit is logged, never fails the run. */
  postBackupCommands: z.string().nullable().optional(),
  /** Run when a run fails or times out; on a user cancel only if pre-backup commands started. */
  onFailureCommands: z.string().nullable().optional(),
  /** Container names stopped while a path/docker_volume source is copied (max 200). */
  stopContainers: z.array(z.string().max(256)).max(200).nullable().optional(),
  /** Docker volumes only: stop every running container that uses the volume. */
  stopVolumeContainers: z.boolean(),
  dbEngine: dbEngineSchema.nullable().optional(),
  dbClient: dbClientSchema.nullable().optional(),
  dbContainer: z.string().nullable().optional(),
  dbHost: z.string().nullable().optional(),
  dbPort: z
    .preprocess(
      (v) => (v === null || v === undefined || v === '' ? null : v),
      z.coerce.number().int().min(1).max(65535).nullable()
    )
    .optional(),
  dbUser: z.string().nullable().optional(),
  dbPassword: z.string().nullable().optional(),
  /** Optional age passphrase wrap for lazybackup_instance (not instance age keys) */
  instanceBackupPassphrase: z.string().nullable().optional(),
  enabled: z.boolean(),
  enableEncryption: z.boolean(),
  /** Content-defined chunk deduplication at the destination (not instance). */
  enableDedup: z.boolean(),
  /** rsync --delete for unencrypted path transfers (ignored for S3/peer/archives) */
  deleteExtraneous: z.boolean(),
  /**
   * Plain path trees only: rsync preserves hard links, ACLs, xattrs, sparse
   * files and numeric ids (-H -A -X -S --numeric-ids). Copies inherit it.
   */
  preserveMetadata: z.boolean(),
  /** Opt out of the empty-source guard (path, Docker volume and database backups, and copies). */
  allowEmptySource: z.boolean(),
  /** Optional transfer cap in KiB/s (rsync --bwlimit unit); null/omitted = unlimited */
  bandwidthLimitKbps: z
    .preprocess(
      (v) => (v === null || v === '' ? null : v),
      z.coerce
        .number()
        .int()
        .min(MIN_BANDWIDTH_LIMIT_KBPS)
        .max(MAX_BANDWIDTH_LIMIT_KBPS)
        .nullable()
    )
    .optional(),
  /** Optional wall-clock limit in minutes (1–10080); null/omitted = no limit. */
  runTimeoutMinutes: z
    .preprocess(
      (v) => (v === null || v === '' ? null : v),
      z.coerce.number().int().min(1).max(10080).nullable()
    )
    .optional(),
  /** Scheduled restore test interval in days (null/0 = off; 1–365). */
  restoreTestIntervalDays: z
    .preprocess(
      (v) => (v === null || v === '' ? null : v),
      z.coerce.number().int().min(0).max(365).nullable()
    )
    .optional(),
  /** Optional Docker image for the disposable database restore test. */
  restoreTestImage: z
    .preprocess(
      (v) =>
        typeof v === 'string' && v.trim() === ''
          ? null
          : typeof v === 'string'
            ? v.trim()
            : v,
      z
        .string()
        .max(512)
        .refine((value) => isValidRestoreTestImage(value), {
          message:
            'Invalid Docker image reference (use name[:tag] or name@sha256:…)',
        })
        .nullable()
    )
    .optional(),
  /** Optional extra success ping URL for this backup (same rules as the global one). */
  successPingUrl: z
    .preprocess(
      (v) =>
        typeof v === 'string' && v.trim() === ''
          ? null
          : typeof v === 'string'
            ? v.trim()
            : v,
      z
        .string()
        .max(2048)
        .refine(
          (value) =>
            validateHttpUrl(value.replace(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g, 'x'), {
              allowPrivate: true,
              allowCgnat: true,
              allowHttp: true,
              label: 'Success ping URL',
            }).ok,
          { message: 'Invalid success ping URL' }
        )
        .nullable()
    )
    .optional(),
  enableVersioning: z.boolean(),
  versionsToKeep: z.coerce.number().min(1).max(100).nullable().optional(),
  /** 'count' keeps the newest N; 'gfs' keeps newest per day/week/month. */
  versionRetentionMode: z.enum(['count', 'gfs']).optional(),
  gfsKeepDaily: z.coerce.number().int().min(0).max(1000).nullable().optional(),
  gfsKeepWeekly: z.coerce.number().int().min(0).max(1000).nullable().optional(),
  gfsKeepMonthly: z.coerce.number().int().min(0).max(1000).nullable().optional(),
  enableFileRetention: z.boolean(),
  retentionMaxAge: z.coerce.number().min(1).max(3650).nullable().optional(),
  retentionMaxAgeUnit: z.enum(['days', 'months']).nullable().optional(),
  retentionMinKeep: z.coerce.number().min(1).max(10000).nullable().optional(),
  /**
   * Linked copy: parent backup whose output this config re-lands. Set only on
   * create; the source fields are ignored and stored as placeholders.
   */
  copyOfConfigId: z.string().nullable().optional(),
};

/**
 * Retention subset shared by the full config schema and the retention preview
 * endpoint (stored values overlaid with unsaved form values).
 */
const retentionPolicyFields = {
  enableVersioning: backupConfigFields.enableVersioning.default(false),
  versionsToKeep: backupConfigFields.versionsToKeep.default(5),
  versionRetentionMode: backupConfigFields.versionRetentionMode.default('count'),
  gfsKeepDaily: backupConfigFields.gfsKeepDaily.default(7),
  gfsKeepWeekly: backupConfigFields.gfsKeepWeekly.default(4),
  gfsKeepMonthly: backupConfigFields.gfsKeepMonthly.default(12),
  enableFileRetention: backupConfigFields.enableFileRetention.default(false),
  retentionMaxAge: backupConfigFields.retentionMaxAge.default(30),
  retentionMaxAgeUnit: backupConfigFields.retentionMaxAgeUnit.default('days'),
  retentionMinKeep: backupConfigFields.retentionMinKeep.default(5),
};

/** Cross-field retention rules: save and preview must agree on what is valid. */
function refineRetentionPolicy(
  data: {
    enableVersioning?: boolean;
    destinationKind?: string;
    enableFileRetention: boolean;
    deleteExtraneous?: boolean;
    versionRetentionMode?: 'count' | 'gfs';
    gfsKeepDaily?: number | null;
    gfsKeepWeekly?: number | null;
    gfsKeepMonthly?: number | null;
  },
  ctx: z.RefinementCtx
): void {
  const enableVersioning =
    data.enableVersioning ??
    defaultEnableVersioning({
      destinationKind: data.destinationKind ?? 'local',
      enableFileRetention: data.enableFileRetention,
      deleteExtraneous: data.deleteExtraneous ?? false,
    });
  if (enableVersioning && data.enableFileRetention) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'File retention cannot be enabled together with versioning',
      path: ['enableFileRetention'],
    });
  }

  if (data.versionRetentionMode === 'gfs') {
    const daily = data.gfsKeepDaily ?? 0;
    const weekly = data.gfsKeepWeekly ?? 0;
    const monthly = data.gfsKeepMonthly ?? 0;
    if (daily + weekly + monthly <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Smart retention needs at least one daily, weekly or monthly version',
        path: ['gfsKeepDaily'],
      });
    }
  }
}

/** Retention policy validated with the same rules as create/update. */
export const retentionPolicySchema = z
  .object(retentionPolicyFields)
  .superRefine(refineRetentionPolicy);

export type RetentionPolicyInput = z.input<typeof retentionPolicySchema>;

const backupConfigObjectSchema = z.object(describeFields({
  ...backupConfigFields,
  sourceKind: backupConfigFields.sourceKind.default('server'),
  destinationKind: backupConfigFields.destinationKind.default('local'),
  sourceType: backupConfigFields.sourceType.default('path'),
  sourcePath: backupConfigFields.sourcePath.default(''),
  enabled: backupConfigFields.enabled.default(true),
  enableEncryption: backupConfigFields.enableEncryption.default(false),
  // Omitted → resolved in the transform (see defaultEnableDedup).
  enableDedup: backupConfigFields.enableDedup.optional(),
  deleteExtraneous: backupConfigFields.deleteExtraneous.default(false),
  preserveMetadata: backupConfigFields.preserveMetadata.default(false),
  allowEmptySource: backupConfigFields.allowEmptySource.default(false),
  stopContainers: backupConfigFields.stopContainers.default(null),
  stopVolumeContainers: backupConfigFields.stopVolumeContainers.default(false),
  bandwidthLimitKbps: backupConfigFields.bandwidthLimitKbps.default(null),
  runTimeoutMinutes: backupConfigFields.runTimeoutMinutes.default(null),
  restoreTestIntervalDays: backupConfigFields.restoreTestIntervalDays.default(null),
  restoreTestImage: backupConfigFields.restoreTestImage.default(null),
  successPingUrl: backupConfigFields.successPingUrl.default(null),
  ...retentionPolicyFields,
  // Omitted → resolved in the transform (see defaultEnableVersioning). The
  // preview schema keeps its stored-value defaults in retentionPolicyFields.
  enableVersioning: backupConfigFields.enableVersioning.optional(),
  // New backups keep 7 versions; the preview schema keeps its stored default.
  versionsToKeep: backupConfigFields.versionsToKeep.default(7),
}));

export const backupConfigSchema = backupConfigObjectSchema
  .superRefine((data, ctx) => {
    // A linked copy reads the parent's output; its own source fields are
    // placeholders and are ignored (see the transform below).
    const isCopy = Boolean(data.copyOfConfigId?.trim());

    if (!isCopy && !data.schedule?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Schedule is required',
        path: ['schedule'],
      });
    }

    if (
      !isCopy &&
      data.sourceType !== 'lazybackup_instance' &&
      data.sourceType !== 'git_repo' &&
      !data.sourcePath.trim()
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Source path is required',
        path: ['sourcePath'],
      });
    }

    if (!isCopy && data.sourceKind === 'server') {
      if (!data.serverId || !data.serverId.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Source server is required',
          path: ['serverId'],
        });
      }
    }

    if (!isCopy && data.sourceKind === 's3') {
      if (!data.sourceS3ProfileId || !data.sourceS3ProfileId.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Source S3 profile is required',
          path: ['sourceS3ProfileId'],
        });
      }
      if (data.sourceType !== 'path') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'S3 sources only support filesystem path (object prefix) backups',
          path: ['sourceType'],
        });
      }
      if (hasIncludePathLines(data.includePaths)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Selecting only some folders (includePaths) is not supported for S3 sources; only folder backups from this host or a server can use it',
          path: ['includePaths'],
        });
      }
    }

    if (
      !isCopy &&
      data.sourceType === 'path' &&
      (data.sourceKind === 'local' || data.sourceKind === 'server') &&
      data.includePaths != null
    ) {
      try {
        parseIncludePaths(data.includePaths, data.sourcePath);
      } catch (error) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: error instanceof Error ? error.message : 'Invalid include paths',
          path: ['includePaths'],
        });
      }
    }

    if (!isCopy && data.sourceKind === 'git') {
      if (!data.sourceGitRepoId || !data.sourceGitRepoId.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Git repository is required',
          path: ['sourceGitRepoId'],
        });
      }
      if (data.sourceType !== 'git_repo') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Git sources only support Git repository (bare mirror) backups',
          path: ['sourceType'],
        });
      }
    }

    if (!isCopy && data.sourceType === 'git_repo' && data.sourceKind !== 'git') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Git repository backups require a Git source',
        path: ['sourceKind'],
      });
    }

    if (data.destinationKind === 'server') {
      if (!data.destinationServerId || !data.destinationServerId.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Destination server is required',
          path: ['destinationServerId'],
        });
      }
    }

    if (data.destinationKind === 's3') {
      if (!data.destinationS3ProfileId || !data.destinationS3ProfileId.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Destination S3 profile is required',
          path: ['destinationS3ProfileId'],
        });
      }
    }

    if (data.destinationKind === 'peer') {
      if (!data.destinationPeerId || !data.destinationPeerId.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Bro peer is required',
          path: ['destinationPeerId'],
        });
      }
      if ((data.restoreTestIntervalDays ?? 0) > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Scheduled restore tests are not available for Bro Space peer destinations',
          path: ['restoreTestIntervalDays'],
        });
      }
    }

    if (data.enableDedup && data.sourceType === 'lazybackup_instance') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Deduplicated storage is not supported for LazyBackup instance backups',
        path: ['enableDedup'],
      });
    }

    if (data.enableDedup) {
      const pathIssue = dedupDestinationPathIssue(
        data.destinationKind,
        data.destinationPath
      );
      if (pathIssue) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: pathIssue,
          path: ['destinationPath'],
        });
      }
    }

    if (data.preserveMetadata) {
      const issue = isCopy
        ? PRESERVE_METADATA_COPY_ISSUE
        : preserveMetadataCombinationIssue(data);
      if (issue) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: issue,
          path: ['preserveMetadata'],
        });
      }
    }

    if (!isCopy && data.sourceType === 'docker_volume' && data.sourceKind !== 'server' && data.sourceKind !== 'local') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Docker volume sources require this host or a source server',
        path: ['sourceType'],
      });
    }

    if (!isCopy && data.sourceType === 'docker_volume' && !DOCKER_VOLUME_NAME_RE.test(data.sourcePath)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Invalid Docker volume name. Names must start with a letter or digit and contain only letters, digits, underscore, period, or hyphen.',
        path: ['sourcePath'],
      });
    }

    if (
      !isCopy &&
      containerStopsSupported(data.sourceKind, data.sourceType) &&
      data.stopContainers != null
    ) {
      const invalid = data.stopContainers.find((name) => {
        const trimmed = name.trim();
        return trimmed !== '' && !DOCKER_VOLUME_NAME_RE.test(trimmed);
      });
      if (invalid !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Invalid Docker container name "${invalid.trim()}". Names must start with a letter or digit and contain only letters, digits, underscore, period, or hyphen.`,
          path: ['stopContainers'],
        });
      }
    }

    if (!isCopy && data.sourceType === 'lazybackup_instance') {
      if (data.sourceKind !== 'local') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'LazyBackup instance backup requires a local source',
          path: ['sourceKind'],
        });
      }
      const passphrase = data.instanceBackupPassphrase?.trim();
      if (passphrase && passphrase.length < MIN_WRAP_PASSPHRASE_LENGTH) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Passphrase must be at least ${MIN_WRAP_PASSPHRASE_LENGTH} characters`,
          path: ['instanceBackupPassphrase'],
        });
      }
      // Same rule the run enforces (and the same message): non-local, or a
      // local destination outside the backup storage root, needs the wrap.
      if (
        instanceBackupNeedsPassphrase({
          instanceBackupPassphrase: data.instanceBackupPassphrase,
          destinationKind: data.destinationKind,
          localDestination: data.destinationPath,
        })
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: INSTANCE_PASSPHRASE_REQUIRED_MESSAGE,
          path: ['instanceBackupPassphrase'],
        });
      }
    }

    if (!isCopy && data.sourceType === 'database') {
      if (data.sourceKind === 's3') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Database dumps cannot use an S3 source',
          path: ['sourceType'],
        });
      }
      if (!data.dbEngine) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Database engine is required',
          path: ['dbEngine'],
        });
      }
      const isSqlite = data.dbEngine === 'sqlite';
      if (isSqlite) {
        if (data.dbClient === 'docker') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'SQLite dumps are native-only (no docker client)',
            path: ['dbClient'],
          });
        }
        try {
          assertValidSqlitePath(data.sourcePath);
        } catch (error) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: error instanceof Error ? error.message : 'Invalid SQLite path',
            path: ['sourcePath'],
          });
        }
      } else {
      if (!data.dbClient) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Database client mode is required',
          path: ['dbClient'],
        });
      }
      if (!data.dbUser || !data.dbUser.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Database user is required',
          path: ['dbUser'],
        });
      }
      if (!DB_NAME_RE.test(data.sourcePath)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Invalid database name. Names must start with a letter or digit and contain only letters, digits, underscore, dollar, or hyphen.',
          path: ['sourcePath'],
        });
      }
      if (data.dbClient === 'docker') {
        const container = data.dbContainer?.trim();
        if (!container) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Container name is required for docker client mode',
            path: ['dbContainer'],
          });
        } else if (!DOCKER_VOLUME_NAME_RE.test(container)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Invalid Docker container name',
            path: ['dbContainer'],
          });
        }
      }
      }
    }

    refineRetentionPolicy(data, ctx);

    if (!isCopy && (data.sourceType === 'path' || data.sourceType === 'docker_volume')) {
      const sameServer =
        data.sourceKind === 'server' &&
        data.destinationKind === 'server' &&
        data.serverId &&
        data.destinationServerId &&
        data.serverId === data.destinationServerId;
      const bothLocal = data.sourceKind === 'local' && data.destinationKind === 'local';
      const sameS3 =
        data.sourceKind === 's3' &&
        data.destinationKind === 's3' &&
        data.sourceS3ProfileId &&
        data.destinationS3ProfileId &&
        data.sourceS3ProfileId === data.destinationS3ProfileId;
      if (
        (sameServer || bothLocal || sameS3) &&
        data.sourcePath.trim() === data.destinationPath.trim()
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Source and destination cannot be the same path on the same endpoint',
          path: ['destinationPath'],
        });
      }
    }
  })
  .transform((data) => {
    const isCopy = Boolean(data.copyOfConfigId?.trim());
    const isDatabase = data.sourceType === 'database';
    const isInstance = data.sourceType === 'lazybackup_instance';
    const isGit = data.sourceType === 'git_repo' || data.sourceKind === 'git';
    const isPeer = data.destinationKind === 'peer';
    const sourceIdentity = {
      sourceKind: data.sourceKind,
      sourceType: data.sourceType,
      copyOfConfigId: data.copyOfConfigId,
    };
    const supportsCommands = sourceSupportsCommands(sourceIdentity);
    const supportsExcludePatterns = sourceSupportsExcludePatterns(sourceIdentity);
    const supportsAllowEmptySource = sourceSupportsAllowEmptySource(sourceIdentity);
    // Instance archives are protected by their passphrase wrap, not the age vault.
    const enableEncryption = isInstance
      ? false
      : isPeer
        ? true
        : Boolean(data.enableEncryption);
    // An omitted flag takes the new-backup default, but never one the
    // destination path would then reject.
    const enableDedup =
      data.enableDedup ??
      (defaultEnableDedup({
        sourceType: data.sourceType,
        destinationKind: data.destinationKind,
        isCopy,
      }) &&
        !dedupDestinationPathIssue(data.destinationKind, data.destinationPath));
    const deleteExtraneous =
      !isCopy &&
      data.sourceType === 'path' &&
      data.sourceKind !== 's3' &&
      data.sourceKind !== 'git' &&
      data.destinationKind !== 's3' &&
      data.destinationKind !== 'peer' &&
      !enableEncryption &&
      !enableDedup &&
      Boolean(data.deleteExtraneous);
    const enableVersioning =
      data.enableVersioning ??
      defaultEnableVersioning({
        destinationKind: data.destinationKind,
        enableFileRetention: Boolean(data.enableFileRetention),
        deleteExtraneous: Boolean(data.deleteExtraneous),
      });
    if (isCopy) {
      // Ignore every source field: the runner derives the transfer source from
      // the parent run. Placeholders keep the NOT NULL columns valid.
      return {
        ...data,
        copyOfConfigId: data.copyOfConfigId!.trim(),
        restoreTestIntervalDays: data.restoreTestIntervalDays ?? null,
        restoreTestImage: data.restoreTestImage ?? null,
        sourceKind: 'local' as const,
        sourceType: 'path' as const,
        sourcePath: LINKED_COPY_SOURCE_PATH,
        schedule: data.schedule?.trim() || LINKED_COPY_SCHEDULE,
        serverId: null,
        sourceS3ProfileId: null,
        sourceGitRepoId: null,
        destinationServerId:
          data.destinationKind === 'server' ? data.destinationServerId || null : null,
        destinationS3ProfileId:
          data.destinationKind === 's3' ? data.destinationS3ProfileId || null : null,
        destinationPeerId: isPeer ? data.destinationPeerId || null : null,
        enableEncryption,
        enableDedup,
        enableVersioning,
        deleteExtraneous: false,
        preserveMetadata: false,
        stopContainers: null,
        stopVolumeContainers: false,
        instanceBackupPassphrase: null,
        dbEngine: null,
        dbClient: null,
        dbContainer: null,
        dbHost: null,
        dbPort: null,
        dbUser: null,
        dbPassword: null,
        preBackupCommands: null,
        postBackupCommands: null,
        onFailureCommands: null,
        excludePatterns: null,
        includePaths: null,
      };
    }
    return {
      ...data,
      restoreTestIntervalDays: data.restoreTestIntervalDays ?? null,
      restoreTestImage: data.restoreTestImage ?? null,
      copyOfConfigId: null,
      schedule: data.schedule!,
      sourceKind: isInstance ? ('local' as const) : isGit ? ('git' as const) : data.sourceKind,
      sourcePath: isInstance ? 'lazybackup-instance' : isGit ? 'git-mirror' : data.sourcePath,
      serverId: isInstance || isGit
        ? null
        : data.sourceKind === 'server'
          ? data.serverId || null
          : null,
      sourceS3ProfileId: isInstance || isGit
        ? null
        : data.sourceKind === 's3'
          ? data.sourceS3ProfileId || null
          : null,
      sourceGitRepoId: isGit ? data.sourceGitRepoId || null : null,
      destinationServerId: data.destinationKind === 'server' ? data.destinationServerId || null : null,
      destinationS3ProfileId:
        data.destinationKind === 's3' ? data.destinationS3ProfileId || null : null,
      destinationPeerId: isPeer ? data.destinationPeerId || null : null,
      // Instance archives use optional passphrase, never instance age keys / Bro encrypt
      enableEncryption,
      enableDedup,
      enableVersioning,
      deleteExtraneous,
      preserveMetadata: Boolean(data.preserveMetadata),
      allowEmptySource: supportsAllowEmptySource && Boolean(data.allowEmptySource),
      stopContainers: containerStopsSupported(data.sourceKind, data.sourceType)
        ? normalizeStopContainerNames(data.stopContainers)
        : null,
      stopVolumeContainers:
        containerStopsSupported(data.sourceKind, data.sourceType) &&
        data.sourceType === 'docker_volume' &&
        Boolean(data.stopVolumeContainers),
      instanceBackupPassphrase: isInstance
        ? data.instanceBackupPassphrase ?? null
        : null,
      dbEngine: isDatabase ? data.dbEngine ?? null : null,
      dbClient: isDatabase
        ? data.dbEngine === 'sqlite'
          ? ('native' as const)
          : data.dbClient ?? null
        : null,
      dbContainer:
        isDatabase && data.dbEngine !== 'sqlite' && data.dbClient === 'docker'
          ? data.dbContainer?.trim() || null
          : null,
      dbHost:
        isDatabase && data.dbEngine !== 'sqlite' ? data.dbHost?.trim() || '127.0.0.1' : null,
      dbPort: isDatabase && data.dbEngine !== 'sqlite' ? data.dbPort ?? null : null,
      dbUser: isDatabase && data.dbEngine !== 'sqlite' ? data.dbUser?.trim() || null : null,
      dbPassword: isDatabase && data.dbEngine !== 'sqlite' ? data.dbPassword ?? '' : null,
      // Keep undefined (keep stored on update) distinct from null (clear). A
      // concrete value on a source type that cannot use it becomes a clear so
      // a type switch never leaves a stale command/pattern behind.
      preBackupCommands: supportsCommands
        ? data.preBackupCommands
        : data.preBackupCommands === undefined
          ? undefined
          : null,
      postBackupCommands: supportsCommands
        ? data.postBackupCommands
        : data.postBackupCommands === undefined
          ? undefined
          : null,
      onFailureCommands: supportsCommands
        ? data.onFailureCommands
        : data.onFailureCommands === undefined
          ? undefined
          : null,
      excludePatterns: supportsExcludePatterns
        ? data.excludePatterns
        : data.excludePatterns === undefined
          ? undefined
          : null,
      includePaths:
        data.sourceType === 'path' &&
        (data.sourceKind === 'local' || data.sourceKind === 'server')
          ? (() => {
              try {
                return normalizeIncludePathsValue(data.includePaths, data.sourcePath);
              } catch {
                // Invalid input already reported by superRefine.
                return null;
              }
            })()
          : null,
    };
  });

/**
 * Update (PUT) input: every field is optional and nullable so an omitted key
 * can keep the stored value while an explicit null clears it. Defaults are not
 * materialized here — that is what used to reset omitted fields on every PUT.
 * The update helper maps null on NOT NULL boolean columns to their default.
 */
export const backupConfigUpdateSchema = z
  .object(describeFields({
    ...backupConfigFields,
    enabled: z.boolean().nullable(),
    enableEncryption: z.boolean().nullable(),
    enableDedup: z.boolean().nullable(),
    deleteExtraneous: z.boolean().nullable(),
    preserveMetadata: z.boolean().nullable(),
    allowEmptySource: z.boolean().nullable(),
    stopVolumeContainers: z.boolean().nullable(),
    enableVersioning: z.boolean().nullable(),
    enableFileRetention: z.boolean().nullable(),
  }))
  .partial();

export type BackupConfigValues = z.output<typeof backupConfigSchema>;
export type BackupConfigUpdateInput = z.input<typeof backupConfigUpdateSchema>;
export type ParsedBackupConfigUpdate = z.output<typeof backupConfigUpdateSchema>;

/** Body for POST /api/backups/database/test */
export const databaseConnectionTestSchema = z
  .object({
    sourceKind: z.enum(['local', 'server']).default('local'),
    serverId: z.string().nullable().optional(),
    dbEngine: dbEngineSchema,
    dbClient: dbClientSchema,
    dbContainer: z.string().nullable().optional(),
    dbHost: z.string().nullable().optional(),
    dbPort: z
      .preprocess(
        (v) => (v === null || v === undefined || v === '' ? null : v),
        z.coerce.number().int().min(1).max(65535).nullable()
      )
      .optional(),
    dbUser: z.string().optional(),
    dbPassword: z.string().nullable().optional(),
    /** Database name, or filesystem path when dbEngine=sqlite */
    sourcePath: z.string().min(1, 'Database name is required'),
    /** Test with the database password stored on backup `backupId` (same target only). */
    useStoredPassword: z.boolean().optional(),
    backupId: z.string().optional(),
    /**
     * Probe the server/credentials only, without selecting the target database
     * (Postgres uses postgres/template1, MySQL/MariaDB selects none), so a
     * database that does not exist yet still passes.
     */
    connectionOnly: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.sourceKind === 'server' && (!data.serverId || !data.serverId.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Source server is required',
        path: ['serverId'],
      });
    }
    if (data.dbEngine === 'sqlite') {
      if (data.dbClient === 'docker') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'SQLite dumps are native-only (no docker client)',
          path: ['dbClient'],
        });
      }
      try {
        assertValidSqlitePath(data.sourcePath);
      } catch (error) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: error instanceof Error ? error.message : 'Invalid SQLite path',
          path: ['sourcePath'],
        });
      }
      return;
    }
    if (!data.dbUser || !data.dbUser.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Database user is required',
        path: ['dbUser'],
      });
    }
    if (!DB_NAME_RE.test(data.sourcePath)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Invalid database name',
        path: ['sourcePath'],
      });
    }
    if (data.dbClient === 'docker') {
      const container = data.dbContainer?.trim();
      if (!container) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Container name is required for docker client mode',
          path: ['dbContainer'],
        });
      }
    }
  })
  .transform((data) => ({
    ...data,
    serverId: data.sourceKind === 'server' ? data.serverId || null : null,
    dbContainer: data.dbClient === 'docker' ? data.dbContainer?.trim() || null : null,
    dbHost: data.dbHost?.trim() || '127.0.0.1',
    dbPassword: data.dbPassword ?? '',
  }));
