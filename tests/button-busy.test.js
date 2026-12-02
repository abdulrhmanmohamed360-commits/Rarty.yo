'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
function setup() {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/button-busy.js'), 'utf8'), context);
  const classes = new Set(), attrs = {};
  const button = {
    innerHTML: 'طلب سحب', disabled: false,
    classList: { add: (x) => classes.add(x), remove: (x) => classes.delete(x), contains: (x) => classes.has(x) },
    setAttribute: (k, v) => { attrs[k] = v; }, removeAttribute: (k) => { delete attrs[k]; },
    getAttribute: (k) => attrs[k], _classes: classes
  };
  return { run: context.window.CHAOS_BUTTONS.run, button };
}
test('server action button ignores repeat taps and restores after success', async () => {
  const { run, button } = setup(); let calls = 0, release;
  const pending = new Promise((resolve) => { release = resolve; });
  const first = run(button, async () => { calls++; await pending; }, 'جارٍ الإرسال...');
  const second = run(button, async () => { calls++; }, 'جارٍ الإرسال...');
  assert.equal(button.disabled, true); assert.equal(button.getAttribute('aria-busy'), 'true');
  assert.match(button.innerHTML, /جارٍ الإرسال/); assert.equal(await second, false);
  release(); await first; assert.equal(calls, 1); assert.equal(button.disabled, false);
  assert.equal(button.innerHTML, 'طلب سحب'); assert.equal(button.getAttribute('aria-busy'), undefined);
});
test('server action button is restored even when the request fails', async () => {
  const { run, button } = setup();
  await assert.rejects(run(button, async () => { throw new Error('network'); }, 'جارٍ التنفيذ'));
  assert.equal(button.disabled, false); assert.equal(button.innerHTML, 'طلب سحب');
  assert.equal(button._classes.has('is-loading'), false);
});
