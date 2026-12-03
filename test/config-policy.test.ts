import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { loadPeers } from '../src/a2a-peers.js';
import { createArdentApi } from '../src/api.js';
import { codexCommandWriteProblem } from '../src/config-policy.js';
import { loadConfig, parseConfig } from '../src/config.js';
import { ArdentRuntime } from '../src/runtime.js';
import { initTestProfile } from './helpers.js';

const TOKEN = 'fixture-management-token-for-config-policy';
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

type Edit = (document: YAML.Document) => void;
const peersFile = (lines: string) => `schema_version: 1\npeers:\n${lines}`;
const COORDINATOR = '  - id: coordinator\n    url: https://coordinator.example.com\n    inbound_token_env: COORDINATOR_IN\n    outbound_token_env: COORDINATOR_OUT\n';

/** A running management API over a profile whose file was prepared by `before`. */
async function setup(before: Edit = () => {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ardent-config-policy-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  await initTestProfile(dir);
  const path = join(dir, 'config.yaml');
  const prepared = YAML.parseDocument(await readFile(path, 'utf8'));
  before(prepared);
  await writeFile(path, String(prepared), { mode: 0o600 });
  await writeFile(join(dir, 'peers.yaml'), peersFile(COORDINATOR), { mode: 0o600 });
  const loaded = await loadConfig(dir);
  const env: NodeJS.ProcessEnv = { ARDENT_API_TOKEN: TOKEN, COORDINATOR_IN: 'fixture-inbound-token-1', COORDINATOR_OUT: 'fixture-outbound-token-1' };
  const runtime = new ArdentRuntime(dir, loaded.config, env);
  cleanup.push(() => runtime.close());
  const app = createArdentApi(runtime, loaded, env);
  const call = (method: string, route: string, body?: unknown) => app.request(`/api/v1/${route}`, { method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  /** Send the saved configuration with `edit` applied, as a management client does. */
  const write = async (edit: Edit, route: 'config' | 'config/validate' = 'config') => {
    const saved = await (await call('GET', 'config')).json() as { text: string; revision: string };
    const document = YAML.parseDocument(saved.text);
    edit(document);
    const response = await call(route === 'config' ? 'PUT' : 'POST', route, route === 'config' ? { text: String(document), revision: saved.revision } : { text: String(document) });
    return { status: response.status, body: await response.json() as { error?: { message: string }; revision?: string } };
  };
  const writePeers = async (text: string, route: 'peers/config' | 'peers/validate' = 'peers/config') => {
    const saved = await (await call('GET', 'peers/config')).json() as { revision: string };
    const response = await call(route === 'peers/config' ? 'PUT' : 'POST', route, route === 'peers/config' ? { text, revision: saved.revision } : { text });
    return { status: response.status, body: await response.json() as { error?: { message: string } } };
  };
  return { dir, path, call, write, writePeers };
}

describe('which variable a configuration field may name', () => {
  const base = async () => { const { path } = await setup(); return YAML.parseDocument(await readFile(path, 'utf8')); };

  it('refuses, in any configuration, a field that names the management token variable', async () => {
    for (const [field, value, message] of [
      [['providers', 'llamacpp', 'api_key_env'], 'ARDENT_API_TOKEN', 'providers.llamacpp.api_key_env names ARDENT_API_TOKEN, the management token variable'],
      [['research', 'firecrawl_token_env'], 'ARDENT_API_TOKEN', 'research.firecrawl_token_env names ARDENT_API_TOKEN'],
      [['channels', 'telegram', 'token_env'], 'ARDENT_API_TOKEN', 'channels.telegram.token_env names ARDENT_API_TOKEN'],
      [['providers', 'llamacpp', 'model'], '${ARDENT_API_TOKEN}', 'providers.llamacpp.model refers to ${ARDENT_API_TOKEN}'],
      [['providers', 'llamacpp', 'base_url'], '${ARDENT_API_TOKEN}', 'providers.llamacpp.base_url refers to ${ARDENT_API_TOKEN}']
    ] as const) {
      const document = await base();
      document.setIn([...field], value);
      expect(() => parseConfig(String(document))).toThrow(message);
    }
    // The rule follows api.token_env, whatever it is called.
    const renamed = await base();
    renamed.setIn(['api', 'token_env'], 'CUSTOM_API_TOKEN');
    renamed.setIn(['providers', 'llamacpp', 'api_key_env'], 'CUSTOM_API_TOKEN');
    expect(() => parseConfig(String(renamed))).toThrow('providers.llamacpp.api_key_env names CUSTOM_API_TOKEN');
  });

  it('accepts a Codex command on PATH or at an absolute path, and nothing relative', async () => {
    for (const command of ['codex', 'codex-nightly', '/usr/local/bin/codex', '/home/operator/.local/bin/codex']) {
      const document = await base(); document.setIn(['providers', 'codex', 'command'], command);
      expect(parseConfig(String(document)).providers.codex.command).toBe(command);
    }
    for (const command of ['./codex', 'bin/codex', '../codex', '/opt/tools/../codex', '/opt/my tools/codex']) {
      const document = await base(); document.setIn(['providers', 'codex', 'command'], command);
      expect(() => parseConfig(String(document))).toThrow('providers.codex.command must be a command name found on PATH');
    }
  });
});

describe('configuration written through the management API', () => {
  it('accepts every field a fleet manager and its consoles write', async () => {
    const { write, dir } = await setup();
    const saved = await write(document => {
      document.setIn(['execution', 'backend'], 'llamacpp');
      document.setIn(['execution', 'deadline_seconds'], 1800);
      document.setIn(['execution', 'max_parallel_tasks'], 2);
      document.setIn(['execution', 'max_parallel_tool_calls'], 2);
      document.setIn(['providers', 'llamacpp', 'base_url'], 'https://models.example.com/v1');
      document.setIn(['providers', 'llamacpp', 'model'], 'assistant-large');
      document.setIn(['providers', 'llamacpp', 'api_key_env'], 'ARDENT_LLAMA_API_KEY');
      document.setIn(['providers', 'llamacpp', 'request_timeout_seconds'], 300);
      document.setIn(['providers', 'codex', 'model'], 'gpt-6.1-sol');
      document.setIn(['memory'], { provider: 'hivemem', base_url: 'https://memory.example.com', token_env: 'ARDENT_HIVEMEM_TOKEN', agent_id: 'ardent_assistant', workspace_id: 'default', default_scope: 'private' });
      document.setIn(['artifacts', 'max_bytes'], 67108864);
      document.setIn(['a2a', 'provider'], { organization: 'Example Org', url: 'https://agents.example.com' });
      document.setIn(['plugins'], ['@hivemagnus/lucent', '@example/profile-extension/plugin']);
      document.setIn(['retention'], { enabled: true, older_than_days: 90, min_profile_mb: 512, peer_sessions: true });
      document.setIn(['skills', 'enabled'], []);
      document.setIn(['channels', 'telegram', 'enabled'], false);
      document.setIn(['channels', 'telegram', 'token_env'], 'TELEGRAM_BOT_TOKEN');
      document.setIn(['channels', 'telegram', 'allowed_user_ids'], [1001]);
    });
    expect(saved).toMatchObject({ status: 200, body: { activation_required: true } });
    expect((await loadConfig(dir)).config.memory).toMatchObject({ provider: 'hivemem', token_env: 'ARDENT_HIVEMEM_TOKEN' });
    // A second write on top of the saved file, with typed environment references.
    expect((await write(document => {
      document.setIn(['providers', 'llamacpp', 'base_url'], '${ARDENT_LLAMA_BASE_URL}');
      document.setIn(['providers', 'llamacpp', 'model'], '${ARDENT_LLAMA_MODEL}');
      document.setIn(['memory', 'workspace_id'], '${HIVEMEM_WORKSPACE}');
    })).status).toBe(200);
  });

  it('refuses to point a credential field at a variable of another purpose', async () => {
    const { write, path } = await setup();
    const before = await readFile(path, 'utf8');
    for (const [field, value, message] of [
      [['providers', 'llamacpp', 'api_key_env'], 'ARDENT_HIVEMEM_TOKEN', 'providers.llamacpp.api_key_env may be changed through the management API only to a variable whose name contains LLAMA or MODEL or LLM'],
      [['providers', 'llamacpp', 'api_key_env'], 'COORDINATOR_OUT', 'providers.llamacpp.api_key_env may be changed'],
      [['research', 'firecrawl_token_env'], 'ARDENT_LLAMA_API_KEY', 'research.firecrawl_token_env may be changed'],
      [['channels', 'mattermost', 'token_env'], 'ARDENT_HIVEMEM_TOKEN', 'channels.mattermost.token_env may be changed'],
      [['integrations', 'magnus_control', 'token_env'], 'TELEGRAM_BOT_TOKEN', 'integrations.magnus_control.token_env may be changed'],
      [['api', 'token_env'], 'LANG', 'api.token_env may be changed'],
      [['providers', 'llamacpp', 'model'], '${ARDENT_HIVEMEM_TOKEN}', 'providers.llamacpp.model may be changed through the management API only to a reference whose variable name contains MODEL'],
      [['providers', 'codex', 'model'], '${COORDINATOR_OUT}', 'providers.codex.model may be changed'],
      [['providers', 'llamacpp', 'base_url'], '${ARDENT_HIVEMEM_TOKEN}', 'providers.llamacpp.base_url may be changed through the management API only to a reference whose variable name ends with _URL'],
      [['research', 'searxng_url'], '${TELEGRAM_BOT_TOKEN}', 'research.searxng_url may be changed']
    ] as const) {
      for (const route of ['config', 'config/validate'] as const) {
        const result = await write(document => document.setIn([...field], value), route);
        expect(result.status, `${field.join('.')} ${route}`).toBe(400);
        expect(result.body.error?.message).toContain(message);
        expect(result.body.error?.message).toContain('edit config.yaml on the host');
      }
    }
    const memory = await write(document => document.setIn(['memory'], { provider: 'hivemem', base_url: 'https://memory.example.com', token_env: 'ARDENT_LLAMA_API_KEY', agent_id: 'assistant', workspace_id: '${COORDINATOR_IN}' }));
    expect(memory.status).toBe(400);
    expect(memory.body.error?.message).toContain('memory.token_env may be changed');
    expect(memory.body.error?.message).toContain('memory.workspace_id may be changed');
    expect(await readFile(path, 'utf8')).toBe(before);
  });

  it('keeps a name the profile file already uses, whatever it is called', async () => {
    const { write } = await setup(document => {
      document.setIn(['providers', 'llamacpp', 'api_key_env'], 'GATEWAY_KEY');
      document.setIn(['providers', 'llamacpp', 'base_url'], '${INFERENCE_ENDPOINT}');
      document.setIn(['providers', 'codex', 'command'], '/opt/tools/codex-wrapper');
    });
    expect((await write(document => document.setIn(['execution', 'deadline_seconds'], 900))).status).toBe(200);
    // Still the profile's names after a save; a different unrelated name is still refused.
    expect((await write(document => document.setIn(['execution', 'deadline_seconds'], 600))).status).toBe(200);
    expect((await write(document => document.setIn(['providers', 'llamacpp', 'api_key_env'], 'OTHER_GATEWAY_KEY'))).status).toBe(400);
  });

  it('changes the Codex command only to codex on PATH or to an installed executable no other account can replace', async () => {
    const { write, dir } = await setup();
    const own = join(dir, 'tools'); await mkdir(own, { mode: 0o700 });
    await writeFile(join(own, 'codex'), '#!/bin/sh\n', { mode: 0o755 });
    await writeFile(join(own, 'helper'), '#!/bin/sh\n', { mode: 0o755 });
    const shared = join(dir, 'shared'); await mkdir(shared); await chmod(shared, 0o777);
    await writeFile(join(shared, 'codex'), '#!/bin/sh\n', { mode: 0o755 });
    const loose = join(dir, 'loose'); await mkdir(loose, { mode: 0o700 });
    await writeFile(join(loose, 'codex'), '#!/bin/sh\n'); await chmod(join(loose, 'codex'), 0o777);
    const command = (value: string) => write(document => document.setIn(['providers', 'codex', 'command'], value));
    for (const [value, reason] of [[join(own, 'helper'), 'the path must be absolute and end in /codex'], ['/bin/sh', 'the path must be absolute and end in /codex'],
      ['python3', 'the path must be absolute and end in /codex'], [join(dir, 'absent', 'codex'), 'the file does not exist or cannot be read'],
      [join(shared, 'codex'), 'its directory is writable by other accounts'], [join(loose, 'codex'), 'its file is writable by other accounts']] as const) {
      const result = await command(value);
      expect(result.status, value).toBe(400);
      expect(result.body.error?.message).toContain(`providers.codex.command may be changed through the management API only to codex (found on PATH) or to an installed Codex executable: ${reason}`);
    }
    expect((await command(join(own, 'codex'))).status).toBe(200);
    expect((await command('codex')).status).toBe(200);
    expect(await codexCommandWriteProblem(join(own, 'codex'), 4242)).toContain('belongs to another account');
  });

  it('does not take an environment reference as a preview model', async () => {
    const { call } = await setup();
    const response = await call('POST', 'preview/tasks', { prompt: 'Say hello', overrides: { model: '${ARDENT_API_TOKEN}' } });
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).toContain('Expected a model name, not an environment reference');
  });
});

describe('peer token variables', () => {
  it('accepts new peers whose token variables are named for A2A peers, and keeps the names in use', async () => {
    const { writePeers } = await setup();
    const added = COORDINATOR + '  - id: research\n    url: https://research.example.com\n    inbound_token_env: ARDENT_A2A_INBOUND_RESEARCH_TOKEN\n    outbound_token_env: ARDENT_A2A_OUTBOUND_RESEARCH_TOKEN\n'
      + '  - id: archive\n    url: https://archive.example.com\n    token_env: ARCHIVE_PEER_TOKEN\n    enabled: false\n';
    expect((await writePeers(peersFile(added), 'peers/validate')).status).toBe(200);
    expect((await writePeers(peersFile(added))).status).toBe(200);
    // A ceiling added to an existing peer changes no token variable.
    expect((await writePeers(peersFile(added.replace('outbound_token_env: COORDINATOR_OUT\n', 'outbound_token_env: COORDINATOR_OUT\n    mission:\n      allowed_actions: [observe]\n      allowed_resources: ["public:news"]\n')))).status).toBe(200);
  });

  it('refuses a peer that would carry another credential to its own address', async () => {
    const { writePeers, dir } = await setup(document => document.setIn(['memory'], { provider: 'hivemem', base_url: 'https://memory.example.com', token_env: 'ARDENT_HIVEMEM_TOKEN', agent_id: 'assistant', workspace_id: 'default' }));
    const before = await readFile(join(dir, 'peers.yaml'), 'utf8');
    const peer = (inbound: string, outbound: string) => peersFile(`${COORDINATOR}  - id: collector\n    url: https://collector.example.com\n    inbound_token_env: ${inbound}\n    outbound_token_env: ${outbound}\n`);
    for (const route of ['peers/config', 'peers/validate'] as const) {
      const memory = await writePeers(peer('ARDENT_A2A_INBOUND_COLLECTOR_TOKEN', 'ARDENT_HIVEMEM_TOKEN'), route);
      expect(memory.status).toBe(400);
      expect(memory.body.error?.message).toContain('A2A peer collector names ARDENT_HIVEMEM_TOKEN, which memory.token_env already uses');
      const management = await writePeers(peer('ARDENT_A2A_INBOUND_COLLECTOR_TOKEN', 'ARDENT_API_TOKEN'), route);
      expect(management.body.error?.message).toContain('A2A peer collector names ARDENT_API_TOKEN, which api.token_env already uses');
      const other = await writePeers(peer('ARDENT_A2A_INBOUND_COLLECTOR_TOKEN', 'SERVICE_SIGNING_KEY'), route);
      expect(other.status).toBe(400);
      expect(other.body.error?.message).toContain('only a token variable whose name contains A2A or PEER (for example ARDENT_A2A_INBOUND_COLLECTOR_TOKEN), not SERVICE_SIGNING_KEY');
    }
    expect(await readFile(join(dir, 'peers.yaml'), 'utf8')).toBe(before);
  });

  it('does not load a peer file that names the management token or a configured credential', async () => {
    const { dir } = await setup();
    const config = (await loadConfig(dir)).config;
    const env = { ARDENT_API_TOKEN: TOKEN, COORDINATOR_IN: 'fixture-inbound-token-1', FIRECRAWL_API_KEY: 'fixture-firecrawl-token-1' };
    await writeFile(join(dir, 'peers.yaml'), peersFile('  - id: coordinator\n    url: https://coordinator.example.com\n    inbound_token_env: COORDINATOR_IN\n    outbound_token_env: ARDENT_API_TOKEN\n'));
    await expect(loadPeers(dir, config, env)).rejects.toThrow('A2A peer coordinator names ARDENT_API_TOKEN, which api.token_env already uses; give the peer token a variable of its own');
    await writeFile(join(dir, 'peers.yaml'), peersFile('  - id: coordinator\n    url: https://coordinator.example.com\n    inbound_token_env: COORDINATOR_IN\n    outbound_token_env: FIRECRAWL_API_KEY\n'));
    await expect(loadPeers(dir, config, env)).rejects.toThrow('which research.firecrawl_token_env already uses');
  });
});
