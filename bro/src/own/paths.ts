import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { expandHome } from '../folders';
import { OwnError } from './errors';

/** True when `child` is `parent` or lives somewhere below it (both already resolved). */
export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

/** Resolve symlinks when the path exists; otherwise just normalize it. */
export async function resolveReal(input: string): Promise<string> {
  const resolved = path.resolve(input);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

export function resolveRealSync(input: string): string {
  const resolved = path.resolve(input);
  try {
    return fsSync.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** Absolute, expanded path. Rejects relative input and the filesystem root. */
export function normalizeAbsolutePath(input: unknown, what: string): string {
  if (typeof input !== 'string' || !input.trim()) {
    throw new OwnError('invalid', `Choose ${what}.`);
  }
  const expanded = expandHome(input);
  if (!path.isAbsolute(expanded)) {
    throw new OwnError('invalid', `Use the full path to ${what}, for example /home/you/Documents.`);
  }
  const resolved = path.resolve(expanded);
  if (resolved === path.parse(resolved).root) {
    throw new OwnError('invalid', "Choose a folder that isn't your whole disk.");
  }
  return resolved;
}

/**
 * A source folder must exist, be a readable directory, and must not overlap
 * LazyBro's own data (backing that up would copy the key and the spool).
 */
export async function checkSourceFolder(
  input: unknown,
  protectedPaths: string[]
): Promise<{ path: string; label: string }> {
  const normalized = normalizeAbsolutePath(input, 'the folder to back up');
  let stat;
  try {
    stat = await fs.stat(normalized);
  } catch {
    throw new OwnError('invalid', `That folder doesn't exist: ${normalized}`);
  }
  if (!stat.isDirectory()) throw new OwnError('invalid', 'That path is a file, not a folder.');
  try {
    await fs.access(normalized, fsSync.constants.R_OK | fsSync.constants.X_OK);
  } catch {
    throw new OwnError('invalid', 'LazyBro cannot read that folder. Check its permissions.');
  }
  const real = await resolveReal(normalized);
  for (const protectedPath of protectedPaths) {
    const guarded = await resolveReal(protectedPath);
    if (isInside(guarded, real)) {
      throw new OwnError('invalid', "That folder contains LazyBro's own data. Choose a different folder.");
    }
    if (isInside(real, guarded)) {
      throw new OwnError('invalid', "That folder is inside LazyBro's own data folder. Choose a different folder.");
    }
  }
  const label = path.basename(real) || real;
  return { path: real, label };
}
