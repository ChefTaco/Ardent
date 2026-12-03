import { timingSafeEqual, randomUUID } from 'node:crypto';
import { readFile, writeFile, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import type { ArdentConfig } from './config.js';
import { isLoopbackHost, revision } from './config.js';
import { conflict, invalidRequest } from './errors.js';
import { readBearerToken } from '@hivemagnus/hive-common/secrets';
import { MissionCeiling } from './team-contract.js';
import { peerPolicyProblems, peerWriteProblems } from './config-policy.js';

const envName = z.string().regex(/^[A-Z][A-Z0-9_]*$/);
const Peer = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), url: z.string().url(),
  token_env: envName.optional(), inbound_token_env: envName.optional(), outbound_token_env: envName.optional(),
  enabled: z.boolean().default(true), transport_ports: z.array(z.number().int().min(1).max(65535)).default([]),
  callback_ports: z.array(z.number().int().min(1).max(65535)).default([]), allow_private_callbacks: z.boolean().default(false),
  /** Accept an `http://` url outside loopback. The peer's bearer tokens then travel unencrypted unless the network itself encrypts the link. */
  allow_cleartext: z.boolean().default(false),
  /** What this peer may ask for in a team mission. Without it the peer is granted no mission. */
  mission: MissionCeiling.optional()
}).strict().superRefine((peer, context) => {
  const legacy = Boolean(peer.token_env);
  const directional = Boolean(peer.inbound_token_env && peer.outbound_token_env);
  if (legacy === directional || Boolean(peer.inbound_token_env) !== Boolean(peer.outbound_token_env))
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Use one legacy token_env or both directional token references' });
  if (directional && peer.inbound_token_env === peer.outbound_token_env)
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Directional token references must differ' });
});
const Peers = z.object({ schema_version: z.literal(1), peers: z.array(Peer).max(100) }).strict();
export type PeerConfig = z.infer<typeof Peer>;
export function inboundTokenEnv(peer: PeerConfig): string { return peer.inbound_token_env ?? peer.token_env ?? ''; }
export function outboundTokenEnv(peer: PeerConfig): string { return peer.outbound_token_env ?? peer.token_env ?? ''; }

export function parsePeersConfig(text: string): PeerConfig[] {
  const document = YAML.parseDocument(text, { uniqueKeys: true });
  if (document.errors.length) throw invalidRequest(`Invalid peer YAML: ${document.errors[0]?.message ?? 'unknown error'}`);
  const peers = Peers.parse(document.toJS() as unknown).peers;
  if (new Set(peers.map(peer => peer.id)).size !== peers.length) throw invalidRequest('Duplicate A2A peer ID');
  for (const peer of peers) {
    const url = new URL(peer.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search)
      throw invalidRequest(`Invalid A2A peer URL: ${peer.id}`);
    // Bearer tokens go to this address in both directions' requests; outside loopback they need TLS.
    if (peer.enabled && url.protocol === 'http:' && !isLoopbackHost(url.hostname) && !peer.allow_cleartext)
      throw invalidRequest(`A2A peer ${peer.id} has an http:// url outside loopback, which sends its bearer token unencrypted: use an https:// url, or add allow_cleartext: true to the peer when the network already encrypts the link`);
  }
  return peers;
}

export async function readPeersConfig(profileDir: string, config: ArdentConfig): Promise<{ text: string; revision: string }> {
  const text = await readFile(join(profileDir, config.a2a.peers_file), 'utf8');
  parsePeersConfig(text);
  return { text, revision: revision(text) };
}

/**
 * Refuse a peer file the management API may not write: a peer token variable that the
 * configuration (`configs`: the saved and the running one) uses for something else, or a new
 * token variable that is not named for an A2A peer. Returns the parsed peers.
 */
export async function assertPeersWritable(profileDir: string, configs: readonly ArdentConfig[], text: string): Promise<PeerConfig[]> {
  const peers = parsePeersConfig(text);
  const config = configs[0];
  if (!config) throw new Error('A configuration is required');
  // An unreadable current file has no names to keep.
  const current = await listPeers(profileDir, config).catch(() => []);
  const problems = [...new Set([...configs.flatMap(item => peerPolicyProblems(peers, item)), ...peerWriteProblems(peers, current)])];
  if (problems.length) throw invalidRequest(`Invalid peer configuration: ${problems.join('; ')}`);
  return peers;
}

export async function savePeersConfig(profileDir: string, config: ArdentConfig, text: string, expectedRevision: string): Promise<string> {
  if (Buffer.byteLength(text) > 200_000) throw invalidRequest('Peer configuration exceeds size limit');
  parsePeersConfig(text);
  const lockPath = join(profileDir, '.peers.write.lock');
  const lock = await open(lockPath, 'wx', 0o600).catch((error: unknown) => {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') throw conflict('Peer configuration edit is already in progress');
    throw error;
  });
  let temporary: string | undefined;
  try {
    const current = await readPeersConfig(profileDir, config);
    if (current.revision !== expectedRevision) throw conflict('Peer configuration revision conflict');
    temporary = join(profileDir, `.peers.${randomUUID()}.tmp`);
    await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
    await rename(temporary, join(profileDir, config.a2a.peers_file));
    temporary = undefined;
    return revision(text);
  } finally {
    if (temporary) await unlink(temporary).catch(() => {});
    await lock.close();
    await unlink(lockPath);
  }
}

export async function listPeers(profileDir: string, config: ArdentConfig): Promise<PeerConfig[]> {
  return parsePeersConfig(await readFile(join(profileDir, config.a2a.peers_file), 'utf8'));
}

type PeerCredential = { id: string; token: Buffer };

/** Validate every enabled peer's credentials in `env` and return their inbound tokens. */
function peerCredentials(peers: readonly PeerConfig[], env: NodeJS.ProcessEnv): PeerCredential[] {
  const seen = new Set<string>();
  const credentials: PeerCredential[] = [];
  for (const peer of peers) {
    if (seen.has(peer.id)) throw new Error(`Duplicate A2A peer id: ${peer.id}`);
    seen.add(peer.id);
    if (!peer.enabled) continue;
    const url = new URL(peer.url);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) throw invalidRequest(`Invalid A2A peer URL: ${peer.id}`);
    const inbound = env[inboundTokenEnv(peer)];
    const outbound = env[outboundTokenEnv(peer)];
    if (!inbound || inbound.length < 16) throw new Error(`A2A inbound credential is missing or too short: ${inboundTokenEnv(peer)}`);
    if (!outbound || outbound.length < 16) throw new Error(`A2A outbound credential is missing or too short: ${outboundTokenEnv(peer)}`);
    if (peer.inbound_token_env && inbound === outbound) throw new Error(`A2A directional credentials must differ: ${peer.id}`);
    if (credentials.some(entry => entry.token.length === Buffer.byteLength(inbound) && timingSafeEqual(entry.token, Buffer.from(inbound))))
      throw new Error(`A2A inbound credential is assigned to multiple peers: ${peer.id}`);
    credentials.push({ id: peer.id, token: Buffer.from(inbound) });
  }
  return credentials;
}

/**
 * Inbound peer authentication whose credentials can be replaced while the
 * gateway runs. After a reload a peer's previous inbound token is still
 * accepted until its overlap window ends, so a peer can switch at its own pace.
 */
export class PeerAuthenticator {
  #current: PeerCredential[];
  #previous: Array<PeerCredential & { until: number }> = [];
  constructor(readonly peers: readonly PeerConfig[], credentials: PeerCredential[], readonly now: () => number = () => Date.now()) { this.#current = credentials; }

  /** The peer whose `Bearer` token this is (scheme case-insensitive), or undefined. */
  authenticate(authorization: string | undefined): string | undefined {
    const bearer = readBearerToken(authorization);
    if (!bearer) return undefined;
    const candidate = Buffer.from(bearer);
    const match = (entry: PeerCredential) => entry.token.length === candidate.length && timingSafeEqual(entry.token, candidate);
    const current = this.#current.find(match);
    if (current) return current.id;
    const now = this.now();
    this.#previous = this.#previous.filter(entry => entry.until > now);
    return this.#previous.find(match)?.id;
  }

  /**
   * Replace the credentials with those `env` holds for the same peers. Throws,
   * changing nothing, when they are not valid. Returns the peers whose inbound
   * token changed; their previous token stays valid for `overlapMs`.
   */
  reload(env: NodeJS.ProcessEnv, overlapMs: number): { changed: string[] } {
    const next = peerCredentials(this.peers, env);
    const now = this.now();
    const changed = next.filter(entry => { const prior = this.#current.find(item => item.id === entry.id); return !prior || !prior.token.equals(entry.token); }).map(entry => entry.id);
    const retired = this.#current.filter(entry => !next.some(item => item.id === entry.id && item.token.equals(entry.token)));
    this.#previous = [...this.#previous.filter(entry => entry.until > now), ...(overlapMs > 0 ? retired.map(entry => ({ ...entry, until: now + overlapMs })) : [])];
    this.#current = next;
    return { changed };
  }
}

export async function loadPeers(profileDir: string, config: ArdentConfig, env: NodeJS.ProcessEnv = process.env): Promise<{ peers: PeerConfig[]; authenticate: (authorization: string | undefined) => string | undefined; authenticator: PeerAuthenticator }> {
  const peers = await listPeers(profileDir, config);
  // A peer token variable is the peer's own: a file that points one at another credential is not used.
  const policy = peerPolicyProblems(peers, config);
  if (policy.length) throw new Error(policy.join('; '));
  const authenticator = new PeerAuthenticator(peers, peerCredentials(peers, env));
  return { peers, authenticate: authorization => authenticator.authenticate(authorization), authenticator };
}
