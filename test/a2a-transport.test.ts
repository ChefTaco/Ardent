import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Role as A2ARole } from '@a2a-js/sdk';
import { ClientFactory, ClientFactoryOptions } from '@a2a-js/sdk/client';
import { GrpcTransportFactory } from '@a2a-js/sdk/client/grpc';
import { ServerCredentials } from '@grpc/grpc-js';
import YAML from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { parsePeersConfig } from '../src/a2a-peers.js';
import { TokenBucketLimiter } from '../src/a2a-rate-limit.js';
import { createA2ASurface, grpcClientAddress, limitedGrpcUser } from '../src/a2a-server.js';
import { a2aListenProblem, isLoopbackHost, loadConfig, runtimeProblems } from '../src/config.js';
import { ArdentRuntime } from '../src/runtime.js';
import { initTestProfile } from './helpers.js';

const TOKEN = 'fixture-token-coordinator-1234';
const env = { COORDINATOR_TOKEN: TOKEN, ARDENT_A2A_PUBLIC_URL: 'https://agent.example.com:9900' };
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

async function profile(edit: (document: YAML.Document) => void = () => {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ardent-transport-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  await initTestProfile(dir);
  const document = YAML.parseDocument(await readFile(join(dir, 'config.yaml'), 'utf8'));
  edit(document);
  await writeFile(join(dir, 'config.yaml'), String(document), { mode: 0o600 });
  await writeFile(join(dir, 'peers.yaml'), 'schema_version: 1\npeers:\n  - id: coordinator\n    url: https://coordinator.example.com\n    token_env: COORDINATOR_TOKEN\n');
  return dir;
}
const peersYaml = (lines: string) => `schema_version: 1\npeers:\n  - id: coordinator\n    token_env: COORDINATOR_TOKEN\n${lines}`;

describe('A2A listener address', () => {
  it('knows loopback names and addresses', () => {
    for (const host of ['127.0.0.1', '127.8.9.10', '::1', '[::1]', 'localhost', 'LOCALHOST']) expect(isLoopbackHost(host)).toBe(true);
    for (const host of ['0.0.0.0', '::', '192.0.2.10', 'agent.example.com', '127.example.com', '2001:db8::1']) expect(isLoopbackHost(host)).toBe(false);
  });

  it('starts on loopback as before, and on another address only with a2a.tls_terminated', async () => {
    const loopback = (await loadConfig(await profile())).config;
    expect(loopback.a2a.tls_terminated).toBe(false);
    expect(a2aListenProblem(loopback)).toBeUndefined();
    for (const host of ['0.0.0.0', '192.0.2.10', '::']) {
      const config = (await loadConfig(await profile(document => document.setIn(['a2a', 'listen_host'], host)))).config;
      expect(a2aListenProblem(config)).toContain(`a2a.listen_host ${host} is not a loopback address`);
      expect(a2aListenProblem(config)).toContain('add a2a.tls_terminated: true');
      expect(runtimeProblems(config, env)).toContain(a2aListenProblem(config));
      // A profile that does not serve A2A is not affected.
      expect(a2aListenProblem({ ...config, a2a: { ...config.a2a, enabled: false } })).toBeUndefined();
    }
    const terminated = (await loadConfig(await profile(document => { document.setIn(['a2a', 'listen_host'], '192.0.2.10'); document.setIn(['a2a', 'tls_terminated'], true); }))).config;
    expect(a2aListenProblem(terminated)).toBeUndefined();
  });

  it('refuses to build the A2A surface or start the gateway on a plain non-loopback listener', async () => {
    const dir = await profile(document => document.setIn(['a2a', 'listen_host'], '0.0.0.0'));
    const config = (await loadConfig(dir)).config;
    const runtime = new ArdentRuntime(dir, config, env);
    cleanup.push(() => runtime.close());
    await expect(createA2ASurface(runtime, config, env)).rejects.toThrow('add a2a.tls_terminated: true');
    const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
    const run = promisify(execFile)(process.execPath, ['--import', 'tsx', cli, '--profile-path', dir, 'gateway', 'run'],
      { cwd: fileURLToPath(new URL('..', import.meta.url)), env: { PATH: process.env.PATH, HOME: dir, NODE_ENV: 'test', ...env }, timeout: 20_000 });
    await expect(run).rejects.toMatchObject({ stderr: expect.stringContaining('a2a.listen_host 0.0.0.0 is not a loopback address') });
  }, 30_000);
});

describe('A2A peer URLs', () => {
  it('accepts https anywhere and http on loopback', () => {
    for (const url of ['https://coordinator.example.com:9900/', 'http://127.0.0.1:9900', 'http://localhost:9900', 'http://[::1]:9900'])
      expect(parsePeersConfig(peersYaml(`    url: ${url}\n`))).toHaveLength(1);
  });

  it('refuses http outside loopback unless the peer says the link is already encrypted', () => {
    for (const url of ['http://coordinator.example.com:9900/', 'http://192.0.2.20:9900', 'http://198.51.100.7:9900'])
      expect(() => parsePeersConfig(peersYaml(`    url: ${url}\n`))).toThrow('add allow_cleartext: true to the peer');
    expect(parsePeersConfig(peersYaml('    url: http://192.0.2.20:9900\n    allow_cleartext: true\n'))[0]).toMatchObject({ allow_cleartext: true });
    // A disabled peer is never called, so it does not stop the profile.
    expect(parsePeersConfig(peersYaml('    url: http://192.0.2.20:9900\n    enabled: false\n'))).toHaveLength(1);
  });
});

describe('gRPC calls without a valid peer token', () => {
  it('reads the client address from a gRPC peer string', () => {
    expect(grpcClientAddress('192.0.2.7:50432')).toBe('192.0.2.7');
    expect(grpcClientAddress('[2001:db8::7]:50432')).toBe('2001:db8::7');
    expect(grpcClientAddress('2001:db8::7:50432')).toBe('2001:db8::7');
    expect(grpcClientAddress(undefined)).toBeUndefined();
  });

  it('spend a per-address bucket, and never the bucket of an authenticated peer', () => {
    const address = new TokenBucketLimiter({ perMinute: 1, burst: 2, now: () => 0 });
    let refused = 0;
    const anonymous = (from: string) => limitedGrpcUser(undefined, undefined, undefined, { bucket: address, address: from, onRefuse: () => { refused++; } });
    expect(anonymous('192.0.2.7')).toEqual({ isAuthenticated: false, userName: '' });
    expect(anonymous('192.0.2.7')).toEqual({ isAuthenticated: false, userName: '' });
    expect(() => anonymous('192.0.2.7')).toThrow('Too many A2A requests');
    expect(refused).toBe(1);
    // Another address has its own budget, IPv6 clients share a /64, and a valid peer token is not limited by address.
    expect(anonymous('192.0.2.8')).toEqual({ isAuthenticated: false, userName: '' });
    anonymous('2001:db8:0:1::1'); anonymous('2001:db8:0:1::2');
    expect(() => anonymous('2001:db8:0:1::3')).toThrow('Too many A2A requests');
    expect(limitedGrpcUser('coordinator', undefined, undefined, { bucket: address, address: '192.0.2.7' })).toEqual({ isAuthenticated: true, userName: 'coordinator' });
  });

  it('are refused by address on the running gRPC service', async () => {
    const dir = await profile();
    const config = (await loadConfig(dir)).config;
    config.a2a.rate_limit.ip_requests_per_minute = 1;
    config.a2a.rate_limit.ip_burst = 2;
    const runtime = new ArdentRuntime(dir, config, env);
    cleanup.push(() => runtime.close());
    const surface = await createA2ASurface(runtime, config, env);
    cleanup.push(() => { surface.recovery.close(); surface.grpcServer.forceShutdown(); });
    const port = await new Promise<number>((resolve, reject) => surface.grpcServer.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, bound) => error ? reject(error) : resolve(bound)));
    const card = { ...surface.card, supportedInterfaces: [{ url: `127.0.0.1:${port}`, protocolBinding: 'GRPC', tenant: '', protocolVersion: '1.0' }] };
    const client = await new ClientFactory(ClientFactoryOptions.createFrom(ClientFactoryOptions.default, { transports: [new GrpcTransportFactory()], preferredTransports: ['GRPC'] })).createFromAgentCard(card);
    const send = (id: string, authorization?: string) => client.sendMessage({ tenant: '', message: { role: A2ARole.ROLE_USER, messageId: id, contextId: '', taskId: '',
      parts: [{ content: { $case: 'text', value: 'Return OK' }, metadata: undefined, filename: '', mediaType: 'text/plain' }], metadata: {}, extensions: [], referenceTaskIds: [] }, configuration: undefined, metadata: undefined },
    { serviceParameters: { 'A2A-Version': '1.0', ...(authorization ? { Authorization: authorization } : {}) } });
    for (const id of ['anonymous-1', 'anonymous-2', 'anonymous-3', 'anonymous-4']) await expect(send(id, 'Bearer fixture-token-not-a-peer-0000')).rejects.toThrow();
    expect(runtime.counters.value('a2a_rate_limited', { scope: 'ip' })).toBe(2);
    expect(runtime.store.taskCounts().total).toBe(0);
  });
});
