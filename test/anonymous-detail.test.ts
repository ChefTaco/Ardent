import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createA2ASurface, publicAgentCardVersion } from '../src/a2a-server.js';
import { createArdentApi } from '../src/api.js';
import { loadConfig, type ArdentConfig } from '../src/config.js';
import { ArdentRuntime } from '../src/runtime.js';
import { ARDENT_VERSION } from '../src/version.js';
import { initTestProfile } from './helpers.js';

const TOKEN = 'fixture-management-token-anonymous-detail';
const PEER = 'fixture-token-coordinator-1234';
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

async function profile(edit: (config: ArdentConfig) => void = () => {}, extra: NodeJS.ProcessEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ardent-anonymous-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  await initTestProfile(dir);
  await writeFile(join(dir, 'peers.yaml'), 'schema_version: 1\npeers:\n  - id: coordinator\n    url: https://coordinator.example.com\n    token_env: COORDINATOR_TOKEN\n');
  const loaded = await loadConfig(dir);
  edit(loaded.config);
  const env: NodeJS.ProcessEnv = { ARDENT_API_TOKEN: TOKEN, COORDINATOR_TOKEN: PEER, ...extra };
  const runtime = new ArdentRuntime(dir, loaded.config, env);
  cleanup.push(() => runtime.close());
  return { runtime, loaded, env };
}
type Ready = { status: string; service: string; version: string; time: string; checks: Record<string, unknown>; problems: string[] };

describe('readiness without the management token', () => {
  it('answers the status only, and the detail to a caller with the token', async () => {
    const { runtime, loaded, env } = await profile();
    const app = createArdentApi(runtime, loaded, env);
    const anonymous = await app.request('/health/ready');
    expect(anonymous.status).toBe(503);
    const body = await anonymous.json() as Ready;
    expect(body).toEqual({ status: 'not_ready', service: 'ardent', version: ARDENT_VERSION, time: expect.any(String), checks: {}, problems: [] });
    for (const wrong of ['Bearer fixture-wrong-token', TOKEN, 'Basic abc'])
      expect(await (await app.request('/health/ready', { headers: { Authorization: wrong } })).json()).toMatchObject({ checks: {}, problems: [] });
    const authenticated = await app.request('/health/ready', { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(authenticated.status).toBe(503);
    const detail = await authenticated.json() as Ready;
    expect(detail.status).toBe('not_ready');
    expect(detail.problems).toContain('providers.llamacpp.base_url is unresolved');
    expect(detail.checks).toMatchObject({ configuration: { status: 'down' } });
  });

  it('still reports a ready profile as ready', async () => {
    const codex = fileURLToPath(new URL('./fixtures/codex-app-server.mjs', import.meta.url));
    const { runtime, loaded, env } = await profile(config => { config.execution.backend = 'codex'; config.providers.codex.command = codex; config.providers.codex.model = 'fixture'; config.a2a.enabled = false; config.research.enabled = false; });
    const app = createArdentApi(runtime, loaded, env);
    const anonymous = await app.request('/health/ready');
    expect(anonymous.status).toBe(200);
    expect(await anonymous.json()).toMatchObject({ status: 'ready', checks: {}, problems: [] });
    const detail = await (await app.request('/health/ready', { headers: { Authorization: `Bearer ${TOKEN}` } })).json() as Ready;
    expect(detail).toMatchObject({ status: 'ready', problems: [], checks: { configuration: { status: 'up' }, codex: { status: 'up' } } });
  });
});

describe('the Agent Card version', () => {
  it('is the major version on the unauthenticated cards and exact for an authenticated peer', async () => {
    expect(publicAgentCardVersion('3.9.0')).toBe('3');
    expect(publicAgentCardVersion('12.0.1-rc.1')).toBe('12');
    const { runtime, loaded, env } = await profile(config => { config.a2a.public_url = 'http://127.0.0.1:9900'; config.a2a.hermes_compat = true; });
    const surface = await createA2ASurface(runtime, loaded.config, env);
    cleanup.push(() => { surface.recovery.close(); surface.grpcServer.forceShutdown(); });
    const server: Server = surface.app.listen(0, '127.0.0.1');
    cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    const base = `http://127.0.0.1:${address.port}`;
    const get = async (path: string, headers: Record<string, string>) => await (await fetch(`${base}${path}`, { headers })).json() as { version?: string };
    const major = ARDENT_VERSION.split('.')[0];
    expect(surface.card.version).toBe(major);
    expect((await get('/.well-known/agent-card.json', { 'A2A-Version': '1.0' })).version).toBe(major);
    expect((await get('/.well-known/agent-card.json', { 'A2A-Version': '0.3' })).version).toBe(major);
    const authorization = { Authorization: `Bearer ${PEER}` };
    expect((await get('/a2a/rest/extendedAgentCard', { 'A2A-Version': '1.0', ...authorization })).version).toBe(ARDENT_VERSION);
    expect((await get('/.well-known/hermes-team-card.json', authorization)).version).toBe(ARDENT_VERSION);
  });
});
