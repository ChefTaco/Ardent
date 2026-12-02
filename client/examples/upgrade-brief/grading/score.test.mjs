import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { grade, scoreBrief } from './score.mjs';

test('score order, commands and citations independently', async () => {
  const { demo } = JSON.parse(await readFile(new URL('key.json', import.meta.url)));
  assert.equal(scoreBrief(demo, demo).filter(check => check.passed).length, 6);
  const defects = scoreBrief(demo, { ...demo, order: [...demo.order].reverse(), preflightSource: 'N2' }).filter(check => !check.passed);
  assert.deepEqual(defects.map(check => check.check), ['order', 'preflightSource']);
  assert.equal(scoreBrief(demo, null).filter(check => !check.passed).length, 6);
});

test('reports a schema violation without inventing six factual defects', async () => {
  const { demo } = JSON.parse(await readFile(new URL('key.json', import.meta.url)));
  const dir=await mkdtemp(join(tmpdir(),'brief-grade-'));
  try {
    const source=JSON.stringify({...demo, operatorNote:'Synthetic additional field'});
    await writeFile(join(dir,'brief.json'),source);
    await writeFile(join(dir,'receipt.json'),JSON.stringify({case:'demo',state:'completed',artifactSha256:createHash('sha256').update(source).digest('hex')}));
    const result=await grade(dir);
    assert.equal(result.defects,1);
    assert.equal(result.checks.filter(c=>c.passed).length,6);
  } finally {await rm(dir,{recursive:true,force:true});}
});
