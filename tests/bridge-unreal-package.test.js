'use strict';

/**
 * `unreal.package`: the quick package is one Development build and the release one Shipping build, both with desktop
 * textures only. Phones are a choice: `mobile` merges a second, phone texture set into a Shipping build, and is refused when
 * that set is missing.
 * The engine is a stub that records its commands; nothing is built.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { packageCompanionProject, packageSteps } = require('../lib/bridge/unreal/package');
const { parseUnrealArgs, operationFor } = require('../lib/bridge/unreal/local-cli');

/** The tag the engine writes into a page with both texture sets. */
const BOTH_SETS_PAGE = '<meta name="ue-texture-sets" content="bc=texture-compression-bc;astc=texture-compression-astc">';

/**
 * A project folder with one level and a clean target receipt, removed after the test.
 * @param {import('node:test').TestContext} t
 * @returns {{ name: string, root: string, uproject: string }}
 */
function makeProject(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-unreal package-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const folder of ['Config', 'Content/Maps', 'Binaries/Wasm']) fs.mkdirSync(path.join(root, folder), { recursive: true });
  fs.writeFileSync(path.join(root, 'Content/Maps/Lvl_Start.umap'), '');
  fs.writeFileSync(path.join(root, 'Binaries/Wasm/Game.target'), JSON.stringify({ BuildPlugins: ['UnrealToolkit'] }));
  return { name: 'Game', root, uproject: path.join(root, 'Game.uproject') };
}

/**
 * Packages the project with a stub engine whose last command writes `page` as the export's index.html.
 * @param {ReturnType<typeof makeProject>} project @param {{ release?: boolean, mobile?: boolean }} kind @param {string} page @param {number} [failAt] - The command that fails, from 1.
 */
async function runPackage(project, kind, page, failAt) {
  /** @type {string[][]} */
  const commands = [];
  const result = await packageCompanionProject({
    project: /** @type {any} */ (project),
    engine: /** @type {any} */ ({ root: '/engine', version: '5.9.0', hasWasmPlatform: true }),
    ...kind,
    platform: 'darwin',
    env: { WASM_EMSDK_ROOT: '/emsdk' },
    runEngine: async (_file, args) => {
      if (args[0] !== 'BuildCookRun') return { code: 0, timedOut: false, aborted: false, tail: [] };
      commands.push(args);
      if (commands.length === failAt) return { code: 1, timedOut: false, aborted: false, tail: ['Error: the cook failed'] };
      if (args.includes('-archive')) {
        fs.mkdirSync(path.join(project.root, 'Export/Wasm'), { recursive: true });
        fs.writeFileSync(path.join(project.root, 'Export/Wasm/index.html'), page);
      }
      return { code: 0, timedOut: false, aborted: false, tail: [] };
    },
  });
  return { result, commands };
}

test('the quick package is one Development build and names the switches for publishing and phones', async (t) => {
  const { result, commands } = await runPackage(makeProject(t), {}, '');
  assert.equal(result.ok, true, result.text);
  assert.equal(commands.length, 1);
  assert.ok(commands[0].includes('-clientconfig=Development') && commands[0].includes('-build') && commands[0].includes('-archive'));
  assert.match(result.text, /computers, for testing/);
  assert.match(result.text, /--release/);
  assert.match(result.text, /--mobile/);
});

test('a release is one Shipping build with desktop textures: phones are not added unless asked', async (t) => {
  const { result, commands } = await runPackage(makeProject(t), { release: true }, '');
  assert.equal(result.ok, true, result.text);
  assert.equal(commands.length, 1);
  assert.ok(commands[0].includes('-clientconfig=Shipping') && commands[0].includes('-archive'));
  assert.ok(!commands[0].some((arg) => /^-(cookflavor|WasmAddTextureSet|WasmNoBrotli)/.test(arg)));
  assert.match(result.text, /Devices: computers\..*--mobile/);
});

test('mobile: builds once, cooks both texture sets as Shipping and merges them', async (t) => {
  const project = makeProject(t);
  const { result, commands } = await runPackage(project, { mobile: true }, BOTH_SETS_PAGE);
  assert.equal(result.ok, true, result.text);
  assert.equal(commands.length, 3);
  const [desktop, phone, merge] = commands;
  assert.ok(commands.every((args) => args.includes('-clientconfig=Shipping') && args.includes('-platform=Wasm')));
  assert.ok(desktop.includes('-build') && desktop.includes('-cook') && !desktop.some((arg) => arg.startsWith('-cookflavor')));
  assert.ok(phone.includes('-skipbuild') && phone.includes('-cook') && phone.includes('-cookflavor=ASTC'));
  assert.ok(merge.includes('-skipbuild') && merge.includes('-skipcook') && merge.includes('-archive'));
  assert.ok(merge.includes(`-WasmAddTextureSet=${path.join(project.root, 'Saved/StagedBuilds/Wasm_ASTC')}`));
  assert.ok(!desktop.includes('-archive') && !phone.includes('-archive'));
  assert.ok(desktop.includes('-WasmNoBrotli') && phone.includes('-WasmNoBrotli') && !merge.includes('-WasmNoBrotli'), 'only the published site is compressed');
  assert.match(result.text, /computers, phones and tablets/);
});

test('mobile: stops at the step that fails, and is refused when the page has no phone textures', async (t) => {
  const failed = await runPackage(makeProject(t), { mobile: true }, BOTH_SETS_PAGE, 2);
  assert.equal(failed.result.ok, false);
  assert.equal(failed.commands.length, 2);
  assert.match(failed.result.text, /the cook failed/);
  const desktopOnly = await runPackage(makeProject(t), { mobile: true }, '<meta name="ue-texture-formats" content="texture-compression-bc">');
  assert.equal(desktopOnly.result.ok, false);
  assert.match(desktopOnly.result.text, /no phone texture set/);
});

test('the phone set is found under Windows paths too', () => {
  const steps = packageSteps({ uproject: 'C:\\My Games\\Game.uproject', root: 'C:\\My Games', gameFolder: 'C:\\My Games\\Export\\Wasm', release: false, mobile: true, platform: 'win32' });
  assert.ok(steps[2].args.includes('-WasmAddTextureSet=C:\\My Games\\Saved\\StagedBuilds\\Wasm_ASTC'));
});

test('codewrx unreal package takes --release and --mobile', () => {
  assert.deepEqual(operationFor(parseUnrealArgs(['package', '--release'])), { op: { kind: 'unreal.package', release: true } });
  assert.deepEqual(operationFor(parseUnrealArgs(['package', '--mobile'])), { op: { kind: 'unreal.package', mobile: true } });
  assert.deepEqual(operationFor(parseUnrealArgs(['package'])), { op: { kind: 'unreal.package' } });
});

test('the hello tells the App Builder that release and mobile are known here', () => {
  const { unrealHelloFields } = require('../lib/bridge/cli');
  assert.equal(unrealHelloFields({ engines: () => [], platform: 'darwin' }).unrealPackageOptions, true);
});

test('release and mobile must be true or false', () => {
  const { validateOperation } = require('../lib/bridge/policy');
  const op = { kind: 'unreal.package', target: { engine: 'unreal', project: 'Arena' } };
  assert.equal(validateOperation({ ...op, release: true, mobile: false }), null);
  assert.equal(validateOperation({ ...op, release: 'yes' }), 'unreal_package release must be true or false.');
  assert.equal(validateOperation({ ...op, mobile: 1 }), 'unreal_package mobile must be true or false.');
});
