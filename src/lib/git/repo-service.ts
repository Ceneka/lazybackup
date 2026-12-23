import { db } from '@/lib/db';
import { backupConfigs, gitRepos, sshKeys } from '@/lib/db/schema';
import { gitRepoSchema } from '@/lib/git/schema';
import { testGitRepo } from '@/lib/git/mirror';
import { removeGitMirrorCache } from '@/lib/git/mirror';
import { resolvePrivateKeyForSshKeyId } from '@/lib/ssh';
import { validateSshKeyMaterial } from '@/lib/ssh/key-validate';
import { claimSshKey } from '@/lib/ssh/provisional-keys';
import { eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';

export class GitRepoNotFoundError extends Error {
  readonly status = 404;

  constructor(id?: string) {
    super(id ? `Git repository not found: ${id}` : 'Git repository not found');
    this.name = 'GitRepoNotFoundError';
  }
}

export class GitRepoFieldError extends Error {
  readonly status = 400;
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = 'GitRepoFieldError';
    this.field = field;
  }
}

export type GitRepoReferencingBackup = { id: string; name: string };

export class GitRepoInUseError extends Error {
  readonly status = 409;
  readonly backups: GitRepoReferencingBackup[];

  constructor(backups: GitRepoReferencingBackup[]) {
    super('Git repository is used by backups');
    this.name = 'GitRepoInUseError';
    this.backups = backups;
  }
}

async function validateSelectedSshKey(sshKeyId: string | null) {
  if (!sshKeyId) return;
  const storedKey = await db.query.sshKeys.findFirst({
    where: eq(sshKeys.id, sshKeyId),
  });
  if (!storedKey) {
    throw new GitRepoFieldError('sshKeyId', 'Selected SSH key not found');
  }
  const storedKeyCheck = await validateSshKeyMaterial(storedKey);
  if (!storedKeyCheck.ok) {
    throw new GitRepoFieldError(
      'sshKeyId',
      `Selected SSH key is unusable: ${storedKeyCheck.message}`
    );
  }
}

export async function listGitRepos() {
  return db.query.gitRepos.findMany({
    with: { sshKey: { columns: { id: true, name: true } } },
  });
}

export async function getGitRepoDetail(id: string) {
  const repo = await db.query.gitRepos.findFirst({
    where: eq(gitRepos.id, id),
    with: { sshKey: { columns: { id: true, name: true } } },
  });
  if (!repo) throw new GitRepoNotFoundError(id);

  const referencingBackups = await db.query.backupConfigs.findMany({
    where: eq(backupConfigs.sourceGitRepoId, id),
    columns: { id: true, name: true },
  });

  return {
    repo,
    usedByBackups: referencingBackups.map((backup) => ({
      id: backup.id,
      name: backup.name,
      roles: ['source'] as const,
    })),
  };
}

export async function createGitRepo(input: unknown) {
  const validatedData = gitRepoSchema.parse(input);
  await validateSelectedSshKey(validatedData.sshKeyId);

  const newRepo = {
    id: nanoid(),
    ...validatedData,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await db.insert(gitRepos).values(newRepo);
  await claimSshKey(validatedData.sshKeyId);
  return newRepo;
}

export async function updateGitRepo(id: string, input: unknown) {
  const existing = await db.query.gitRepos.findFirst({
    where: eq(gitRepos.id, id),
  });
  if (!existing) throw new GitRepoNotFoundError(id);

  const isRecord = input && typeof input === 'object' && !Array.isArray(input);
  const definedBody: Record<string, unknown> = isRecord
    ? Object.fromEntries(
        Object.entries(input as Record<string, unknown>).filter(
          ([, value]) => value !== undefined
        )
      )
    : {};
  // Overlay defined fields on stored non-secret fields; explicit sshKeyId:null
  // clears, omitted keeps.
  const parsedInput = isRecord
    ? {
        name: existing.name,
        url: existing.url,
        sshKeyId: existing.sshKeyId,
        ...definedBody,
      }
    : input;
  const validatedData = gitRepoSchema.parse(parsedInput);

  await validateSelectedSshKey(validatedData.sshKeyId);

  await db
    .update(gitRepos)
    .set({
      name: validatedData.name,
      url: validatedData.url,
      sshKeyId: validatedData.sshKeyId,
      updatedAt: new Date(),
    })
    .where(eq(gitRepos.id, id));

  if (existing.url.trim() !== validatedData.url) {
    await removeGitMirrorCache(existing.url).catch((error) => {
      console.error('Failed to remove cached Git mirror:', error);
    });
  }

  await claimSshKey(validatedData.sshKeyId);

  const updated = await db.query.gitRepos.findFirst({
    where: eq(gitRepos.id, id),
    with: { sshKey: { columns: { id: true, name: true } } },
  });
  return updated;
}

export async function deleteGitRepo(id: string) {
  const existing = await db.query.gitRepos.findFirst({
    where: eq(gitRepos.id, id),
  });
  if (!existing) throw new GitRepoNotFoundError(id);

  const referencingBackups = await db.query.backupConfigs.findMany({
    where: eq(backupConfigs.sourceGitRepoId, id),
    columns: { id: true, name: true },
  });
  if (referencingBackups.length > 0) {
    throw new GitRepoInUseError(referencingBackups);
  }

  await db.delete(gitRepos).where(eq(gitRepos.id, id));
  await removeGitMirrorCache(existing.url).catch((error) => {
    console.error('Failed to remove cached Git mirror:', error);
  });
  return existing;
}

export async function testGitRepoById(id: string) {
  const repo = await db.query.gitRepos.findFirst({
    where: eq(gitRepos.id, id),
  });
  if (!repo) throw new GitRepoNotFoundError(id);
  const keyContent = repo.sshKeyId
    ? await resolvePrivateKeyForSshKeyId(repo.sshKeyId)
    : null;
  const result = await testGitRepo({ url: repo.url, keyContent });
  return {
    success: true,
    message: result.refCount === 1 ? '1 ref' : `${result.refCount} refs`,
    refCount: result.refCount,
  };
}
