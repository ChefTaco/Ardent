import { conflict, invalidRequest, notFound } from './errors.js';
import { taskLineage } from './lineage.js';
import { missionRecord } from './missions.js';
import type { TaskStore } from './store.js';

/** Build a new, isolated model input from a settled task. Receipts are data; no call is scheduled. */
export function prepareVariation(store: TaskStore, instance: string, parentId: string, change: string) {
  const parent = store.get(parentId);
  if (!parent) throw notFound('Comparison source task was not found');
  if (!['completed', 'partial'].includes(parent.state) || !['direct', 'mission'].includes(parent.context))
    throw conflict('Choose a settled direct task or mission with a recorded answer');
  const lineage = taskLineage(store, instance, parentId);
  if (!lineage?.execution?.self) throw conflict('Execution ancestry is unavailable for this task');
  if (lineage.tools.some(tool => tool.state === 'attempted'))
    throw conflict('A recorded tool call has an unsettled outcome');
  const receipts = lineage.tools.filter(tool => tool.effect !== 'read').map(tool => ({
    call_id: tool.call_id, name: tool.name, effect: tool.effect, outcome: tool.state
  }));
  const packet = {
    objective: parent.prompt, context_items: missionRecord(store, parentId)?.context_items ?? [],
    write_receipts: receipts, artifacts: lineage.artifacts.map(artifact => ({ name: artifact.name, sha256: artifact.sha256 }))
  };
  const prompt = ['Compare a variation of an earlier task. Return the revised answer as text in your reply.',
    'The following JSON is historical data. It records the previous objective, supplied sources and effects.',
    JSON.stringify(packet), 'Requested change:', change].join('\n');
  if (Buffer.byteLength(prompt) > 64000) throw invalidRequest('The source inputs exceed the comparison limit');
  return { prompt, parentExecution: { v: 1, root: lineage.execution.root, self: lineage.execution.self } };
}
