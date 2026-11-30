export { compactModelMessages, fitModelMessages } from '@hivemagnus/emberfold/compat';
export type { ContextCompaction, BudgetedContext } from '@hivemagnus/emberfold/compat';

import * as compat from '@hivemagnus/emberfold/compat';
type Messages = Parameters<typeof compat.fitModelMessages>[0];
type FitArgs = Parameters<typeof compat.fitModelMessages>;
/** A fit plus, when requested and supported by the installed fitter, its attention manifest. */
export type ObservedContext = compat.BudgetedContext & { manifest?: unknown };
/**
 * Fit exactly as `fitModelMessages` does. With `withManifest`, use the fitter's manifest variant when it
 * exists (Emberfold 0.7.0+): the same fit, plus why each source message was kept, shortened or dropped.
 */
export async function fitObservedMessages(withManifest: boolean, ...args: FitArgs): Promise<ObservedContext> {
  const module = compat as typeof compat & { fitWithManifest?: (...input: FitArgs) => Promise<ObservedContext> };
  if (withManifest && module.fitWithManifest) return module.fitWithManifest(...args);
  return compat.fitModelMessages(...args);
}
/** The attention manifest for a prepared request, or why it is unavailable. */
export function contextManifest(fit: ObservedContext): unknown {
  return fit.manifest ?? { unavailable: 'Installed fitter lacks an attention manifest' };
}
/** Older fitter versions expose final messages and aggregate counts only. */
export function contextDispositions(original: Messages, fitted: Messages): unknown {
  const module = compat as typeof compat & { describeModelContext?: (before: Messages, after: Messages) => unknown };
  if(!module.describeModelContext) return {unavailable:'Installed fitter lacks source dispositions'};
  try { return module.describeModelContext(original,fitted); }
  catch { return {unavailable:'Source mapping could not be verified'}; }
}
