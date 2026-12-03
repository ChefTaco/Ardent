import {collectPluginTeamEvidence} from './plugin-evidence.js';
import { createHash, randomUUID } from 'node:crypto';
import { Role, TaskState, type Artifact, type Message, type Part, type Task, type TaskStatusUpdateEvent } from '@a2a-js/sdk';
import { AgentEvent, ResultManager, ServerCallContext, type AgentExecutionEvent, type AgentExecutor, type ExecutionEventBus, type PushNotificationSender,
  type RequestContext, type TaskStore as A2ATaskStore } from '@a2a-js/sdk/server';
import { z } from 'zod';
import type { ArdentRuntime, RunResult } from './runtime.js';
import type { PeerConfig } from './a2a-peers.js';
import { MISSION_CEILING_REFUSAL, MissionCeilingError, TEAM_TASK_METADATA_KEY, TEAM_CLARIFICATION_METADATA_KEY, TeamResult as TeamResultSchema, assertMissionWithinCeiling, validateTeamEnvelope, validateTeamResult, type TeamEnvelope, type TeamResult } from './team-contract.js';
import { TeamControlService } from './team-control.js';
import { TeamChildService, type TeamChildReference } from './team-child.js';
import { TeamArtifacts } from './team-artifacts.js';
import { ARTIFACT_TRANSFER_V2_MEDIA_TYPE, ARTIFACT_TRANSFER_V2_URN } from '@hivemagnus/hive-common/artifact';
import { CodexHarnessBackend } from './codex.js';
import { LlamaCppBackend } from './llamacpp.js';
import { ToolRegistry } from './tools.js';
import { EXECUTION_METADATA_KEY } from './execution.js';

const maxPartBytes = 2 * 1024 * 1024;

/** An extracted article is an owner read when its connector result binds the
 * exact request URL, source URL, retrieval time, and content digest. It remains
 * unverified reporting, but its URL can support a read-only team check. */
export function observedOwnerSourceReference(name: string, value: Record<string, unknown>): string | null {
  if (name === 'news_article') {
    const article = z.object({ ok: z.literal(true), url: z.string().url(), source_url: z.string().url(),
      source_id: z.string().regex(/^[a-f0-9]{16}$/), retrieved_at: z.string().datetime({ offset: true }),
      content_sha256: z.string().regex(/^[a-f0-9]{64}$/) }).passthrough().safeParse(value);
    if (!article.success || new URL(article.data.url).protocol !== 'https:' ||
      new URL(article.data.source_url).protocol !== 'https:' ||
      article.data.source_url !== article.data.url ||
      article.data.source_id !== createHash('sha256').update(article.data.url).digest('hex').slice(0, 16)) return null;
    return `source:${article.data.source_url}`;
  }
  const source = z.string().url().safeParse(value.source);
  return source.success ? `source:${source.data}` : null;
}

import { MAGNUS_OWNER_READ_TOOLS } from './magnus-owner-reads.js';

/** Read-only tools whose results carry an exact owner source URL usable as team evidence. */
const ownerReadTools = new Set(['magnus_fleet_inventory', 'magnus_fleet_readiness', 'magnus_node_health', 'magnus_node_dependency_impact', 'magnus_anomaly_summary', 'magnus_command_status',
  ...MAGNUS_OWNER_READ_TOOLS, 'news_article']);

export function observedOwnerToolResult(detail: unknown): { name: string; value: Record<string, unknown>; reference: string | null } | null {
  const observed = z.object({ name: z.string(), result: z.object({ ok: z.literal(true),
    value: z.record(z.string(), z.unknown()) }).passthrough() }).safeParse(detail);
  if (!observed.success || !ownerReadTools.has(observed.data.name)) return null;
  const reference = observedOwnerSourceReference(observed.data.name, observed.data.result.value);
  return { name: observed.data.name, value: observed.data.result.value, reference };
}

function textPart(value: string): Part {
  return { content: { $case: 'text', value }, metadata: undefined, filename: '', mediaType: 'text/plain' };
}

function messageText(message: Message): string {
  const pieces: string[] = [];
  for (const part of message.parts) {
    const content = part.content;
    if (!content) throw new Error('A2A part is missing content');
    if (content.$case === 'text') pieces.push(content.value);
    else if (content.$case === 'data') pieces.push(`Structured data: ${JSON.stringify(content.value)}`);
    else if (content.$case === 'raw') {
      if (content.value.byteLength > maxPartBytes) throw new Error('A2A raw part exceeds 2 MiB');
      if (!['text/plain', 'text/markdown', 'application/json'].includes(part.mediaType)) throw new Error(`Unsupported A2A raw media type: ${part.mediaType}`);
      pieces.push(`Attached ${part.mediaType} ${part.filename || 'file'}:\n${content.value.toString('utf8')}`);
    } else if (content.$case === 'url') {
      const url = new URL(content.value);
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('A2A file URL must be credential-free HTTPS');
      pieces.push(`Attached URL (${part.mediaType}): ${url.href}`);
    }
  }
  const prompt = pieces.join('\n\n').trim();
  if (!prompt || prompt.length > 16000) throw new Error('A2A message text must be 1 to 16000 characters');
  return prompt;
}

function status(taskId: string, contextId: string, state: TaskState, message?: string): TaskStatusUpdateEvent {
  return { taskId, contextId, status: { state, timestamp: new Date().toISOString(), message: message ? { role: Role.ROLE_AGENT, messageId: randomUUID(), parts: [textPart(message)], taskId, contextId, extensions: [], metadata: {}, referenceTaskIds: [] } : undefined }, metadata: undefined };
}

export class ArdentA2AExecutor implements AgentExecutor {
  readonly #operations = new Map<string, string>();
  readonly #cancelled = new Set<string>();
  readonly #control: TeamControlService;
  readonly #children: TeamChildService;
  readonly #artifacts: TeamArtifacts;
  constructor(readonly runtime: ArdentRuntime, readonly env: NodeJS.ProcessEnv = process.env, readonly peers: readonly PeerConfig[] = []) {
    runtime.store.db.exec('CREATE TABLE IF NOT EXISTS a2a_operation_map (a2a_task_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, tenant TEXT NOT NULL, caller TEXT NOT NULL)');
    runtime.store.db.exec('CREATE TABLE IF NOT EXISTS a2a_team_missions (a2a_task_id TEXT PRIMARY KEY, tenant TEXT NOT NULL, caller TEXT NOT NULL, envelope_json TEXT NOT NULL)');
    this.#control = new TeamControlService(runtime);
    this.#children = new TeamChildService(runtime, env);
    this.#artifacts = new TeamArtifacts(runtime, runtime.config, env);
    // What the peer was told about a task execution recovery resumed, held or continued; `final` is set once.
    runtime.store.db.exec(`CREATE TABLE IF NOT EXISTS a2a_recovery_publications (a2a_task_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL,
      state TEXT NOT NULL, final INTEGER NOT NULL, updated_ms INTEGER NOT NULL)`);
    // Unacknowledged settlements stay retained for a later flush; never crash startup.
    void this.#children.flush().catch(() => {});
  }
  /** A mission is the sending peer's request: grant only what this profile's peers.yaml allows that peer. */
  #assertWithinCeiling(envelope: TeamEnvelope, peerId: string): void {
    assertMissionWithinCeiling(envelope.mission, this.peers.find(peer => peer.id === peerId)?.mission);
  }
  readonly #recovering = new Set<string>();
  /**
   * Record what is about to be told to the peer about a recovered task. A final
   * state is claimed once, so its status (and push) is published at most once;
   * a held notice once per held state.
   */
  #claimPublication(a2aTaskId: string, operationId: string, state: string, final: boolean): boolean {
    const db = this.runtime.store.db;
    return db.transaction(() => {
      const prior = z.object({ state: z.string(), final: z.number().int() }).safeParse(db.prepare('SELECT state,final FROM a2a_recovery_publications WHERE a2a_task_id=?').get(a2aTaskId)).data;
      if (prior?.final || (prior && !final && prior.state === state)) return false;
      db.prepare(`INSERT INTO a2a_recovery_publications(a2a_task_id,operation_id,state,final,updated_ms) VALUES (?,?,?,?,?)
        ON CONFLICT(a2a_task_id) DO UPDATE SET operation_id=excluded.operation_id,state=excluded.state,final=excluded.final,updated_ms=excluded.updated_ms`)
        .run(a2aTaskId, operationId, state, final ? 1 : 0, Date.now());
      return true;
    })();
  }
  /** The task whose outcome answers an operation: itself, or the last continuation an operator decision created for it. */
  #answeringTask(operationId: string) {
    let task = this.runtime.store.get(operationId);
    for (let hops = 0; task && hops < 16; hops++) {
      const next = this.runtime.store.executionState.recovery(task.id)?.continuation_task_id;
      const continued = next ? this.runtime.store.get(next) : undefined;
      if (!continued) break;
      task = continued;
    }
    return task;
  }
  /**
   * Tell peers the outcome of A2A tasks whose operation execution recovery
   * resumed, settled, held or continued after a restart; the in-process
   * request that would have published it is gone. Events go through the same
   * task store (GetTask, ListTasks) and push sender as a live request:
   *
   * - resumed: the operation's answer, artifacts and final state, as live;
   * - held awaiting an operator decision: a non-terminal `working` status
   *   whose message and `ardentRecovery` metadata give the reason;
   * - continued after a decision: the continuation's outcome, published for
   *   the peer's original task (the A2A operation binding moves to the
   *   continuation, and `ardentRecovery.continuation_task_id` names it);
   * - unsupported, or abandoned: `failed` with "Execution outcome is unknown".
   *
   * Each final state is claimed once before it is published, so it (and its
   * push) is never published twice. Returns the tasks given a final state.
   */
  async publishRecovered(taskStore: A2ATaskStore, push: PushNotificationSender | undefined): Promise<number> {
    const db = this.runtime.store.db;
    const rows = z.array(z.object({ a2a_task_id: z.string(), operation_id: z.string(), tenant: z.string(), caller: z.string() })).parse(db.prepare(`SELECT m.a2a_task_id,
      m.operation_id, m.tenant, m.caller FROM a2a_operation_map m WHERE EXISTS (SELECT 1 FROM task_recovery r WHERE r.task_id=m.operation_id)
        AND NOT EXISTS (SELECT 1 FROM a2a_recovery_publications p WHERE p.a2a_task_id=m.a2a_task_id AND p.final=1) LIMIT 100`).all());
    let published = 0;
    await Promise.all(rows.map(async row => {
      if (this.#recovering.has(row.a2a_task_id) || this.#operations.has(row.a2a_task_id)) return;
      this.#recovering.add(row.a2a_task_id);
      try { if (await this.#publishRecoveredTask(taskStore, push, row)) published++; }
      finally { this.#recovering.delete(row.a2a_task_id); }
    }));
    return published;
  }
  async #publishRecoveredTask(taskStore: A2ATaskStore, push: PushNotificationSender | undefined,
    row: { a2a_task_id: string; operation_id: string; tenant: string; caller: string }): Promise<boolean> {
    const context = new ServerCallContext({ tenant: row.tenant, user: { isAuthenticated: true, userName: row.caller }, requestedVersion: '1.0' });
    const stored = await taskStore.load(row.a2a_task_id, context);
    const terminal = [TaskState.TASK_STATE_COMPLETED, TaskState.TASK_STATE_FAILED, TaskState.TASK_STATE_CANCELED, TaskState.TASK_STATE_REJECTED];
    if (!stored || (stored.status && terminal.includes(stored.status.state))) {
      this.#claimPublication(row.a2a_task_id, row.operation_id, 'already_final', true);
      return false;
    }
    const taskId = row.a2a_task_id;
    const contextId = stored.contextId;
    let task = this.#answeringTask(row.operation_id);
    let result: RunResult | undefined;
    if (task && ['queued', 'running'].includes(task.state)) {
      try { result = await this.runtime.run(task.id, this.env); } catch { result = undefined; }
      task = this.#answeringTask(row.operation_id);
    }
    if (!task) return false;
    const original = this.runtime.store.executionState.recovery(row.operation_id);
    const recovery = this.runtime.store.executionState.recovery(task.id);
    const metadata = { ardentRecovery: { status: (task.id === row.operation_id ? recovery : original)?.status ?? 'resumed', reason_code: (recovery ?? original)?.reason.code ?? null,
      ...(task.id !== row.operation_id ? { continuation_task_id: task.id } : {}) } };
    // Events are applied and pushed in order, exactly as a live request applies them.
    const results = new ResultManager(taskStore, context);
    let chain = Promise.resolve();
    const bus = { publish: (event: AgentExecutionEvent) => {
      chain = chain.then(async () => {
        await results.processEvent(event);
        const payload = event.kind === 'statusUpdate' ? { $case: 'statusUpdate' as const, value: event.data }
          : event.kind === 'artifactUpdate' ? { $case: 'artifactUpdate' as const, value: event.data } : undefined;
        if (payload && push) await push.send({ payload }, context, structuredClone(results.getCurrentTask())).catch(() => undefined);
      });
    } };
    const envelopeRow: unknown = this.runtime.store.db.prepare('SELECT envelope_json FROM a2a_team_missions WHERE a2a_task_id=?').get(taskId);
    const envelope = envelopeRow ? this.runtime.decodeTeamEnvelope(JSON.parse(z.object({ envelope_json: z.string() }).parse(envelopeRow).envelope_json) as unknown) : undefined;
    const childReference = this.#children.referenceFor(row.operation_id);
    if (task.state === 'completed' || task.state === 'partial') {
      if (!this.#claimPublication(taskId, task.id, task.state, true)) return false;
      if (task.id !== row.operation_id) this.runtime.store.db.transaction(() => {
        // The peer's task now follows the continuation: its exports, admission and cancellation bind to it.
        this.runtime.store.db.prepare('UPDATE a2a_operation_map SET operation_id=? WHERE a2a_task_id=?').run(task.id, taskId);
        if (envelope) this.runtime.store.db.prepare('INSERT OR IGNORE INTO a2a_operation_links(a2a_task_id,operation_id) VALUES (?,?)').run(taskId, task.id);
      })();
      result ??= await this.runtime.run(task.id, this.env);
      const teamResult = envelope ? await this.#teamResult(envelope, result, task.id) : undefined;
      await this.#publishResult(bus, taskId, contextId, envelope, childReference, teamResult, result, metadata);
    } else if (task.state === 'failed' || task.state === 'cancelled') {
      if (!this.#claimPublication(taskId, task.id, task.state, true)) return false;
      if (childReference) await this.#children.settle(childReference, task.state === 'cancelled' ? 'cancelled' : 'failed', task.error ?? task.state).catch(() => undefined);
      bus.publish(AgentEvent.statusUpdate({ ...status(taskId, contextId, task.state === 'cancelled' ? TaskState.TASK_STATE_CANCELED : TaskState.TASK_STATE_FAILED, task.error ?? undefined), metadata }));
    } else if (task.state === 'unknown') {
      const held = recovery?.status === 'awaiting_decision' || (recovery?.status === 'resolved' && recovery.continuation_task_id);
      if (held) {
        if (!this.#claimPublication(taskId, task.id, `held:${task.id}`, false)) return false;
        bus.publish(AgentEvent.statusUpdate({ ...status(taskId, contextId, TaskState.TASK_STATE_WORKING,
          `Held for an operator decision: ${recovery?.reason.message ?? 'execution outcome is unknown'}`), metadata }));
        await chain;
        return false;
      }
      if (!this.#claimPublication(taskId, task.id, 'unknown', true)) return false;
      if (childReference) await this.#children.settle(childReference, 'unknown', task.error ?? 'Execution outcome is unknown').catch(() => undefined);
      bus.publish(AgentEvent.statusUpdate({ ...status(taskId, contextId, TaskState.TASK_STATE_FAILED,
        `Execution outcome is unknown: ${recovery?.reason.message ?? task.error ?? 'interrupted'}`), metadata }));
    } else return false;
    await chain;
    return true;
  }
  async execute(request: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const caller = request.context.user;
    if (!caller?.isAuthenticated || !caller.userName) throw new Error('Authenticated A2A caller required');
    const taskId = request.taskId;
    const contextId = request.contextId;
    const snapshot: Task = request.task ?? { id: taskId, contextId, status: { state: TaskState.TASK_STATE_SUBMITTED, timestamp: new Date().toISOString(), message: undefined }, artifacts: [], history: [request.userMessage], metadata: request.userMessage.metadata };
    bus.publish(AgentEvent.task(snapshot));
    const metadata = request.userMessage.metadata ?? {};
    if ('hermesTeamControl' in metadata) {
      try {
        if (Object.keys(metadata).length !== 1 || request.userMessage.parts.length !== 1 ||
          request.userMessage.parts[0]?.content?.$case !== 'text' ||
          request.userMessage.parts[0].content.value !== 'HERMES_COORDINATION_CONTROL') throw new Error('Control message mixes task input or metadata');
        const receipt = this.#control.handle(metadata.hermesTeamControl, request.context.tenant ?? '', caller.userName);
        bus.publish(AgentEvent.artifactUpdate({ taskId, contextId, artifact: {
          artifactId: randomUUID(), name: 'Team control receipt', description: 'Authenticated deterministic control response',
          parts: [textPart(JSON.stringify(receipt))], metadata: undefined, extensions: []
        }, append: false, lastChunk: true, metadata: undefined }));
        bus.publish(AgentEvent.statusUpdate(status(taskId, contextId, TaskState.TASK_STATE_COMPLETED)));
      } catch (error: unknown) {
        bus.publish(AgentEvent.statusUpdate(status(taskId, contextId, TaskState.TASK_STATE_REJECTED, error instanceof Error ? error.message : 'Invalid team control')));
      }
      return;
    }
    if ((TEAM_CLARIFICATION_METADATA_KEY in metadata && (metadata[TEAM_CLARIFICATION_METADATA_KEY] !== '1.0' || !(TEAM_TASK_METADATA_KEY in metadata))) ||
      ('hermesTeamChild' in metadata && !(TEAM_TASK_METADATA_KEY in metadata))) {
      bus.publish(AgentEvent.statusUpdate(status(taskId, contextId, TaskState.TASK_STATE_REJECTED, 'Unsupported team control or extension version')));
      return;
    }
    let prompt: string;
    try { prompt = messageText(request.userMessage); }
    catch (error: unknown) {
      bus.publish(AgentEvent.statusUpdate(status(taskId, contextId, TaskState.TASK_STATE_FAILED, error instanceof Error ? error.message : 'Unsupported A2A input')));
      return;
    }
    const rawEnvelope: unknown = metadata[TEAM_TASK_METADATA_KEY];
    let envelope: TeamEnvelope | undefined;
    let childReference: TeamChildReference | undefined;
    let wireEnvelope: unknown = rawEnvelope;
    try {
      const tenant = request.context.tenant ?? '';
      const existing: unknown = this.runtime.store.db.prepare('SELECT tenant,caller,envelope_json FROM a2a_team_missions WHERE a2a_task_id=?').get(taskId);
      const stored = existing ? z.object({ tenant: z.string(), caller: z.string(), envelope_json: z.string() }).parse(existing) : undefined;
      if (stored && (stored.tenant !== tenant || stored.caller !== caller.userName)) throw new Error('Team mission owner mismatch');
      if (stored) {
        const admission: unknown = this.runtime.store.db.prepare('SELECT admission FROM a2a_team_admission WHERE a2a_task_id=?').get(taskId);
        if (admission && z.object({ admission: z.string() }).parse(admission).admission === 'cancel_requested') throw new Error('Cancelled team task cannot continue');
      }
      if (rawEnvelope !== undefined) {
        envelope = validateTeamEnvelope(rawEnvelope, caller.userName, request.userMessage.messageId, prompt, Date.now() / 1000, 'hermesTeamChild' in metadata, value => this.runtime.decodeTeamEnvelope(value));
        this.#assertWithinCeiling(envelope, caller.userName);
        this.runtime.assertTeamEnvelopeAdmission(envelope, rawEnvelope, this.env);
        if ('hermesTeamChild' in metadata) childReference = await this.#children.claim(metadata.hermesTeamChild, envelope, taskId, contextId,
          caller.userName, JSON.stringify(request.userMessage));
        if (stored && stored.envelope_json !== JSON.stringify(rawEnvelope)) throw new Error('Team mission changed during continuation');
        if (!stored) this.runtime.store.db.prepare('INSERT INTO a2a_team_missions(a2a_task_id,tenant,caller,envelope_json) VALUES (?,?,?,?)').run(taskId, tenant, caller.userName, JSON.stringify(rawEnvelope));
      } else if (stored) {
        if (request.task?.status?.state !== TaskState.TASK_STATE_INPUT_REQUIRED) throw new Error('Team continuation requires an input-required task');
        const parsed: unknown = JSON.parse(stored.envelope_json);
        wireEnvelope = parsed;
        envelope = this.runtime.decodeTeamEnvelope(parsed);
        // The ceiling in force now applies to a continuation too, not the one the mission began under.
        this.#assertWithinCeiling(envelope, caller.userName);
      }
    }
    catch (error) {
      const refused = error instanceof MissionCeilingError;
      if (refused) this.runtime.logger.warn('Team mission refused', { peer: caller.userName, a2a_task_id: taskId, reason: error.detail });
      bus.publish(AgentEvent.statusUpdate(status(taskId, contextId, TaskState.TASK_STATE_FAILED, refused ? MISSION_CEILING_REFUSAL : 'Invalid authenticated team envelope'))); return;
    }
    if (this.#cancelled.has(taskId)) {
      bus.publish(AgentEvent.statusUpdate(status(taskId, contextId, TaskState.TASK_STATE_CANCELED)));
      this.#cancelled.delete(taskId);
      return;
    }
    bus.publish(AgentEvent.statusUpdate(status(taskId, contextId, TaskState.TASK_STATE_WORKING)));
    const owner = `a2a:${request.context.tenant ?? ''}:${caller.userName}`;
    const session = this.runtime.store.session(owner, 'peer', contextId);
    const deadline = childReference ? this.#children.deadline(childReference) : envelope?.mission.deadline;
    const existedBefore = Boolean(request.userMessage.messageId && this.runtime.store.db.prepare(
      "SELECT 1 FROM tasks WHERE caller=? AND context='peer' AND idempotency_key=?").get(owner, request.userMessage.messageId));
    // Ancestry from the sender (`hiveExecution`) is attribution only; an invalid value mints a root.
    const operation = this.runtime.accept(prompt, owner, 'peer', request.userMessage.messageId, session.id, deadline ? deadline * 1000 : undefined, undefined,
      { context: metadata[EXECUTION_METADATA_KEY], source: 'a2a' });
    if (envelope && operation.state === 'queued') this.runtime.store.append(operation.id, 'team_envelope', wireEnvelope);
    try {
    this.runtime.store.db.transaction(() => {
    this.runtime.store.db.prepare(`INSERT INTO a2a_operation_map(a2a_task_id,operation_id,tenant,caller) VALUES (?,?,?,?)
      ON CONFLICT(a2a_task_id) DO UPDATE SET operation_id=excluded.operation_id WHERE tenant=excluded.tenant AND caller=excluded.caller`)
      .run(taskId, operation.id, request.context.tenant ?? '', caller.userName);
    if (envelope) {
      this.runtime.store.db.prepare('INSERT OR IGNORE INTO a2a_operation_links(a2a_task_id,operation_id) VALUES (?,?)').run(taskId, operation.id);
      this.runtime.store.db.prepare(`INSERT INTO a2a_team_admission(a2a_task_id,operation_id,version,admission,updated_ms) VALUES (?,?,0,'open',?)
        ON CONFLICT(a2a_task_id) DO UPDATE SET operation_id=excluded.operation_id`).run(taskId, operation.id, Date.now());
    }
    })();
    } catch (error: unknown) {
      // The operation accepted by this call has not been run: a queued task
      // cannot have started an effect. Settle it instead of leaving it queued.
      // A pre-existing operation for the same message keeps its own owner path.
      try {
        if (!existedBefore && this.runtime.store.get(operation.id)?.state === 'queued')
          this.runtime.store.setState(operation.id, 'failed', null,
            `A2A transport binding failed before dispatch; no effect was started: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown'}`);
      } catch { /* Preserve the original binding error. */ }
      throw error;
    }
    if (childReference) this.#children.attach(childReference, operation.id, this.runtime.executionFor(operation.id));
    this.#operations.set(taskId, operation.id);
    if (this.#cancelled.has(taskId)) {
      this.runtime.cancel(operation.id);
      bus.publish(AgentEvent.statusUpdate(status(taskId, contextId, TaskState.TASK_STATE_CANCELED)));
      this.#operations.delete(taskId);
      this.#cancelled.delete(taskId);
      return;
    }
    try {
      const result = await this.runtime.run(operation.id, this.env);
      if (this.#cancelled.has(taskId)) {
        bus.publish(AgentEvent.statusUpdate(status(taskId, contextId, TaskState.TASK_STATE_FAILED, 'Cancellation was requested after execution; inspect operation state before retrying')));
        return;
      }
      const teamResult = envelope ? await this.#teamResult(envelope, result, operation.id) : undefined;
      if (this.#cancelled.has(taskId)) {
        bus.publish(AgentEvent.statusUpdate(status(taskId, contextId, TaskState.TASK_STATE_FAILED, 'Cancellation was requested during result validation')));
        return;
      }
      await this.#publishResult(bus, taskId, contextId, envelope, childReference, teamResult, result);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Ardent execution failed';
      const cancelled = this.#cancelled.has(taskId);
      const operationId = this.#operations.get(taskId);
      const operationState = operationId ? this.runtime.store.get(operationId)?.state : undefined;
      if (childReference && operationId) {
        try { await this.#children.settle(childReference, cancelled && operationState === 'unknown' ? 'unknown' : 'failed', message); }
        catch (settlementError: unknown) { this.runtime.store.append(operationId, 'team_child_settlement_pending', { reason: settlementError instanceof Error ? settlementError.message : 'Root settlement unavailable' }); }
      }
      bus.publish(AgentEvent.statusUpdate(status(taskId, contextId, cancelled && operationState === 'cancelled' ? TaskState.TASK_STATE_CANCELED : TaskState.TASK_STATE_FAILED, cancelled && operationState === 'unknown' ? `Cancellation outcome is unknown: ${message}` : message)));
    } finally {
      this.#operations.delete(taskId);
      this.#cancelled.delete(taskId);
    }
  }
  /** Publish a finished operation's answer, evidence and artifacts, settle its team child, then its final status. */
  async #publishResult(bus: Pick<ExecutionEventBus, 'publish'>, taskId: string, contextId: string, envelope: TeamEnvelope | undefined,
    childReference: TeamChildReference | undefined, teamResult: TeamResult | undefined, result: RunResult, metadata?: Record<string, unknown>): Promise<void> {
    const answerText = teamResult ? JSON.stringify(teamResult) : result.answer;
    if (childReference && teamResult) {
      try { await this.#children.settle(childReference, teamResult.outcome, answerText); }
      catch (error: unknown) { this.runtime.store.append(result.task.id, 'team_child_settlement_pending', { reason: error instanceof Error ? error.message : 'Root settlement unavailable' }); }
    }
    const answer: Artifact = { artifactId: randomUUID(), name: envelope ? 'Team result' : 'Research answer', description: envelope ? 'Validated team result contract' : 'Ardent answer', parts: [textPart(answerText)], metadata: undefined, extensions: [] };
    bus.publish(AgentEvent.artifactUpdate({ taskId, contextId, artifact: answer, append: false, lastChunk: true, metadata: undefined }));
    if (result.brief) {
      const packet: Artifact = { artifactId: randomUUID(), name: 'Evidence packet', description: 'Structured source and claim references', parts: [{ content: { $case: 'data', value: result.brief }, metadata: undefined, filename: 'research-brief.json', mediaType: 'application/json' }], metadata: undefined, extensions: [] };
      bus.publish(AgentEvent.artifactUpdate({ taskId, contextId, artifact: packet, append: false, lastChunk: true, metadata: undefined }));
    }
    if (envelope) for (const exported of await this.#artifacts.registerResearch(taskId)) {
      // The v1 descriptor (at most 2 MiB) is unchanged; above that a v1 consumer
      // gets an explicit TRANSFER_REQUIRES_V2 result instead.
      const transfer: Artifact = exported.v1 ? { artifactId: randomUUID(), name: 'Team artifact export',
        description: 'Task-bound peer export; fetch and recipient delivery require separate receipts',
        parts: [textPart(JSON.stringify(exported.v1))], metadata: undefined, extensions: [] }
        : { artifactId: randomUUID(), name: 'Team artifact export requires v2',
          description: `Task-bound peer export larger than the v1 limit; fetch it with ${ARTIFACT_TRANSFER_V2_URN}`,
          parts: [textPart(JSON.stringify(exported.requires_v2))], metadata: undefined, extensions: [] };
      bus.publish(AgentEvent.artifactUpdate({ taskId, contextId, artifact: transfer, append: false,
        lastChunk: true, metadata: undefined }));
      const v2: Artifact = { artifactId: randomUUID(), name: 'Team artifact export v2',
        description: 'Task-bound peer export for resumable transfer with renditions; fetch and recipient delivery require separate receipts',
        parts: [{ content: { $case: 'data', value: exported.v2 }, metadata: undefined, filename: exported.v2.manifest_1_1.name,
          mediaType: ARTIFACT_TRANSFER_V2_MEDIA_TYPE }], metadata: undefined, extensions: [ARTIFACT_TRANSFER_V2_URN] };
      bus.publish(AgentEvent.artifactUpdate({ taskId, contextId, artifact: v2, append: false, lastChunk: true, metadata: undefined }));
    }
    bus.publish(AgentEvent.statusUpdate({ ...status(taskId, contextId, teamResult?.outcome === 'input_required' ? TaskState.TASK_STATE_INPUT_REQUIRED : TaskState.TASK_STATE_COMPLETED), metadata }));
  }
  async cancelTask(taskId: string, bus: ExecutionEventBus): Promise<void> {
    this.#cancelled.add(taskId);
    const task: unknown = this.runtime.store.db.prepare('SELECT context_id FROM a2a_tasks WHERE id=?').get(taskId);
    const contextId = task && typeof task === 'object' && 'context_id' in task && typeof task.context_id === 'string' ? task.context_id : '';
    const operation = this.#operations.get(taskId);
    if (!operation) {
      bus.publish(AgentEvent.statusUpdate(status(taskId, contextId, TaskState.TASK_STATE_CANCELED)));
      return;
    }
    this.runtime.cancel(operation);
    // The reference SDK requires the task to have actually reached CANCELED
    // when cancelTask returns. Wait for the owned operation to settle first.
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.runtime.run(operation, this.env).then(() => {}, () => {}),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 5_000); })
      ]);
    } finally { if (timer) clearTimeout(timer); }
    if (this.runtime.store.get(operation)?.state === 'cancelled') {
      bus.publish(AgentEvent.statusUpdate(status(taskId, contextId, TaskState.TASK_STATE_CANCELED)));
    }
  }
  async #teamResult(envelope: TeamEnvelope, result: RunResult, operationId: string): Promise<TeamResult> {
    const events = this.runtime.store.events(operationId, 0, 500);
    const canCreateArtifact = envelope.mission.allowed_actions.includes('create_artifact');
    const artifacts = events.filter(event => canCreateArtifact && event.kind === 'research_artifacts').flatMap(event => {
      const detail = z.object({ report: z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) }), markdown: z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) }) }).safeParse(event.detail);
      if (!detail.success) return [];
      return [
        { name: 'research-brief.json', reference: `ardent-artifact:${detail.data.report.id}`, sha256: detail.data.report.id },
        { name: 'research-brief.md', reference: `ardent-artifact:${detail.data.markdown.id}`, sha256: detail.data.markdown.id }
      ];
    });
    const extensions = await collectPluginTeamEvidence(this.runtime, result.task, envelope, this.env);
    artifacts.push(...extensions.artifacts.map(({ name, reference, sha256 }) => ({ name, reference, sha256 })));
    const knownReferences = new Set([...artifacts.map(item => item.reference), ...extensions.references]);
    for (const event of events.filter(item => item.kind === 'evidence_register')) {
      const register = z.object({ source_ids: z.array(z.string()), artifact_ids: z.array(z.string()) }).safeParse(event.detail);
      if (!register.success) continue;
      for (const sourceId of register.data.source_ids) knownReferences.add(`source:${sourceId}`);
      if (canCreateArtifact) for (const artifactId of register.data.artifact_ids) knownReferences.add(`ardent-artifact:${artifactId}`);
    }
    // Typed owner reads return an exact source URL, but are not news research and
    // therefore do not create a research brief or evidence_register event.
    const observedOwnerSources = new Set<string>();
    for (const event of events.filter(item => item.kind === 'tool_result')) {
      const observed = observedOwnerToolResult(event.detail);
      if (!observed) continue;
      const { reference } = observed;
      if (reference) {
        knownReferences.add(reference);
        observedOwnerSources.add(reference);
      }
    }
    let submitted: unknown = result.brief?.team_result;
    if (!result.brief?.team_result) {
      try {
        const parsed = z.object({ team_result: z.unknown().optional() }).passthrough().safeParse(JSON.parse(result.answer) as unknown);
        if (parsed.success) submitted = parsed.data.team_result;
      } catch { /* A non-JSON answer cannot assert mission completion. */ }
    }
    if (submitted !== undefined) {
      try {
        return this.#validateSubmittedTeamResult(submitted, artifacts, envelope, knownReferences);
      } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : 'Invalid team result';
        this.runtime.store.append(operationId, 'team_result_rejected', { reason: reason.slice(0, 1000) });
        if (envelope.mission.allowed_actions.every(action => action === 'observe' || action === 'analyze')) {
          const repaired = await this.#repairTeamResult(submitted, reason, envelope, result, operationId,
            artifacts, knownReferences, observedOwnerSources, extensions.aliases);
          if (repaired) return repaired;
        }
      }
    }
    const candidate: TeamResult = {
      version: '1.0', mission_id: envelope.mission.id, mission_revision: envelope.mission.revision, task_id: envelope.task_id,
      outcome: 'partial', summary: result.answer.slice(0, 4000) || 'Research completed without a validated team conclusion',
      checks: envelope.mission.acceptance_criteria.map(criterion => ({ criterion, status: 'unknown', evidence: [] })),
      artifacts, uncertain_effects: []
    };
    return validateTeamResult(JSON.stringify(candidate), envelope);
  }

  #validateSubmittedTeamResult(submitted: unknown, artifacts: TeamResult['artifacts'], envelope: TeamEnvelope,
    knownReferences: ReadonlySet<string>): TeamResult {
    const parsed = TeamResultSchema.parse(submitted);
    if (!envelope.mission.allowed_actions.includes('create_artifact') && parsed.artifacts.some(item => !artifacts.some(actual => actual.name === item.name && actual.sha256 === item.sha256 && actual.reference === item.reference)))
      throw new Error('Team result declares an artifact without create_artifact authority');
    for (const item of parsed.artifacts) if (!knownReferences.has(item.reference) || item.reference !== `ardent-artifact:${item.sha256}`)
      throw new Error('Team result declares an unobserved artifact');
    return validateTeamResult(JSON.stringify({ ...parsed,
      artifacts: [...artifacts, ...parsed.artifacts.filter(item => !artifacts.some(real => real.name === item.name))] }), envelope, knownReferences);
  }

  async #repairTeamResult(submitted: unknown, reason: string, envelope: TeamEnvelope, result: RunResult,
    operationId: string, artifacts: TeamResult['artifacts'], knownReferences: ReadonlySet<string>,
    observedOwnerSources: ReadonlySet<string>, citationAliases: ReadonlyMap<string, string>): Promise<TeamResult | null> {
    const shape = z.object({ version: z.unknown().optional(), mission_id: z.string(), mission_revision: z.number(), task_id: z.string(),
      outcome: z.string(), summary: z.string(), checks: z.array(z.object({ criterion: z.string(), status: z.string(),
        evidence: z.union([z.array(z.string()), z.string()]) }).strict()), artifacts: z.array(z.unknown()), uncertain_effects: z.array(z.string()) }).strict();
    const original = shape.safeParse(submitted);
    const references = [...knownReferences].sort();
    const soleOwnerSource = observedOwnerSources.size === 1 ? [...observedOwnerSources][0] : undefined;
    if (!original.success || original.data.version !== '1.0' || original.data.mission_id !== envelope.mission.id || original.data.mission_revision !== envelope.mission.revision
      || original.data.task_id !== envelope.task_id || !['completed', 'complete', 'partial', 'input_required'].includes(original.data.outcome)
      || references.length > 64 || references.some(reference => reference.length > 512)
      || Buffer.byteLength(JSON.stringify(submitted)) > 16_000 || result.task.deadline_ms - Date.now() < 5_000
      || this.runtime.store.admissionFence()) return null;
    const admission: unknown = this.runtime.store.db.prepare('SELECT admission FROM a2a_team_admission WHERE operation_id=? LIMIT 1').get(operationId);
    if (!z.object({ admission: z.literal('open') }).safeParse(admission).success) return null;
    const singleReadCheck = original.data.checks.length === 1 && envelope.mission.acceptance_criteria.length === 1
      && envelope.mission.expected_artifacts.length === 0 && original.data.artifacts.length === 0
      && original.data.checks[0]?.criterion === envelope.mission.acceptance_criteria[0]
      && ['pass', 'passed'].includes(original.data.checks[0]?.status ?? '');
    const originalEvidence = original.data.checks[0]?.evidence;
    const executionCitation = singleReadCheck && Array.isArray(originalEvidence) && originalEvidence.length === 1
      && /^source:exec-[A-Za-z0-9._:-]{1,128}$/.test(originalEvidence[0] ?? '') ? originalEvidence[0] : undefined;
    const alias = singleReadCheck && Array.isArray(originalEvidence) && originalEvidence.length === 1 ? citationAliases.get(originalEvidence[0] ?? '') : undefined;
    const citationCorrection = executionCitation && soleOwnerSource ? { from: executionCitation, to: soleOwnerSource }
      : alias && knownReferences.has(alias) ? { from: originalEvidence![0], to: alias } : undefined;
    const evidenceArrayCorrection = singleReadCheck && typeof originalEvidence === 'string' && knownReferences.has(originalEvidence)
      ? { from: originalEvidence, to: [originalEvidence] } : undefined;
    // These are format-only aliases for one observed, read-only owner check.
    // The normal validator still requires an exact mission binding, a known
    // source reference, all checks, and zero uncertain effects for completion.
    if (singleReadCheck && (original.data.outcome === 'complete' || original.data.checks[0]?.status === 'passed'
      || citationCorrection || evidenceArrayCorrection)) {
      const check = original.data.checks[0]!;
      const normalized = { ...original.data, outcome: original.data.outcome === 'complete' ? 'completed' : original.data.outcome,
        checks: [{ ...check, status: check.status === 'passed' ? 'pass' : check.status,
          evidence: citationCorrection ? [citationCorrection.to] : evidenceArrayCorrection?.to ?? check.evidence }] };
      try {
        const validated = this.#validateSubmittedTeamResult(normalized, artifacts, envelope, knownReferences);
        this.runtime.store.append(operationId, 'team_result_repair_accepted', { outcome: validated.outcome, tool_calls: 0,
          method: 'observed_read_format' });
        return validated;
      } catch { /* The bounded model formatter still must pass the same strict validator. */ }
    }
    const instruction = `Correct only the JSON format of this authenticated read-only team_result. Do not call tools, fetch data, change facts, or add evidence. Return one JSON object containing only team_result. Exact schema: {team_result:{version:"1.0",mission_id:string,mission_revision:integer,task_id:string,outcome:"completed"|"partial"|"failed"|"blocked"|"input_required"|"cancelled"|"unknown",summary:string,checks:[{criterion:string,status:"pass"|"fail"|"unknown",evidence:string[]}],artifacts:[{name:string,reference:string,sha256:string}],uncertain_effects:string[]}}. Exact envelope IDs: mission_id=${JSON.stringify(envelope.mission.id)}, mission_revision=${envelope.mission.revision}, task_id=${JSON.stringify(envelope.task_id)}. Allowed observed references: ${JSON.stringify(references)}. Validation error: ${reason.slice(0, 500)}. Preserve summary, each criterion/status, artifacts, and uncertain_effects exactly. Preserve evidence exactly except this sole allowed citation correction for the one criterion: ${JSON.stringify(citationCorrection ?? null)} and this sole allowed string-to-array correction for the one criterion: ${JSON.stringify(evidenceArrayCorrection ?? null)}. You may normalize outcome "complete" to "completed"; do not upgrade any other outcome. Original team_result: ${JSON.stringify(submitted)}`;
    this.runtime.store.append(operationId, 'team_result_repair_attempt', { reason: reason.slice(0, 500), observed_references: references.length });
    try {
      const signal = AbortSignal.timeout(Math.min(30_000, result.task.deadline_ms - Date.now()));
      let answer: string;
      let toolCalls = 0;
      if (result.task.backend === 'codex') {
        const formatter = new CodexHarnessBackend(this.runtime.config.providers.codex, this.runtime.profileDir, this.env);
        const corrected = await formatter.run(instruction, 'Return JSON only. No tools, shell, browser, network reads, or external effects.',
          new ToolRegistry(), 'peer', signal, 0);
        answer = corrected.answer; toolCalls = corrected.toolCalls;
      } else {
        const formatter = new LlamaCppBackend(this.runtime.config.providers.llamacpp, this.env);
        const corrected = await formatter.complete([{ role: 'system', content: 'Return JSON only. No tools or external effects.' },
          { role: 'user', content: instruction }], [], signal, false);
        answer = corrected.content; toolCalls = corrected.toolCalls.length;
      }
      if (toolCalls || Buffer.byteLength(answer) > 16_000) throw new Error('Formatting turn exceeded its tool or response boundary');
      const candidate = z.object({ team_result: TeamResultSchema }).strict().parse(JSON.parse(answer) as unknown).team_result;
      // An execution-id placeholder may become the sole observed owner-read
      // source; that exact source string may also be wrapped in one array.
      const prior = original.data;
      const allowedChecks = citationCorrection ? [{ ...prior.checks[0], evidence: [citationCorrection.to] }]
        : evidenceArrayCorrection ? [{ ...prior.checks[0], evidence: evidenceArrayCorrection.to }] : prior.checks;
      if (candidate.mission_id !== prior.mission_id || candidate.mission_revision !== prior.mission_revision
        || candidate.task_id !== prior.task_id || candidate.summary !== prior.summary
        || !(JSON.stringify(candidate.checks) === JSON.stringify(prior.checks)
          || (citationCorrection || evidenceArrayCorrection) && JSON.stringify(candidate.checks) === JSON.stringify(allowedChecks))
        || JSON.stringify(candidate.artifacts) !== JSON.stringify(prior.artifacts)
        || JSON.stringify(candidate.uncertain_effects) !== JSON.stringify(prior.uncertain_effects)
        || !(candidate.outcome === prior.outcome || prior.outcome === 'complete' && candidate.outcome === 'completed'))
        throw new Error('Formatting turn changed mission facts, checks, evidence, or outcome');
      if (this.runtime.store.admissionFence()) throw new Error('Profile admission closed during formatting correction');
      const validated = this.#validateSubmittedTeamResult(candidate, artifacts, envelope, knownReferences);
      this.runtime.store.append(operationId, 'team_result_repair_accepted', { outcome: validated.outcome, tool_calls: 0 });
      return validated;
    } catch (error: unknown) {
      this.runtime.store.append(operationId, 'team_result_repair_rejected', { reason: error instanceof Error ? error.message.slice(0, 500) : 'Formatting correction unavailable' });
      return null;
    }
  }
}
