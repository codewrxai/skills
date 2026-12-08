/**
 * External tools for bt-transcribe: finding programs on macOS, Linux and Windows, running them, the model cache, and
 * the doctor report that says what is installed and what each missing piece costs.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** Folders searched after PATH, because agent shells often start without the package managers' folders on it. */
const EXTRA_BINARY_FOLDERS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', path.join(os.homedir(), '.local', 'bin')];

/** The default whisper.cpp model: large-v3-turbo, 5-bit quantized — near large-v3 accuracy at a fraction of the time. */
export const DEFAULT_WHISPER_CPP_MODEL = 'large-v3-turbo-q5_0';

/** Where whisper.cpp's GGML models are downloaded from. */
const WHISPER_CPP_MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-{name}.bin';

/** The Silero voice-activity model whisper.cpp uses to skip silence and music (and the hallucinations they cause). */
export const VAD_MODEL_FILE = 'ggml-silero-v5.1.2.bin';

/** Where the voice-activity model is downloaded from. */
const VAD_MODEL_URL = `https://huggingface.co/ggml-org/whisper-vad/resolve/main/${VAD_MODEL_FILE}`;

/** The mlx-whisper model used on Apple Silicon when whisper.cpp is not installed. */
export const DEFAULT_MLX_MODEL = 'mlx-community/whisper-large-v3-turbo';

/** The OpenAI Python Whisper model used when neither whisper.cpp nor mlx-whisper is installed. */
export const DEFAULT_PYTHON_WHISPER_MODEL = 'turbo';

/** Longest output a captured command may print, in bytes. */
const MAX_CAPTURE_BYTES = 512 * 1024 * 1024;

/**
 * @typedef {object} CommandResult What a finished command returned.
 * @property {number} code Exit code (-1 when it could not start).
 * @property {string} stdout Standard output (empty when captured as bytes).
 * @property {Buffer} stdoutBytes Standard output as bytes.
 * @property {string} stderr Standard error.
 */

/**
 * The folder bt-transcribe keeps downloaded models and compiled helpers in: `$XDG_CACHE_HOME/bt-transcribe`,
 * `%LOCALAPPDATA%\bt-transcribe` on Windows, else `~/.cache/bt-transcribe`.
 * @returns {string} The absolute folder path (not created).
 */
export function cacheFolder() {
    if (process.env.BT_TRANSCRIBE_CACHE) return path.resolve(process.env.BT_TRANSCRIBE_CACHE);
    if (process.platform === 'win32' && process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, 'bt-transcribe');
    const cacheRoot = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
    return path.join(cacheRoot, 'bt-transcribe');
}

/**
 * Finds a program on PATH, then in the usual package-manager folders.
 * @param {string} name - The program name without extension, e.g. `yt-dlp`.
 * @returns {string | undefined} Its absolute path, or undefined when it is not installed.
 */
export function findExecutable(name) {
    const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
    const folders = [...(process.env.PATH ?? '').split(path.delimiter), ...EXTRA_BINARY_FOLDERS].filter(Boolean);
    for (const folder of folders) {
        for (const extension of extensions) {
            const candidate = path.join(folder, `${name}${extension}`);
            try {
                if (statSync(candidate).isFile()) return candidate;
            } catch {
                // Not in this folder; keep looking.
            }
        }
    }
    return undefined;
}

/**
 * Runs a program to completion and collects its output.
 * @param {string} program - Absolute path or name of the program.
 * @param {string[]} commandArguments - Its arguments.
 * @param {{ cwd?: string, binary?: boolean, onStderrLine?: (line: string) => void, env?: NodeJS.ProcessEnv }} [options] - `binary` keeps stdout as bytes.
 * @returns {Promise<CommandResult>} The result; a program that cannot start resolves with code -1.
 */
export function runCommand(program, commandArguments, options = {}) {
    return new Promise((resolve) => {
        const child = spawn(program, commandArguments, { cwd: options.cwd, env: options.env ?? process.env, windowsHide: true });
        const stdoutChunks = [];
        let stdoutLength = 0;
        let stderr = '';
        let pendingStderr = '';
        child.stdout.on('data', (chunk) => {
            stdoutLength += chunk.length;
            if (stdoutLength <= MAX_CAPTURE_BYTES) stdoutChunks.push(chunk);
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => {
            stderr += chunk;
            if (!options.onStderrLine) return;
            pendingStderr += chunk;
            const lines = pendingStderr.split(/\r?\n/);
            pendingStderr = lines.pop();
            for (const line of lines) options.onStderrLine(line);
        });
        child.on('error', (error) => resolve({ code: -1, stdout: '', stdoutBytes: Buffer.alloc(0), stderr: String(error.message) }));
        child.on('close', (code) => {
            const stdoutBytes = Buffer.concat(stdoutChunks);
            resolve({ code: code ?? -1, stdout: options.binary ? '' : stdoutBytes.toString('utf8'), stdoutBytes, stderr });
        });
    });
}

/**
 * The last few non-empty lines of a command's error output, for a one-line failure reason.
 * @param {string} stderr - The error output.
 * @param {number} [lineCount=3] - How many lines to keep.
 * @returns {string} The lines joined with ` | `.
 */
export function lastLines(stderr, lineCount = 3) {
    return stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-lineCount).join(' | ');
}

/**
 * Downloads a file to disk through a temporary `.part` file, so an interrupted download is never mistaken for a model.
 * @param {string} url - What to download.
 * @param {string} destination - The final file path.
 * @returns {Promise<void>}
 * @throws {Error} When the server answers with an error status.
 */
export async function downloadFile(url, destination) {
    mkdirSync(path.dirname(destination), { recursive: true });
    const partial = `${destination}.part`;
    const response = await fetch(url, { redirect: 'follow' });
    if (!response.ok || !response.body) throw new Error(`download failed (${response.status}) ${url}`);
    try {
        await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
        renameSync(partial, destination);
    } catch (error) {
        rmSync(partial, { force: true });
        throw error;
    }
}

/**
 * Whether a model argument names a file rather than a model in the cache.
 * @param {string} nameOrPath - The `--model` value.
 * @returns {boolean} True for a path to a `.bin` file.
 */
function isModelFilePath(nameOrPath) {
    return nameOrPath.endsWith('.bin') || nameOrPath.includes('/') || nameOrPath.includes('\\');
}

/**
 * The path of a whisper.cpp model in the cache, or the given path when it already names a file.
 * @param {string} [nameOrPath] - A model name such as `large-v3-turbo-q5_0` or `small.en`, or a `.bin` path.
 * @returns {string} The model file path (it may not exist yet).
 */
export function whisperCppModelPath(nameOrPath = DEFAULT_WHISPER_CPP_MODEL) {
    if (isModelFilePath(nameOrPath)) return path.resolve(nameOrPath);
    return path.join(cacheFolder(), 'models', `ggml-${nameOrPath}.bin`);
}

/**
 * The path of the voice-activity model in the cache.
 * @returns {string} The file path (it may not exist yet).
 */
export function vadModelPath() {
    return path.join(cacheFolder(), 'models', VAD_MODEL_FILE);
}

/**
 * Downloads a whisper.cpp model and the voice-activity model into the cache when they are missing.
 * @param {string} [modelName] - The whisper.cpp model name, or a `.bin` path that must already exist.
 * @param {(line: string) => void} [log] - Progress output.
 * @returns {Promise<void>}
 * @throws {Error} When a model given as a path does not exist, or a download fails.
 */
export async function ensureWhisperCppModels(modelName = DEFAULT_WHISPER_CPP_MODEL, log = () => {}) {
    const modelPath = whisperCppModelPath(modelName);
    if (!existsSync(modelPath)) {
        if (isModelFilePath(modelName)) throw new Error(`whisper model file not found: ${modelPath}`);
        log(`downloading whisper.cpp model ${modelName} (a few hundred MB, once) …`);
        await downloadFile(WHISPER_CPP_MODEL_URL.replace('{name}', modelName), modelPath);
    }
    if (!existsSync(vadModelPath())) {
        log('downloading the Silero voice-activity model (under 1 MB, once) …');
        await downloadFile(VAD_MODEL_URL, vadModelPath());
    }
}

/**
 * @typedef {object} WhisperEngine A local speech-to-text program.
 * @property {'whisper.cpp' | 'mlx-whisper' | 'openai-whisper'} name Which engine.
 * @property {string} program Its executable.
 */

/**
 * The best local Whisper engine installed: whisper.cpp first (fast everywhere, Metal on Apple Silicon), then
 * mlx-whisper (Apple Silicon), then OpenAI's Python Whisper.
 * @param {string} [preferred] - `whisper.cpp`, `mlx-whisper` or `openai-whisper` to use only that engine.
 * @returns {WhisperEngine | undefined} The engine, or undefined when none is installed.
 */
export function findWhisperEngine(preferred) {
    const engines = [
        { name: 'whisper.cpp', program: findExecutable('whisper-cli') ?? findExecutable('whisper-cpp') },
        { name: 'mlx-whisper', program: findExecutable('mlx_whisper') },
        { name: 'openai-whisper', program: findExecutable('whisper') },
    ];
    const candidates = preferred ? engines.filter((engine) => engine.name === preferred) : engines;
    return candidates.find((engine) => engine.program !== undefined);
}

/**
 * @typedef {object} ToolReport One line of the doctor report.
 * @property {string} tool What it is.
 * @property {boolean} found Whether it is ready.
 * @property {string} detail Version or path when found; what it is for when missing.
 * @property {boolean} required Whether nothing works without it.
 * @property {string} [install] The command that installs it.
 */

/**
 * The first line a program prints for its version flag.
 * @param {string} program - The executable.
 * @param {string} flag - The version flag.
 * @returns {string} The first line, or empty.
 */
function versionOf(program, flag) {
    const result = spawnSync(program, [flag], { encoding: 'utf8', timeout: 20000, windowsHide: true });
    return `${result.stdout ?? ''}${result.stderr ?? ''}`.split(/\r?\n/).find((line) => line.trim() !== '')?.trim() ?? '';
}

/**
 * @typedef {object} InstallStep How a missing tool is installed on this platform.
 * @property {string} command The command, as shown to a person.
 * @property {string} [brewFormula] The Homebrew formula, on macOS.
 * @property {string} [pipPackage] The pip package installed with `--user` (no administrator rights) on Linux.
 */

/**
 * How a tool is installed on this platform.
 * @param {'ffmpeg' | 'yt-dlp' | 'whisper'} tool - The tool.
 * @returns {InstallStep} The install step.
 */
function installStepFor(tool) {
    const isMac = process.platform === 'darwin';
    const isWindows = process.platform === 'win32';
    if (tool === 'ffmpeg') {
        if (isMac) return { command: 'brew install ffmpeg', brewFormula: 'ffmpeg' };
        return { command: isWindows ? 'winget install Gyan.FFmpeg' : 'sudo apt install ffmpeg' };
    }
    if (tool === 'yt-dlp') {
        if (isMac) return { command: 'brew install yt-dlp', brewFormula: 'yt-dlp' };
        if (isWindows) return { command: 'winget install yt-dlp.yt-dlp' };
        return { command: 'python3 -m pip install --user -U yt-dlp', pipPackage: 'yt-dlp' };
    }
    if (isMac) return { command: 'brew install whisper-cpp', brewFormula: 'whisper-cpp' };
    if (isWindows) return { command: 'download whisper.cpp from https://github.com/ggml-org/whisper.cpp/releases and put whisper-cli.exe on PATH' };
    return { command: 'python3 -m pip install --user -U openai-whisper', pipPackage: 'openai-whisper' };
}

/**
 * Checks every tool bt-transcribe can use and says what each missing one is for.
 * @param {{ engine?: string, model?: string }} [options] - The engine and whisper.cpp model the run will use.
 * @returns {ToolReport[]} One entry per tool.
 */
export function doctorReport(options = {}) {
    const report = [];
    const ffmpeg = findExecutable('ffmpeg');
    const ffprobe = findExecutable('ffprobe');
    report.push({ tool: 'ffmpeg + ffprobe', found: Boolean(ffmpeg && ffprobe), required: true, detail: ffmpeg ? versionOf(ffmpeg, '-version') : 'audio extraction, keyframes, zoom crops', install: installStepFor('ffmpeg').command });
    const ytDlp = findExecutable('yt-dlp');
    report.push({ tool: 'yt-dlp', found: Boolean(ytDlp), required: false, detail: ytDlp ? `yt-dlp ${versionOf(ytDlp, '--version')}` : 'needed for YouTube and other web video (not for local files)', install: installStepFor('yt-dlp').command });
    const engine = findWhisperEngine(options.engine);
    report.push({ tool: 'local Whisper engine', found: Boolean(engine), required: false, detail: engine ? `${engine.name} (${engine.program})` : 'transcribes videos with no creator captions, free and offline', install: installStepFor('whisper').command });
    if (!engine || engine.name === 'whisper.cpp') {
        const modelPath = whisperCppModelPath(options.model);
        report.push({ tool: 'whisper.cpp model', found: existsSync(modelPath), required: false, detail: modelPath, install: 'node bt-transcribe.mjs doctor --install' });
        report.push({ tool: 'voice-activity model', found: existsSync(vadModelPath()), required: false, detail: vadModelPath(), install: 'node bt-transcribe.mjs doctor --install' });
    }
    if (process.platform === 'darwin') {
        const swift = findExecutable('swift');
        report.push({ tool: 'macOS Vision OCR (swift)', found: Boolean(swift), required: false, detail: swift ? swift : 'optional exact text from sharp frames (code, Inspector values)', install: 'xcode-select --install' });
    }
    return report;
}

/**
 * Installs what is missing where that needs no administrator rights: Homebrew packages on macOS (plus an upgrade of a
 * Homebrew yt-dlp, whose YouTube support breaks when it is old), pip `--user` installs on Linux, then the whisper.cpp
 * models. Everything else is returned for a person to run.
 * @param {{ engine?: string, model?: string }} options - The engine and model the run will use.
 * @param {(line: string) => void} log - Progress output.
 * @returns {Promise<string[]>} Commands that still need a person (administrator rights or a manual download).
 */
export async function installMissingTools(options, log) {
    const manualCommands = [];
    const missingTools = [];
    if (!findExecutable('ffmpeg')) missingTools.push('ffmpeg');
    if (!findExecutable('yt-dlp')) missingTools.push('yt-dlp');
    if (!findWhisperEngine(options.engine)) missingTools.push('whisper');
    const brew = process.platform === 'darwin' ? findExecutable('brew') : undefined;
    const python = findExecutable('python3');
    for (const tool of missingTools) {
        const step = installStepFor(tool);
        let installer;
        if (step.brewFormula && brew) installer = { program: brew, commandArguments: ['install', step.brewFormula] };
        else if (step.pipPackage && python) installer = { program: python, commandArguments: ['-m', 'pip', 'install', '--user', '-U', step.pipPackage] };
        if (!installer) {
            manualCommands.push(step.command);
            continue;
        }
        log(`${step.command} …`);
        const result = await runCommand(installer.program, installer.commandArguments);
        if (result.code !== 0) manualCommands.push(`${step.command}   # failed: ${lastLines(result.stderr, 1)}`);
    }
    const ytDlpPath = findExecutable('yt-dlp');
    if (brew && ytDlpPath && ytDlpPath.startsWith(path.dirname(brew))) {
        log('brew upgrade yt-dlp (YouTube support needs a recent release) …');
        await runCommand(brew, ['upgrade', 'yt-dlp']);
    }
    if (findWhisperEngine(options.engine)?.name === 'whisper.cpp') await ensureWhisperCppModels(options.model, log);
    return manualCommands;
}
