import test from 'node:test';
import assert from 'node:assert/strict';
import { unbindConfirmStep as macStep } from '../desktop/src/shell.mjs';
import { unbindConfirmStep as hmStep } from '../harmony/entry/src/main/resources/rawfile/shell.mjs';

for (const [name, step] of [['Mac', macStep], ['鸿蒙', hmStep]]) {
  test(`${name} 解绑二次确认状态机：首点只待命不执行，同目标再点才确认，换目标切换待命`, () => {
    const s0 = step(null, 'con_a');
    assert.deepEqual(s0, { armedId: 'con_a', confirmed: false });
    assert.deepEqual(step(s0.armedId, 'con_a'), { armedId: null, confirmed: true });
    assert.deepEqual(step(s0.armedId, 'con_b'), { armedId: 'con_b', confirmed: false });
  });
}
