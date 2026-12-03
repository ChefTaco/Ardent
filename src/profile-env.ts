import { join } from 'node:path';
import { parse } from 'dotenv';
import { readProtectedFile } from './acceptance.js';

/** What to do about a profile `.env` that other accounts could read or replace. */
export const PROFILE_ENV_PROBLEM = 'The profile .env file must be a regular file owned by this account with no group or other access; run chmod 600 on it (a symbolic link is not accepted)';

/**
 * Parse the profile environment file. It holds credentials, so an explicit file and the default
 * `<profile>/.env` must both be owned private regular files; only the default may be absent.
 * Values never leave the process.
 */
export async function readProfileEnv(dir: string, explicitFile?: string): Promise<Record<string, string>> {
  try { return parse(await readProtectedFile(explicitFile ?? join(dir, '.env'))); }
  catch (error: unknown) {
    const absent = error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
    if (explicitFile) throw error;
    if (absent) return {};
    throw new Error(PROFILE_ENV_PROBLEM, { cause: error });
  }
}
