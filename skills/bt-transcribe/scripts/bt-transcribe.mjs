#!/usr/bin/env node
/**
 * bt-transcribe: turns training videos (YouTube or any yt-dlp site, playlists, local files, folders, URL lists) into
 * transcripts an agent can read — timestamped, chaptered Markdown with the settled keyframes placed where they occur,
 * machine-readable JSON, a series index and a porting-digest skeleton.
 *
 *   node bt-transcribe.mjs doctor [--install]                     check (and install) ffmpeg, yt-dlp, Whisper, models
 *   node bt-transcribe.mjs run <inputs…> [options]                resolve + fetch + assemble in one go
 *   node bt-transcribe.mjs resolve <inputs…> [--slug s]           list the videos into a workspace (sources.json)
 *   node bt-transcribe.mjs fetch <workspace> [options]            metadata, transcript tiers, keyframes per video
 *   node bt-transcribe.mjs assemble <workspace>                   write the Markdown, index, digest skeleton, JSON
 *   node bt-transcribe.mjs status <workspace> [--json]            per-video progress
 *   node bt-transcribe.mjs frame <workspace> <n> --at <t> [--region x,y,w,h] [--scale 3]   a still or zoom crop
 *   node bt-transcribe.mjs ocr <image…>                           macOS Vision text recognition (JSON lines)
 *   node bt-transcribe.mjs zip <workspace>                        bundle documents + frames (no media) to upload
 *   node bt-transcribe.mjs clean-media <workspace>                delete downloaded video and audio
 *
 * Run with --help for every option. Exit code: 0 done, 1 failed, 2 bad arguments.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatClock, parseClock } from './lib/captions.mjs';
import { countNotes, renderDigestSkeleton, renderIndex, renderVideoDocument } from './lib/document.mjs';
import { extractStill, parseRegion } from './lib/frames.mjs';
import { DEFAULT_FRAMES_PER_MINUTE, DEFAULT_MAX_HEIGHT, VideoJob, readJson, writeJson } from './lib/pipeline.mjs';
import { parseSelection, resolveInputs, slugify, videoFolderName } from './lib/sources.mjs';
import {
    cacheFolder, doctorReport, findExecutable, findWhisperEngine, installMissingTools, lastLines, runCommand,
} from './lib/tools.mjs';

/** Folder holding this script. */
const SCRIPT_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
/** The default `.agents` folders every project keeps (Agent Reference › The default `.agents` folders). */
const DEFAULT_AGENTS_FOLDERS = ['specs', 'complete', 'followup', 'archived', 'profile', 'recon'];
/** Options that take no value. `transcript-only` is the skill's own flag (no reading pass) and is accepted here unused. */
const BOOLEAN_OPTIONS = new Set(['install', 'json', 'force', 'cloud', 'single', 'no-frames', 'help', 'zip', 'transcript-only']);
/** Exit code for bad arguments. */
const EXIT_BAD_ARGUMENTS = 2;
/** Default videos processed at the same time. */
const DEFAULT_JOBS = 2;
/** Default zoom enlargement. */
const DEFAULT_ZOOM_SCALE = 3;
/** Milliseconds in a second. */
const MILLISECONDS_PER_SECOND = 1000;
/** Bytes in a megabyte, for size reports. */
const BYTES_PER_MEGABYTE = 1024 * 1024;
/** Transcript modes `--transcript` accepts. */
const TRANSCRIPT_MODES = new Set(['auto', 'captions', 'whisper', 'auto-captions', 'cloud']);

const HELP = `bt-transcribe — training videos → AI-readable transcripts with keyframes

Commands
  doctor [--install]                 tools report; --install adds what is missing (Homebrew / pip --user) and models
  run <inputs…>                      resolve + fetch + assemble
  resolve <inputs…>                  write the workspace's sources.json
  fetch <workspace>                  metadata, transcript, keyframes for each video (resumable)
  assemble <workspace>               per-video Markdown, index.md, digest.md skeleton, transcript.json
  status <workspace> [--json]        progress per video
  frame <workspace> <n> --at <time> [--region x,y,w,h] [--scale ${DEFAULT_ZOOM_SCALE}] [--out file]
                                     full-resolution still of video n, or an enlarged crop (fractions of the frame)
  ocr <image…>                       macOS Vision text recognition, one JSON object per image
  zip <workspace>                    <slug>.zip of documents, JSON and frames (no video or audio)
  clean-media <workspace>            delete downloaded video and audio (frames, zoom and Whisper re-runs need them)

Inputs: video or playlist URLs, local video / audio files, folders of them, .txt files listing any of these.
<workspace>: the workspace folder, or its slug under <project>/.agents/transcripts/.

Options
  --project <dir>          project root (default: the current folder)
  --slug <name>            workspace name (default: from the playlist or first title)
  --single                 a watch?v=…&list=… URL means just that video, not its playlist
  --only <list>            positions to process: 3 | 1,4 | 5-8 | 10-
  --transcript <mode>      auto (default: creator captions → local Whisper → automatic captions → cloud)
                           | captions | whisper | auto-captions | cloud
  --language <code>        spoken language (default en; auto lets Whisper detect it)
  --engine <name>          whisper.cpp | mlx-whisper | openai-whisper (default: the first installed)
  --model <name|path>      whisper.cpp model (default large-v3-turbo-q5_0)
  --glossary "<terms>"     extra names and jargon to prime Whisper with, comma separated
  --cloud                  allow the paid cloud tier (OpenAI whisper-1; needs OPENAI_API_KEY)
  --no-frames              transcript only (lectures, podcasts)
  --frames-per-minute <n>  most keyframes per minute (default ${DEFAULT_FRAMES_PER_MINUTE})
  --change-threshold <f>   fraction of the screen that must change to start a new shot (default 0.06)
  --sample-rate <n>        keyframe samples per second (default 1)
  --max-height <px>        tallest video downloaded (default ${DEFAULT_MAX_HEIGHT})
  --cookies-from-browser <browser>   let yt-dlp use that browser's cookies (YouTube "confirm you're not a bot")
  --jobs <n>               videos at once (default ${DEFAULT_JOBS})
  --force                  redo steps whose results exist
  --zip                    run: also write the zip at the end
`;

/**
 * Splits the command line into a command, positional arguments and options.
 * @param {string[]} argv - Arguments after the script name.
 * @returns {{ command: string | undefined, positionals: string[], options: Record<string, string | boolean> }} The parts.
 * @throws {Error} When an option that takes a value has none.
 */
function parseCommandLine(argv) {
    const positionals = [];
    const options = {};
    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index];
        if (!argument.startsWith('--')) {
            positionals.push(argument);
            continue;
        }
        const [name, inlineValue] = argument.slice(2).split(/=(.*)/s);
        if (BOOLEAN_OPTIONS.has(name)) {
            options[name] = true;
        } else if (inlineValue !== undefined) {
            options[name] = inlineValue;
        } else {
            const value = argv[index + 1];
            if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`);
            options[name] = value;
            index += 1;
        }
    }
    return { command: positionals.shift(), positionals, options };
}

/**
 * Prints one progress line.
 * @param {string} line - The message.
 */
function log(line) {
    process.stdout.write(`bt-transcribe: ${line}\n`);
}

/**
 * Reads a numeric option.
 * @param {Record<string, string | boolean>} options - Parsed options.
 * @param {string} name - Option name.
 * @param {number} fallback - Default.
 * @returns {number} The value.
 * @throws {Error} When it is not a positive number.
 */
function numberOption(options, name, fallback) {
    if (options[name] === undefined) return fallback;
    const value = Number(options[name]);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} must be a positive number`);
    return value;
}

/**
 * Makes sure the project's six default `.agents` folders exist, each with a `.gitkeep` (only missing ones are written).
 * @param {string} projectFolder - The project root.
 */
function ensureAgentsFolders(projectFolder) {
    for (const folder of DEFAULT_AGENTS_FOLDERS) {
        const folderPath = path.join(projectFolder, '.agents', folder);
        mkdirSync(folderPath, { recursive: true });
        const keepPath = path.join(folderPath, '.gitkeep');
        if (!existsSync(keepPath)) writeFileSync(keepPath, '');
    }
}

/**
 * Finds a workspace from a folder path or a slug.
 * @param {string | undefined} workspaceArgument - A folder or a slug.
 * @param {string} projectFolder - The project root.
 * @returns {string} The absolute workspace folder.
 * @throws {Error} When no workspace with a sources.json is found.
 */
function locateWorkspace(workspaceArgument, projectFolder) {
    if (!workspaceArgument) throw new Error('name the workspace (its folder, or its slug under .agents/transcripts/)');
    const candidates = [path.resolve(workspaceArgument), path.join(projectFolder, '.agents', 'transcripts', workspaceArgument)];
    const workspace = candidates.find((candidate) => existsSync(path.join(candidate, 'sources.json')));
    if (!workspace) throw new Error(`no transcript workspace at ${candidates.join(' or ')}`);
    return workspace;
}

/**
 * The executables a run needs, failing early with the install hint when a required one is missing.
 * @param {Record<string, string | boolean>} options - Parsed options.
 * @param {boolean} needsYtDlp - Whether web videos are involved.
 * @returns {import('./lib/pipeline.mjs').Tools} The tools.
 * @throws {Error} When ffmpeg, or yt-dlp for web videos, is missing.
 */
function requireTools(options, needsYtDlp) {
    const ffmpeg = findExecutable('ffmpeg');
    const ffprobe = findExecutable('ffprobe');
    if (!ffmpeg || !ffprobe) throw new Error('ffmpeg is not installed; run `node bt-transcribe.mjs doctor --install`');
    const ytDlp = findExecutable('yt-dlp');
    if (needsYtDlp && !ytDlp) throw new Error('yt-dlp is not installed; run `node bt-transcribe.mjs doctor --install`');
    return { ffmpeg, ffprobe, ytDlp, engine: findWhisperEngine(options.engine) };
}

/**
 * `doctor`: prints the tools report and, with --install, installs what is missing.
 * @param {Record<string, string | boolean>} options - Parsed options.
 * @returns {Promise<number>} Exit code: 0 when everything required (and a transcript path) is ready.
 */
async function commandDoctor(options) {
    if (options.install) {
        const manualCommands = await installMissingTools({ engine: options.engine, model: options.model }, log);
        for (const command of manualCommands) log(`needs a person: ${command}`);
    }
    const report = doctorReport({ engine: options.engine, model: options.model });
    if (options.json) {
        process.stdout.write(`${JSON.stringify({ cache: cacheFolder(), tools: report }, null, 2)}\n`);
    } else {
        for (const entry of report) {
            const mark = entry.found ? 'OK     ' : entry.required ? 'MISSING' : 'missing';
            log(`${mark} ${entry.tool}: ${entry.detail}${entry.found ? '' : `  →  ${entry.install}`}`);
        }
    }
    const requiredReady = report.filter((entry) => entry.required).every((entry) => entry.found);
    return requiredReady ? 0 : 1;
}

/**
 * `resolve`: lists the inputs' videos into a workspace and writes `sources.json`.
 * @param {string[]} inputs - URLs, files, folders, lists.
 * @param {Record<string, string | boolean>} options - Parsed options.
 * @param {string} projectFolder - The project root.
 * @returns {Promise<string>} The workspace folder.
 */
async function commandResolve(inputs, options, projectFolder) {
    if (inputs.length === 0) throw new Error('give at least one input: a video or playlist URL, a file, a folder or a .txt list');
    const resolved = await resolveInputs(inputs, {
        ytDlp: findExecutable('yt-dlp'),
        singleVideo: Boolean(options.single),
        cookiesFromBrowser: options['cookies-from-browser'],
    });
    const slug = slugify(typeof options.slug === 'string' ? options.slug : resolved.seriesTitle);
    const workspace = typeof options.out === 'string' ? path.resolve(options.out) : path.join(projectFolder, '.agents', 'transcripts', slug);
    if (typeof options.out !== 'string') ensureAgentsFolders(projectFolder);
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(workspace, '.gitignore'), 'videos/*/media/\n*.zip\n');
    const videos = resolved.videos.map((video, index) => ({ position: index + 1, folder: videoFolderName(index + 1, video.title), ...video }));
    writeJson(path.join(workspace, 'sources.json'), {
        seriesTitle: resolved.seriesTitle,
        seriesUrl: resolved.seriesUrl,
        slug,
        inputs,
        created: new Date().toISOString(),
        videos,
    });
    log(`${videos.length} video${videos.length === 1 ? '' : 's'} in "${resolved.seriesTitle}" → ${workspace}`);
    return workspace;
}

/**
 * Reads the fetch options from the command line.
 * @param {Record<string, string | boolean>} options - Parsed options.
 * @param {string} projectFolder - The project root.
 * @returns {import('./lib/pipeline.mjs').RunOptions} The run options.
 * @throws {Error} When an option is invalid.
 */
function runOptionsFrom(options, projectFolder) {
    const transcript = typeof options.transcript === 'string' ? options.transcript : 'auto';
    if (!TRANSCRIPT_MODES.has(transcript)) throw new Error(`--transcript must be one of ${[...TRANSCRIPT_MODES].join(', ')}`);
    return {
        transcript,
        frames: !options['no-frames'],
        language: typeof options.language === 'string' ? options.language : 'en',
        model: typeof options.model === 'string' ? options.model : undefined,
        glossary: typeof options.glossary === 'string' ? options.glossary : undefined,
        cloud: Boolean(options.cloud) || transcript === 'cloud',
        framesPerMinute: numberOption(options, 'frames-per-minute', DEFAULT_FRAMES_PER_MINUTE),
        changeThreshold: options['change-threshold'] === undefined ? undefined : numberOption(options, 'change-threshold', 0),
        sampleRate: numberOption(options, 'sample-rate', 1),
        maxHeight: numberOption(options, 'max-height', DEFAULT_MAX_HEIGHT),
        cookiesFromBrowser: typeof options['cookies-from-browser'] === 'string' ? options['cookies-from-browser'] : undefined,
        force: Boolean(options.force),
        projectFolder,
    };
}

/**
 * The videos of a workspace selected by `--only`.
 * @param {string} workspace - The workspace.
 * @param {Record<string, string | boolean>} options - Parsed options.
 * @returns {{ sources: any, videos: any[] }} The sources file and the selected videos.
 */
function selectedVideos(workspace, options) {
    const sources = readJson(path.join(workspace, 'sources.json'));
    const isSelected = parseSelection(typeof options.only === 'string' ? options.only : undefined);
    return { sources, videos: sources.videos.filter((video) => isSelected(video.position)) };
}

/**
 * `fetch`: runs the per-video pipeline over the selected videos, a few at a time.
 * @param {string} workspace - The workspace.
 * @param {Record<string, string | boolean>} options - Parsed options.
 * @param {string} projectFolder - The project root.
 * @returns {Promise<number>} Exit code: 0 when every video got a transcript.
 */
async function commandFetch(workspace, options, projectFolder) {
    const { videos } = selectedVideos(workspace, options);
    const runOptions = runOptionsFrom(options, projectFolder);
    const tools = requireTools(options, videos.some((video) => video.kind === 'web'));
    if (!tools.engine && runOptions.transcript !== 'captions' && runOptions.transcript !== 'auto-captions') {
        log('no local Whisper engine: videos without creator captions fall back to automatic captions (run doctor --install for Whisper)');
    }
    const jobCount = Math.max(1, Math.floor(numberOption(options, 'jobs', DEFAULT_JOBS)));
    const queue = [...videos];
    const outcomes = [];
    const startedAt = Date.now();
    const worker = async () => {
        while (queue.length > 0) {
            const video = queue.shift();
            const outcome = await new VideoJob(video, workspace, tools, runOptions, log).run();
            outcomes.push({ position: video.position, ...outcome });
            log(`progress: ${outcomes.length}/${videos.length} videos done`);
        }
    };
    await Promise.all(Array.from({ length: Math.min(jobCount, videos.length) }, worker));
    const failed = outcomes.filter((outcome) => !outcome.ok);
    log(`fetch finished in ${formatClock((Date.now() - startedAt) / MILLISECONDS_PER_SECOND)}: ${outcomes.length - failed.length} ok, ${failed.length} without a transcript`);
    for (const outcome of failed) log(`  [${outcome.position}] ${outcome.errors.join('; ')}`);
    return failed.length === 0 ? 0 : 1;
}

/**
 * `assemble`: writes each fetched video's Markdown (keeping its note blocks), index.md, the digest skeleton when
 * missing, and the combined transcript.json. Videos not fetched yet are left out and listed.
 * @param {string} workspace - The workspace.
 * @param {string} projectFolder - The project root.
 * @returns {number} Exit code: 0 when at least one video was assembled.
 */
function commandAssemble(workspace, projectFolder) {
    const sources = readJson(path.join(workspace, 'sources.json'));
    const entries = [];
    const combined = [];
    let totalSeconds = 0;
    for (const video of sources.videos) {
        const videoFolder = path.join(workspace, 'videos', video.folder);
        const metadata = readJson(path.join(videoFolder, 'metadata.json'));
        if (!metadata) continue;
        const transcript = readJson(path.join(videoFolder, 'transcript.json'));
        const frames = readJson(path.join(videoFolder, 'frames.json'))?.frames ?? [];
        const documentName = `${video.folder}.md`;
        const documentPath = path.join(videoFolder, documentName);
        const previousDocument = existsSync(documentPath) ? readFileSync(documentPath, 'utf8') : undefined;
        const markdown = renderVideoDocument({ position: video.position, total: sources.videos.length, seriesTitle: sources.seriesTitle, metadata, transcript, frames, previousDocument });
        writeFileSync(documentPath, markdown);
        totalSeconds += metadata.duration || 0;
        entries.push({
            position: video.position,
            title: metadata.title,
            documentPath: `videos/${video.folder}/${documentName}`,
            url: metadata.url,
            duration: metadata.duration,
            transcriptSource: transcript?.source ?? 'none',
            confidence: transcript?.confidence ?? null,
            frames: frames.length,
            notes: countNotes(markdown),
        });
        combined.push({
            position: video.position,
            title: metadata.title,
            source: metadata.url ?? metadata.path,
            duration: metadata.duration,
            chapters: metadata.chapters,
            document: `videos/${video.folder}/${documentName}`,
            transcript: transcript ? { source: transcript.source, engine: transcript.engine, confidence: transcript.confidence, segments: transcript.segments } : null,
            frames: frames.map((frame) => ({ time: frame.time, file: `videos/${video.folder}/${frame.file}` })),
        });
    }
    const workspaceFromProject = path.relative(projectFolder, workspace).split(path.sep).join('/');
    writeFileSync(path.join(workspace, 'index.md'), renderIndex({ seriesTitle: sources.seriesTitle, seriesUrl: sources.seriesUrl, workspaceFromProject, entries }));
    writeJson(path.join(workspace, 'transcript.json'), { series: sources.seriesTitle, source: sources.seriesUrl ?? null, generated: new Date().toISOString(), videos: combined });
    const digestPath = path.join(workspace, 'digest.md');
    if (!existsSync(digestPath)) {
        writeFileSync(digestPath, renderDigestSkeleton({ seriesTitle: sources.seriesTitle, seriesUrl: sources.seriesUrl, videoCount: sources.videos.length, totalSeconds, date: new Date().toISOString().slice(0, 10) }));
    }
    log(`assembled ${entries.length} of ${sources.videos.length} videos → ${path.join(workspace, 'index.md')}`);
    const notFetched = sources.videos.length - entries.length;
    if (notFetched > 0) log(`${notFetched} not fetched yet (fetch them with --only, then assemble again)`);
    return entries.length > 0 ? 0 : 1;
}

/**
 * `status`: one line per video — transcript source and confidence, frames, notes written, errors.
 * @param {string} workspace - The workspace.
 * @param {Record<string, string | boolean>} options - Parsed options.
 * @returns {number} Exit code.
 */
function commandStatus(workspace, options) {
    const sources = readJson(path.join(workspace, 'sources.json'));
    const rows = sources.videos.map((video) => {
        const videoFolder = path.join(workspace, 'videos', video.folder);
        const state = readJson(path.join(videoFolder, 'state.json'));
        const transcript = readJson(path.join(videoFolder, 'transcript.json'));
        const frames = readJson(path.join(videoFolder, 'frames.json'))?.frames ?? [];
        const documentPath = path.join(videoFolder, `${video.folder}.md`);
        const notes = existsSync(documentPath) ? countNotes(readFileSync(documentPath, 'utf8')) : { total: 0, written: 0 };
        return { position: video.position, title: video.title, transcript: transcript?.source ?? 'none', confidence: transcript?.confidence ?? null, frames: frames.length, notes, errors: state?.errors ?? [] };
    });
    const digestPath = path.join(workspace, 'digest.md');
    const digestNotes = existsSync(digestPath) ? countNotes(readFileSync(digestPath, 'utf8')) : { total: 0, written: 0 };
    if (options.json) {
        process.stdout.write(`${JSON.stringify({ workspace, digest: digestNotes, videos: rows }, null, 2)}\n`);
        return 0;
    }
    for (const row of rows) {
        const confidence = typeof row.confidence === 'number' ? ` ${Math.round(row.confidence * 100)}%` : '';
        const errors = row.errors.length > 0 ? `  ! ${row.errors.join('; ')}` : '';
        log(`[${String(row.position).padStart(2, '0')}] ${row.transcript}${confidence} · ${row.frames} frames · notes ${row.notes.written}/${row.notes.total} · ${row.title}${errors}`);
    }
    log(`digest notes ${digestNotes.written}/${digestNotes.total}`);
    return 0;
}

/**
 * `frame`: extracts a full-resolution still of one video at a time, or an enlarged crop of part of it.
 * @param {string} workspace - The workspace.
 * @param {string | undefined} positionArgument - The video's position.
 * @param {Record<string, string | boolean>} options - Parsed options (`--at`, `--region`, `--scale`, `--out`).
 * @returns {Promise<number>} Exit code.
 */
async function commandFrame(workspace, positionArgument, options) {
    const sources = readJson(path.join(workspace, 'sources.json'));
    const video = sources.videos.find((candidate) => candidate.position === Number(positionArgument));
    if (!video) throw new Error(`no video at position ${positionArgument}`);
    if (options.at === undefined) throw new Error('--at <time> is required (seconds, mm:ss or h:mm:ss)');
    const time = parseClock(String(options.at));
    const videoFolder = path.join(workspace, 'videos', video.folder);
    const framesInfo = readJson(path.join(videoFolder, 'frames.json'));
    const videoPath = video.kind === 'file' ? video.path : framesInfo ? path.resolve(videoFolder, framesInfo.video) : undefined;
    if (!videoPath || !existsSync(videoPath)) throw new Error('the video file is not downloaded (run fetch with frames on; clean-media removes it)');
    const region = typeof options.region === 'string' ? parseRegion(options.region) : undefined;
    const scale = region ? numberOption(options, 'scale', DEFAULT_ZOOM_SCALE) : numberOption(options, 'scale', 1);
    const regionLabel = region ? `-${[region.x, region.y, region.width, region.height].map((value) => Math.round(value * 100)).join('-')}` : '';
    const defaultName = `z${String(Math.round(time)).padStart(5, '0')}${regionLabel}.png`;
    const outputPath = typeof options.out === 'string' ? path.resolve(options.out) : path.join(videoFolder, 'zoom', defaultName);
    const tools = requireTools(options, false);
    await extractStill(tools.ffmpeg, videoPath, time, outputPath, { region, scale });
    process.stdout.write(`${outputPath}\n`);
    return 0;
}

/**
 * `ocr`: compiles the Vision helper once into the cache, then prints the text it finds in each image.
 * @param {string[]} images - Image paths.
 * @returns {Promise<number>} Exit code.
 */
async function commandOcr(images) {
    if (process.platform !== 'darwin') throw new Error('ocr uses Apple Vision and runs on macOS only; read the frame or a zoom crop instead');
    if (images.length === 0) throw new Error('give at least one image');
    const binaryPath = path.join(cacheFolder(), 'bin', 'vision-ocr');
    const sourcePath = path.join(SCRIPT_DIRECTORY, 'vision-ocr.swift');
    const isStale = !existsSync(binaryPath) || statSync(binaryPath).mtimeMs < statSync(sourcePath).mtimeMs;
    if (isStale) {
        const swiftc = findExecutable('swiftc');
        if (!swiftc) throw new Error('swiftc is not installed (xcode-select --install)');
        mkdirSync(path.dirname(binaryPath), { recursive: true });
        const compiled = await runCommand(swiftc, ['-O', sourcePath, '-o', binaryPath]);
        if (compiled.code !== 0) throw new Error(`could not compile vision-ocr: ${lastLines(compiled.stderr)}`);
    }
    const result = await runCommand(binaryPath, images.map((image) => path.resolve(image)));
    process.stdout.write(result.stdout);
    return result.code === 0 ? 0 : 1;
}

/**
 * `zip`: bundles the documents, JSON and frames into `<slug>.zip` inside the workspace, without video or audio, for
 * uploading to a chat or sharing.
 * @param {string} workspace - The workspace.
 * @returns {Promise<number>} Exit code.
 */
async function commandZip(workspace) {
    const sources = readJson(path.join(workspace, 'sources.json'));
    const zipPath = path.join(workspace, `${sources.slug}.zip`);
    rmSync(zipPath, { force: true });
    const zip = findExecutable('zip');
    const result = zip
        ? await runCommand(zip, ['-r', '-q', zipPath, '.', '-x', 'videos/*/media/*', '*.zip', '.gitignore'], { cwd: workspace })
        : await runCommand(findExecutable('tar') ?? 'tar', ['-a', '-c', '-f', zipPath, '--exclude=media', '--exclude=*.zip', '.'], { cwd: workspace });
    if (result.code !== 0) throw new Error(`zip failed: ${lastLines(result.stderr)}`);
    log(`${zipPath} (${(statSync(zipPath).size / BYTES_PER_MEGABYTE).toFixed(1)} MB)`);
    return 0;
}

/**
 * `clean-media`: deletes each selected video's downloaded media folder (video, audio, raw captions).
 * @param {string} workspace - The workspace.
 * @param {Record<string, string | boolean>} options - Parsed options.
 * @returns {number} Exit code.
 */
function commandCleanMedia(workspace, options) {
    const { videos } = selectedVideos(workspace, options);
    let freedBytes = 0;
    for (const video of videos) {
        const mediaFolder = path.join(workspace, 'videos', video.folder, 'media');
        if (!existsSync(mediaFolder)) continue;
        for (const name of readdirSync(mediaFolder)) freedBytes += statSync(path.join(mediaFolder, name)).size;
        rmSync(mediaFolder, { recursive: true, force: true });
    }
    log(`removed downloaded media of ${videos.length} videos (${(freedBytes / BYTES_PER_MEGABYTE).toFixed(0)} MB)`);
    return 0;
}

/**
 * Runs the command line.
 * @returns {Promise<number>} The exit code.
 */
async function main() {
    let parsed;
    try {
        parsed = parseCommandLine(process.argv.slice(2));
    } catch (error) {
        process.stderr.write(`bt-transcribe: ${error.message}\n`);
        return EXIT_BAD_ARGUMENTS;
    }
    const { command, positionals, options } = parsed;
    if (!command || options.help || command === 'help') {
        process.stdout.write(HELP);
        return command ? 0 : EXIT_BAD_ARGUMENTS;
    }
    const projectFolder = path.resolve(typeof options.project === 'string' ? options.project : process.cwd());
    try {
        switch (command) {
            case 'doctor':
                return await commandDoctor(options);
            case 'resolve':
                await commandResolve(positionals, options, projectFolder);
                return 0;
            case 'run': {
                const workspace = await commandResolve(positionals, options, projectFolder);
                const fetchCode = await commandFetch(workspace, options, projectFolder);
                const assembleCode = commandAssemble(workspace, projectFolder);
                if (options.zip) await commandZip(workspace);
                return fetchCode || assembleCode;
            }
            case 'fetch':
                return await commandFetch(locateWorkspace(positionals[0], projectFolder), options, projectFolder);
            case 'assemble':
                return commandAssemble(locateWorkspace(positionals[0], projectFolder), projectFolder);
            case 'status':
                return commandStatus(locateWorkspace(positionals[0], projectFolder), options);
            case 'frame':
                return await commandFrame(locateWorkspace(positionals[0], projectFolder), positionals[1], options);
            case 'ocr':
                return await commandOcr(positionals);
            case 'zip':
                return await commandZip(locateWorkspace(positionals[0], projectFolder));
            case 'clean-media':
                return commandCleanMedia(locateWorkspace(positionals[0], projectFolder), options);
            default:
                process.stderr.write(`bt-transcribe: unknown command "${command}"\n\n${HELP}`);
                return EXIT_BAD_ARGUMENTS;
        }
    } catch (error) {
        process.stderr.write(`bt-transcribe: FAILED ${error.message}\n`);
        return 1;
    }
}

process.exitCode = await main();
