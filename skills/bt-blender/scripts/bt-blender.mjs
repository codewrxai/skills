#!/usr/bin/env node
/**
 * bt-blender launcher: finds Blender on macOS, Windows or Linux and runs one bt-blender tool headless.
 *
 *   node bt-blender.mjs <tool> [tool options]        run a tool; prints its one JSON result line
 *   node bt-blender.mjs <tool> --help                the tool's options
 *   node bt-blender.mjs run <script.py> [args]       run your own build script with the construction kit importable
 *   node bt-blender.mjs unwrap <model> [options]     the bt-unwrap skill's pipeline, run as its own process
 *   node bt-blender.mjs --list                       list the tools as JSON
 *   node bt-blender.mjs --which-blender              print the Blender it would use
 *
 * Launcher-only options (anywhere on the line):
 *   --blender <path>   use this Blender executable (else $BLENDER, then PATH, then the usual install folders)
 *   --verbose          show Blender's full log and Python tracebacks
 *
 * Exit code: the tool's: 0 passed, 1 gate failed or error, 2 bad options or unknown tool.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { blenderEnvironment, findBlender } from './blender-launch.mjs';

/** Folder holding this launcher; the Blender tools live in its `blender/` subfolder. */
const SCRIPT_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));

/** Folder of the Blender-side tools and the construction kit. */
const BLENDER_DIRECTORY = path.join(SCRIPT_DIRECTORY, 'blender');

/** Marks the tool's JSON result line in Blender's output. */
const RESULT_PREFIX = 'BT_BLENDER_RESULT ';

/** Exit codes shared with the tools. */
const EXIT_PASSED = 0;
const EXIT_FAILED = 1;
const EXIT_BAD_OPTIONS = 2;

/** Blender stdout lines kept, for the error report, when a tool prints no result. */
const LOG_TAIL_LINES = 20;

/** Lines from Blender worth showing on stderr when not --verbose. */
const IMPORTANT_LINE = /Traceback|Error|error:|^\s+File "/;

/** Blender's own start-up and shut-down lines, hidden from help output and `run`. */
const BLENDER_BOILERPLATE = /^Blender \d|^Read prefs|^Read blend|^Blender quit|^$/;

/** The tools: launcher name, script, and what it is for. */
const TOOLS = {
    'measure-stations': { script: 'measure_stations.py', description: 'grade model silhouettes against reference views station by station (MATCH / CLOSE / WRONG), corner radii, shading continuity' },
    'world-gate': { script: 'world_gate.py', description: 'world-scale silhouette gate: IoU and band differences against registered reference views' },
    'blueprint': { script: 'blueprint.py', description: 'reference views as image planes at world scale, a camera per view, the known-size box; optional model-over-reference renders' },
    'trace': { script: 'trace.py', description: 'trace every view\'s outline and named design curves into world coordinates (traces.json + previews)' },
    'trace-adherence': { script: 'trace_adherence.py', description: 'check stamped geometry follows the traces: outline distances per view (mean / p95 / max, stretches over tolerance) and named curves to the surface' },
    'overlay-sheet': { script: 'overlay_sheet.py', description: 'whole-silhouette check: reference and model outlines for every view on one sheet, IoU, missing / extra regions' },
    'coverage-check': { script: 'coverage_check.py', description: 'check the parts\' regions cover the whole reference silhouette: unclaimed regions and overlaps' },
    'view-consistency': { script: 'view_consistency.py', description: 'check the reference views agree with each other (and with known dimensions) before fitting' },
    'review-render': { script: 'review_render.py', description: 'contact sheet (clay, parts, wire) and a render at the in-game pixel height' },
    'qa-check': { script: 'qa_check.py', description: 'asset QA gate: z-fighting, floating parts, normals, topology, UVs, weights, materials' },
    'assembly-check': { script: 'assembly_check.py', description: 'part graph: floating gaps, contacts and penetration depth, spec sizes and attachments' },
    'export': { script: 'export_asset.py', description: 'export glTF / GLB or Unity FBX, re-import size check, glTF summary and Khronos validation' },
    'validate-gltf': { node: 'validate_gltf.mjs', description: 'Khronos glTF-Validator on a .glb / .gltf (Node only, no Blender)' },
    'run': { description: 'run your own script in Blender with the construction kit importable: run <script.py> [args]' },
    'unwrap': { description: 'repair, re-UV and re-texture an existing model (an AI-generated GLB): the bt-unwrap skill\'s pipeline, run as is — unwrap --help' },
};

/** bt-unwrap's own launcher, in the bt-unwrap skill installed beside this one; `unwrap` hands everything to it. */
const UNWRAP_LAUNCHER = path.join(SCRIPT_DIRECTORY, '..', '..', 'bt-unwrap', 'scripts', 'bt-unwrap.mjs');

/**
 * Splits launcher-only options from the tool name and the tool's own options.
 * @param {string[]} argv - Command-line arguments after the script name.
 * @returns {{ blenderPath: string | undefined, verbose: boolean, whichBlender: boolean, list: boolean, tool: string | undefined, toolArguments: string[] }}
 */
function parseLauncherArguments(argv) {
    const remaining = [];
    let blenderPath;
    let verbose = false;
    let whichBlender = false;
    let list = false;
    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index];
        if (argument === '--blender') {
            blenderPath = argv[index + 1];
            index += 1;
        } else if (argument === '--verbose') {
            verbose = true;
        } else if (argument === '--which-blender') {
            whichBlender = true;
        } else if (argument === '--list') {
            list = true;
        } else {
            remaining.push(argument);
        }
    }
    return { blenderPath, verbose, whichBlender, list, tool: remaining[0], toolArguments: remaining.slice(1) };
}

/**
 * Prints one JSON result line.
 * @param {object} result - The result.
 */
function emit(result) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
}

/**
 * Prints the launcher's usage.
 */
function printUsage() {
    const width = Math.max(...Object.keys(TOOLS).map((name) => name.length));
    const lines = Object.entries(TOOLS).map(([name, tool]) => `  ${name.padEnd(width)}  ${tool.description}`);
    process.stdout.write(['usage: node bt-blender.mjs <tool> [options] | run <script.py> [args] | --list | --which-blender',
        '       [--blender <path>] [--verbose]', '', 'tools:', ...lines, '', '<tool> --help lists its options.', ''].join('\n'));
}

/**
 * Collects a child stream into lines, calling back for each complete line.
 * @param {import('node:stream').Readable} stream - Blender's stdout or stderr.
 * @param {(line: string) => void} onLine - Called for every line.
 */
function readLines(stream, onLine) {
    let pending = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
        pending += chunk;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop();
        lines.forEach(onLine);
    });
    stream.on('end', () => {
        if (pending) onLine(pending);
    });
}

/**
 * Runs a child process, relaying its output through the given line handlers.
 * @param {string} command - Executable.
 * @param {string[]} commandArguments - Its arguments.
 * @param {(line: string) => void} onStdout - stdout line handler.
 * @param {(line: string) => void} onStderr - stderr line handler.
 * @param {NodeJS.ProcessEnv} environment - Environment.
 * @returns {Promise<{ code: number, startError: Error | undefined }>} Exit code, or the error that stopped it starting.
 */
function runChild(command, commandArguments, onStdout, onStderr, environment) {
    const child = spawn(command, commandArguments, { stdio: ['ignore', 'pipe', 'pipe'], env: environment });
    readLines(child.stdout, onStdout);
    readLines(child.stderr, onStderr);
    return new Promise((resolve) => {
        child.on('close', (code) => resolve({ code: code ?? EXIT_FAILED, startError: undefined }));
        child.on('error', (error) => resolve({ code: EXIT_FAILED, startError: error }));
    });
}

/**
 * Blender's arguments for a Python script, with the kit folder importable and no bytecode written.
 * @param {string} script - Python script path.
 * @param {string[]} scriptArguments - Arguments after `--`.
 * @returns {string[]} Blender arguments.
 */
function blenderArguments(script, scriptArguments) {
    const setup = `import sys; sys.dont_write_bytecode = True; sys.path.insert(0, ${JSON.stringify(BLENDER_DIRECTORY)})`;
    return ['--background', '--factory-startup', '--python-exit-code', '1',
        '--python-expr', setup, '--python', script, '--', ...scriptArguments];
}

/**
 * Runs a Blender tool and prints only its JSON result.
 * @param {string} name - Tool name.
 * @param {string} blender - Blender executable.
 * @param {string[]} toolArguments - The tool's options.
 * @param {boolean} verbose - Show Blender's whole log.
 * @returns {Promise<number>} Exit code.
 */
async function runTool(name, blender, toolArguments, verbose) {
    const wantsHelp = toolArguments.includes('--help') || toolArguments.includes('-h');
    const environment = blenderEnvironment(verbose ? { BT_BLENDER_TRACEBACK: '1' } : {});
    let result;
    const logTail = [];
    const onStdout = (line) => {
        if (line.startsWith(RESULT_PREFIX)) {
            result = line.slice(RESULT_PREFIX.length);
        } else if (verbose || (wantsHelp && !BLENDER_BOILERPLATE.test(line))) {
            process.stdout.write(`${line}\n`);
        } else {
            logTail.push(line);
            if (logTail.length > LOG_TAIL_LINES) logTail.shift();
        }
    };
    const onStderr = (line) => {
        if (verbose || IMPORTANT_LINE.test(line)) process.stderr.write(`${line}\n`);
    };
    const script = path.join(BLENDER_DIRECTORY, TOOLS[name].script);
    const { code, startError } = await runChild(blender, blenderArguments(script, toolArguments), onStdout, onStderr, environment);
    if (startError) {
        emit({ ok: false, tool: name, error: `could not start Blender: ${startError.message}` });
        return EXIT_FAILED;
    }
    if (result !== undefined) {
        process.stdout.write(`${result}\n`);
        return code;
    }
    if (wantsHelp) return code;
    emit({ ok: false, tool: name, error: `Blender exited ${code} without a result`, log_tail: logTail });
    return code === EXIT_PASSED ? EXIT_FAILED : code;
}

/**
 * Runs the user's own script in Blender, relaying its output.
 * @param {string} blender - Blender executable.
 * @param {string[]} runArguments - Script path, then its arguments.
 * @param {boolean} verbose - Also show Blender's own start-up lines.
 * @returns {Promise<number>} Exit code.
 */
async function runScript(blender, runArguments, verbose) {
    const [script, ...scriptArguments] = runArguments;
    if (!script || !existsSync(script)) {
        emit({ ok: false, tool: 'run', error: script ? `script not found: ${path.resolve(script)}` : 'usage: run <script.py> [args]' });
        return EXIT_BAD_OPTIONS;
    }
    const environment = blenderEnvironment();
    const relay = (destination) => (line) => {
        if (verbose || !BLENDER_BOILERPLATE.test(line)) destination.write(`${line}\n`);
    };
    const { code, startError } = await runChild(blender, blenderArguments(path.resolve(script), scriptArguments),
        relay(process.stdout), relay(process.stderr), environment);
    if (startError) {
        emit({ ok: false, tool: 'run', error: `could not start Blender: ${startError.message}` });
        return EXIT_FAILED;
    }
    return code;
}

/**
 * Runs a Node-only tool in this process's Node.
 * @param {string} name - Tool name.
 * @param {string[]} toolArguments - The tool's options.
 * @returns {Promise<number>} Exit code.
 */
async function runNodeTool(name, toolArguments) {
    const script = path.join(SCRIPT_DIRECTORY, TOOLS[name].node);
    const { code, startError } = await runChild(process.execPath, [script, ...toolArguments],
        (line) => process.stdout.write(`${line}\n`), (line) => process.stderr.write(`${line}\n`), process.env);
    if (startError) {
        emit({ ok: false, tool: name, error: `could not start Node: ${startError.message}` });
        return EXIT_FAILED;
    }
    return code;
}

/**
 * Where the tool name is on the command line: the first argument that is not a launcher option or its value.
 * @param {string[]} commandLine - Command-line arguments after the script name.
 * @returns {number} Its index, or -1 when there is none.
 */
function toolNameIndex(commandLine) {
    for (let index = 0; index < commandLine.length; index += 1) {
        const argument = commandLine[index];
        if (argument === '--blender') {
            index += 1;
            continue;
        }
        if (!argument.startsWith('--')) return index;
    }
    return -1;
}

/**
 * Runs the bt-unwrap skill's own launcher with the user's arguments, relaying its output as it comes. bt-unwrap stays a
 * separate skill and a separate process: this only gives bt-blender one entry point for it.
 * @param {string[]} unwrapArguments - Everything after `unwrap`, launcher options (`--blender`, `--verbose`) included.
 * @returns {Promise<number>} bt-unwrap's exit code.
 */
async function runUnwrap(unwrapArguments) {
    if (!existsSync(UNWRAP_LAUNCHER)) {
        emit({ ok: false, tool: 'unwrap', error: `the bt-unwrap skill is not installed beside bt-blender (expected ${UNWRAP_LAUNCHER})` });
        return EXIT_FAILED;
    }
    const relay = (destination) => (line) => destination.write(`${line}\n`);
    const { code, startError } = await runChild(process.execPath, [UNWRAP_LAUNCHER, ...unwrapArguments],
        relay(process.stdout), relay(process.stderr), process.env);
    if (startError) {
        emit({ ok: false, tool: 'unwrap', error: `could not start bt-unwrap: ${startError.message}` });
        return EXIT_FAILED;
    }
    return code;
}

/**
 * Dispatches the command line.
 * @returns {Promise<number>} Exit code.
 */
async function main() {
    const commandLine = process.argv.slice(2);
    const toolIndex = toolNameIndex(commandLine);
    if (commandLine[toolIndex] === 'unwrap') {
        return runUnwrap([...commandLine.slice(0, toolIndex), ...commandLine.slice(toolIndex + 1)]);
    }
    const { blenderPath, verbose, whichBlender, list, tool, toolArguments } = parseLauncherArguments(process.argv.slice(2));
    if (list) {
        emit({ ok: true, tools: Object.entries(TOOLS).map(([name, entry]) => ({ name, description: entry.description })) });
        return EXIT_PASSED;
    }
    if (!whichBlender && (!tool || tool === '--help' || tool === '-h')) {
        printUsage();
        return tool ? EXIT_PASSED : EXIT_BAD_OPTIONS;
    }
    if (tool && !whichBlender && !Object.hasOwn(TOOLS, tool)) {
        emit({ ok: false, error: `unknown tool '${tool}'`, tools: Object.keys(TOOLS) });
        return EXIT_BAD_OPTIONS;
    }
    if (tool && TOOLS[tool].node) return runNodeTool(tool, toolArguments);
    let blender;
    try {
        blender = findBlender(blenderPath);
    } catch (error) {
        if (whichBlender) process.stderr.write(`bt-blender: ${error.message}\n`);
        else emit({ ok: false, tool, error: error.message });
        return EXIT_FAILED;
    }
    if (whichBlender) {
        process.stdout.write(`${blender}\n`);
        return EXIT_PASSED;
    }
    if (tool === 'run') return runScript(blender, toolArguments, verbose);
    return runTool(tool, blender, toolArguments, verbose);
}

process.exitCode = await main();
