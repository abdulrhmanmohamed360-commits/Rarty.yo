'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'ads.js'), 'utf8');

test('third-party ads are disabled and room progression never waits on an ad', () => {
  let next = 0;
  const window = {};
  vm.runInNewContext(src, { window });
  assert.equal(window.CHAOS_ADS.disabled, true);
  window.CHAOS_ADS.roomCompleted();
  window.CHAOS_ADS.showNextRoom(() => { next++; });
  assert.equal(next, 1);
  assert.equal(window.CHAOS_ADS.cfg.disabled, true);
});

test('public page contains no external ad loader or ad network URL', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const ads = fs.readFileSync(path.join(__dirname, '..', 'public', 'ads.js'), 'utf8');
  assert.doesNotMatch(html, /bauval\.org|adsterra-code|389bbb3440ee84c94a96952e3a7bdd07/i);
  assert.doesNotMatch(ads, /https?:\/\/|createElement\(['"]script['"]\)/i);
});
