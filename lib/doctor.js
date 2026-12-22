'use strict';

const fs = require('fs');
const path = require('path');

const { resolveTargets } = require('./targets');
const { listSkills } = require('./payload');
const { hasPersona } = require('./persona');
const { hasCodexNetwork } = require('./codex-config');
const { TOOLKIT_COMMAND_RULES, hasAllowRule, blockSleepHook, hasHook } = require('./claude-settings');
const reference = require('./reference');
const { resolveTargetPath } = require('./paths');
const { readSettings } = require('./bridge/config');
const { serviceStatus, hostDeps } = require('./bridge/service');
const { findUnityCli } = require('./bridge/unity/discover');
const { listUnityEditorsSync } = require('./bridge/unity/editors');
const { discoverUnrealEngines } = require('./bridge/unreal/discover');
const { discoverBlender } = require('./bridge/blender/discover');

/**
 * Verify an install.
 *
 * Payload-driven on purpose: it checks every file of every skill this package
 * ships, in every target directory. A hardcoded skill list silently stops
 * verifying skills added later — that is exactly how `bt-gauntlet` shipped
 * unverified while the checker still reported success.
 */
function doctor(opts = {}) {
  const {
    mode = 'global',
    projectRoot = process.cwd(),
    ids = null,
    legacyCodex = false,
    persona = true,
    skills: checkSkills = true,
    checkRemote = false,
  } = opts;

  const resolved = resolveTargets({ mode, projectRoot, ids, legacyCodex });
  const skills = checkSkills ? listSkills() : [];
  const missing = [];

  for (const { dir } of checkSkills ? resolved.skillDirs : []) {
    for (const skill of skills) {
      for (const rel of skill.files) {
        const target = path.join(dir, skill.name, ...rel.split('/'));
        if (!fs.existsSync(target)) missing.push(target);
      }
    }
  }

  if (persona) {
    for (const { file } of resolved.instructionFiles) {
      if (!hasPersona(file)) missing.push(`${file} (persona)`);
    }
  }

  for (const { file } of resolved.configFiles) {
    if (!hasCodexNetwork(file)) missing.push(`${file} (sandbox_workspace_write.network_access = true)`);
  }

  const referenceReport = checkReference({ mode, projectRoot, resolved, skills, checkSkills, checkRemote });

  // Informational only (D46): a user who only wants skills must still get INSTALL OK.
  const { servers, managedBlender, blender: explicitBlender, unreal: explicitUnreal } = readSettings();
  /** @type {string[]} */
  const failedChecks = [];
  /**
   * Runs one check on its own, so a failing one neither fails the doctor nor hides the others.
   * @template T
   * @param {string} tool
   * @param {() => T} check
   * @returns {T|undefined}
   */
  const attempt = (tool, check) => {
    try {
      return check();
    } catch {
      failedChecks.push(tool);
      return undefined;
    }
  };
  const cli = attempt('unity', () => (opts.findUnityCli || findUnityCli)());
  const unityEditors = cli && attempt('unity', () => (opts.listUnityEditors || listUnityEditorsSync)(cli));
  const unrealEngines = attempt('unreal', () => (opts.discoverUnrealEngines || discoverUnrealEngines)({ explicit: explicitUnreal }));
  const blender = attempt('blender', () =>
    (opts.discoverBlender || discoverBlender)({ explicit: explicitBlender, managedPath: managedBlender && managedBlender.path })
  );
  /** @type {{ installed: boolean, running: boolean|null }} */
  let svc = { installed: false, running: null };
  try {
    const st = serviceStatus(opts.serviceDeps || hostDeps());
    svc = { installed: st.installed, running: st.running };
  } catch {
    // informational only — never affects ok
  }

  return {
    ok: missing.length === 0,
    missing,
    checked: {
      skills: skills.length,
      files: skills.reduce((n, s) => n + s.files.length, 0),
      skillDirs: checkSkills ? resolved.skillDirs.map((d) => d.dir) : [],
      instructionFiles: resolved.instructionFiles.map((f) => f.file),
      configFiles: resolved.configFiles.map((f) => f.file),
    },
    reference: referenceReport,
    bridge: {
      paired: servers.length > 0,
      server: servers.length ? servers[0].server : null,
      servers: servers.map((c) => c.server),
      service: svc.installed ? 'installed' : 'not installed',
      serviceRunning: svc.running,
      unityCli: Boolean(cli),
      unityCliVersion: cli ? cli.version : null,
      unityEditors: unityEditors ? unityEditors.map(({ version, web }) => ({ version, web })) : null,
      unrealEngines: unrealEngines || null,
      blender: blender || null,
      failedChecks,
    },
  };
}

/**
 * The local Agent Reference — informational, never part of `ok`: without it agents read the Reference
 * from GitHub. Reports the copy, every local link that does not resolve, a missing Claude Code allow
 * rule, the no-sleep hook (`hook`, with a warning when it is missing), and (for `codewrx doctor`)
 * whether GitHub has moved on since the copy was made.
 */
function checkReference({ mode, projectRoot, resolved, skills, checkSkills, checkRemote }) {
  const dir = reference.referenceDir(mode, projectRoot);
  const metadata = reference.readMetadata(dir);
  if (!metadata || !reference.isUsable(dir)) {
    return { dir, present: false, warnings: ['not installed — agents read the Agent Reference from GitHub; run `codewrx update`'] };
  }
  const folders = [dir, ...(checkSkills ? resolved.skillDirs.flatMap(({ dir: skillsDir }) => skills.map((skill) => path.join(skillsDir, skill.name))) : [])];
  const links = reference.checkLinks(dir, folders);
  const warnings = links.broken.map((entry) => `broken link: ${entry}`);

  let hook = null;
  const claude = resolved.selected.find((target) => target.id === 'claude');
  if (claude && mode === 'global') {
    const claudeHome = path.dirname(resolveTargetPath(claude.global.instructions, mode, projectRoot));
    const settingsFile = path.join(claudeHome, 'settings.json');
    if (!hasAllowRule(settingsFile, reference.CLAUDE_READ_RULE)) warnings.push(`${settingsFile} has no ${reference.CLAUDE_READ_RULE} — Claude Code will ask before each read`);
    for (const rule of TOOLKIT_COMMAND_RULES) {
      if (!hasAllowRule(settingsFile, rule)) warnings.push(`${settingsFile} has no ${rule} — Claude Code may ask before, or in auto mode refuse, a Unity bridge command; run \`codewrx update\``);
    }
    hook = checkSleepHook(claudeHome, settingsFile);
    if (!hook.present) warnings.push(`${settingsFile} has no working no-sleep hook (${hook.command}) — agents can sleep-poll; run \`codewrx update\``);
  }

  let latest = null;
  if (checkRemote && metadata.commit) {
    latest = reference.latestCommit();
    if (latest && latest !== metadata.commit) warnings.push(`GitHub has a newer Agent Reference (${latest.slice(0, 7)}) — run \`codewrx update\``);
  }
  return { dir, present: true, commit: metadata.commit, installedAt: metadata.installedAt, files: metadata.files, links, latest, hook, warnings };
}

/**
 * The no-sleep `PreToolUse` hook: present when the settings run it and its copied script exists.
 * @param {string} claudeHome - Claude Code's folder, e.g. `~/.claude`.
 * @param {string} settingsFile - Its `settings.json`.
 * @returns {{ settingsFile: string, script: string, command: string, present: boolean }} The check.
 */
function checkSleepHook(claudeHome, settingsFile) {
  const { script, command } = blockSleepHook(claudeHome);
  const present = hasHook(settingsFile, command) && fs.existsSync(script);
  return { settingsFile, script, command, present };
}

module.exports = { doctor };
