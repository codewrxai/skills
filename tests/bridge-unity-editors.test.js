'use strict';

/** The Unity Editors the helper reports: reading Unity's list, choosing one, and noticing later installs. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const { createUnityProbe, parseUnityEditors, pickUnityEditor, EDITORS_EVERY_MS, MISSING_CLI_EVERY_MS } = require('../lib/bridge/unity/editors');
const { makeHello, makeExecuteDispatch } = require('../lib/bridge/cli');
const { createWorkspace } = require('../lib/bridge/unity/discover');

const CLI = { path: '/fake/unity', version: '1.4.0' };
/** What CLI 1.4.0 prints, trimmed to two editors. */
const item = (version, moduleNames, extra = {}) => ({ version, installed: true, location: `/Applications/Unity/${version}`, modules: moduleNames.join(', '), moduleNames, default: false, ...extra });
const answer = (...items) => ({ code: 0, stdout: JSON.stringify({ success: true, command: 'editors', data: { items }, errors: [] }), stderr: '', timedOut: false, aborted: false });

test('the list is read newest first, by version number, with web support', () => {
  const list = parseUnityEditors(answer(item('6000.5.10f1', []), item('6000.10.1f1', ['Web']), item('2022.3.33f1', ['WebGL Build Support']), item('6000.9.0f1', [], { installed: false })));
  assert.deepEqual(list, [
    { version: '6000.10.1f1', web: true },
    { version: '6000.5.10f1', web: false },
    { version: '2022.3.33f1', web: true },
  ]);
});

test('an answer that is not a list is unknown, and an empty list is none', () => {
  assert.equal(parseUnityEditors({ code: 1, stdout: '', stderr: 'unknown option' }), undefined);
  assert.equal(parseUnityEditors({ code: 0, stdout: 'hello', stderr: '' }), undefined);
  assert.deepEqual(parseUnityEditors(answer()), []);
});

test("the user's default editor wins unless the game needs a web build it cannot make", () => {
  const editors = [{ version: '6000.7.1f1', web: true }, { version: '6000.5.10f1', web: false, isDefault: true }];
  assert.equal(pickUnityEditor(editors, { needsWeb: false }).version, '6000.5.10f1');
  assert.equal(pickUnityEditor(editors, { needsWeb: true }).version, '6000.7.1f1');
  assert.equal(pickUnityEditor([{ version: '2022.3.33f1', web: true }], { needsWeb: true }).version, '2022.3.33f1');
});

test('a command-line tool and an editor installed while the helper runs are noticed', async () => {
  let clock = 0;
  let installed;
  let looks = 0;
  let items = [];
  const found = [];
  const probe = createUnityProbe({
    findCli: () => (looks++, installed),
    runProcess: async () => answer(...items),
    onFound: (cli) => found.push(cli.version),
    now: () => clock,
  });
  assert.equal(probe.cli(), undefined);
  assert.equal(looks, 0, 'the first look was the start-up discovery');
  installed = CLI;
  clock += MISSING_CLI_EVERY_MS;
  assert.deepEqual(await probe.editors(), []);
  assert.deepEqual(found, ['1.4.0']);
  items = [item('6000.7.1f1', ['Web'])];
  assert.deepEqual(await probe.editors(), [], 'one list is reused');
  clock += EDITORS_EVERY_MS;
  assert.deepEqual(await probe.editors(), [{ version: '6000.7.1f1', web: true }]);
});

test('one failed look keeps the editors already known', async () => {
  let clock = 0;
  let result = answer(item('6000.7.1f1', ['Web']));
  const probe = createUnityProbe({ cli: CLI, runProcess: async () => result, now: () => clock });
  await probe.editors();
  result = { ...result, timedOut: true, stdout: '' };
  clock += EDITORS_EVERY_MS;
  assert.deepEqual(await probe.editors(), [{ version: '6000.7.1f1', web: true }]);
});

test('the hello carries versions and web support only, and nothing when they are unknown', async () => {
  const workspace = createWorkspace({ projectsDir: os.tmpdir(), projects: [] });
  const base = { workspace, cli: () => CLI, noScripts: false, devServer: async () => undefined };
  const hello = await makeHello({ ...base, unityEditors: async () => [{ version: '6000.7.1f1', web: true, isDefault: true }] })();
  assert.deepEqual(hello.unityCli, CLI);
  assert.deepEqual(hello.unityEditors, [{ version: '6000.7.1f1', web: true }]);
  assert.equal('unityEditors' in (await makeHello({ ...base, unityEditors: async () => undefined })()), false);
  assert.equal('unityCli' in (await makeHello({ ...base, cli: () => undefined })()), false);
});

test('a Unity job uses the command-line tool found since the helper started', async () => {
  let cli;
  const workspace = createWorkspace({ projectsDir: os.tmpdir(), projects: [] });
  const execute = makeExecuteDispatch({ workspace, cli: () => cli, unityEditors: async () => [], noScripts: false });
  const run = async () => {
    const events = [];
    const op = { kind: 'unity.project', action: 'create', name: 'Kart' };
    await execute({ jobId: 'job1', op, allowScripts: true, consentGranted: true }, async (event) => void events.push(event), new AbortController().signal);
    return events.at(-1).reason;
  };
  assert.match(await run(), /command-line tool \(unity\) was not found/);
  cli = CLI;
  assert.match(await run(), /No Unity Editor is installed/);
});
