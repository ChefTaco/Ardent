import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createArdentClient, direct, viaMagnus } from '@hivemagnus/ardent-client';
import { z } from 'zod';

const hash = data => createHash('sha256').update(data).digest('hex');
const packetSchema = z.object({ id: z.string(), sources: z.array(z.object({ id: z.string(), text: z.string() })) });
const caseName = z.enum(['practice', 'demo', 'holdout-a', 'holdout-b']);
const file = name => new URL(name, import.meta.url);

export async function run(name = 'demo', env = process.env) {
  const token = env.MAGNUS_URL ? env.MAGNUS_TOKEN : env.ARDENT_API_TOKEN;
  if (!token) throw new Error('Set the token for the selected Ardent or Magnus endpoint.');
  if (env.MAGNUS_URL && (!env.MAGNUS_NODE || !env.MAGNUS_PROFILE)) throw new Error('Set MAGNUS_NODE and MAGNUS_PROFILE.');
  const getToken = () => token;
  const transport = env.MAGNUS_URL
    ? viaMagnus({ baseUrl: env.MAGNUS_URL, nodeId: env.MAGNUS_NODE, profile: env.MAGNUS_PROFILE, getToken })
    : direct({ baseUrl: env.ARDENT_URL ?? 'http://127.0.0.1:9910', getToken });
  return runMission(createArdentClient({ transport }), name, env.BRIEF_OUTPUT);
}

export async function runMission(client, name, output = 'brief-runs') {
  const id = caseName.parse(name);
  const packetBytes = await readFile(file('cases/' + id + '.json'));
  const packet = packetSchema.parse(JSON.parse(packetBytes));
  const rule = await readFile(file('rule.txt'), 'utf8');
  const capabilities = await client.capabilities();
  const runId = randomUUID();
  const dir = resolve(output, runId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const objective = [
    'Write an upgrade brief using the release packets provided.', rule.trim(),
    'Save brief.json with artifact_write (mime application/json, JSON as text).',
    'Use this JSON shape: {"order":["first-service","second-service"],"orderSource":"source ID","preflight":"command","preflightSource":"source ID","retired":"obsolete command","retiredSource":"source ID"}.',
    'Call artifact_write exactly once. When its result is ok, your next message must be a plain text confirmation with the name brief.json. Do not call any more tools or rewrite a saved file.'
  ].join('\n');
  const started = Date.now();
  const submitted = await client.missions.submit({
    objective, idempotencyKey: runId,
    mission: { id: runId, revision: 1, parent_task: null, constraints: [], allowed_actions: ['analyze', 'create_artifact'],
      resources: ['tool:artifact_write'], deadline: Math.floor(started / 1000) + 300,
      acceptance_criteria: ['Save the cited upgrade brief as brief.json.'], expected_artifacts: ['brief.json'] },
    contextItems: packet.sources.map(source => ({ title: source.id, mime: 'text/plain', text: source.text }))
  });
  const receipt = { case: id, starterSha256: hash(await readFile(file('run.mjs'))), packetSha256: hash(packetBytes), ruleSha256: hash(rule), objectiveSha256: hash(objective),
    runtimeVersion: capabilities.version, backend: capabilities.backend, profile: capabilities.profile,
    task: submitted.task_id, started, transport: capabilities.transport };
  const save = (name, contents) => writeFile(resolve(dir, name), contents, { mode: 0o600 });
  await save('submission.json', JSON.stringify(receipt, null, 2));
  console.error('Following task', submitted.task_id, 'in', dir);
  const task = await client.tasks.follow(submitted.task_id);
  const elapsedMs = Date.now() - started;
  const lineage = await client.lineage(task.id);
  await save('lineage.json', JSON.stringify(lineage, null, 2));
  const artifacts = await client.artifacts.list(task.id);
  const briefs = artifacts.filter(item => item.manifest.name === 'brief.json');
  const digests = new Set(briefs.map(item => item.manifest.sha256));
  const brief = digests.size === 1 ? briefs[0] : undefined;
  const terminal = { ...receipt, state: task.state, elapsedMs, artifacts: [...digests], artifactSha256: brief?.manifest.sha256 ?? null };
  await save('receipt.json', JSON.stringify(terminal, null, 2));
  if (digests.size > 1) throw new Error('The run produced conflicting versions of brief.json. Inspect receipt.json.');
  if (!brief) throw new Error('Task ' + task.state + ' produced no brief.json. Inspect lineage.json.');
  const digest = brief.manifest.sha256;
  const download = await client.artifacts.download(digest);
  const bytes = Buffer.from(await new Response(download.stream).arrayBuffer());
  await save('brief.json', bytes);
  if (!['completed', 'partial'].includes(task.state)) throw new Error('Task ' + task.state + '. Inspect receipt.json and the saved artifact.');
  return dir;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(await run(process.argv[2])); }
  catch (err) { console.error(err.message); process.exitCode = 1; }
}
