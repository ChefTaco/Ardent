import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactStore } from '../src/artifacts.js';
import { initProfile, loadConfig } from '../src/config.js';
import { publicUrl, registerNewsTools } from '../src/news.js';
import { ToolRegistry } from '../src/tools.js';

// Host names under dns.example.com resolve to the address the test names; nothing is looked up for real.
const resolved = new Map<string, Array<{ address: string; family: number }>>();
vi.mock('node:dns/promises', () => ({ lookup: async (host: string) => {
  const found = resolved.get(host);
  if (!found) throw new Error(`Unexpected DNS lookup: ${host}`);
  return found;
} }));

const dirs: string[] = [];
const servers: Server[] = [];
resolved.set('nat64.dns.example.com', [{ address: '64:ff9b::a00:5', family: 6 }]);
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

const REQUESTED = 'https://93.184.216.34/story';

/** A news_article call against an extraction backend that reports `metadata` for its fetch. */
async function extract(metadata: Record<string, unknown>) {
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url !== '/v1/scrape') { response.statusCode = 404; response.end('{}'); return; }
    request.resume();
    request.on('end', () => response.end(JSON.stringify({ success: true, data: { markdown: 'Text the backend fetched', metadata } })));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture address unavailable');
  const dir = await mkdtemp(join(tmpdir(), 'ardent-news-final-')); dirs.push(dir);
  await initProfile(dir);
  const config = (await loadConfig(dir)).config;
  config.research.firecrawl_url = `http://127.0.0.1:${address.port}/`;
  const registry = new ToolRegistry();
  registerNewsTools(registry, config, new ArtifactStore(join(dir, 'artifacts')), {});
  return registry.call('news_article', { url: REQUESTED }, 'direct', AbortSignal.timeout(5000));
}

describe('news extraction through a backend that follows redirects', () => {
  it('returns the article when the backend read a public page', async () => {
    expect(await extract({ sourceURL: REQUESTED })).toMatchObject({ ok: true, value: { source_url: REQUESTED } });
    expect(await extract({ sourceURL: REQUESTED, url: 'https://93.184.216.34/story?page=1' })).toMatchObject({ ok: true });
  });

  it.each([
    ['a loopback address', 'http://127.0.0.1/admin'],
    ['a link-local metadata address', 'http://169.254.169.254/latest/meta-data'],
    ['a private network address', 'https://10.0.0.5/internal'],
    ['an internal host name', 'http://service.internal/'],
    ['a name that resolves to a NAT64 form of a private address', 'http://nat64.dns.example.com/internal'],
    ['a non-HTTP scheme', 'file:///etc/hostname']
  ])('refuses text the backend read after a redirect to %s', async (_name, final) => {
    const result = await extract({ sourceURL: REQUESTED, url: final });
    expect(result).toMatchObject({ ok: false, message: 'Publisher redirected to a destination that is not a public HTTP(S) URL' });
    expect(JSON.stringify(result)).not.toContain('Text the backend fetched');
  });

  it('refuses a backend answer for a different requested URL', async () => {
    expect(await extract({ sourceURL: 'https://93.184.216.34/other' }))
      .toMatchObject({ ok: false, message: 'Extraction backend reported a different requested URL' });
    expect(await extract({ sourceURL: REQUESTED, url: 42 })).toMatchObject({ ok: false, message: 'Extraction backend reported an invalid final URL' });
  });

  it('treats a name that resolves into a NAT64 range as non-public', async () => {
    resolved.set('public.dns.example.com', [{ address: '2001:4860:4860::8888', family: 6 }]);
    resolved.set('local-nat64.dns.example.com', [{ address: '64:ff9b:1::a00:1', family: 6 }]);
    await expect(publicUrl('https://public.dns.example.com/')).resolves.toBe('https://public.dns.example.com/');
    await expect(publicUrl('https://nat64.dns.example.com/')).rejects.toThrow('Only public HTTP(S) news URLs are supported');
    await expect(publicUrl('https://local-nat64.dns.example.com/')).rejects.toThrow('Only public HTTP(S) news URLs are supported');
  });
});
