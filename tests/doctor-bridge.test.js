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
  const withoutUnity = bridgeOf(home, { findUnityCli: boom, discoverBlender: () => blender });
  assert.equal(withoutUnity.unityCli, false);
  assert.deepEqual(withoutUnity.blender, blender);

  const withoutBlender = bridgeOf(home, { findUnityCli: () => ({ path: '/fake/unity', version: '1' }), discoverBlender: boom });
  assert.equal(withoutBlender.unityCli, true);
  assert.equal(withoutBlender.blender, null);
});
