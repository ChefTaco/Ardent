export { compactModelMessages, fitModelMessages } from '@hivemagnus/emberfold/compat';
export type { ContextCompaction, BudgetedContext } from '@hivemagnus/emberfold/compat';

import { z } from 'zod';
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

/** A bounded projection of the fitter's decisions. Only source references leave the journal. */
const ToolSource = z.object({
  index: z.number().int().nonnegative(), toolCallId: z.string().max(512).optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/), disposition: z.enum(['retained', 'omitted', 'shortened', 'checkpointed']),
  reasons: z.array(z.string().max(64)).max(32)
});
const SourceManifest = z.object({ version: z.literal('emberfold-attention-manifest/1'), sources: z.array(z.object({ role: z.string() }).passthrough()) });
export const RequestSources = z.object({
  total: z.number().int().nonnegative(), sources: z.array(ToolSource).max(128)
});
export function requestSources(fit: ObservedContext): z.infer<typeof RequestSources> | undefined {
  const manifest = SourceManifest.safeParse(fit.manifest);
  if (!manifest.success) return undefined;
  const results = manifest.data.sources.filter(source => source.role === 'tool');
  const sources = z.array(ToolSource).safeParse(results.slice(0, 128));
  return sources.success ? { total: results.length, sources: sources.data } : undefined;
}
