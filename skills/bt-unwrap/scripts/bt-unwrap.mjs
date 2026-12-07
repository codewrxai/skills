#!/usr/bin/env node
/**
 * bt-unwrap launcher: finds Blender on macOS, Windows or Linux (through bt-blender's shared `blender-launch.mjs`)
 * and runs the bt-unwrap pipeline headless. `node bt-blender.mjs unwrap …` runs this same launcher.
 *
 *   node bt-unwrap.mjs <model> [options]          run (see --help for every option)
 *   node bt-unwrap.mjs --help                     list every option
 *   node bt-unwrap.mjs --which-blender            print the Blender it would use
 *
 * Launcher-only options (everything else goes to the pipeline):
 *   --blender <path>   use this Blender executable (else $BLENDER, then PATH, then the usual install folders)
 *   --verbose          show Blender's full log instead of only bt-unwrap lines and errors
 *
 * Exit code: the pipeline's — 0 done, 1 failed, 2 bad options.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Folder holding this launcher; the Blender pipeline lives in its `blender/` subfolder. */
const SCRIPT_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));

/** Finding Blender is shared with bt-blender: its module, in the bt-blender skill installed beside this one. */
const BLENDER_LAUNCH_MODULE = path.join(SCRIPT_DIRECTORY, '..', '..', 'bt-blender', 'scripts', 'blender-launch.mjs');

/** The Python entry point Blender runs. */
const PIPELINE_SCRIPT = path.join(SCRIPT_DIRECTORY, 'blender', 'bt_unwrap.py');

/** Lines from Blender worth showing when not --verbose: our own progress plus anything that looks like a failure. */
const IMPORTANT_LINE = /^bt-unwrap:|Traceback|Error|error:|^\s+File "/;

/**
 * Splits launcher-only options from the options meant for the pipeline.
 * @param {string[]} argv - Command-line arguments after the script name.
 * @returns {{ blenderPath: string | undefined, verbose: boolean, whichBlender: boolean, pipelineArguments: string[] }}
 */
function parseLauncherArguments(argv) {
    const pipelineArguments = [];
    let blenderPath;
    let verbose = false;
    let whichBlender = false;
    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index];
        if (argument === '--blender') {
            blenderPath = argv[index + 1];
            index += 1;
        } else if (argument === '--verbose') {
            verbose = true;
        } else if (argument === '--which-blender') {
            whichBlender = true;
        } else {
            pipelineArguments.push(argument);
        }
    }
    return { blenderPath, verbose, whichBlender, pipelineArguments };
}

/**
 * Prints a child stream line by line, keeping only important lines unless verbose.
 * @param {import('node:stream').Readable} stream - Blender's stdout or stderr.
 * @param {NodeJS.WriteStream} destination - Where to print.
 * @param {boolean} showEverything - Print every line.
 */
function relayLines(stream, destination, showEverything) {
    let pending = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
        pending += chunk;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop();
        for (const line of lines) {
            if (showEverything || IMPORTANT_LINE.test(line)) destination.write(`${line}\n`);
        }
    });
    stream.on('end', () => {
        if (pending && (showEverything || IMPORTANT_LINE.test(pending))) destination.write(`${pending}\n`);
    });
}

/**
 * Runs the pipeline and resolves with Blender's exit code.
 * @returns {Promise<number>} Exit code.
 */
async function main() {
    const { blenderPath, verbose, whichBlender, pipelineArguments } = parseLauncherArguments(process.argv.slice(2));
    if (!existsSync(BLENDER_LAUNCH_MODULE)) {
        process.stderr.write(`bt-unwrap: needs the bt-blender skill installed beside it (expected ${BLENDER_LAUNCH_MODULE}) — reinstall the skills with bt-agent\n`);
        return 1;
    }
    const { blenderEnvironment, findBlender } = await import(pathToFileURL(BLENDER_LAUNCH_MODULE).href);
    let blender;
    try {
        blender = findBlender(blenderPath);
    } catch (error) {
        process.stderr.write(`bt-unwrap: ${error.message}\n`);
        return 1;
    }
    if (whichBlender) {
        process.stdout.write(`${blender}\n`);
        return 0;
    }
    const wantsHelp = pipelineArguments.length === 0 || pipelineArguments.includes('--help') || pipelineArguments.includes('-h');
    const blenderArguments = ['--background', '--factory-startup', '--python-exit-code', '1',
        '--python', PIPELINE_SCRIPT, '--', ...(pipelineArguments.length ? pipelineArguments : ['--help'])];
    const environment = blenderEnvironment(verbose ? { BT_UNWRAP_TRACEBACK: '1' } : {});
    const child = spawn(blender, blenderArguments, { stdio: ['ignore', 'pipe', 'pipe'], env: environment });
    relayLines(child.stdout, process.stdout, verbose || wantsHelp);
    relayLines(child.stderr, process.stderr, verbose || wantsHelp);
    return new Promise((resolve) => {
        child.on('close', (code) => resolve(code ?? 1));
        child.on('error', (error) => {
            process.stderr.write(`bt-unwrap: could not start Blender: ${error.message}\n`);
            resolve(1);
        });
    });
}

process.exitCode = await main();
