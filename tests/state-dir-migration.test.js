'use strict';

/**
 * The state folder moved from ~/.babylon-toolkit to ~/.codewrx. These tests prove an existing
 * legacy folder is moved on first lookup, and that a folder already at the new name wins.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { stateDirIn, STATE_DIR_NAME, LEGACY_STATE_DIR_NAME } = require('../lib/paths');

/** Makes a throwaway home folder, removed when the test ends. */
function temporaryHome(testContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codewrx-state-'));
  testContext.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test('the state folder is named .codewrx', () => {
  assert.equal(STATE_DIR_NAME, '.codewrx');
  assert.equal(LEGACY_STATE_DIR_NAME, '.babylon-toolkit');
});

test('a legacy .babylon-toolkit folder is moved to .codewrx with its contents', (testContext) => {
  const home = temporaryHome(testContext);
  const legacy = path.join(home, '.babylon-toolkit');
  fs.mkdirSync(path.join(legacy, 'service'), { recursive: true });
  fs.writeFileSync(path.join(legacy, 'bridge.json'), '{"paired":true}');

  const resolved = stateDirIn(home);

  assert.equal(resolved, path.join(home, '.codewrx'));
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.readFileSync(path.join(resolved, 'bridge.json'), 'utf8'), '{"paired":true}');
  assert.ok(fs.statSync(path.join(resolved, 'service')).isDirectory());
});

test('an existing .codewrx folder wins and the legacy folder is left alone', (testContext) => {
  const home = temporaryHome(testContext);
  fs.mkdirSync(path.join(home, '.codewrx'));
  fs.mkdirSync(path.join(home, '.babylon-toolkit'));

  assert.equal(stateDirIn(home), path.join(home, '.codewrx'));
  assert.ok(fs.existsSync(path.join(home, '.babylon-toolkit')));
});

test('with neither folder present nothing is created by the lookup', (testContext) => {
  const home = temporaryHome(testContext);
  assert.equal(stateDirIn(home), path.join(home, '.codewrx'));
  assert.equal(fs.existsSync(path.join(home, '.codewrx')), false);
});
