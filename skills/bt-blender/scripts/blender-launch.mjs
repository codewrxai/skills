/**
 * Finding Blender — shared by every launcher that runs Blender headless: bt-blender's own (`bt-blender.mjs`) and
 * bt-unwrap's (`bt-unwrap.mjs`, which imports this file from the bt-blender skill installed beside it). One copy, so
 * a new install location or platform rule reaches both.
 *
 * The order: `--blender <path>`, then `$BLENDER`, then `blender` on PATH, then the usual install folders.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** What to say when no Blender is found, after "Blender not found.". */
const INSTALL_HINT = 'Install Blender 5.x (the tools are tested on 5.3), or pass --blender <path> / set BLENDER.';

/**
 * Lists the places Blender is usually installed on this platform, newest version first.
 * @returns {string[]} Candidate executable paths (may not exist).
 */
export function installedBlenderCandidates() {
    if (process.platform === 'darwin') {
        return ['/Applications/Blender.app/Contents/MacOS/Blender',
            path.join(homedir(), 'Applications/Blender.app/Contents/MacOS/Blender')];
    }
    if (process.platform === 'win32') {
        const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)
            .map((root) => path.join(root, 'Blender Foundation'));
        const candidates = [];
        for (const root of roots) {
            if (!existsSync(root)) continue;
            const versions = readdirSync(root).filter((name) => name.toLowerCase().startsWith('blender'))
                .sort((first, second) => second.localeCompare(first, undefined, { numeric: true }));
            candidates.push(...versions.map((name) => path.join(root, name, 'blender.exe')));
        }
        return candidates;
    }
    const optFolders = existsSync('/opt') ? readdirSync('/opt').filter((name) => name.startsWith('blender'))
        .map((name) => path.join('/opt', name, 'blender')) : [];
    return ['/usr/bin/blender', '/usr/local/bin/blender', '/snap/bin/blender', ...optFolders];
}

/**
 * Checks whether a command resolves on PATH.
 * @param {string} command - Command name.
 * @returns {boolean} True when it runs.
 */
export function isOnPath(command) {
    const probe = spawnSync(command, ['--version'], { stdio: 'ignore' });
    return probe.status === 0;
}

/**
 * Picks the Blender executable to use.
 * @param {string | undefined} explicitPath - Path from --blender.
 * @returns {string} The executable.
 * @throws {Error} When no Blender can be found.
 */
export function findBlender(explicitPath) {
    const configured = explicitPath || process.env.BLENDER;
    if (configured) {
        if (!existsSync(configured)) throw new Error(`Blender not found at ${configured}`);
        return configured;
    }
    if (isOnPath('blender')) return 'blender';
    const installed = installedBlenderCandidates().find((candidate) => existsSync(candidate));
    if (installed) return installed;
    throw new Error(`Blender not found. ${INSTALL_HINT}`);
}

/**
 * An environment for a headless Blender run that writes no `__pycache__` into the skill folders.
 * @param {NodeJS.ProcessEnv} [extra] - Variables to add.
 * @returns {NodeJS.ProcessEnv}
 */
export function blenderEnvironment(extra = {}) {
    return { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...extra };
}
