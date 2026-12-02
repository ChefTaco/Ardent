import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const answer = z.object({
  order: z.array(z.string()), orderSource: z.string(), preflight: z.string(), preflightSource: z.string(),
  retired: z.string(), retiredSource: z.string()
}).strict();
const rubric = z.record(z.string(), answer);
const keys = {
  order: 'Upgrade order', preflight: 'Required preflight', retired: 'Retired command',
  orderSource: 'Rollout order citation', preflightSource: 'Preflight citation', retiredSource: 'Retirement citation'
};

export function scoreBrief(expected, actual) {
  return Object.entries(keys).map(([key, label]) => ({
    check: key, label, passed: JSON.stringify(actual?.[key]) === JSON.stringify(expected[key])
  }));
}

export async function grade(dir) {
  const load = async name => JSON.parse(await readFile(resolve(dir, name), 'utf8'));
  const receipt = z.object({ case: z.string(), state: z.string(), artifactSha256: z.string().nullable() }).parse(await load('receipt.json'));
  const bytes = await readFile(new URL('key.json', import.meta.url));
  const expected = rubric.parse(JSON.parse(bytes))[receipt.case];
  if (!expected) throw new Error('Unknown case');
  let actual = null;
  let format = 'missing artifact';
  if (receipt.artifactSha256) {
    const brief = await readFile(resolve(dir, 'brief.json'));
    if (createHash('sha256').update(brief).digest('hex') !== receipt.artifactSha256) throw new Error('Artifact digest mismatch');
    try {
      const decoded = JSON.parse(brief);
      if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) actual = decoded;
      format = answer.safeParse(decoded).success ? 'valid' : 'expected exactly six fields of the declared types';
    } catch { format = 'invalid JSON'; }
  }
  const checks = scoreBrief(expected, actual);
  return { case: receipt.case, state: receipt.state, rubricSha256: createHash('sha256').update(bytes).digest('hex'),
    format, defects: actual ? checks.filter(check => !check.passed).length + Number(format !== 'valid') : 1,
    checks: actual ? checks : checks.map(check => ({ ...check, passed: null })) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await grade(process.argv[2]);
    console.log(JSON.stringify(result, null, 2));
    if (result.defects || result.state !== 'completed') process.exitCode = 1;
  } catch (err) { console.error(err.message); process.exitCode = 1; }
}
