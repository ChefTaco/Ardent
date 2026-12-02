import { createHash } from 'node:crypto';
import { z } from 'zod';
import { missionRecord } from './missions.js';
import { RequestSources } from './context.js';
import { ExecutionContextSchema, ExecutionSource, localTaskId, type TaskExecution } from './execution.js';
import type { TaskEvent, TaskStore } from './store.js';

const ProjectSearch = z.object({ project_id:z.string().max(64), limit:z.number().int(), returned_ids:z.array(z.string().max(256)).max(5) });
const Related = z.object({ ref: z.string(), local_task_id: z.string(), source: ExecutionSource, created_ms: z.number().int() });
export const ToolLineageState = z.enum(['attempted', 'succeeded', 'failed', 'denied', 'not_dispatched']);
/** What Ardent knows locally about a task's place in its causal tree, rebuilt from SQLite. */
export const TaskLineageSchema = z.object({
  task_id: z.string(),
  /** Absent for a task accepted before execution ancestry was recorded. */
  execution: ExecutionContextSchema.optional(),
  source: ExecutionSource.optional(),
  /** The task trace (W3C); each model call is a child span. */
  traceparent: z.string().optional(),
  parent: z.object({ ref: z.string(), local_task_id: z.string().optional() }).optional(),
  /** Local tasks whose parent is this task (A2A children on this instance, team children). */
  children: z.array(Related),
  /** Local tasks that continue this one after an operator recovery decision. */
  continuations: z.array(Related),
  project_search: ProjectSearch.optional(),
  mission_sources: z.array(z.object({ call_id: z.string(), title: z.string(), content_sha256: z.string() })).max(64).optional(),
  model_attempts: z.array(z.object({ step: z.number().int(), attempt: z.number().int(), backend: z.string().nullable(),
    request_id: z.string().nullable(), ref: z.string().nullable(), started_ms: z.number().int(), usage: z.unknown().nullable(),
    persona_sha256: z.string().optional(), retries: z.number().int().nonnegative().optional(), repair: z.boolean().optional(), reported_model:z.string().optional(), requested_model: z.string().optional(), request_sources: RequestSources.optional() })),
  tools: z.array(z.object({ call_id: z.string(), name: z.string(), effect: z.string().nullable(), state: ToolLineageState })),
  artifacts: z.array(z.object({ sha256: z.string(), name: z.string(), mime: z.string().nullable(), size: z.number().int().nullable(),
    artifact_id: z.string().nullable(), source: z.enum(['manifest', 'artifact_registered', 'research_artifacts']), created_ms: z.number().int(),
    /** Manifest version and `provenance.execution` (1.1), for artifacts in the manifest table. */
    schema_version: z.string().optional(), execution: z.object({ root: z.string(), task: z.string().optional(), step: z.string().optional() }).optional(),
    rendition_of: z.string().optional() }))
});
export type TaskLineage = z.infer<typeof TaskLineageSchema>;

const record = z.record(z.string(), z.unknown());
const text = (value: unknown): string | null => typeof value === 'string' ? value : null;
const integer = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
const MAX_EVENTS = 20_000;
const ManifestRow = z.object({ artifact_id: z.string(), sha256: z.string(), name: z.string(), mime: z.string(), size: z.number().int(),
  manifest_json: z.string(), created_ms: z.number().int() });
const ManifestView = z.object({ schema_version: z.string().optional(),
  provenance: z.object({ execution: z.object({ root: z.string(), task: z.string().optional(), step: z.string().optional() }).optional() }).optional(),
  rendition: z.object({ of_sha256: z.string() }).optional() });

function allEvents(store: TaskStore, taskId: string): TaskEvent[] {
  const events: TaskEvent[] = [];
  for (let after = 0; events.length < MAX_EVENTS;) {
    const page = store.events(taskId, after, 500);
    events.push(...page);
    if (page.length < 500) break;
    after = page[page.length - 1]!.sequence;
  }
  return events;
}

function related(value: TaskExecution): z.infer<typeof Related> {
  return { ref: value.self_ref, local_task_id: value.task_id, source: value.source, created_ms: value.created_ms };
}

/**
 * The lineage of a local task: its execution context and parent, local children
 * and continuations, model attempts with their request ids, tool calls and
 * artifacts. Model attempts, tools and artifacts come from the task journal, so
 * tasks accepted before ancestry was recorded still list them.
 */
export function taskLineage(store: TaskStore, instance: string, taskId: string): TaskLineage | undefined {
  if (!store.get(taskId)) return undefined;
  const execution = store.executions.get(taskId);
  const linked = execution ? store.executions.children(execution.self_ref) : [];
  const parentRef = execution?.parent_ref ?? undefined;
  const parentLocal = parentRef ? localTaskId(instance, parentRef) : undefined;
  const modelAttempts: TaskLineage['model_attempts'] = [];
  const tools = new Map<string, TaskLineage['tools'][number]>();
  const artifacts = new Map<string, TaskLineage['artifacts'][number]>();
  let open: TaskLineage['model_attempts'][number] | undefined;
  let search: z.infer<typeof ProjectSearch> | undefined;
  let personaSha256: string | undefined;
  const ordinals = new Map<number, number>();
  for (const event of allEvents(store, taskId)) {
    const detail = record.safeParse(event.detail).data ?? {};
    if (event.kind === 'memory_context') {
      search = ProjectSearch.safeParse(detail.project_search).data;
    } else if (event.kind === 'effective_persona' && typeof detail.sha256 === 'string') {
      personaSha256 = detail.sha256;
    } else if (event.kind === 'model_retry' && open && open.retries !== undefined) {
      open.retries++;
    } else if (event.kind === 'model_started') {
      const step = integer(detail.step) ?? 0;
      const ordinal = (ordinals.get(step) ?? 0) + 1;
      ordinals.set(step, ordinal);
      open = { step, attempt: integer(detail.attempt) ?? ordinal, backend: text(detail.backend), request_id: text(detail.request_id),
        ref: text(detail.ref), started_ms: event.created_ms, usage: null, ...(detail.repair === true ? { repair: true } : {}) };
      if (personaSha256) { open.persona_sha256 = personaSha256; open.retries = 0; }
      const sources = RequestSources.safeParse(detail.request_sources);
      if (sources.success) open.request_sources = sources.data;
      if (typeof detail.requested_model === 'string') open.requested_model = detail.requested_model;
      modelAttempts.push(open);
    } else if ((event.kind === 'model_result' || event.kind === 'model_repair_result') && open) {
      if (typeof detail.reported_model === 'string') open.reported_model=detail.reported_model;
      open.usage = detail.usage ?? null;
      open = undefined;
    } else if (event.kind === 'tool_attempt' || event.kind === 'tool_result' || event.kind === 'tool_not_dispatched' || event.kind === 'tool_denied_by_plugin') {
      const callId = text(detail.id);
      if (!callId) continue;
      const entry = tools.get(callId) ?? { call_id: callId, name: text(detail.name) ?? '', effect: null, state: 'attempted' as const };
      if (event.kind === 'tool_attempt') entry.effect = text(detail.effect) ?? entry.effect;
      else if (event.kind === 'tool_denied_by_plugin') entry.state = 'denied';
      else if (event.kind === 'tool_not_dispatched') entry.state = 'not_dispatched';
      else if (entry.state !== 'denied') entry.state = record.safeParse(detail.result).data?.ok === true ? 'succeeded' : 'failed';
      tools.set(callId, entry);
    } else if (event.kind === 'artifact_registered') {
      const sha256 = text(detail.sha256);
      if (sha256) artifacts.set(sha256, { sha256, name: text(detail.name) ?? '', mime: text(detail.mime), size: integer(detail.size),
        artifact_id: text(detail.artifact_id), source: 'artifact_registered', created_ms: event.created_ms });
    } else if (event.kind === 'research_artifacts') {
      for (const value of [detail.report, detail.markdown]) {
        const item = record.safeParse(value).data;
        const sha256 = text(item?.sha256);
        if (!item || !sha256 || artifacts.has(sha256)) continue;
        artifacts.set(sha256, { sha256, name: text(item.name) ?? '', mime: text(item.media_type), size: integer(item.bytes),
          artifact_id: null, source: 'research_artifacts', created_ms: event.created_ms });
      }
    }
  }
  // Registered manifests (including expired and renditions) are authoritative over journal entries for the same digest.
  if (store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='artifact_manifests'").get()) {
    const rows = store.db.prepare('SELECT artifact_id,sha256,name,mime,size,manifest_json,created_ms FROM artifact_manifests WHERE task_id=? ORDER BY created_ms, artifact_id LIMIT 500').all(taskId);
    for (const raw of rows) {
      const row = ManifestRow.safeParse(raw).data;
      if (!row) continue;
      let manifest: z.infer<typeof ManifestView> | undefined;
      try { manifest = ManifestView.safeParse(JSON.parse(row.manifest_json) as unknown).data; } catch { manifest = undefined; }
      artifacts.set(row.sha256, { sha256: row.sha256, name: row.name, mime: row.mime, size: row.size, artifact_id: row.artifact_id, source: 'manifest',
        created_ms: row.created_ms, ...(manifest?.schema_version ? { schema_version: manifest.schema_version } : {}),
        ...(manifest?.provenance?.execution ? { execution: manifest.provenance.execution } : {}),
        ...(manifest?.rendition?.of_sha256 ? { rendition_of: manifest.rendition.of_sha256 } : {}) });
    }
  }
  const mission = missionRecord(store,taskId);
  return {
    ...(search ? { project_search:search } : {}),
    ...(mission ? { mission_sources: mission.context_items.map((s,i) => ({ call_id: 'context-item-'+(i+1), title:s.title,
      content_sha256:createHash('sha256').update(s.text).digest('hex') })) } : {}),
    task_id: taskId,
    ...(execution ? { execution: execution.context, source: execution.source, traceparent: execution.traceparent } : {}),
    ...(parentRef ? { parent: { ref: parentRef, ...(parentLocal && store.get(parentLocal) ? { local_task_id: parentLocal } : {}) } } : {}),
    children: linked.filter(item => item.source !== 'continuation').map(related),
    continuations: linked.filter(item => item.source === 'continuation').map(related),
    model_attempts: modelAttempts,
    tools: [...tools.values()],
    artifacts: [...artifacts.values()].sort((a, b) => a.created_ms - b.created_ms)
  };
}
