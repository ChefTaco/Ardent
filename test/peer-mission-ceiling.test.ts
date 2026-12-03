import { describe, expect, it } from 'vitest';
import { parsePeersConfig } from '../src/a2a-peers.js';
import { MISSION_CEILING_REFUSAL, MissionCeilingError, assertMissionWithinCeiling } from '../src/team-contract.js';

const peer = (mission: string) => `schema_version: 1\npeers:\n  - id: coordinator\n    url: https://coordinator.example.com:9900/\n    token_env: COORDINATOR_TOKEN\n${mission}`;
const ceiling = { allowed_actions: ['observe', 'analyze', 'extension:archive:archive'], allowed_resources: ['public:news', 'project:alpha', 'magnus:node:*'] };
const refusal = (run: () => void): string => {
  try { run(); } catch (error) { if (error instanceof MissionCeilingError) return error.detail; throw error; }
  return '';
};

describe('per-peer mission ceiling', () => {
  it('reads a ceiling from peers.yaml and leaves a peer without one ungranted', () => {
    const [configured] = parsePeersConfig(peer('    mission:\n      allowed_actions: [observe, "extension:archive:archive"]\n      allowed_resources: ["public:news", "magnus:node:*"]\n'));
    expect(configured?.mission).toEqual({ allowed_actions: ['observe', 'extension:archive:archive'], allowed_resources: ['public:news', 'magnus:node:*'] });
    expect(parsePeersConfig(peer(''))[0]?.mission).toBeUndefined();
  });

  it('refuses a malformed ceiling', () => {
    for (const mission of [
      '    mission:\n      allowed_actions: [everything]\n      allowed_resources: []\n',
      '    mission:\n      allowed_actions: [observe]\n      allowed_resources: ["magnus:*:fleet"]\n',
      '    mission:\n      allowed_actions: [observe, observe]\n      allowed_resources: []\n',
      '    mission:\n      allowed_actions: [observe]\n',
      '    mission:\n      allowed_actions: [observe]\n      allowed_resources: []\n      tools: all\n',
    ]) expect(() => parsePeersConfig(peer(mission))).toThrow();
  });

  it('grants a mission that stays inside the ceiling, by exact entry or trailing-star prefix', () => {
    expect(() => assertMissionWithinCeiling({ allowed_actions: ['observe'], resources: ['public:news', 'magnus:node:node-1'] }, ceiling)).not.toThrow();
    expect(() => assertMissionWithinCeiling({ allowed_actions: ['extension:archive:archive', 'analyze'], resources: ['project:alpha'] }, ceiling)).not.toThrow();
  });

  it('refuses any action or resource outside it, and names which one for the operator', () => {
    expect(refusal(() => assertMissionWithinCeiling({ allowed_actions: ['observe', 'deploy'], resources: ['public:news'] }, ceiling))).toContain('action deploy');
    expect(refusal(() => assertMissionWithinCeiling({ allowed_actions: ['observe'], resources: ['public:news', 'magnus:fleet'] }, ceiling))).toContain('resource magnus:fleet');
    expect(refusal(() => assertMissionWithinCeiling({ allowed_actions: ['observe'], resources: ['tool:skill_view'] }, ceiling))).toContain('resource tool:skill_view');
    // A prefix entry does not cover its own stem, and an exact entry covers nothing longer.
    expect(refusal(() => assertMissionWithinCeiling({ allowed_actions: ['observe'], resources: ['magnus:node'] }, ceiling))).toContain('resource magnus:node');
    expect(refusal(() => assertMissionWithinCeiling({ allowed_actions: ['observe'], resources: ['project:alpha-two'] }, ceiling))).toContain('resource project:alpha-two');
  });

  it('grants no mission to a peer without a ceiling, and tells the peer nothing about the reason', () => {
    const run = () => assertMissionWithinCeiling({ allowed_actions: ['observe'], resources: ['public:news'] }, undefined);
    expect(run).toThrow(MISSION_CEILING_REFUSAL);
    expect(refusal(run)).toContain('no mission ceiling');
    expect(() => assertMissionWithinCeiling({ allowed_actions: ['observe'], resources: ['public:news'] }, { allowed_actions: [], allowed_resources: [] })).toThrow(MISSION_CEILING_REFUSAL);
  });
});
