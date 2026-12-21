'use strict';

// These cases MUST stay equal to the App Builder's `app/lib/bridge/tiers.spec.ts`,
// `app/lib/bridge/validate.spec.ts`, `app/lib/bridge/pricing.spec.ts` and `unity-command-names.spec.ts` (D3): the
// two copies of the policy are pinned by the same named cases. Change both spec files and this table together.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyOperation, isUnsafePath, validateOperation, isLongOperation, capText, targetEnginesOf } = require('../lib/bridge/policy');

/** @param {string} name @param {Record<string, unknown>} [params] */
const command = (name, params = {}) => ({ kind: 'unity.command', name, params });
/** A `job batch` of the given operations. @param {unknown[]} operations */
const jobBatch = (operations) => command('job batch', { operations });
/** The operation in the project it names: the first engine it can run in, project "Kart". @param {any} op */
const targeted = (op) => {
  const [engine] = targetEnginesOf(op);
  return engine ? { target: { engine, project: 'Kart' }, ...op } : op;
};
/** Validates an operation that names its project. @param {any} op */
const validateTargeted = (op) => validateOperation(targeted(op));
/** @param {...string} args */
const cli = (...args) => ({ kind: 'unity.cli', args });

const UNRECOGNISED = 'unrecognised command — asking first';
const INVALID_NAME = 'The command name must be a lower-case Unity command name such as "gameobject set_transform" — call unity_list_commands to see them.';

// ── tiers.spec.ts › classifyOperation (tier), named cases 1–39: [title, op, expected tier, exact reason?] ──
const UNITY_COMMAND_TIER_CASES = [
  ['editor status → allowed', command('editor status'), 'allowed'],
  ['gameobject find → allowed', command('gameobject find'), 'allowed'],
  ['capture game_view → allowed', command('capture game_view'), 'allowed'],
  ['bt export_level → allowed', command('bt export_level'), 'allowed'],
  ['legacy bt_export_level → allowed', command('bt_export_level'), 'allowed'],
  ['legacy set_transform → allowed', command('set_transform'), 'allowed'],
  ['script run → scripts', command('script run'), 'scripts'],
  ['script eval → scripts', command('script eval'), 'scripts'],
  ['legacy eval → scripts', command('eval'), 'scripts'],
  ['legacy run_script → scripts', command('run_script'), 'scripts'],
  ['legacy run → scripts', command('run'), 'scripts'],
  ['gameobject delete → consent', command('gameobject delete'), 'consent'],
  ['asset move → consent', command('asset move'), 'consent'],
  ['lighting clear_bake → consent', command('lighting clear_bake'), 'consent'],
  ['package remove → consent', command('package remove'), 'consent'],
  ['editor invoke_menu → consent', command('editor invoke_menu'), 'consent'],
  ['editor quit → consent', command('editor quit'), 'consent'],
  ['build run → consent', command('build run'), 'consent'],
  ['asset set_import_settings → consent', command('asset set_import_settings'), 'consent'],
  ['settings.player set → consent', command('settings.player set'), 'consent'],
  ['lighting set_settings → consent', command('lighting set_settings'), 'consent'],
  ['bt deploy → consent', command('bt deploy'), 'consent'],
  ['bt automation → consent', command('bt automation'), 'consent'],
  ['legacy delete_gameobject → consent', command('delete_gameobject'), 'consent'],
  ['legacy menu → consent', command('menu'), 'consent'],
  ['legacy set_import_settings → consent', command('set_import_settings'), 'consent'],
  ['legacy bt_deploy → consent', command('bt_deploy'), 'consent'],
  ['unknown foo bar → consent with reason', command('foo bar'), 'consent', UNRECOGNISED],
  ['unknown legacy unknown_thing → consent with reason', command('unknown_thing'), 'consent', UNRECOGNISED],
  ['destructive verb in any group: widget delete_all → consent', command('widget delete_all'), 'consent'],
  [
    'job batch of [gameobject create, gameobject delete] → consent',
    jobBatch([{ command: 'gameobject create' }, { command: 'gameobject delete' }]),
    'consent',
  ],
  ['job batch of allowed commands → allowed (control)', jobBatch([{ command: 'gameobject create' }, { command: 'gameobject set_transform' }]), 'allowed'],
  ['job batch with legacy inner delete_gameobject → consent', jobBatch([{ command: 'create_gameobject' }, { command: 'delete_gameobject' }]), 'consent'],
  ['legacy batch with commands list → allowed', command('batch', { commands: [{ name: 'create_gameobject' }, { name: 'set_transform' }] }), 'allowed'],
  ['job batch with an inner script run → scripts', jobBatch([{ command: 'gameobject create' }, { command: 'script run' }]), 'scripts'],
  ['nested job batch → consent', jobBatch([{ command: 'job batch', params: { operations: [{ command: 'editor status' }] } }]), 'consent'],
  ['nested legacy batch → consent', jobBatch([{ command: 'batch' }]), 'consent'],
  ['job batch without operations → consent', command('job batch'), 'consent', 'a batch without an operations list — asking first'],
  ['job batch entry without a command name → consent', jobBatch([{ nope: 1 }]), 'consent', 'a batch entry without a command name — asking first'],
];

for (const [title, op, tier, reason] of UNITY_COMMAND_TIER_CASES) {
  test(title, () => {
    const decision = classifyOperation(op);
    assert.equal(decision.tier, tier);
    if (reason) assert.equal(decision.reason, reason);
  });
}

// ── tiers.spec.ts › classifyOperation, the other kinds: [name, op, expected tier, reason check?] ─────
const TIER_CASES = [
  ["unity.cli ['license','return'] → refused", cli('license', 'return'), 'refused'],
  ["['status'] → allowed", cli('status'), 'allowed'],
  ["['projects','info'] → allowed", cli('projects', 'info'), 'allowed'],
  ["['projects','clean'] → consent", cli('projects', 'clean'), 'consent'],
  ["unity.cli ['editors'] → allowed", cli('editors'), 'allowed'],
  ["unity.cli ['pipeline','editors'] → allowed", cli('pipeline', 'editors'), 'allowed'],
  ["unity.cli ['templates'] → allowed", cli('templates'), 'allowed'],
  ["unity.cli ['list'] → consent", cli('list'), 'consent'],
  ["unity.cli ['projects','new','--help'] → allowed", cli('projects', 'new', '--help'), 'allowed'],
  ["unity.cli ['license','return','-h'] → refused", cli('license', 'return', '-h'), 'refused'],
  ["unity.cli ['license','status'] → refused", cli('license', 'status'), 'refused'],
  ["unity.cli ['auth','logout'] → refused", cli('auth', 'logout'), 'refused'],
  ["unity.cli ['shell','--help'] → refused", cli('shell', '--help'), 'refused'],
  ["unity.cli ['version'] → allowed", cli('version'), 'allowed'],
  ["unity.cli ['changelog','--target','1.3.0'] → allowed", cli('changelog', '--target', '1.3.0'), 'allowed'],
  ["unity.cli ['commands','--compact'] → allowed", cli('commands', '--compact'), 'allowed'],
  ["unity.cli ['wait','ready'] → allowed", cli('wait', 'ready'), 'allowed'],
  ["unity.cli ['wait','operation'] → consent", cli('wait', 'operation'), 'consent'],
  ["unity.cli ['preflight'] → consent", cli('preflight'), 'consent'],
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

// ── validate.spec.ts › validateOperation (name check), named cases 40–50: [title, op, expected (exact | null)] ──
const NAME_CHECK_CASES = [
  ['grouped name editor status → valid', command('editor status'), null],
  ['dotted subgroup editor.playmode start → valid', command('editor.playmode start'), null],
  ['dotted subgroup animation.animator add_state → valid', command('animation.animator add_state'), null],
  ['legacy flat name delete_gameobject → valid', command('delete_gameobject'), null],
  ['two spaces editor  status → invalid name', command('editor  status'), INVALID_NAME],
  ['tab editor\\tstatus → invalid name', command('editor\tstatus'), INVALID_NAME],
  ['upper case Editor status → invalid name', command('Editor status'), INVALID_NAME],
  ['option smuggled editor status --yes → invalid name', command('editor status --yes'), INVALID_NAME],
  ['three words editor save all → invalid name', command('editor save all'), INVALID_NAME],
  ['65 characters → invalid name', command(`editor ${'a'.repeat(58)}`), INVALID_NAME],
  ['legacy param keys still valid: package_add {identifier} → valid', command('package_add', { identifier: 'com.unity.cinemachine' }), null],
  // control for case 49, shared with the App Builder's validate.spec.ts
  ['a 64-character grouped name is valid', command(`editor ${'a'.repeat(57)}`), null],
];

for (const [title, op, expected] of NAME_CHECK_CASES) {
  test(title, () => {
    assert.equal(validateTargeted(op), expected);
  });
}

// ── validate.spec.ts › validateOperation: [name, op, expected ('sentence' | null)] ────────────────
const VALIDATE_CASES = [
  ["unity.command capture game_view {'output-path':'/tmp/a.png'} → a sentence", command('capture game_view', { 'output-path': '/tmp/a.png' }), 'sentence'],
  ["{'output-path':'.bridge/out/a.png'} → null", command('capture game_view', { 'output-path': '.bridge/out/a.png' }), null],
  ["legacy screenshot {output:'/tmp/a.png'} → a sentence", command('screenshot', { output: '/tmp/a.png' }), 'sentence'],
  ["{target:'/Directional Light'} (not a path param) → null", command('gameobject set_transform', { target: '/Directional Light' }), null],
  ...['yes', 'project-path', 'non-interactive', 'result-only', 'detach', 'project'].map((key) => [
    `reserved param key ${key} → sentence`,
    command('gameobject set_transform', { [key]: true }),
    'sentence',
  ]),
  ...['--yes', '1abc', 'a b', 'x'.repeat(65)].map((key) => [
    `invalid param key ${key} → sentence`,
    command('gameobject set_transform', { [key]: 1 }),
    'sentence',
  ]),
  ["{format:'yaml', timeout:5} (real command params) → null", command('component get_fields', { format: 'yaml', timeout: 5 }), null],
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
  ["unity.project open 'a/b/c' (folders that share a name too) → null", { kind: 'unity.project', action: 'open', name: 'a/b/c' }, null],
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
    const result = validateTargeted(op);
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

test('validateOperation: babylonToolkit is true, false or absent on create, and ignored on list and open', () => {
  const createKart = { kind: 'unity.project', action: 'create', name: 'Kart' };
  for (const babylonToolkit of [undefined, true, false]) {
    assert.equal(validateOperation({ ...createKart, babylonToolkit }), null, String(babylonToolkit));
  }
  for (const babylonToolkit of ['false', 0, null, {}]) {
    assert.equal(validateOperation({ ...createKart, babylonToolkit }), 'babylonToolkit must be true or false.', String(babylonToolkit));
  }
  assert.equal(validateOperation({ ...createKart, name: 'a/b', babylonToolkit: 'no' }).startsWith('The Unity project name'), true, 'the name is checked first');
  assert.equal(validateOperation({ kind: 'unity.project', action: 'list', babylonToolkit: 'no' }), null);
  assert.equal(validateOperation({ kind: 'unity.project', action: 'open', name: 'Kart', babylonToolkit: 'no' }), null);
});

test('validateOperation: the blender_* sentences are the shared ones', () => {
  assert.equal(validateTargeted({ kind: 'blender.setup', action: 'wipe' }), 'blender_setup action must be status, install, update or remove.');
  assert.equal(validateTargeted({ kind: 'blender.setup', action: 'update', replaceUserInstall: 'yes' }), 'blender_setup replaceUserInstall must be true or false.');
  assert.equal(validateTargeted({ kind: 'blender.project', action: 'delete' }), 'blender_project action must be list, create, adopt or select.');
  assert.equal(
    validateTargeted({ kind: 'blender.project', action: 'create', name: 'My Kart' }),
    'The Blender project name "My Kart" is not valid — start with a letter, then use at most 19 letters or digits.'
  );
  assert.equal(validateTargeted({ kind: 'blender.serve', action: 'restart' }), 'blender_serve action must be start, stop or status.');
  assert.equal(
    validateTargeted({ kind: 'blender.script', source: 'x', inputs: [], outputs: ['../x.glb'], timeoutSeconds: 60 }),
    'outputs contains "../x.glb" — use a project-relative path (no leading /, \\, ~, drive letter or "..").'
  );
});

// headless-unreal-control T2 — the Shared contract's validation sentences (identical in the app's validate.ts)
test('validateOperation: the headless Unreal sentences are the shared ones', () => {
  const level = { level: '/Game/Maps/Lvl_Arena' };
  assert.equal(validateTargeted({ kind: 'unreal.project', action: 'delete' }), 'unreal_project action must be list, status, create, open, adopt, origins, build_level or run_script.');
  const needsLevel = 'unreal_project build_level needs a scene object whose "level" is a /Game/ path, e.g. "/Game/Maps/Lvl_Arena".';
  assert.equal(validateTargeted({ kind: 'unreal.project', action: 'build_level' }), needsLevel);
  assert.equal(validateTargeted({ kind: 'unreal.project', action: 'build_level', scene: { level: '/Engine/Maps/X' } }), needsLevel);
  assert.equal(validateTargeted({ kind: 'unreal.project', action: 'build_level', scene: [level] }), needsLevel);
  assert.equal(validateTargeted({ kind: 'unreal.project', action: 'build_level', scene: { ...level, mode: 'merge' } }), 'unreal_project build_level scene mode must be replace or edit.');
  assert.equal(
    validateTargeted({ kind: 'unreal.project', action: 'build_level', scene: { ...level, notes: 'x'.repeat(200_000) } }),
    'unreal_project build_level scene must be at most 200000 characters of JSON.'
  );
  assert.equal(validateTargeted({ kind: 'unreal.project', action: 'build_level', scene: { ...level, mode: 'edit' }, overwrite: true }), null);
  assert.equal(validateTargeted({ kind: 'unreal.project', action: 'run_script', source: '' }), 'The script source is empty — pass the full script text.');
  assert.equal(validateTargeted({ kind: 'unreal.project', action: 'run_script', source: 'x'.repeat(200_001) }), 'The script source is 200001 characters; the limit is 200000.');
  const timeoutSentence = 'The Unreal script timeoutSeconds must be a whole number between 10 and 3600.';
  for (const timeoutSeconds of [9, 3601, 12.5, '60']) {
    assert.equal(validateTargeted({ kind: 'unreal.project', action: 'run_script', source: 'print(1)', timeoutSeconds }), timeoutSentence, String(timeoutSeconds));
  }
  assert.equal(validateTargeted({ kind: 'unreal.project', action: 'run_script', source: 'print(1)', timeoutSeconds: 600 }), null);
  assert.equal(validateTargeted({ kind: 'unreal.editor', action: 'restart' }), 'unreal_editor action must be status, start, stop, switch or takeover.');
  assert.equal(validateTargeted({ kind: 'unreal.editor', action: 'start', window: 'fullscreen' }), 'unreal_editor window must be hidden or visible.');
  assert.equal(validateTargeted({ kind: 'unreal.editor', action: 'switch', window: 'fullscreen' }), 'unreal_editor window must be hidden or visible.');
  assert.equal(validateTargeted({ kind: 'unreal.editor', action: 'switch' }), 'unreal_editor switch needs window "hidden" or "visible".');
  assert.equal(validateTargeted({ kind: 'unreal.editor', action: 'start' }), null);
  assert.equal(validateTargeted({ kind: 'unreal.editor', action: 'takeover', path: 'Game/Game.uproject' }), 'unreal_editor takeover path must be the absolute path of a .uproject file.');
  assert.equal(validateTargeted({ kind: 'unreal.editor', action: 'takeover', path: '/Users/me/Game/Config' }), 'unreal_editor takeover path must be the absolute path of a .uproject file.');
  const nameSentence = 'unreal_editor takeover name must be the project name the bridge status lists.';
  for (const name of ['', 'a'.repeat(65), 'Games/Game', 'Games\\Game']) {
    assert.equal(validateTargeted({ kind: 'unreal.editor', action: 'takeover', name }), nameSentence, name);
  }
  assert.equal(validateTargeted({ kind: 'unreal.editor', action: 'takeover', name: 'AgentDemo', path: 'C:\\Games\\AgentDemo\\AgentDemo.uproject' }), null);
});

// ── pricing.spec.ts › isLongOperation, named cases 51–59: [title, op, expected long] ───────────────────
const LONG_CASES = [
  ['bt export_level → long', command('bt export_level'), true],
  ['legacy bt_export_level → long', command('bt_export_level'), true],
  ['lighting bake → long', command('lighting bake'), true],
  ['legacy bake_lighting → long', command('bake_lighting'), true],
  ['script run → long', command('script run'), true],
  ['test run → long', command('test run'), true],
  ['editor status → ordinary', command('editor status'), false],
  ['job batch with an inner bt export_level → long', jobBatch([{ command: 'gameobject create' }, { command: 'bt export_level' }]), true],
  ['job batch of ordinary commands → ordinary', jobBatch([{ command: 'gameobject create' }, { command: 'editor status' }]), false],
];

for (const [title, op, expected] of LONG_CASES) {
  test(title, () => {
    assert.equal(isLongOperation(op), expected);
  });
}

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
test('a project is opened by its name or "<folder>/<name>"; create takes a plain name, and traversal never passes', () => {
  assert.equal(validateOperation({ kind: 'unity.project', action: 'open', name: 'Archive/Kart' }), null);
  assert.notEqual(validateOperation({ kind: 'unity.project', action: 'create', name: 'Archive/Kart' }), null);
  assert.notEqual(validateOperation({ kind: 'unity.project', action: 'open', name: '../Kart' }), null);
  assert.notEqual(validateOperation({ kind: 'unity.project', action: 'open', name: 'A/../Kart' }), null);
  assert.equal(validateOperation({ kind: 'unity.project', action: 'open', name: 'Work/Archive/Kart' }), null);
});

// ── open-anywhere: the same rows as tiers.spec.ts › OPEN_ANYWHERE_TIER_CASES and validate.spec.ts ›
// OPEN_ANYWHERE_VALIDATE_CASES — change the three tables together ─────────────────────────────────

/** The sentence for a create `path` that may not be a parent folder. @param {string} toolName */
const createParentSentence = (toolName) =>
  `${toolName} create path must be the absolute path of the folder to create the project in — not a drive root or a home folder itself.`;

const OPEN_ANYWHERE_TIER_CASES = [
  ['unreal.project open by path → consent with reason', { kind: 'unreal.project', action: 'open', path: '/Volumes/Games/Arena/Arena.uproject' }, 'consent', 'opening an Unreal project outside its projects folder — asking first'],
  ['unreal.project open by name → allowed', { kind: 'unreal.project', action: 'open', name: 'Arena' }, 'allowed'],
  ['unreal.project create in a named folder → consent with reason', { kind: 'unreal.project', action: 'create', name: 'Arena', path: '/Volumes/Games' }, 'consent', 'creating a project in a folder you named — asking first'],
  ['unreal.project create by name → allowed', { kind: 'unreal.project', action: 'create', name: 'Arena' }, 'allowed'],
  ['unity.project open by path → consent with reason', { kind: 'unity.project', action: 'open', path: 'D:\\Games\\Racer' }, 'consent', 'opening a Unity project outside its projects folder — asking first'],
  ['unity.project open by name → allowed', { kind: 'unity.project', action: 'open', name: 'Racer' }, 'allowed'],
  ['unity.project create in a named folder → consent with reason', { kind: 'unity.project', action: 'create', name: 'Racer', path: '/Volumes/Games' }, 'consent', 'creating a project in a folder you named — asking first'],
  ['unity.project create by name → allowed', { kind: 'unity.project', action: 'create', name: 'Racer' }, 'allowed'],
  ['blender.project select by path → consent with reason', { kind: 'blender.project', action: 'select', path: '/Volumes/Art/Ship' }, 'consent', 'opening a Blender project outside its projects folder — asking first'],
  ['blender.project adopt by path → consent with reason', { kind: 'blender.project', action: 'adopt', path: '/Volumes/Art/Ship' }, 'consent', 'opening a Blender project outside its projects folder — asking first'],
  ['blender.project adopt by name → consent', { kind: 'blender.project', action: 'adopt', name: 'Ship' }, 'consent'],
  ['blender.project create in a named folder → consent with reason', { kind: 'blender.project', action: 'create', name: 'Ship', path: '/Volumes/Art' }, 'consent', 'creating a project in a folder you named — asking first'],
  ['blender.project select by name → allowed', { kind: 'blender.project', action: 'select', name: 'Ship' }, 'allowed'],
];

for (const [name, op, tier, reason] of OPEN_ANYWHERE_TIER_CASES) {
  test(`classifyOperation open-anywhere: ${name}`, () => {
    const decision = classifyOperation(op);
    assert.equal(decision.tier, tier);
    assert.equal(decision.reason, reason);
  });
}

const OPEN_ANYWHERE_VALIDATE_CASES = [
  ['unreal open by path', { kind: 'unreal.project', action: 'open', path: '/Volumes/Games/Arena/Arena.uproject' }, null],
  ['unreal open by a relative path', { kind: 'unreal.project', action: 'open', path: 'Arena/Arena.uproject' }, 'unreal_project open path must be the absolute path of a .uproject file.'],
  ['unreal open by a path with ..', { kind: 'unreal.project', action: 'open', path: '/Volumes/Games/../Arena.uproject' }, 'unreal_project open path must be the absolute path of a .uproject file.'],
  ['unreal open by a folder, not a .uproject', { kind: 'unreal.project', action: 'open', path: '/Volumes/Games/Arena' }, 'unreal_project open path must be the absolute path of a .uproject file.'],
  ['unreal create in a folder', { kind: 'unreal.project', action: 'create', name: 'Arena', path: 'C:\\Games' }, null],
  ['unreal create in the home folder', { kind: 'unreal.project', action: 'create', name: 'Arena', path: '/Users/me/' }, createParentSentence('unreal_project')],
  ['unreal create in a drive root', { kind: 'unreal.project', action: 'create', name: 'Arena', path: 'C:\\' }, createParentSentence('unreal_project')],
  ['unreal create in a path still needs a name', { kind: 'unreal.project', action: 'create', path: '/Volumes/Games' }, 'The Unreal project name "" is not valid — start with a letter, then use at most 19 letters or digits.'],
  ['unity open by path', { kind: 'unity.project', action: 'open', path: 'D:\\Games\\Racer' }, null],
  ['unity open by a home-relative path', { kind: 'unity.project', action: 'open', path: '~/Games/Racer' }, 'unity_project open path must be the absolute path of a Unity project folder.'],
  ['unity create in a folder', { kind: 'unity.project', action: 'create', name: 'Racer', path: '/Volumes/Games' }, null],
  ['unity create in a share root', { kind: 'unity.project', action: 'create', name: 'Racer', path: '\\\\server\\share' }, createParentSentence('unity_project')],
  ['unity create in /home', { kind: 'unity.project', action: 'create', name: 'Racer', path: '/home' }, createParentSentence('unity_project')],
  ['blender select by path', { kind: 'blender.project', action: 'select', path: '/Volumes/Art/Ship' }, null],
  ['blender adopt by a relative path', { kind: 'blender.project', action: 'adopt', path: 'Art/Ship' }, 'blender_project adopt path must be the absolute path of a project folder.'],
  ['blender create in a folder', { kind: 'blender.project', action: 'create', name: 'Ship', path: '/Volumes/Art' }, null],
  ['blender create in a home folder', { kind: 'blender.project', action: 'create', name: 'Ship', path: 'C:\\Users\\me' }, createParentSentence('blender_project')],
];

for (const [name, op, sentence] of OPEN_ANYWHERE_VALIDATE_CASES) {
  test(`validateOperation open-anywhere: ${name}`, () => {
    assert.equal(validateOperation(op), sentence);
  });
}

test('validateOperation open-anywhere: a path padded with ., .. or empty segments is refused for every engine, so it hides nothing', () => {
  const unityOpen = (/** @type {string} */ location) => validateOperation({ kind: 'unity.project', action: 'open', path: location });
  const refusal = 'unity_project open path must be the absolute path of a Unity project folder.';
  const padded = ['/Games/Kart/./Other', '/Games/Kart/././../Other', '/Games//Kart', '/Games/Kart//', '/Games/Kart/.', '//Games/Kart', '///Games', 'C:\\\\Games', 'C:\\Games\\.\\Kart', 'C:/Games//Kart', '\\\\server\\share\\\\Kart', '/'];
  for (const location of padded) assert.equal(unityOpen(location), refusal, location);
  for (const location of ['/Games/Kart', '/Games/Kart/', '/Games/.hidden/a..b/...', 'C:\\Games\\Kart\\', 'C:/Games/Kart', '\\\\server\\share\\Kart']) {
    assert.equal(unityOpen(location), null, location);
  }
  assert.notEqual(validateOperation({ kind: 'blender.project', action: 'select', path: '/Art/./Ship' }), null);
  assert.notEqual(validateOperation({ kind: 'unreal.project', action: 'adopt', path: '/Games/./Arena/Arena.uproject' }), null);
  assert.equal(validateOperation({ kind: 'unity.project', action: 'create', name: 'Kart', path: '//Users/me' }), createParentSentence('unity_project'));
});

// ── the project a job runs in (`target`) — the same rows as the app's validate.spec.ts ────────────────
const MISSING = 'This job does not say which project to run in — name the project, or open or create one first.';
const inProject = (engine, project = 'Kart') => ({ target: { engine, project } });
const SCRIPT = { kind: 'blender.script', source: 'x', inputs: [], outputs: [], timeoutSeconds: 60 };

const TARGET_CASES = [
  ['unity.list in a Unity project', { kind: 'unity.list', ...inProject('unity') }, null],
  ['unity.list in "<folder>/<name>"', { kind: 'unity.list', ...inProject('unity', 'Archive/Kart') }, null],
  ['unity.list without a target', { kind: 'unity.list' }, MISSING],
  ['devserver.status without a target', { kind: 'devserver.status' }, MISSING],
  ['unreal.package without a target', { kind: 'unreal.package' }, MISSING],
  ['unreal.project status without a target', { kind: 'unreal.project', action: 'status' }, MISSING],
  ['blender.serve without a target', { kind: 'blender.serve', action: 'start' }, MISSING],
  ['blender.script without a target', SCRIPT, MISSING],
  ['a target without a project', { kind: 'unity.list', target: { engine: 'unity' } }, MISSING],
  ['a target with an empty project', { kind: 'unity.list', ...inProject('unity', '') }, MISSING],
  ['a target with an unknown engine', { kind: 'unity.list', ...inProject('godot') }, MISSING],
  ['a target that is a name only', { kind: 'unity.list', target: 'Kart' }, MISSING],
  ['unity.list in a Blender project', { kind: 'unity.list', ...inProject('blender') }, 'This job runs in a Unity project, not in a Blender project.'],
  ['unreal.serve in a Unity project', { kind: 'unreal.serve', action: 'start', ...inProject('unity') }, 'This job runs in an Unreal project, not in a Unity project.'],
  ['unity.list in an Unreal project', { kind: 'unity.list', ...inProject('unreal') }, 'This job runs in a Unity project, not in an Unreal project.'],
  ['a path in the target', { kind: 'unity.list', ...inProject('unity', '/Users/me/Kart') }, 'There is no Unity project named "/Users/me/Kart" that the bridge knows — open it once by its path, or create it.'],
  ['a climbing path in the target', { kind: 'unreal.package', ...inProject('unreal', '../Arena') }, 'There is no Unreal project named "../Arena" that the bridge knows — open it once by its path, or create it.'],
  ['blender.script in a Unity project', { ...SCRIPT, ...inProject('unity') }, null],
  ['blender.script in an Unreal project', { ...SCRIPT, ...inProject('unreal') }, null],
  ['blender.script in a Blender project', { ...SCRIPT, ...inProject('blender') }, null],
  ['unity.cli without a target', cli('editors', 'list'), null],
  ['unity.cli in a Blender project', { ...cli('editors', 'list'), ...inProject('blender') }, 'This job runs in a Unity project, not in a Blender project.'],
  ['the jobs that find or add a project name none', { kind: 'unreal.project', action: 'list' }, null],
  ['unreal.editor takeover names an open editor instead', { kind: 'unreal.editor', action: 'takeover', name: 'Arena' }, null],
];

for (const [name, op, sentence] of TARGET_CASES) {
  test(`validateOperation target: ${name}`, () => {
    assert.equal(validateOperation(op), sentence);
  });
}
