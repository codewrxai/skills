/**
 * The per-video pipeline of bt-transcribe: metadata, media, the transcript (best source first, falling back tier by
 * tier) and the keyframes. Every step writes its result into the video's folder and is skipped on a re-run when that
 * result already exists, so an interrupted playlist resumes where it stopped.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
    groupPieces, normalizeWhisperCpp, normalizeWhisperSegments, parseJson3, parseTimedText, removeRepeatedSegments,
    transcriptConfidence,
} from './captions.mjs';
import { extractStill, keyframeFileName, sampleSignatures, selectKeyframes } from './frames.mjs';
import {
    DEFAULT_MLX_MODEL, DEFAULT_PYTHON_WHISPER_MODEL, DEFAULT_WHISPER_CPP_MODEL, lastLines, runCommand, vadModelPath,
    whisperCppModelPath,
} from './tools.mjs';

/** Every transcript source, best first. */
export const TRANSCRIPT_SOURCES = ['captions', 'whisper', 'auto-captions', 'cloud'];
/** Subtitle codecs ffmpeg can turn into SRT (bitmap subtitles such as DVD and PGS cannot be read as text). */
const TEXT_SUBTITLE_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);
/** Terms that speech recognition mishears in game-development tutorials; they prime Whisper's vocabulary. */
const GAME_DEVELOPMENT_GLOSSARY = [
    'GameObject', 'prefab', 'Inspector', 'Hierarchy', 'Rigidbody', 'Collider', 'Animator', 'blend tree', 'Bolt',
    'Flow Graph', 'State Graph', 'Script Graph', 'Super Unit', 'visual scripting', 'Shader Graph', 'NavMesh', 'raycast',
    'Blueprint', 'Unreal', 'Godot', 'GDScript', 'C#', 'Vector3', 'Quaternion', 'Babylon',
];
/** Longest Whisper prompt, in characters (whisper.cpp accepts about 224 tokens). */
const MAX_PROMPT_CHARACTERS = 600;
/** Length of each audio chunk sent to the cloud API, in seconds (keeps each upload far under its 25 MB limit). */
const CLOUD_CHUNK_SECONDS = 600;
/** The OpenAI transcription endpoint used by the opt-in cloud tier. */
const OPENAI_TRANSCRIPTION_URL = 'https://api.openai.com/v1/audio/transcriptions';
/** The OpenAI model used by the cloud tier; it is the one that returns timestamped segments. */
const OPENAI_TRANSCRIPTION_MODEL = 'whisper-1';
/** Default most keyframes per minute of video. */
export const DEFAULT_FRAMES_PER_MINUTE = 5;
/** Every video may keep at least this many keyframes, however short it is. */
const MIN_FRAMES_PER_VIDEO = 10;
/** Seconds in a minute. */
const SECONDS_PER_MINUTE = 60;
/** Milliseconds in a second. */
const MILLISECONDS_PER_SECOND = 1000;
/** Default tallest video downloaded for frames, in pixels. */
export const DEFAULT_MAX_HEIGHT = 1080;

/**
 * @typedef {object} Tools The executables a run uses.
 * @property {string} ffmpeg ffmpeg.
 * @property {string} ffprobe ffprobe.
 * @property {string} [ytDlp] yt-dlp, for web video.
 * @property {import('./tools.mjs').WhisperEngine} [engine] The local Whisper engine.
 */

/**
 * @typedef {object} RunOptions What the user asked for (`fetch` options).
 * @property {'auto' | 'captions' | 'whisper' | 'auto-captions' | 'cloud'} transcript Which transcript source.
 * @property {boolean} frames Whether to extract keyframes.
 * @property {string} language Spoken language code, or `auto`.
 * @property {string} [model] whisper.cpp model name or path.
 * @property {string} [glossary] Extra terms for the Whisper prompt.
 * @property {boolean} cloud Whether the paid cloud tier may be used.
 * @property {number} framesPerMinute Most keyframes per minute.
 * @property {number} [changeThreshold] Keyframe shot-change threshold.
 * @property {number} sampleRate Keyframe samples per second.
 * @property {number} maxHeight Tallest video to download.
 * @property {string} [cookiesFromBrowser] Browser whose cookies yt-dlp uses.
 * @property {boolean} force Redo steps whose results exist.
 * @property {string} projectFolder Where `.env` is looked for.
 */

/**
 * @typedef {object} VideoMetadata What is known about one video, saved as `metadata.json`.
 * @property {'web' | 'file'} kind Where it comes from.
 * @property {string} title Title.
 * @property {string} [url] Page URL.
 * @property {string} [id] Site video id.
 * @property {string} [path] Local file.
 * @property {string} [description] The page description (links to project files often live here).
 * @property {string} [uploader] Channel or author.
 * @property {string} [uploadDate] `YYYYMMDD`.
 * @property {number} duration Length in seconds.
 * @property {Array<{ start: number, end: number, title: string }>} chapters Chapters, possibly empty.
 * @property {boolean} hasVideo Whether there is a picture (false for audio files).
 * @property {number} [height] Tallest available picture height, in pixels.
 * @property {string[]} creatorCaptionLanguages Languages with captions the creator wrote.
 * @property {string[]} autoCaptionLanguages Languages with automatic captions.
 * @property {Array<{ index: number, codec: string, language?: string }>} subtitleStreams Text subtitle streams in a local file.
 */

/**
 * Orders the transcript sources to try. `auto` tries creator captions, then local Whisper, then automatic captions
 * (unpunctuated and often wrong on names), then the paid cloud API only when it is allowed.
 * @param {{ mode: string, hasCreatorCaptions: boolean, hasAutoCaptions: boolean, hasLocalEngine: boolean, cloudAllowed: boolean }} availability - What exists.
 * @returns {string[]} The sources to try, in order.
 */
export function planTranscriptSources(availability) {
    const available = {
        captions: availability.hasCreatorCaptions,
        whisper: availability.hasLocalEngine,
        'auto-captions': availability.hasAutoCaptions,
        cloud: availability.cloudAllowed,
    };
    if (availability.mode === 'auto') return TRANSCRIPT_SOURCES.filter((source) => available[source]);
    if (availability.mode === 'captions') return ['captions', 'auto-captions'].filter((source) => available[source]);
    if (availability.mode === 'cloud') return ['cloud'];
    return [availability.mode];
}

/**
 * Builds the Whisper prompt: the title and chapter titles (names the speaker will say) and the glossary.
 * @param {VideoMetadata} metadata - The video.
 * @param {string} [extraGlossary] - The user's terms, comma separated.
 * @returns {string} The prompt.
 */
export function buildWhisperPrompt(metadata, extraGlossary) {
    const chapterTitles = metadata.chapters.map((chapter) => chapter.title).join(', ');
    const terms = [extraGlossary, GAME_DEVELOPMENT_GLOSSARY.join(', ')].filter(Boolean).join(', ');
    const prompt = [metadata.title, chapterTitles, `Terms: ${terms}.`].filter(Boolean).join('. ');
    return prompt.slice(0, MAX_PROMPT_CHARACTERS);
}

/**
 * Picks the caption track for a language: the exact code, then `<code>-orig` (YouTube's original-language track), then
 * any regional variant such as `en-US`.
 * @param {string[]} languages - Available track codes.
 * @param {string} language - Wanted language code.
 * @param {boolean} preferOriginal - Prefer `<code>-orig` over the exact code (automatic captions).
 * @returns {string | undefined} The track code.
 */
export function pickCaptionLanguage(languages, language, preferOriginal) {
    const wanted = language === 'auto' ? 'en' : language;
    const order = preferOriginal ? [`${wanted}-orig`, wanted] : [wanted, `${wanted}-orig`];
    return order.find((code) => languages.includes(code)) ?? languages.find((code) => code.startsWith(`${wanted}-`));
}

/**
 * Writes a JSON file with two-space indentation.
 * @param {string} filePath - The file.
 * @param {unknown} value - What to write.
 */
export function writeJson(filePath, value) {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/**
 * Reads a JSON file.
 * @param {string} filePath - The file.
 * @returns {any} The parsed value, or undefined when the file is missing.
 */
export function readJson(filePath) {
    if (!existsSync(filePath)) return undefined;
    return JSON.parse(readFileSync(filePath, 'utf8'));
}

/**
 * The yt-dlp arguments every call shares.
 * @param {RunOptions} options - The run options.
 * @returns {string[]} The arguments.
 */
function sharedYtDlpArguments(options) {
    const commandArguments = ['--no-progress', '--no-warnings'];
    if (options.cookiesFromBrowser) commandArguments.push('--cookies-from-browser', options.cookiesFromBrowser);
    return commandArguments;
}

/**
 * Reads a web video's metadata with yt-dlp (no download).
 * @param {Tools} tools - Executables.
 * @param {string} url - The page.
 * @param {RunOptions} options - The run options.
 * @returns {Promise<VideoMetadata>} The metadata.
 * @throws {Error} When yt-dlp fails.
 */
async function readWebMetadata(tools, url, options) {
    const result = await runCommand(tools.ytDlp, [...sharedYtDlpArguments(options), '--dump-single-json', '--skip-download', '--no-playlist', url]);
    if (result.code !== 0) throw new Error(`yt-dlp could not read ${url}: ${lastLines(result.stderr)}`);
    const info = JSON.parse(result.stdout);
    const heights = (info.formats ?? []).map((format) => format.height).filter((height) => typeof height === 'number');
    return {
        kind: 'web',
        title: info.title ?? info.id,
        url: info.webpage_url ?? url,
        id: info.id,
        description: info.description ?? '',
        uploader: info.uploader ?? info.channel ?? undefined,
        uploadDate: info.upload_date ?? undefined,
        duration: info.duration ?? 0,
        chapters: (info.chapters ?? []).map((chapter) => ({ start: chapter.start_time, end: chapter.end_time, title: chapter.title })),
        hasVideo: heights.length > 0,
        height: heights.length > 0 ? Math.max(...heights) : undefined,
        creatorCaptionLanguages: Object.keys(info.subtitles ?? {}).filter((code) => code !== 'live_chat'),
        autoCaptionLanguages: Object.keys(info.automatic_captions ?? {}),
        subtitleStreams: [],
    };
}

/**
 * Reads a local file's metadata with ffprobe.
 * @param {Tools} tools - Executables.
 * @param {string} filePath - The file.
 * @param {string} title - Its title (the file name).
 * @returns {Promise<VideoMetadata>} The metadata.
 * @throws {Error} When ffprobe fails.
 */
async function readFileMetadata(tools, filePath, title) {
    const result = await runCommand(tools.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-show_chapters', filePath]);
    if (result.code !== 0) throw new Error(`ffprobe could not read ${filePath}: ${lastLines(result.stderr)}`);
    const info = JSON.parse(result.stdout);
    const streams = info.streams ?? [];
    const pictureStreams = streams.filter((stream) => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1);
    return {
        kind: 'file',
        title: info.format?.tags?.title ?? title,
        path: filePath,
        description: info.format?.tags?.comment ?? '',
        duration: Number(info.format?.duration ?? 0),
        chapters: (info.chapters ?? []).map((chapter, index) => ({
            start: Number(chapter.start_time),
            end: Number(chapter.end_time),
            title: chapter.tags?.title ?? `Chapter ${index + 1}`,
        })),
        hasVideo: pictureStreams.length > 0,
        height: pictureStreams.length > 0 ? Math.max(...pictureStreams.map((stream) => stream.height ?? 0)) : undefined,
        creatorCaptionLanguages: [],
        autoCaptionLanguages: [],
        subtitleStreams: streams
            .filter((stream) => stream.codec_type === 'subtitle' && TEXT_SUBTITLE_CODECS.has(stream.codec_name))
            .map((stream, subtitleIndex) => ({ index: subtitleIndex, codec: stream.codec_name, language: stream.tags?.language })),
    };
}

/**
 * Subtitle files beside a local video: `<name>.srt`, `<name>.vtt`, `<name>.<lang>.srt`, `<name>.<lang>.vtt`.
 * @param {string} filePath - The video.
 * @param {string} language - Wanted language.
 * @returns {string | undefined} The first sidecar found.
 */
function findSidecarCaptions(filePath, language) {
    const base = filePath.slice(0, filePath.length - path.extname(filePath).length);
    const suffixes = [`.${language}.srt`, `.${language}.vtt`, '.srt', '.vtt'];
    return suffixes.map((suffix) => `${base}${suffix}`).find((candidate) => existsSync(candidate));
}

/**
 * The first file in a folder whose name starts with a prefix (a finished download, not a `.part` file).
 * @param {string} folder - The folder.
 * @param {string} prefix - The name prefix.
 * @returns {string | undefined} The file path.
 */
function findDownloaded(folder, prefix) {
    if (!existsSync(folder)) return undefined;
    const name = readdirSync(folder).find((entry) => entry.startsWith(prefix) && !/\.(part|ytdl|temp)$/.test(entry));
    return name ? path.join(folder, name) : undefined;
}

/**
 * Per-video step runner: holds the video's folder, tools and options, and runs each step of the pipeline.
 */
export class VideoJob {
    /**
     * @param {import('./sources.mjs').VideoSource & { folder: string, position: number }} video - The video and its folder name.
     * @param {string} workspaceFolder - The transcript workspace.
     * @param {Tools} tools - Executables.
     * @param {RunOptions} options - The run options.
     * @param {(line: string) => void} log - Progress output.
     */
    constructor(video, workspaceFolder, tools, options, log) {
        /** The video and its folder name. */
        this.video = video;
        /** Absolute folder of this video's results. */
        this.folder = path.join(workspaceFolder, 'videos', video.folder);
        /** Downloads and intermediate files (git-ignored, left out of the zip). */
        this.mediaFolder = path.join(this.folder, 'media');
        /** Executables. */
        this.tools = tools;
        /** The run options. */
        this.options = options;
        /** Progress output, prefixed with the video's position. */
        this.log = (line) => log(`[${String(video.position).padStart(2, '0')}] ${line}`);
        /** @type {VideoMetadata | undefined} */
        this.metadata = undefined;
    }

    /**
     * Runs metadata, transcript and keyframes, recording each step's outcome in `state.json`.
     * @returns {Promise<{ ok: boolean, transcriptSource?: string, frames?: number, errors: string[] }>} The outcome.
     */
    async run() {
        mkdirSync(this.mediaFolder, { recursive: true });
        const errors = [];
        let transcriptSource;
        let frameCount;
        try {
            this.metadata = await this.loadMetadata();
        } catch (error) {
            errors.push(error.message);
            this.log(`FAILED metadata: ${error.message}`);
            writeJson(path.join(this.folder, 'state.json'), { ok: false, errors, updated: new Date().toISOString() });
            return { ok: false, errors };
        }
        try {
            transcriptSource = await this.ensureTranscript();
        } catch (error) {
            errors.push(error.message);
            this.log(`FAILED transcript: ${error.message}`);
        }
        if (this.options.frames && this.metadata.hasVideo) {
            try {
                frameCount = await this.ensureKeyframes();
            } catch (error) {
                errors.push(error.message);
                this.log(`FAILED keyframes: ${error.message}`);
            }
        }
        const ok = transcriptSource !== undefined;
        writeJson(path.join(this.folder, 'state.json'), { ok, transcriptSource, frames: frameCount ?? 0, errors, updated: new Date().toISOString() });
        return { ok, transcriptSource, frames: frameCount, errors };
    }

    /**
     * Reads `metadata.json`, or fetches the metadata and writes it.
     * @returns {Promise<VideoMetadata>} The metadata.
     */
    async loadMetadata() {
        const metadataPath = path.join(this.folder, 'metadata.json');
        const saved = readJson(metadataPath);
        if (saved && !this.options.force) return saved;
        const metadata = this.video.kind === 'web'
            ? await readWebMetadata(this.tools, this.video.url, this.options)
            : await readFileMetadata(this.tools, this.video.path, this.video.title);
        writeJson(metadataPath, metadata);
        this.log(`${metadata.title} (${Math.round(metadata.duration / SECONDS_PER_MINUTE)} min, ${metadata.chapters.length} chapters)`);
        return metadata;
    }

    /**
     * The video file for frames and zoom crops: the local file, or a download at most `maxHeight` tall.
     * @returns {Promise<string>} The video path.
     * @throws {Error} When the download fails.
     */
    async ensureVideoFile() {
        if (this.video.kind === 'file') return this.video.path;
        const existing = findDownloaded(this.mediaFolder, 'video.');
        if (existing) return existing;
        const height = this.options.maxHeight;
        const format = `bv*[height<=${height}]+ba/b[height<=${height}]/bv*+ba/b`;
        this.log(`downloading video (≤${height}p) …`);
        const result = await runCommand(this.tools.ytDlp, [...sharedYtDlpArguments(this.options), '--no-playlist', '-f', format, '--merge-output-format', 'mp4', '-o', path.join(this.mediaFolder, 'video.%(ext)s'), this.video.url]);
        const downloaded = findDownloaded(this.mediaFolder, 'video.');
        if (result.code !== 0 || !downloaded) throw new Error(`video download failed: ${lastLines(result.stderr)}`);
        return downloaded;
    }

    /**
     * 16 kHz mono WAV of the speech, as every Whisper engine wants it.
     * @returns {Promise<string>} The WAV path.
     * @throws {Error} When the download or conversion fails.
     */
    async ensureAudioFile() {
        const wavPath = path.join(this.mediaFolder, 'audio.wav');
        if (existsSync(wavPath)) return wavPath;
        let sourcePath;
        if (this.video.kind === 'file') {
            sourcePath = this.video.path;
        } else if (this.options.frames && this.metadata.hasVideo) {
            sourcePath = await this.ensureVideoFile();
        } else {
            sourcePath = findDownloaded(this.mediaFolder, 'audio-source.');
            if (!sourcePath) {
                this.log('downloading audio …');
                const result = await runCommand(this.tools.ytDlp, [...sharedYtDlpArguments(this.options), '--no-playlist', '-f', 'ba/b', '-o', path.join(this.mediaFolder, 'audio-source.%(ext)s'), this.video.url]);
                sourcePath = findDownloaded(this.mediaFolder, 'audio-source.');
                if (result.code !== 0 || !sourcePath) throw new Error(`audio download failed: ${lastLines(result.stderr)}`);
            }
        }
        const result = await runCommand(this.tools.ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', sourcePath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath]);
        if (result.code !== 0) throw new Error(`audio conversion failed: ${lastLines(result.stderr)}`);
        return wavPath;
    }

    /**
     * Makes `transcript.json` from the best source that works, trying each planned source in turn.
     * @returns {Promise<string>} The source used.
     * @throws {Error} When every source fails.
     */
    async ensureTranscript() {
        const transcriptPath = path.join(this.folder, 'transcript.json');
        const saved = readJson(transcriptPath);
        const modeAgrees = this.options.transcript === 'auto' || saved?.source === this.options.transcript;
        if (saved && modeAgrees && !this.options.force) return saved.source;
        const metadata = this.metadata;
        const hasCreatorCaptions = this.video.kind === 'web'
            ? pickCaptionLanguage(metadata.creatorCaptionLanguages, this.options.language, false) !== undefined
            : metadata.subtitleStreams.length > 0 || findSidecarCaptions(this.video.path, this.options.language) !== undefined;
        const plan = planTranscriptSources({
            mode: this.options.transcript,
            hasCreatorCaptions,
            hasAutoCaptions: pickCaptionLanguage(metadata.autoCaptionLanguages, this.options.language, true) !== undefined,
            hasLocalEngine: this.tools.engine !== undefined,
            cloudAllowed: this.options.cloud,
        });
        if (plan.length === 0) throw new Error('no transcript source: no captions, no local Whisper engine (run doctor --install), and --cloud not given');
        const attempts = [];
        for (const source of plan) {
            const startedAt = Date.now();
            try {
                const { segments, engine } = await this.transcribeFrom(source);
                if (segments.length === 0) throw new Error('no speech found');
                const cleanSegments = removeRepeatedSegments(segments).map(roundSegment);
                const seconds = Math.round((Date.now() - startedAt) / MILLISECONDS_PER_SECOND);
                attempts.push({ source, ok: true, seconds });
                const confidence = transcriptConfidence(cleanSegments);
                writeJson(transcriptPath, {
                    source,
                    engine,
                    language: this.options.language,
                    confidence: confidence === undefined ? null : Number(confidence.toFixed(3)),
                    punctuated: source !== 'auto-captions',
                    attempts,
                    segments: cleanSegments,
                });
                this.log(`transcript from ${source} (${engine}) — ${cleanSegments.length} segments, ${seconds}s`);
                return source;
            } catch (error) {
                attempts.push({ source, ok: false, reason: error.message });
                this.log(`${source} failed: ${error.message} — trying the next source`);
            }
        }
        throw new Error(`every transcript source failed: ${attempts.map((attempt) => `${attempt.source}: ${attempt.reason}`).join('; ')}`);
    }

    /**
     * Gets segments from one source.
     * @param {string} source - `captions`, `whisper`, `auto-captions` or `cloud`.
     * @returns {Promise<{ segments: import('./captions.mjs').TranscriptSegment[], engine: string }>} The segments and what made them.
     */
    async transcribeFrom(source) {
        if (source === 'captions') return this.video.kind === 'web' ? this.downloadCaptions(false) : this.readLocalCaptions();
        if (source === 'auto-captions') return this.downloadCaptions(true);
        if (source === 'whisper') return this.transcribeLocally();
        return this.transcribeInCloud();
    }

    /**
     * Downloads a web video's creator captions or automatic captions as json3 (VTT when json3 is not offered).
     * @param {boolean} automatic - Automatic captions instead of the creator's.
     * @returns {Promise<{ segments: import('./captions.mjs').TranscriptSegment[], engine: string }>} The segments.
     * @throws {Error} When the download fails.
     */
    async downloadCaptions(automatic) {
        const languages = automatic ? this.metadata.autoCaptionLanguages : this.metadata.creatorCaptionLanguages;
        const track = pickCaptionLanguage(languages, this.options.language, automatic);
        if (!track) throw new Error(`no ${automatic ? 'automatic' : 'creator'} captions in ${this.options.language}`);
        const prefix = automatic ? 'auto-captions' : 'captions';
        for (const entry of readdirSync(this.mediaFolder)) if (entry.startsWith(`${prefix}.`)) rmSync(path.join(this.mediaFolder, entry));
        const result = await runCommand(this.tools.ytDlp, [
            ...sharedYtDlpArguments(this.options), '--no-playlist', '--skip-download', automatic ? '--write-auto-subs' : '--write-subs',
            '--sub-langs', track, '--sub-format', 'json3/vtt/srt/best', '-o', path.join(this.mediaFolder, `${prefix}.%(ext)s`), this.video.url,
        ]);
        const captionFile = findDownloaded(this.mediaFolder, `${prefix}.`);
        if (result.code !== 0 || !captionFile) throw new Error(`caption download failed: ${lastLines(result.stderr)}`);
        const text = readFileSync(captionFile, 'utf8');
        const pieces = captionFile.endsWith('.json3') ? parseJson3(JSON.parse(text)) : parseTimedText(text);
        return { segments: groupPieces(pieces), engine: `youtube ${automatic ? 'automatic' : 'creator'} captions (${track})` };
    }

    /**
     * Reads a local video's captions: a sidecar `.srt` / `.vtt` file, else its first text subtitle stream.
     * @returns {Promise<{ segments: import('./captions.mjs').TranscriptSegment[], engine: string }>} The segments.
     * @throws {Error} When there are none or the stream cannot be read.
     */
    async readLocalCaptions() {
        const sidecar = findSidecarCaptions(this.video.path, this.options.language);
        if (sidecar) return { segments: groupPieces(parseTimedText(readFileSync(sidecar, 'utf8'))), engine: `sidecar ${path.basename(sidecar)}` };
        const stream = this.metadata.subtitleStreams.find((candidate) => candidate.language?.startsWith(this.options.language)) ?? this.metadata.subtitleStreams[0];
        if (!stream) throw new Error('no sidecar captions and no text subtitle stream');
        const srtPath = path.join(this.mediaFolder, 'captions.srt');
        const result = await runCommand(this.tools.ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', this.video.path, '-map', `0:s:${stream.index}`, '-f', 'srt', srtPath]);
        if (result.code !== 0) throw new Error(`subtitle stream extraction failed: ${lastLines(result.stderr)}`);
        return { segments: groupPieces(parseTimedText(readFileSync(srtPath, 'utf8'))), engine: `embedded ${stream.codec} subtitles` };
    }

    /**
     * Transcribes the audio with the local Whisper engine (whisper.cpp with voice-activity detection, mlx-whisper or
     * OpenAI's Python Whisper), primed with the title, chapters and glossary.
     * @returns {Promise<{ segments: import('./captions.mjs').TranscriptSegment[], engine: string }>} The segments.
     * @throws {Error} When no engine is installed or it fails.
     */
    async transcribeLocally() {
        const engine = this.tools.engine;
        if (!engine) throw new Error('no local Whisper engine installed');
        const wavPath = await this.ensureAudioFile();
        const prompt = buildWhisperPrompt(this.metadata, this.options.glossary);
        const language = this.options.language;
        this.log(`transcribing locally with ${engine.name} …`);
        if (engine.name === 'whisper.cpp') {
            const modelPath = whisperCppModelPath(this.options.model ?? DEFAULT_WHISPER_CPP_MODEL);
            if (!existsSync(modelPath)) throw new Error(`whisper.cpp model missing: ${modelPath} (run doctor --install)`);
            const outputBase = path.join(this.mediaFolder, 'whisper');
            const commandArguments = ['-m', modelPath, '-f', wavPath, '-l', language, '-ojf', '-of', outputBase, '-np', '--prompt', prompt];
            if (existsSync(vadModelPath())) commandArguments.push('--vad', '-vm', vadModelPath());
            const result = await runCommand(engine.program, commandArguments);
            if (result.code !== 0 || !existsSync(`${outputBase}.json`)) throw new Error(`whisper.cpp failed: ${lastLines(result.stderr)}`);
            return { segments: normalizeWhisperCpp(JSON.parse(readFileSync(`${outputBase}.json`, 'utf8'))), engine: `whisper.cpp ${path.basename(modelPath, '.bin').replace(/^ggml-/, '')}` };
        }
        const languageArguments = language === 'auto' ? [] : ['--language', language];
        if (engine.name === 'mlx-whisper') {
            const result = await runCommand(engine.program, [wavPath, '--model', DEFAULT_MLX_MODEL, ...languageArguments, '--initial-prompt', prompt, '--output-format', 'json', '--output-dir', this.mediaFolder, '--output-name', 'whisper']);
            const outputPath = path.join(this.mediaFolder, 'whisper.json');
            if (result.code !== 0 || !existsSync(outputPath)) throw new Error(`mlx-whisper failed: ${lastLines(result.stderr)}`);
            return { segments: normalizeWhisperSegments(JSON.parse(readFileSync(outputPath, 'utf8'))), engine: `mlx-whisper ${DEFAULT_MLX_MODEL}` };
        }
        const result = await runCommand(engine.program, [wavPath, '--model', DEFAULT_PYTHON_WHISPER_MODEL, ...languageArguments, '--initial_prompt', prompt, '--output_format', 'json', '--output_dir', this.mediaFolder]);
        const outputPath = path.join(this.mediaFolder, 'audio.json');
        if (result.code !== 0 || !existsSync(outputPath)) throw new Error(`openai-whisper failed: ${lastLines(result.stderr)}`);
        return { segments: normalizeWhisperSegments(JSON.parse(readFileSync(outputPath, 'utf8'))), engine: `openai-whisper ${DEFAULT_PYTHON_WHISPER_MODEL}` };
    }

    /**
     * The paid cloud tier (only with `--cloud`): OpenAI's transcription API, the audio sent in 10-minute chunks.
     * @returns {Promise<{ segments: import('./captions.mjs').TranscriptSegment[], engine: string }>} The segments.
     * @throws {Error} When no API key is set or a request fails.
     */
    async transcribeInCloud() {
        if (!this.options.cloud) throw new Error('the cloud tier needs --cloud');
        const apiKey = readSecret('OPENAI_API_KEY', this.options.projectFolder);
        if (!apiKey) throw new Error('OPENAI_API_KEY is not set in the environment or the project .env');
        const wavPath = await this.ensureAudioFile();
        const chunkFolder = path.join(this.mediaFolder, 'cloud');
        rmSync(chunkFolder, { recursive: true, force: true });
        mkdirSync(chunkFolder, { recursive: true });
        const split = await runCommand(this.tools.ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', wavPath, '-f', 'segment', '-segment_time', String(CLOUD_CHUNK_SECONDS), '-ac', '1', '-b:a', '48k', path.join(chunkFolder, 'chunk-%03d.mp3')]);
        if (split.code !== 0) throw new Error(`audio chunking failed: ${lastLines(split.stderr)}`);
        const chunks = readdirSync(chunkFolder).filter((name) => name.endsWith('.mp3')).sort();
        const prompt = buildWhisperPrompt(this.metadata, this.options.glossary);
        const segments = [];
        for (const [chunkIndex, chunkName] of chunks.entries()) {
            this.log(`cloud transcription, chunk ${chunkIndex + 1}/${chunks.length} …`);
            const form = new FormData();
            form.append('file', new Blob([readFileSync(path.join(chunkFolder, chunkName))], { type: 'audio/mpeg' }), chunkName);
            form.append('model', OPENAI_TRANSCRIPTION_MODEL);
            form.append('response_format', 'verbose_json');
            form.append('prompt', prompt);
            if (this.options.language !== 'auto') form.append('language', this.options.language);
            const response = await fetch(OPENAI_TRANSCRIPTION_URL, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form });
            if (!response.ok) throw new Error(`OpenAI transcription returned ${response.status}: ${(await response.text()).slice(0, 200)}`);
            segments.push(...normalizeWhisperSegments(await response.json(), chunkIndex * CLOUD_CHUNK_SECONDS));
        }
        return { segments, engine: `openai ${OPENAI_TRANSCRIPTION_MODEL}` };
    }

    /**
     * Makes `frames.json` and `frames/`: the settled last frame of every shot, at full resolution.
     * @returns {Promise<number>} How many frames were kept.
     * @throws {Error} When sampling or extraction fails.
     */
    async ensureKeyframes() {
        const framesPath = path.join(this.folder, 'frames.json');
        const saved = readJson(framesPath);
        if (saved && !this.options.force) return saved.frames.length;
        const videoPath = await this.ensureVideoFile();
        this.log('picking keyframes …');
        const signatures = await sampleSignatures(this.tools.ffmpeg, videoPath, this.options.sampleRate);
        const durationMinutes = Math.max(this.metadata.duration, signatures.length / this.options.sampleRate) / SECONDS_PER_MINUTE;
        const maxFrames = Math.max(MIN_FRAMES_PER_VIDEO, Math.round(durationMinutes * this.options.framesPerMinute));
        const keyframes = selectKeyframes(signatures, { changeThreshold: this.options.changeThreshold, maxFrames, sampleInterval: 1 / this.options.sampleRate });
        const framesFolder = path.join(this.folder, 'frames');
        rmSync(framesFolder, { recursive: true, force: true });
        const frames = [];
        for (const keyframe of keyframes) {
            const file = keyframeFileName(keyframe.time);
            await extractStill(this.tools.ffmpeg, videoPath, keyframe.time, path.join(framesFolder, file));
            frames.push({ time: keyframe.time, file: `frames/${file}`, shotSeconds: Math.round(keyframe.shotSeconds) });
        }
        writeJson(framesPath, { sampleRate: this.options.sampleRate, maxFrames, video: path.relative(this.folder, videoPath), frames });
        this.log(`${frames.length} keyframes`);
        return frames.length;
    }
}

/**
 * Rounds a segment's times to milliseconds and its confidence to three places, for a compact file.
 * @param {import('./captions.mjs').TranscriptSegment} segment - The segment.
 * @returns {import('./captions.mjs').TranscriptSegment} The rounded copy.
 */
function roundSegment(segment) {
    const rounded = { start: Number(segment.start.toFixed(3)), end: Number(segment.end.toFixed(3)), text: segment.text };
    if (typeof segment.confidence === 'number') rounded.confidence = Number(segment.confidence.toFixed(3));
    return rounded;
}

/**
 * Reads a secret from the environment, else from the project's `.env` file. The value is never printed.
 * @param {string} name - The variable name.
 * @param {string} projectFolder - Where `.env` lives.
 * @returns {string | undefined} The value.
 */
export function readSecret(name, projectFolder) {
    if (process.env[name]) return process.env[name];
    const envPath = path.join(projectFolder, '.env');
    if (!existsSync(envPath)) return undefined;
    for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
        const match = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*)\\s*$`).exec(line);
        if (match) return match[1].replace(/^(['"])(.*)\1$/, '$2');
    }
    return undefined;
}

