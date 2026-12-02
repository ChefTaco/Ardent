// Starts a private, disposable Ardent profile and calls its management API in process.
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { ArdentRuntime, createArdentApi, initProfile, loadConfig } from '../../../dist/index.js';
import { createArdentClient, direct } from '@hivemagnus/ardent-client';
import { runMission } from './run.mjs';

if (!process.env.ARDENT_LLAMA_BASE_URL || !process.env.ARDENT_LLAMA_MODEL) {
  console.error('Set ARDENT_LLAMA_BASE_URL and ARDENT_LLAMA_MODEL to a running tool-capable chat endpoint and its loaded model.');
  process.exitCode = 1;
} else {
  const directory = await mkdtemp(join(tmpdir(), 'ardent-brief-'));
  await initProfile(directory, { profile: 'brief' });
  const env = { ...process.env, ...parseEnv(await readFile(join(directory, '.env'), 'utf8')) };
  const loaded = await loadConfig(directory);
  const runtime = new ArdentRuntime(directory, loaded.config, env);
  try {
    const app = createArdentApi(runtime, loaded, env);
    const transport = direct({
      baseUrl: 'http://localhost', getToken: () => env.ARDENT_API_TOKEN,
      fetch: (input, init) => app.fetch(new Request(input, init))
    });
    const dir = await runMission(createArdentClient({ transport }), process.argv[2] ?? 'demo', process.env.BRIEF_OUTPUT ?? directory);
    console.log(dir);
  } finally {
    await runtime.drain();
    runtime.close();
  }
}
