import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CodexAppServer, CodexHarnessBackend, codexAppServerArguments, codexEnvironment, codexWorkingDirectory } from '../src/codex.js';
import { ToolRegistry, defineTool } from '../src/tools.js';

const command = fileURLToPath(new URL('./fixtures/codex-app-server.mjs', import.meta.url));
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function temp(): Promise<string> { const dir = await mkdtemp(join(tmpdir(), 'ardent-codex-isolation-')); dirs.push(dir); return dir; }

const config = { command, model: 'gpt-6.1-sol', auth_mode: 'chatgpt' as const, approval_policy: 'never' as const, sandbox: 'read-only' as const, durable_threads: false };
/** A gateway environment: what Codex needs, plus credentials it must never see. */
const gateway = { PATH: process.env.PATH, HOME: '/home/operator', TZ: 'UTC', CODEX_HOME: '/home/operator/.codex', HTTPS_PROXY: 'http://proxy.example.com:3128',
  NODE_EXTRA_CA_CERTS: '/home/operator/ca.pem', ARDENT_API_TOKEN: 'fixture-management-token', ARDENT_HIVEMEM_TOKEN: 'fixture-memory-token',
  ARDENT_A2A_INBOUND_COORDINATOR_TOKEN: 'fixture-peer-token', TELEGRAM_BOT_TOKEN: 'fixture-channel-token', SSH_AUTH_SOCK: '/tmp/fixture-agent.sock' };
const secrets = ['ARDENT_API_TOKEN', 'ARDENT_HIVEMEM_TOKEN', 'ARDENT_A2A_INBOUND_COORDINATOR_TOKEN', 'TELEGRAM_BOT_TOKEN', 'SSH_AUTH_SOCK'];
const features = ['apps', 'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'computer_use', 'image_generation', 'in_app_browser', 'multi_agent', 'multi_agent_v2', 'view_image'];
const Started = z.object({ argv: z.array(z.string()), cwd: z.string(), entries: z.array(z.string()), env: z.array(z.string()) });
function searchTools(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register(defineTool({ name: 'fixture_search', description: 'Fixture search', input: z.object({ query: z.string() }), output: z.object({ hits: z.number() }),
    effect: 'read', contexts: ['direct'], timeoutMs: 5000, handler: async () => ({ hits: 1 }) }));
  return tools;
}
/** An ordinary task that calls one dynamic tool and answers in a follow-up turn. */
function ordinary(dir: string, env: NodeJS.ProcessEnv) {
  return new CodexHarnessBackend(config, dir, env).run('Search', 'Read only', searchTools(), 'direct', AbortSignal.timeout(10_000), 3);
}

describe('every Codex run is isolated from the gateway', () => {
  it('starts an ordinary tool-using task without gateway credentials, with built-in tool surfaces off, in an empty directory', async () => {
    const dir = await temp(); const started = join(dir, 'started.json'); const protocol = join(dir, 'protocol');
    await writeFile(join(dir, '.env'), 'ARDENT_API_TOKEN=fixture-management-token\n', { mode: 0o600 });
    const result = await ordinary(dir, { ...gateway, ARDENT_FIXTURE_PROCESS_FILE: started, ARDENT_FIXTURE_IMAGE_PROTOCOL_FILE: protocol, ARDENT_FIXTURE_TOOL_ITEM_TYPE: 'dynamicToolCall' });
    expect(result.answer).toBe('Exact image reviewed');
    const process = Started.parse(JSON.parse(await readFile(started, 'utf8')));
    for (const name of secrets) expect(process.env).not.toContain(name);
    expect(process.env).toEqual(expect.arrayContaining(['PATH', 'HOME', 'TZ', 'CODEX_HOME', 'HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS']));
    for (const feature of features) expect(process.argv.join(' ')).toContain(`--disable ${feature}`);
    // Plugins, which bring MCP servers no configuration lists, are switched off by configuration override.
    for (const feature of ['plugins', 'remote_plugin', 'skill_mcp_dependency_install']) expect(process.argv.join(' ')).toContain(`-c features.${feature}=false`);
    expect(process.argv).toEqual(codexAppServerArguments());
    expect(process.cwd).toBe(join(dir, 'state', 'codex-cwd'));
    expect(process.entries).toEqual([]);
    // The thread and its turns run in the same empty directory, not in the profile directory.
    expect(JSON.parse(await readFile(`${protocol}.thread`, 'utf8'))).toMatchObject({ cwd: process.cwd });
    expect(JSON.parse(await readFile(`${protocol}.turn`, 'utf8'))).toMatchObject({ cwd: process.cwd });
  });

  it('completes an ordinary task whose dynamic tool call is reported as a thread item', async () => {
    for (const type of ['dynamicToolCall', 'toolCallNamedDifferently']) {
      const result = await ordinary(await temp(), { ...gateway, ARDENT_FIXTURE_TOOL_ITEM_TYPE: type });
      expect(result).toMatchObject({ answer: 'Sourced fixture answer', toolCalls: 1 });
    }
  });

  it('keeps proxy and certificate settings out of a zero-tool production run, as before', async () => {
    const dir = await temp(); const started = join(dir, 'started.json');
    await new CodexHarnessBackend(config, dir, { ...gateway, ARDENT_FIXTURE_PROCESS_FILE: started, ARDENT_FIXTURE_FORCE_TOOL_CALL: '1',
      ARDENT_FIXTURE_AGENT_MESSAGES: JSON.stringify([{ id: 'final', text: 'ok' }]) })
      .run('Bounded', 'No tools', new ToolRegistry(), 'peer', AbortSignal.timeout(10_000), 0, undefined, undefined, undefined, 'medium', [], { verifyRoute: true });
    const process = Started.parse(JSON.parse(await readFile(started, 'utf8')));
    expect(process.env.filter(name => !name.startsWith('ARDENT_FIXTURE_'))).toEqual(['CODEX_HOME', 'HOME', 'PATH', 'TZ']);
    expect(codexEnvironment(gateway, true)).not.toHaveProperty('HTTPS_PROXY');
    expect(Object.keys(codexEnvironment({ ...gateway, OPENAI_API_KEY: 'fixture', CODEX_API_KEY: 'fixture', CODEX_ACCESS_TOKEN: 'fixture' })).sort())
      .toEqual(['CODEX_HOME', 'HOME', 'HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS', 'PATH', 'TZ']);
  });

  it('gives account probes the same environment and directory', async () => {
    const dir = await temp(); const started = join(dir, 'started.json');
    const server = new CodexAppServer(command, dir, { ...gateway, ARDENT_FIXTURE_PROCESS_FILE: started });
    try { await server.initialize(); expect(await server.accountStatus()).toBe('chatgpt'); } finally { server.close(); }
    const process = Started.parse(JSON.parse(await readFile(started, 'utf8')));
    for (const name of secrets) expect(process.env).not.toContain(name);
    expect(process.cwd).toBe(join(dir, 'state', 'codex-cwd'));
  });

  it('refuses an ordinary task when the Codex configuration enables an MCP server, before any thread starts', async () => {
    const dir = await temp(); const rpc = join(dir, 'rpc');
    await expect(ordinary(dir, { ...gateway, ARDENT_FIXTURE_RPC_FILE: rpc, ARDENT_FIXTURE_MCP_SERVERS: JSON.stringify({ files: { command: 'fixture-mcp' } }) }))
      .rejects.toThrow('CODEX_TOOL_ISOLATION_FAILED');
    expect(await readFile(rpc, 'utf8')).not.toContain('thread/start');
    // A server that is switched off does not stop the task.
    expect((await ordinary(await temp(), { ...gateway, ARDENT_FIXTURE_MCP_SERVERS: JSON.stringify({ files: { command: 'fixture-mcp', enabled: false } }) })).answer).toBe('Sourced fixture answer');
  });

  it('refuses an ordinary task when the CLI would start an MCP server that the configuration does not list, before any thread starts', async () => {
    // A plugin installed for the account brings its own server: config/read shows no mcp_servers, the CLI's own list does.
    const dir = await temp(); const rpc = join(dir, 'rpc');
    const plugin = [{ name: 'xcodebuildmcp', pluginId: 'build-ios-apps@openai-curated-remote', runtimeStatus: null }];
    await expect(ordinary(dir, { ...gateway, ARDENT_FIXTURE_RPC_FILE: rpc, ARDENT_FIXTURE_MCP_STATUS: JSON.stringify(plugin) }))
      .rejects.toThrow('CODEX_TOOL_ISOLATION_FAILED: Codex would start MCP servers that config.toml does not list: xcodebuildmcp (plugin build-ios-apps@openai-curated-remote)');
    const sent = await readFile(rpc, 'utf8');
    expect(sent).toContain('mcpServerStatus/list');
    expect(sent).not.toContain('thread/start');
    // A server found on a later page of the list stops the run as well, plugin or not.
    const pages = [{ name: 'off-1', runtimeStatus: 'disabled' }, { name: 'off-2', runtimeStatus: 'disabled' }, { name: 'late', pluginId: null }];
    await expect(ordinary(await temp(), { ...gateway, ARDENT_FIXTURE_MCP_STATUS: JSON.stringify(pages) })).rejects.toThrow('does not list: late');
  });

  it('runs when every server the CLI lists is switched off', async () => {
    // Listed as disabled by the CLI, or set enabled = false in config.toml.
    const listed = [{ name: 'files', pluginId: null, runtimeStatus: null }, { name: 'other', runtimeStatus: 'disabled' }];
    const result = await ordinary(await temp(), { ...gateway, ARDENT_FIXTURE_MCP_STATUS: JSON.stringify(listed),
      ARDENT_FIXTURE_MCP_SERVERS: JSON.stringify({ files: { command: 'fixture-mcp', enabled: false } }) });
    expect(result).toMatchObject({ answer: 'Sourced fixture answer', toolCalls: 1 });
  });

  it('refuses a task when the CLI cannot list its MCP servers', async () => {
    const dir = await temp(); const rpc = join(dir, 'rpc');
    await expect(ordinary(dir, { ...gateway, ARDENT_FIXTURE_RPC_FILE: rpc, ARDENT_FIXTURE_MCP_STATUS_UNSUPPORTED: '1' }))
      .rejects.toThrow('CODEX_TOOL_ISOLATION_FAILED: the Codex CLI did not list its MCP servers');
    expect(await readFile(rpc, 'utf8')).not.toContain('thread/start');
  });

  it('refuses a zero-tool production run for a plugin-provided MCP server under its own code', async () => {
    const backend = new CodexHarnessBackend(config, await temp(), { ...gateway, ARDENT_FIXTURE_AGENT_MESSAGES: JSON.stringify([{ id: 'final', text: 'ok' }]),
      ARDENT_FIXTURE_MCP_STATUS: JSON.stringify([{ name: 'xcodebuildmcp', pluginId: 'build-ios-apps@openai-curated-remote' }]) });
    await expect(backend.run('Bounded', 'No tools', new ToolRegistry(), 'peer', AbortSignal.timeout(10_000), 0, undefined, undefined, undefined, 'medium', [], { verifyRoute: true }))
      .rejects.toThrow('CODEX_PRODUCTION_TOOL_ISOLATION_FAILED');
  });

  it.each(['mcpToolCall', 'webSearch', 'imageView', 'collabAgentToolCall', 'commandExecution', 'fileChange'])('fails an ordinary task in which Codex completed a %s item of its own', async type => {
    const backend = new CodexHarnessBackend(config, await temp(), { ...gateway, ARDENT_FIXTURE_FORCE_TOOL_CALL: '1',
      ARDENT_FIXTURE_EXTRA_ITEM: JSON.stringify({ type, id: 'own-1' }), ARDENT_FIXTURE_AGENT_MESSAGES: JSON.stringify([{ id: 'final', text: 'done' }]) });
    await expect(backend.run('Ordinary', 'Read only', new ToolRegistry(), 'direct', AbortSignal.timeout(10_000), 0)).rejects.toThrow('Codex used a forbidden built-in execution surface');
  });

  it('allows the items an ordinary conversation completes', async () => {
    for (const type of ['reasoning', 'plan', 'contextCompaction', 'userMessage']) {
      const backend = new CodexHarnessBackend(config, await temp(), { ...gateway, ARDENT_FIXTURE_FORCE_TOOL_CALL: '1',
        ARDENT_FIXTURE_EXTRA_ITEM: JSON.stringify({ type, id: 'item-0' }), ARDENT_FIXTURE_AGENT_MESSAGES: JSON.stringify([{ id: 'final', text: 'done' }]) });
      expect((await backend.run('Ordinary', 'Read only', new ToolRegistry(), 'direct', AbortSignal.timeout(10_000), 0)).answer).toBe('done');
    }
  });

  it('does not run Codex in a working directory that holds files', async () => {
    const dir = await temp();
    expect(codexWorkingDirectory(dir)).toBe(join(dir, 'state', 'codex-cwd'));
    await writeFile(join(dir, 'state', 'codex-cwd', 'AGENTS.md'), 'Placed instructions');
    expect(() => new CodexAppServer(command, dir, gateway)).toThrow('state/codex-cwd must be an empty directory');
  });
});
