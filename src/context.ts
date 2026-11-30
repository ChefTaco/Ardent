export { compactModelMessages, fitModelMessages } from '@hivemagnus/emberfold/compat';
export type { ContextCompaction, BudgetedContext } from '@hivemagnus/emberfold/compat';

import * as compat from '@hivemagnus/emberfold/compat';
type Messages = Parameters<typeof compat.fitModelMessages>[0];
/** Older fitter versions expose final messages and aggregate counts only. */
export function contextDispositions(original: Messages, fitted: Messages): unknown {
  const module = compat as typeof compat & { describeModelContext?: (before: Messages, after: Messages) => unknown };
  if(!module.describeModelContext) return {unavailable:'Installed fitter lacks source dispositions'};
  try { return module.describeModelContext(original,fitted); }
  catch { return {unavailable:'Source mapping could not be verified'}; }
}
