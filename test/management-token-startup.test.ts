import { execFile } from 'node:child_process';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { managementTokenProblem, MANAGEMENT_TOKEN_MIN_LENGTH } from '../src/api.js';
import { initProfile } from '../src/config.js';
import { PROFILE_ENV_PROBLEM, readProfileEnv } from '../src/profile-env.js';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function profile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ardent-token-')); dirs.push(dir);
  await initProfile(dir);
  return dir;
}
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const root = fileURLToPath(new URL('..', import.meta.url));
/** Run the CLI with a bare environment; resolves with its error text when it fails. */
async function ardent(dir: string, ...args: string[]): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', cli, '--profile-path', dir, ...args],
      { cwd: root, env: { PATH: process.env.PATH, HOME: dir, NODE_ENV: 'test' }, timeout: 20_000 });
    return { ok: true, output: stdout };
  } catch (error: unknown) {
    const failed = error as { stdout?: string; stderr?: string };
    return { ok: false, output: `${failed.stdout ?? ''}${failed.stderr ?? ''}` };
  }
}

describe('management token strength', () => {
  it('accepts the tokens ardent init and a fleet manager generate, and an unset token', () => {
    expect(MANAGEMENT_TOKEN_MIN_LENGTH).toBe(32);
    expect(managementTokenProblem({ ARDENT_API_TOKEN: 'a'.repeat(64) }, 'ARDENT_API_TOKEN')).toBeUndefined();
    expect(managementTokenProblem({ ARDENT_API_TOKEN: 'Zm9v-YmFy_'.repeat(4) + 'abc' }, 'ARDENT_API_TOKEN')).toBeUndefined();
    expect(managementTokenProblem({}, 'ARDENT_API_TOKEN')).toBeUndefined();
  });

  it('names the variable to change for a short or spaced token and never repeats its value', () => {
    for (const token of ['fixture-short-token', 'x'.repeat(31), `${'x'.repeat(20)} ${'y'.repeat(20)}`]) {
      const problem = managementTokenProblem({ CUSTOM_API_TOKEN: token }, 'CUSTOM_API_TOKEN');
      expect(problem).toContain('CUSTOM_API_TOKEN (api.token_env) must be one token of at least 32 characters');
      expect(problem).not.toContain(token);
    }
  });

  it('refuses to start the gateway with a short management token', async () => {
    const dir = await profile();
    await writeFile(join(dir, '.env'), 'ARDENT_API_TOKEN=fixture-short-token\n', { mode: 0o600 });
    const result = await ardent(dir, 'gateway', 'run');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('ARDENT_API_TOKEN (api.token_env) must be one token of at least 32 characters');
    expect(result.output).not.toContain('fixture-short-token');
  }, 30_000);
});

describe('the default profile environment file', () => {
  it('is read when it is an owned private file and may be absent', async () => {
    const dir = await profile();
    expect(Object.keys(await readProfileEnv(dir))).toEqual(['ARDENT_API_TOKEN']);
    await rm(join(dir, '.env'));
    expect(await readProfileEnv(dir)).toEqual({});
  });

  it.each([['group-readable', 0o640], ['world-readable', 0o604], ['group-writable', 0o620]])('is refused when it is %s', async (_name, mode) => {
    const dir = await profile();
    await chmod(join(dir, '.env'), mode);
    await expect(readProfileEnv(dir)).rejects.toThrow(PROFILE_ENV_PROBLEM);
  });

  it('is refused when it is a symbolic link', async () => {
    const dir = await profile();
    await writeFile(join(dir, 'elsewhere.env'), `ARDENT_API_TOKEN=${'f'.repeat(64)}\n`, { mode: 0o600 });
    await rm(join(dir, '.env'));
    await symlink(join(dir, 'elsewhere.env'), join(dir, '.env'));
    await expect(readProfileEnv(dir)).rejects.toThrow(PROFILE_ENV_PROBLEM);
  });

  it('stops a command with a message that says what to change', async () => {
    const dir = await profile();
    await chmod(join(dir, '.env'), 0o644);
    const result = await ardent(dir, 'config', 'validate');
    expect(result.ok).toBe(false);
    expect(result.output).toContain('run chmod 600 on it');
  }, 30_000);
});
