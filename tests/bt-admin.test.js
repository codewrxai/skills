'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HELPER = path.join(__dirname, '..', 'skills', 'bt-admin', 'scripts', 'agents.mjs');
/** A time far enough back that no item counts as recently changed. */
const LONG_AGO = new Date('2026-01-01T00:00:00Z');

/**
 * Writes a file, creating its folders, and dates it long ago.
 * @param {string} root The project root.
 * @param {string} relativePath The file's path from the root.
 * @param {string} [text] Its contents.
 */
function writeOld(root, relativePath, text = 'x') {
  const file = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  fs.utimesSync(file, LONG_AGO, LONG_AGO);
}

/**
 * Builds a project whose .agents/ holds one item of every kind, plus another host's skill install.
 * @returns {string} The project root.
 */
function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-admin-'));
  const feature = (slug, data) => writeOld(root, `.agents/specs/${slug}/documents/${slug}_dashboard.js`, `window.FEATURE_DASHBOARD = ${JSON.stringify(data)};\n`);
  feature('kart-shadows', { status: 'complete', feature: { title: 'Kart Shadows' }, followUps: [] });
  feature('banner-fix', { status: 'complete', feature: { title: 'Banner Fix' }, followUps: [{ id: 'F1', title: 'still open' }, { id: 'F2', status: 'done' }] });
  feature('mute-toggle', { status: 'planned', feature: { title: 'Mute Toggle' } });
  writeOld(root, '.agents/specs/kart-shadows/dashboard.html', '<html></html>');
  writeOld(root, '.agents/specs/old-camera_plan.md', '# Old camera plan');
  writeOld(root, '.agents/specs/.gitkeep', '');
  writeOld(root, '.agents/recon/session-camera_recon.md', '# Session camera recon\n');
  writeOld(root, '.agents/recon/session-camera_guide.md', '# Guide');
  writeOld(root, '.agents/recon/session-camera_recon/shot.png', 'png');
  writeOld(root, '.agents/profile/race-start/data/progress.js', 'window.PROFILE_PROGRESS = {"status":"done","title":"Race start","fixes":[]};\n');
  writeOld(root, '.agents/gauntlet/neon-alley/progress.md', '# Gauntlet Progress\nRound: 12\n\n## Parts\n- [x] P1 A\n- [ ] P2 B\n');
  writeOld(root, '.agents/optimize/Level01/survey.md', '# survey');
  writeOld(root, '.agents/optimize/.qa-tools/gltf-stats.mjs', '');
  writeOld(root, '.agents/optimize/exporter-settings-undo.txt', 'settings');
  writeOld(root, '.agents/prototypes/01-neon/index.html', '<html></html>');
  writeOld(root, '.agents/prototypes/_directions.md', '# directions');
  writeOld(root, '.agents/tests/helper.test.js', '');
  writeOld(root, '.agents/skills/bt-spec/SKILL.md', 'installed skill');
  return root;
}

/**
 * Runs the helper in a project.
 * @param {string} root The project root.
 * @param {string[]} commandArguments The command and its arguments.
 * @returns {{ status: number, output: string }}
 */
function runHelper(root, commandArguments) {
  const result = spawnSync(process.execPath, [HELPER, ...commandArguments, '--project', root], { encoding: 'utf8' });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/**
 * Runs the helper from a folder, without --project, the way the slash command runs it from the session's folder.
 * @param {string} folder The working directory.
 * @param {string[]} commandArguments The command and its arguments.
 * @param {string} [home] The home folder to report, so a test can stand in its own.
 * @returns {{ status: number, output: string }}
 */
function runFrom(folder, commandArguments, home = os.homedir()) {
  const result = spawnSync(process.execPath, [HELPER, ...commandArguments], { cwd: folder, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/**
 * Reads the inventory as JSON.
 * @param {string} root The project root.
 * @returns {any}
 */
function scan(root) {
  const result = runHelper(root, ['scan', '--json']);
  assert.equal(result.status, 0, result.output);
  return JSON.parse(result.output);
}

test('scan finds one item per piece of work, of every kind, and lists what it does not manage', () => {
  const inventory = scan(makeProject());
  const ids = inventory.items.map((item) => item.id).sort();
  assert.deepEqual(ids, [
    'gauntlet/neon-alley', 'optimize/.qa-tools', 'optimize/Level01', 'optimize/exporter-settings-undo.txt',
    'profile/race-start', 'prototypes/01-neon', 'prototypes/_directions.md', 'recon/session-camera',
    'specs/banner-fix', 'specs/kart-shadows', 'specs/mute-toggle', 'specs/old-camera', 'tests',
  ]);
  const byId = Object.fromEntries(inventory.items.map((item) => [item.id, item]));
  assert.equal(byId['specs/kart-shadows'].title, 'Kart Shadows');
  assert.equal(byId['specs/kart-shadows'].open, 'specs/kart-shadows/dashboard.html');
  assert.equal(byId['specs/old-camera'].status, 'legacy');
  assert.equal(byId['recon/session-camera'].paths.length, 3);
  assert.equal(byId['recon/session-camera'].title, 'Session camera recon');
  assert.equal(byId['profile/race-start'].status, 'done');
  assert.deepEqual(byId['gauntlet/neon-alley'].notes, ['round 12', '1/2 parts passed']);
  assert.equal(byId['optimize/.qa-tools'].kind, 'cache');
  assert.match(byId['specs/banner-fix'].guard, /1 open follow-up would be lost/);
  assert.match(byId['optimize/exporter-settings-undo.txt'].guard, /restores the exporter settings/);
  assert.deepEqual(inventory.unmanaged.map((entry) => entry.path), ['skills/']);
});

test('clean is a dry run without --yes, and a filter never picks a guarded item', () => {
  const root = makeProject();
  const dryRun = runHelper(root, ['clean', '--kind', 'feature', '--status', 'complete']);
  assert.equal(dryRun.status, 0, dryRun.output);
  assert.match(dryRun.output, /dry run in .*\.agents, nothing deleted/);
  assert.match(dryRun.output, /clean --kind feature --status complete --project ".*" --yes/, 'the confirming command names the project');
  assert.match(dryRun.output, /DELETE specs\/kart-shadows/);
  assert.match(dryRun.output, /SKIP {3}specs\/banner-fix .*open follow-up/);
  assert.ok(fs.existsSync(path.join(root, '.agents/specs/kart-shadows')));

  const deleted = runHelper(root, ['clean', '--kind', 'feature', '--status', 'complete', '--yes']);
  assert.equal(deleted.status, 0, deleted.output);
  assert.ok(!fs.existsSync(path.join(root, '.agents/specs/kart-shadows')));
  assert.ok(fs.existsSync(path.join(root, '.agents/specs/banner-fix')));
  assert.ok(fs.existsSync(path.join(root, '.agents/specs/.gitkeep')));
  assert.ok(fs.existsSync(path.join(root, '.agents/recon/.gitkeep')), 'the default folders keep their .gitkeep');
});

test('a guarded item is deleted only when named with --force', () => {
  const root = makeProject();
  const refused = runHelper(root, ['clean', 'specs/banner-fix', '--yes']);
  assert.match(refused.output, /SKIP .*--force/);
  assert.ok(fs.existsSync(path.join(root, '.agents/specs/banner-fix')));
  const forced = runHelper(root, ['clean', '@.agents/specs/banner-fix/', '--force', '--yes']);
  assert.equal(forced.status, 0, forced.output);
  assert.ok(!fs.existsSync(path.join(root, '.agents/specs/banner-fix')));
});

test('a recon is deleted with its guide and screenshots, and --all spares guarded and unmanaged entries', () => {
  const root = makeProject();
  assert.equal(runHelper(root, ['clean', 'recon/session-camera_recon.md', '--yes']).status, 0);
  assert.deepEqual(fs.readdirSync(path.join(root, '.agents/recon')), ['.gitkeep']);
  const everything = runHelper(root, ['clean', '--all', '--yes']);
  assert.equal(everything.status, 0, everything.output);
  const left = scan(root).items.map((item) => item.id).sort();
  assert.deepEqual(left, ['optimize/exporter-settings-undo.txt', 'specs/banner-fix']);
  assert.ok(fs.existsSync(path.join(root, '.agents/skills/bt-spec/SKILL.md')), 'another host\'s skills are never deleted');
  assert.ok(fs.existsSync(path.join(root, '.agents/gauntlet')), 'a kind\'s folder stays even when emptied');
});

test('an unmanaged entry or an unknown id is never deleted', () => {
  const root = makeProject();
  const result = runHelper(root, ['clean', 'skills/bt-spec', 'specs/nothing-here', '--force', '--yes']);
  assert.match(result.output, /skills\/bt-spec +not written by a bt-\* skill/);
  assert.match(result.output, /specs\/nothing-here +no such item/);
  assert.ok(fs.existsSync(path.join(root, '.agents/skills/bt-spec/SKILL.md')));
});

test('clean needs something to select, and work changed in the last 30 minutes is guarded', () => {
  const root = makeProject();
  assert.equal(runHelper(root, ['clean']).status, 1);
  fs.writeFileSync(path.join(root, '.agents/prototypes/01-neon/index.html'), 'just edited');
  const fresh = scan(root).items.find((item) => item.id === 'prototypes/01-neon');
  assert.match(fresh.guard, /changed in the last 30 minutes/);
  assert.equal(scan(root).items.find((item) => item.id === 'specs/kart-shadows').guard, '');
});

test('dashboard writes the page and its data beside it, and skips a project without .agents/', () => {
  const root = makeProject();
  const result = runHelper(root, ['dashboard']);
  assert.equal(result.status, 0, result.output);
  const data = fs.readFileSync(path.join(root, '.agents/dashboard.js'), 'utf8');
  assert.match(data, /^window\.AGENTS_INVENTORY = \{/);
  const inventory = JSON.parse(data.slice(data.indexOf('=') + 1).trim().replace(/;\s*$/, ''));
  assert.equal(inventory.totals.items, 13);
  assert.ok(!JSON.stringify(inventory).includes(root), 'the data never holds absolute local paths');
  assert.match(fs.readFileSync(path.join(root, '.agents/dashboard.html'), 'utf8'), /<script src="dashboard.js"><\/script>/);
  assert.ok(!scan(root).items.some((item) => item.id.startsWith('dashboard')), 'its own files are not items');

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-admin-empty-'));
  assert.match(runHelper(empty, ['dashboard']).output, /No \.agents\/ folder/);
  assert.ok(!fs.existsSync(path.join(empty, '.agents')));
});

test('run from inside a project, it uses the nearest .agents/ above the working directory', () => {
  const root = makeProject();
  const deep = path.join(root, 'src', 'game', 'hud');
  fs.mkdirSync(deep, { recursive: true });
  const listed = runFrom(deep, ['scan', '--json']);
  assert.equal(listed.status, 0, listed.output);
  const inventory = JSON.parse(listed.output);
  assert.equal(fs.realpathSync(inventory.projectRoot), fs.realpathSync(root));
  assert.equal(inventory.totals.items, 13);
  const page = runFrom(deep, ['dashboard']);
  assert.equal(page.status, 0, page.output);
  assert.ok(fs.existsSync(path.join(root, '.agents', 'dashboard.html')));
  assert.ok(!fs.existsSync(path.join(deep, '.agents')), 'nothing is created where it was run');
});

test('--project takes the project, any folder inside it, or its .agents/ folder, from anywhere', () => {
  const root = makeProject();
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-admin-elsewhere-'));
  fs.mkdirSync(path.join(root, 'src'));
  for (const target of [root, path.join(root, 'src'), path.join(root, '.agents')]) {
    const result = runFrom(elsewhere, ['scan', '--json', '--project', target]);
    assert.equal(result.status, 0, result.output);
    assert.equal(fs.realpathSync(JSON.parse(result.output).projectRoot), fs.realpathSync(root), target);
  }
  const cleaned = runFrom(elsewhere, ['clean', 'specs/kart-shadows', '--yes', '--project', root]);
  assert.equal(cleaned.status, 0, cleaned.output);
  assert.ok(!fs.existsSync(path.join(root, '.agents/specs/kart-shadows')));
});

test('the search stops before the home folder, whose own ~/.agents/ is never treated as a project', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-admin-home-'));
  writeOld(home, '.agents/skills/bt-spec/SKILL.md', 'installed skill');
  const notAProject = path.join(home, 'Documents', 'notes');
  fs.mkdirSync(notAProject, { recursive: true });
  const page = runFrom(notAProject, ['dashboard'], home);
  assert.equal(page.status, 0, page.output);
  assert.match(page.output, /No \.agents\/ folder in .* or any folder above it/);
  assert.ok(!fs.existsSync(path.join(home, '.agents', 'dashboard.html')), 'no dashboard is written into ~/.agents/');
  const clean = runFrom(notAProject, ['clean', '--all', '--yes'], home);
  assert.equal(clean.status, 1);
  assert.ok(fs.existsSync(path.join(home, '.agents/skills/bt-spec/SKILL.md')));
});
