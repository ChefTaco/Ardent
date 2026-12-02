import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { scoreBrief } from './score.mjs';

test('score order, commands and citations independently', async () => {
  const { demo } = JSON.parse(await readFile(new URL('key.json', import.meta.url)));
  assert.equal(scoreBrief(demo, demo).filter(check => check.passed).length, 6);
  const defects = scoreBrief(demo, { ...demo, order: [...demo.order].reverse(), preflightSource: 'N2' }).filter(check => !check.passed);
  assert.deepEqual(defects.map(check => check.check), ['order', 'preflightSource']);
  assert.equal(scoreBrief(demo, null).filter(check => !check.passed).length, 6);
});
