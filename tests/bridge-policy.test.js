'use strict';

// These cases MUST stay equal to the App Builder's `app/lib/bridge/tiers.spec.ts` and
// `app/lib/bridge/validate.spec.ts` (D3): the two copies of the policy are pinned by the same named
// cases. Change both spec files and this table together.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyOperation, isUnsafePath, validateOperation, isLongOperation, capText } = require('../lib/bridge/policy');

/** @param {string} name @param {Record<string, unknown>} [params] */
const command = (name, params = {}) => ({ kind: 'unity.command', name, params });
/** @param {...string} args */
const cli = (...args) => ({ kind: 'unity.cli', args });

// ── tiers.spec.ts › classifyOperation: [name, op, expected tier, reason check?] ───────────────────
const TIER_CASES = [
  ['unity.command bt_export_level → allowed', command('bt_export_level'), 'allowed'],
  ['set_transform → allowed', command('set_transform'), 'allowed'],
  ['run_script → scripts', command('run_script'), 'scripts'],
  ['set_import_settings → consent', command('set_import_settings'), 'consent'],
  ['delete_foo → consent', command('delete_foo'), 'consent'],
  ['unknown_thing → consent with reason', command('unknown_thing'), 'consent', { equals: 'unrecognised command — asking first' }],
  [
    'batch of [create_gameobject, delete_gameobject] → consent',
    command('batch', { commands: [{ name: 'create_gameobject' }, { name: 'delete_gameobject' }] }),
    'consent',
  ],
  [
    'batch of allowed commands → allowed (control)',
    command('batch', { commands: [{ name: 'create_gameobject' }, { name: 'set_transform' }] }),
    'allowed',
  ],
  ['batch without commands → consent', command('batch'), 'consent'],
  ['batch without commands → consent (entry without a name)', command('batch', { commands: [{ nope: 1 }] }), 'consent'],
  ["unity.cli ['license','return'] → refused", cli('license', 'return'), 'refused'],
  ["['status'] → allowed", cli('status'), 'allowed'],
  ["['projects','info'] → allowed", cli('projects', 'info'), 'allowed'],
  ["['projects','clean'] → consent", cli('projects', 'clean'), 'consent'],
  ["unity.cli ['editors'] → allowed", cli('editors'), 'allowed'],
  ["unity.cli ['projects','new','--help'] → allowed", cli('projects', 'new', '--help'), 'allowed'],
  ["unity.cli ['license','return','-h'] → refused", cli('license', 'return', '-h'), 'refused'],
  ["unity.cli ['license','status'] → refused", cli('license', 'status'), 'refused'],
  ["unity.cli ['auth','logout'] → refused", cli('auth', 'logout'), 'refused'],
  ["unity.cli ['shell','--help'] → refused", cli('shell', '--help'), 'refused'],
  ['[\'shell\'] → refused, reason mentions "not available"', cli('shell'), 'refused', { contains: 'not available' }],
  ["['open'] → refused, reason mentions unity_editor", cli('open'), 'refused', { contains: 'unity_editor' }],
  ['[] → refused', cli(), 'refused'],
  ['blender.script → scripts', { kind: 'blender.script', source: 'x', inputs: [], outputs: [], timeoutSeconds: 60 }, 'scripts'],
  ['unity.editor close → allowed', { kind: 'unity.editor', action: 'close' }, 'allowed'],
  ['unity.project list → allowed', { kind: 'unity.project', action: 'list' }, 'allowed'],
  ['unity.project open → allowed', { kind: 'unity.project', action: 'open', name: 'My Game' }, 'allowed'],
  ['unity.project create → allowed', { kind: 'unity.project', action: 'create', name: 'My Game' }, 'allowed'],
  // plan T2 — the blender.* kinds
  ['blender.setup status → allowed', { kind: 'blender.setup', action: 'status' }, 'allowed'],
  ['blender.setup install → allowed', { kind: 'blender.setup', action: 'install' }, 'allowed'],
  ['blender.setup update (own install) → allowed', { kind: 'blender.setup', action: 'update' }, 'allowed'],
  ['blender.setup update replaceUserInstall → consent', { kind: 'blender.setup', action: 'update', replaceUserInstall: true }, 'consent'],
  ['blender.setup install replaceUserInstall → consent', { kind: 'blender.setup', action: 'install', replaceUserInstall: true }, 'consent'],
  ['blender.setup remove → consent', { kind: 'blender.setup', action: 'remove' }, 'consent'],
  ['blender.setup unknown action → consent with reason', { kind: 'blender.setup', action: 'wipe' }, 'consent', { equals: 'unrecognised operation — asking first' }],
  ['blender.project list → allowed', { kind: 'blender.project', action: 'list' }, 'allowed'],
  ['blender.project create → allowed', { kind: 'blender.project', action: 'create', name: 'Kart' }, 'allowed'],
  ['blender.project select → allowed', { kind: 'blender.project', action: 'select', name: 'Kart' }, 'allowed'],
  ['blender.project adopt → consent', { kind: 'blender.project', action: 'adopt', name: 'Kart' }, 'consent'],
  ['blender.serve start → allowed', { kind: 'blender.serve', action: 'start' }, 'allowed'],
  ['blender.serve stop → allowed', { kind: 'blender.serve', action: 'stop' }, 'allowed'],
  ['blender.serve status → allowed', { kind: 'blender.serve', action: 'status' }, 'allowed'],
  ['blender.unknown → consent with reason', { kind: 'blender.unknown' }, 'consent', { equals: 'unrecognised operation — asking first' }],
  // headless-unreal-control T2 — the Shared contract's tier rows (T5 copies them into tiers.spec.ts)
  [
    'unreal.project adopt → consent with reason',
    { kind: 'unreal.project', action: 'adopt', path: '/Users/me/Game/Game.uproject' },
    'consent',
    { equals: 'adopting a project made outside the Desktop Client Bridge — asking first' },
  ],
  [
    'unreal.project build_level overwrite → consent with reason',
    { kind: 'unreal.project', action: 'build_level', scene: { level: '/Game/Maps/Lvl_Arena', mode: 'replace' }, overwrite: true },
    'consent',
    { equals: 'replacing a level that already exists — asking first' },
  ],
  ['unreal.project build_level → allowed', { kind: 'unreal.project', action: 'build_level', scene: { level: '/Game/Maps/Lvl_Arena' } }, 'allowed'],
  ['unreal.project run_script → scripts', { kind: 'unreal.project', action: 'run_script', source: 'print(1)' }, 'scripts'],
  [
    'unreal.editor takeover → consent with reason',
    { kind: 'unreal.editor', action: 'takeover', name: 'AgentDemo' },
    'consent',
    { equals: 'taking over an Unreal Editor the user opened — asking first' },
  ],
  ['unreal.editor status → allowed', { kind: 'unreal.editor', action: 'status' }, 'allowed'],
  ['unreal.editor start → allowed', { kind: 'unreal.editor', action: 'start', window: 'hidden' }, 'allowed'],
  ['unreal.editor stop → allowed', { kind: 'unreal.editor', action: 'stop' }, 'allowed'],
  ['unreal.editor switch → allowed', { kind: 'unreal.editor', action: 'switch', window: 'visible' }, 'allowed'],
];

for (const [name, op, tier, reason] of TIER_CASES) {
  test(`classifyOperation: ${name}`, () => {
    const decision = classifyOperation(op);
    assert.equal(decision.tier, tier);
    if (reason && reason.equals) assert.equal(decision.reason, reason.equals);
    if (reason && reason.contains) assert.ok(String(decision.reason).includes(reason.contains));
  });
}

// ── validate.spec.ts › isUnsafePath: [value, expected] ────────────────────────────────────────────
const PATH_CASES = [
  ['/etc', true],
  ['~/x', true],
  ['C:\\x', true],
  ['a/../b', true],
  ['Assets/x.png', false],
  ['t:Texture', false], // a search filter, not a drive
  ['C:', true],
  ['C:/x', true],
  ['C:\\x', true],
];

for (const [value, expected] of PATH_CASES) {
  test(`isUnsafePath(${JSON.stringify(value)}) → ${expected}`, () => {
    assert.equal(isUnsafePath(value), expected);
  });
}

// ── validate.spec.ts › validateOperation: [name, op, expected ('sentence' | null)] ────────────────
const VALIDATE_CASES = [
  ["unity.command screenshot {output:'/tmp/a.png'} → a sentence", command('screenshot', { output: '/tmp/a.png' }), 'sentence'],
  ["{output:'.bridge/out/a.png'} → null", command('screenshot', { output: '.bridge/out/a.png' }), null],
  ["{target:'/Directional Light'} (not a path param) → null", command('set_transform', { target: '/Directional Light' }), null],
  ...['yes', 'project-path', 'non-interactive', 'result-only', 'detach', 'project'].map((key) => [
    `reserved param key ${key} → sentence`,
    command('set_transform', { [key]: true }),
    'sentence',
  ]),
  ...['--yes', '1abc', 'a b', 'x'.repeat(65)].map((key) => [
    `invalid param key ${key} → sentence`,
    command('set_transform', { [key]: 1 }),
    'sentence',
  ]),
  ["{format:'yaml', timeout:5} (real command params) → null", command('get_serialized_fields', { format: 'yaml', timeout: 5 }), null],
  ['unity.capture 2048 → sentence', { kind: 'unity.capture', view: 'game', width: 2048, height: 512 }, 'sentence'],
  ["unity.script entry 'Build' (no dot) → sentence", { kind: 'unity.script', source: 'class A {}', entry: 'Build' }, 'sentence'],
  ['unity.project open with no name → sentence', { kind: 'unity.project', action: 'open' }, 'sentence'],
  ['unity.project create with no name → sentence', { kind: 'unity.project', action: 'create' }, 'sentence'],
  ["unity.project open '../x' → sentence", { kind: 'unity.project', action: 'open', name: '../x' }, 'sentence'],
  ["unity.project create '../x' → sentence", { kind: 'unity.project', action: 'create', name: '../x' }, 'sentence'],
  ["unity.project create 'a..b' → sentence", { kind: 'unity.project', action: 'create', name: 'a..b' }, 'sentence'],
  ["unity.project create 'x.' (trailing dot) → sentence", { kind: 'unity.project', action: 'create', name: 'x.' }, 'sentence'],
  ["unity.project create 'Real ' (trailing space) → sentence", { kind: 'unity.project', action: 'create', name: 'Real ' }, 'sentence'],
  ["unity.project open 'My Game' → null", { kind: 'unity.project', action: 'open', name: 'My Game' }, null],
  ["unity.project create 'My Game' → null", { kind: 'unity.project', action: 'create', name: 'My Game' }, null],
  ["unity.project create 'Level_01-v2.0a' → null", { kind: 'unity.project', action: 'create', name: 'Level_01-v2.0a' }, null],
  ["unity.project list → null", { kind: 'unity.project', action: 'list' }, null],
  ["unity.project list with name '../ignored' → null", { kind: 'unity.project', action: 'list', name: '../ignored' }, null],
  ["unity.project open 'Archive/Kart' → null", { kind: 'unity.project', action: 'open', name: 'Archive/Kart' }, null],
  ["unity.project create 'Archive/Kart' → sentence", { kind: 'unity.project', action: 'create', name: 'Archive/Kart' }, 'sentence'],
  ["unity.project open 'A/../Kart' → sentence", { kind: 'unity.project', action: 'open', name: 'A/../Kart' }, 'sentence'],
  ["unity.project open 'a/b/c' → sentence", { kind: 'unity.project', action: 'open', name: 'a/b/c' }, 'sentence'],
  ["unity.project action 'delete' → sentence", { kind: 'unity.project', action: 'delete' }, 'sentence'],
  // plan T2 — the blender.* kinds
  ['blender.setup install → null', { kind: 'blender.setup', action: 'install' }, null],
  ['blender.setup update replaceUserInstall true → null', { kind: 'blender.setup', action: 'update', replaceUserInstall: true }, null],
  ["blender.setup action 'wipe' → sentence", { kind: 'blender.setup', action: 'wipe' }, 'sentence'],
  ["blender.setup replaceUserInstall 'yes' → sentence", { kind: 'blender.setup', action: 'update', replaceUserInstall: 'yes' }, 'sentence'],
  ['blender.project list → null', { kind: 'blender.project', action: 'list' }, null],
  ["blender.project create 'Kart' → null", { kind: 'blender.project', action: 'create', name: 'Kart' }, null],
  ['blender.project create with no name → sentence', { kind: 'blender.project', action: 'create' }, 'sentence'],
  ["blender.project select '../x' → sentence", { kind: 'blender.project', action: 'select', name: '../x' }, 'sentence'],
  ["blender.project create 'My Kart' (space) → sentence", { kind: 'blender.project', action: 'create', name: 'My Kart' }, 'sentence'],
  ["blender.project adopt '1Kart' (digit first) → sentence", { kind: 'blender.project', action: 'adopt', name: '1Kart' }, 'sentence'],
  ["blender.project action 'delete' → sentence", { kind: 'blender.project', action: 'delete' }, 'sentence'],
  ['blender.serve start → null', { kind: 'blender.serve', action: 'start' }, null],
  ["blender.serve action 'restart' → sentence", { kind: 'blender.serve', action: 'restart' }, 'sentence'],
  ["blender.script outputs ['../x.glb'] → sentence", { kind: 'blender.script', source: 'x', inputs: [], outputs: ['../x.glb'], timeoutSeconds: 60 }, 'sentence'],
  ["blender.script outputs ['export/Kart.glb'] → null", { kind: 'blender.script', source: 'x', inputs: [], outputs: ['export/Kart.glb'], timeoutSeconds: 60 }, null],
];

for (const [name, op, expected] of VALIDATE_CASES) {
  test(`validateOperation: ${name}`, () => {
    const result = validateOperation(op);
    if (expected === null) assert.equal(result, null);
    else {
      assert.equal(typeof result, 'string');
      assert.ok(result.length > 10);
    }
  });
}

// ── the exact unity_project sentences (identical in the app's validate.ts) ──────────────────────
test('validateOperation: unity_project sentences are the shared ones', () => {
  assert.equal(validateOperation({ kind: 'unity.project', action: 'delete' }), 'unity_project action must be list, open or create.');
  assert.equal(validateOperation({ kind: 'unity.project', action: 'create' }), 'unity_project needs a project name for create.');
  assert.equal(
    validateOperation({ kind: 'unity.project', action: 'create', name: 'a/b' }),
    'The Unity project name "a/b" is not valid — use letters, numbers, spaces, dots, dashes or underscores.'
  );
});

test('validateOperation: the blender_* sentences are the shared ones', () => {
  assert.equal(validateOperation({ kind: 'blender.setup', action: 'wipe' }), 'blender_setup action must be status, install, update or remove.');
  assert.equal(validateOperation({ kind: 'blender.setup', action: 'update', replaceUserInstall: 'yes' }), 'blender_setup replaceUserInstall must be true or false.');
  assert.equal(validateOperation({ kind: 'blender.project', action: 'delete' }), 'blender_project action must be list, create, adopt or select.');
  assert.equal(
    validateOperation({ kind: 'blender.project', action: 'create', name: 'My Kart' }),
    'The Blender project name "My Kart" is not valid — start with a letter, then use at most 19 letters or digits.'
  );
  assert.equal(validateOperation({ kind: 'blender.serve', action: 'restart' }), 'blender_serve action must be start, stop or status.');
  assert.equal(
    validateOperation({ kind: 'blender.script', source: 'x', inputs: [], outputs: ['../x.glb'], timeoutSeconds: 60 }),
    'outputs contains "../x.glb" — use a project-relative path (no leading /, \\, ~, drive letter or "..").'
  );
});

// headless-unreal-control T2 — the Shared contract's validation sentences (identical in the app's validate.ts)
test('validateOperation: the headless Unreal sentences are the shared ones', () => {
  const level = { level: '/Game/Maps/Lvl_Arena' };
  assert.equal(validateOperation({ kind: 'unreal.project', action: 'delete' }), 'unreal_project action must be list, status, create, open, adopt, origins, build_level or run_script.');
  const needsLevel = 'unreal_project build_level needs a scene object whose "level" is a /Game/ path, e.g. "/Game/Maps/Lvl_Arena".';
  assert.equal(validateOperation({ kind: 'unreal.project', action: 'build_level' }), needsLevel);
  assert.equal(validateOperation({ kind: 'unreal.project', action: 'build_level', scene: { level: '/Engine/Maps/X' } }), needsLevel);
  assert.equal(validateOperation({ kind: 'unreal.project', action: 'build_level', scene: [level] }), needsLevel);
  assert.equal(validateOperation({ kind: 'unreal.project', action: 'build_level', scene: { ...level, mode: 'merge' } }), 'unreal_project build_level scene mode must be replace or edit.');
  assert.equal(
    validateOperation({ kind: 'unreal.project', action: 'build_level', scene: { ...level, notes: 'x'.repeat(200_000) } }),
    'unreal_project build_level scene must be at most 200000 characters of JSON.'
  );
  assert.equal(validateOperation({ kind: 'unreal.project', action: 'build_level', scene: { ...level, mode: 'edit' }, overwrite: true }), null);
  assert.equal(validateOperation({ kind: 'unreal.project', action: 'run_script', source: '' }), 'The script source is empty — pass the full script text.');
  assert.equal(validateOperation({ kind: 'unreal.project', action: 'run_script', source: 'x'.repeat(200_001) }), 'The script source is 200001 characters; the limit is 200000.');
  const timeoutSentence = 'The Unreal script timeoutSeconds must be a whole number between 10 and 3600.';
  for (const timeoutSeconds of [9, 3601, 12.5, '60']) {
    assert.equal(validateOperation({ kind: 'unreal.project', action: 'run_script', source: 'print(1)', timeoutSeconds }), timeoutSentence, String(timeoutSeconds));
  }
  assert.equal(validateOperation({ kind: 'unreal.project', action: 'run_script', source: 'print(1)', timeoutSeconds: 600 }), null);
  assert.equal(validateOperation({ kind: 'unreal.editor', action: 'restart' }), 'unreal_editor action must be status, start, stop, switch or takeover.');
  assert.equal(validateOperation({ kind: 'unreal.editor', action: 'start', window: 'fullscreen' }), 'unreal_editor window must be hidden or visible.');
  assert.equal(validateOperation({ kind: 'unreal.editor', action: 'switch', window: 'fullscreen' }), 'unreal_editor window must be hidden or visible.');
  assert.equal(validateOperation({ kind: 'unreal.editor', action: 'switch' }), 'unreal_editor switch needs window "hidden" or "visible".');
  assert.equal(validateOperation({ kind: 'unreal.editor', action: 'start' }), null);
  assert.equal(validateOperation({ kind: 'unreal.editor', action: 'takeover', path: 'Game/Game.uproject' }), 'unreal_editor takeover path must be the absolute path of a .uproject file.');
  assert.equal(validateOperation({ kind: 'unreal.editor', action: 'takeover', path: '/Users/me/Game/Config' }), 'unreal_editor takeover path must be the absolute path of a .uproject file.');
  const nameSentence = 'unreal_editor takeover name must be the project name the bridge status lists.';
  for (const name of ['', 'a'.repeat(65), 'Games/Game', 'Games\\Game']) {
    assert.equal(validateOperation({ kind: 'unreal.editor', action: 'takeover', name }), nameSentence, name);
  }
  assert.equal(validateOperation({ kind: 'unreal.editor', action: 'takeover', name: 'AgentDemo', path: 'C:\\Games\\AgentDemo\\AgentDemo.uproject' }), null);
});

test('isLongOperation: the headless Unreal actions and the editor start, switch and takeover are long', () => {
  assert.equal(isLongOperation({ kind: 'unreal.project', action: 'build_level', scene: { level: '/Game/Maps/Lvl_Arena' } }), true);
  assert.equal(isLongOperation({ kind: 'unreal.project', action: 'run_script', source: 'print(1)' }), true);
  assert.equal(isLongOperation({ kind: 'unreal.project', action: 'create', name: 'Game' }), true);
  assert.equal(isLongOperation({ kind: 'unreal.project', action: 'adopt', path: '/a/A.uproject' }), true);
  assert.equal(isLongOperation({ kind: 'unreal.project', action: 'status' }), false);
  for (const action of ['start', 'switch', 'takeover']) assert.equal(isLongOperation({ kind: 'unreal.editor', action }), true, action);
  for (const action of ['status', 'stop']) assert.equal(isLongOperation({ kind: 'unreal.editor', action }), false, action);
});

test('isLongOperation: blender.setup install and update are long, status and remove are not', () => {
  assert.equal(isLongOperation({ kind: 'blender.setup', action: 'install' }), true);
  assert.equal(isLongOperation({ kind: 'blender.setup', action: 'update' }), true);
  assert.equal(isLongOperation({ kind: 'blender.setup', action: 'status' }), false);
  assert.equal(isLongOperation({ kind: 'blender.setup', action: 'remove' }), false);
});

test('isLongOperation: unity.project create and open are long, list is not', () => {
  assert.equal(isLongOperation({ kind: 'unity.project', action: 'create', name: 'A' }), true);
  assert.equal(isLongOperation({ kind: 'unity.project', action: 'open', name: 'A' }), true);
  assert.equal(isLongOperation({ kind: 'unity.project', action: 'list' }), false);
});

// ── validate.spec.ts › capText ────────────────────────────────────────────────────────────────────
test('capText: 25_000 chars → starts with the truncation notice and ends with the last char', () => {
  const capped = capText('a'.repeat(24_999) + 'Z');
  assert.ok(capped.startsWith('…(earlier output truncated)'));
  assert.ok(capped.endsWith('Z'));
});

// ── Helper-only cases (not in the app specs; the rule itself is the app's) ───────────────────────
test('a nested batch is never unwrapped → consent', () => {
  const op = command('batch', { commands: [{ name: 'batch', params: { commands: [{ name: 'get_x' }] } }] });
  assert.equal(classifyOperation(op).tier, 'consent');
});

test('unity_project open accepts "<folder>/<name>" (D55); create and traversal never do', () => {
  assert.equal(validateOperation({ kind: 'unity.project', action: 'open', name: 'Archive/Kart' }), null);
  assert.notEqual(validateOperation({ kind: 'unity.project', action: 'create', name: 'Archive/Kart' }), null);
  assert.notEqual(validateOperation({ kind: 'unity.project', action: 'open', name: '../Kart' }), null);
  assert.notEqual(validateOperation({ kind: 'unity.project', action: 'open', name: 'A/../Kart' }), null);
  assert.notEqual(validateOperation({ kind: 'unity.project', action: 'open', name: 'a/b/c' }), null);
});
