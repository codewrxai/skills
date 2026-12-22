'use strict';

/**
 * `codewrx doctor`'s bridge line: which Unity CLI and Blender this computer has. The checks are informational, so a
 * crash in one is swallowed; these tests make sure it cannot pass for "not found", or hide the other check.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { doctor } = require('../lib/doctor');
const { toolLines } = require('../lib/doctor-tools');

const POSIX_ONLY = { skip: process.platform === 'win32' ? 'the fake tools are shell scripts' : false };

/** A home folder of its own for the test, with nothing on PATH but the system's basic tools. */
function scratchHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-doctor-bridge-'));
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH, BLENDER: process.env.BLENDER };
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.env.PATH = '/usr/bin:/bin';
  delete process.env.BLENDER;
  return home;
}

function fakeTool(file, versionLine) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\necho "${versionLine}"\n`, { mode: 0o755 });
  return file;
}

const bridgeOf = (home, extra = {}) =>
  doctor({ mode: 'project', projectRoot: home, skills: false, persona: false, ...extra }).bridge;

test('doctor finds an installed Unity CLI and Blender', POSIX_ONLY, (t) => {
  const home = scratchHome(t);
  fakeTool(path.join(home, '.unity', 'bin', 'unity'), '1.2.3');
  process.env.BLENDER = fakeTool(path.join(home, 'tools', 'blender'), 'Blender 5.3.0');
  const bridge = bridgeOf(home);
  assert.equal(bridge.unityCli, true);
  assert.equal(bridge.blender.path, process.env.BLENDER);
  assert.equal(bridge.blender.version, '5.3.0');
  assert.equal(bridge.blender.usable, true);
});

test('doctor still finds Blender when there is no Unity CLI', POSIX_ONLY, (t) => {
  const home = scratchHome(t);
  process.env.BLENDER = fakeTool(path.join(home, 'tools', 'blender'), 'Blender 5.3.0');
  const bridge = bridgeOf(home);
  assert.equal(bridge.unityCli, false);
  assert.equal(bridge.blender.version, '5.3.0');
});

test('one failing check never hides the other, and never fails the doctor', POSIX_ONLY, (t) => {
  const home = scratchHome(t);
  const boom = () => {
    throw new Error('boom');
  };
  const blender = { path: '/fake/blender', version: '5.3.0', usable: true, managed: false };
  const withoutUnity = bridgeOf(home, { findUnityCli: boom, discoverUnrealEngines: boom, discoverBlender: () => blender });
  assert.equal(withoutUnity.unityCli, false);
  assert.deepEqual(withoutUnity.blender, blender);
  assert.deepEqual(withoutUnity.failedChecks, ['unity', 'unreal']);
  const lines = toolLines(withoutUnity).join('\n');
  assert.match(lines, /unity +could not be checked/);
  assert.match(lines, /unreal +could not be checked/);
  assert.doesNotMatch(lines, /not found/, 'a crashed check is never reported as a missing tool');

  const withoutBlender = bridgeOf(home, { findUnityCli: () => ({ path: '/fake/unity', version: '1' }), discoverBlender: boom });
  assert.equal(withoutBlender.unityCli, true);
  assert.equal(withoutBlender.blender, null);
});

const REPORT = { unityCli: true, unityCliVersion: '1.4.0', unityEditors: [{ version: '6000.7.1f1', web: true }], unrealEngines: [], blender: null, failedChecks: [] };
const ENGINE = { root: '/Epic/UE_5.9', version: '5.9.0', association: '5.9', usable: true, hasWasmPlatform: true, hasMcpPlugin: true, hasToolsets: true };
const linesOf = (changes = {}) => toolLines({ ...REPORT, ...changes });

test('the tool lines name every editor and engine, and the next step for what is missing', () => {
  assert.deepEqual(linesOf(), [
    '  unity   command-line tool 1.4.0; editors: 6000.7.1f1 (web builds)',
    '  unreal  not found — install Unreal Engine 5.9 or newer from the Epic Games Launcher',
    '  blender not found — run codewrx blender install (5.3 or newer)',
  ]);
  assert.match(linesOf({ unityCli: false, unityEditors: null })[1], /→ Install it: .*unity\.com\/install/);
  assert.match(linesOf({ unityEditors: [] }).join('\n'), /no editor installed\n.*Unity Hub/);
  assert.match(linesOf({ unityEditors: null })[0], /editors could not be checked/);
  assert.match(linesOf({ unityEditors: [{ version: '6000.7.1f1', web: false }] })[1], /→ .*lacks Web Build Support/);
  assert.match(linesOf({ unityEditors: [{ version: '2022.3.33f1', web: true }] })[1], /→ .*too old/);
});

test('the Unreal line tells ready, no web packaging and too old apart', () => {
  const unreal = (engine) => linesOf({ unrealEngines: [{ ...ENGINE, ...engine }] }).slice(1, -1);
  assert.deepEqual(unreal({}), ['  unreal  5.9.0 at /Epic/UE_5.9 (usable, web builds)']);
  assert.match(unreal({ hasWasmPlatform: false }).join('\n'), /no web builds\)\n.*tick Wasm/);
  assert.match(unreal({ usable: false, reason: 'Unreal Engine 5.8 is too old' }).join('\n'), /not usable\)\n.*too old/);
});
