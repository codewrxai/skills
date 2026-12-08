/**
 * Input resolution for bt-transcribe: turns what the user gave — video URLs, playlist URLs, local video or audio
 * files, folders of them, and text files listing any of these — into one ordered list of videos.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { runCommand, lastLines } from './tools.mjs';

/** File extensions treated as video. */
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v', '.wmv', '.flv', '.mpg', '.mpeg', '.ts']);
/** File extensions treated as audio only (no frames). */
const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.wav', '.flac', '.ogg', '.opus', '.aac', '.wma']);
/** Longest slug kept for a folder name, in characters. */
const MAX_SLUG_LENGTH = 48;

/**
 * @typedef {object} VideoSource One video to transcribe.
 * @property {'web' | 'file'} kind A URL yt-dlp downloads, or a file on disk.
 * @property {string} [url] The video page, for `web`.
 * @property {string} [id] The site's video id, for `web`.
 * @property {string} [path] The absolute file path, for `file`.
 * @property {boolean} [audioOnly] True for an audio file (no frames).
 * @property {string} title The title (the file name for local files until probed).
 * @property {number} [duration] Length in seconds, when known.
 */

/**
 * @typedef {object} ResolvedInputs The videos plus what the series is called.
 * @property {VideoSource[]} videos In order.
 * @property {string} seriesTitle The playlist title, the single video's title, or the folder name.
 * @property {string} [seriesUrl] The playlist URL, when there is one.
 */

/**
 * Turns a title into a lowercase, hyphenated folder name.
 * @param {string} text - Any title.
 * @param {number} [maxLength] - Longest result.
 * @returns {string} The slug (`video` when nothing usable is left).
 */
export function slugify(text, maxLength = MAX_SLUG_LENGTH) {
    const slug = String(text)
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, maxLength)
        .replace(/-+$/g, '');
    return slug || 'video';
}

/**
 * Compares file names the way people number them, so `2 - x` sorts before `10 - x`.
 * @param {string} first - One name.
 * @param {string} second - The other.
 * @returns {number} Sort order.
 */
function compareNatural(first, second) {
    return first.localeCompare(second, undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * Whether a file is a video or audio file bt-transcribe can read.
 * @param {string} filePath - The file.
 * @returns {boolean} True for a known media extension.
 */
export function isMediaFile(filePath) {
    const extension = path.extname(filePath).toLowerCase();
    return VIDEO_EXTENSIONS.has(extension) || AUDIO_EXTENSIONS.has(extension);
}

/**
 * Makes the source entry for a local media file.
 * @param {string} filePath - The file.
 * @returns {VideoSource} The entry.
 */
function fileSource(filePath) {
    const absolutePath = path.resolve(filePath);
    const extension = path.extname(absolutePath).toLowerCase();
    return { kind: 'file', path: absolutePath, audioOnly: AUDIO_EXTENSIONS.has(extension), title: path.basename(absolutePath, extension) };
}

/**
 * Asks yt-dlp what a URL holds, without downloading: one video, or a playlist's entries.
 * @param {string} ytDlp - The yt-dlp executable.
 * @param {string} url - The URL.
 * @param {{ singleVideo?: boolean, cookiesFromBrowser?: string }} options - `singleVideo` ignores the playlist of a `watch?v=…&list=…` URL.
 * @returns {Promise<{ title: string, url: string, isPlaylist: boolean, videos: VideoSource[] }>} What the URL holds.
 * @throws {Error} When yt-dlp fails.
 */
async function resolveUrl(ytDlp, url, options) {
    const commandArguments = ['--flat-playlist', '--dump-single-json', '--no-warnings', options.singleVideo ? '--no-playlist' : '--yes-playlist'];
    if (options.cookiesFromBrowser) commandArguments.push('--cookies-from-browser', options.cookiesFromBrowser);
    const result = await runCommand(ytDlp, [...commandArguments, url]);
    if (result.code !== 0) throw new Error(`yt-dlp could not read ${url}: ${lastLines(result.stderr)}`);
    const info = JSON.parse(result.stdout);
    if (info._type === 'playlist' && Array.isArray(info.entries)) {
        const videos = info.entries.filter(Boolean).map((entry) => ({
            kind: 'web',
            id: entry.id,
            url: entry.url && /^https?:/.test(entry.url) ? entry.url : `https://www.youtube.com/watch?v=${entry.id}`,
            title: entry.title ?? entry.id,
            duration: entry.duration ?? undefined,
        }));
        return { title: info.title ?? 'playlist', url: info.webpage_url ?? url, isPlaylist: true, videos };
    }
    const video = { kind: 'web', id: info.id, url: info.webpage_url ?? url, title: info.title ?? info.id, duration: info.duration ?? undefined };
    return { title: video.title, url: video.url, isPlaylist: false, videos: [video] };
}

/**
 * Resolves every input into one ordered video list. A folder contributes its media files in natural order; a `.txt`
 * file contributes each line (URL or path; `#` starts a comment); duplicates are dropped.
 * @param {string[]} inputs - URLs, files, folders and list files, in the order given.
 * @param {{ ytDlp?: string, singleVideo?: boolean, cookiesFromBrowser?: string, baseFolder?: string }} options - Tools and flags.
 * @returns {Promise<ResolvedInputs>} The videos and the series title.
 * @throws {Error} When an input is neither a URL nor an existing media file, folder or list.
 */
export async function resolveInputs(inputs, options = {}) {
    const videos = [];
    const seen = new Set();
    let seriesTitle;
    let seriesUrl;
    const addVideo = (video) => {
        const key = video.kind === 'web' ? `web:${video.id ?? video.url}` : `file:${video.path}`;
        if (seen.has(key)) return;
        seen.add(key);
        videos.push(video);
    };

    const visit = async (input, baseFolder) => {
        const trimmed = input.trim();
        if (trimmed === '' || trimmed.startsWith('#')) return;
        if (/^https?:\/\//i.test(trimmed)) {
            if (!options.ytDlp) throw new Error('yt-dlp is not installed; run `node bt-transcribe.mjs doctor --install`');
            const resolved = await resolveUrl(options.ytDlp, trimmed, options);
            if (resolved.isPlaylist && !seriesUrl) {
                seriesTitle = resolved.title;
                seriesUrl = resolved.url;
            }
            seriesTitle ??= resolved.title;
            resolved.videos.forEach(addVideo);
            return;
        }
        const resolvedPath = path.resolve(baseFolder, trimmed.replace(/^~(?=$|[\\/])/, process.env.HOME ?? '~'));
        let stats;
        try {
            stats = statSync(resolvedPath);
        } catch {
            throw new Error(`input not found: ${trimmed}`);
        }
        if (stats.isDirectory()) {
            seriesTitle ??= path.basename(resolvedPath);
            const mediaFiles = readdirSync(resolvedPath).filter((name) => isMediaFile(name)).sort(compareNatural);
            if (mediaFiles.length === 0) throw new Error(`no video or audio files in ${resolvedPath}`);
            mediaFiles.forEach((name) => addVideo(fileSource(path.join(resolvedPath, name))));
            return;
        }
        if (path.extname(resolvedPath).toLowerCase() === '.txt') {
            for (const line of readFileSync(resolvedPath, 'utf8').split(/\r?\n/)) await visit(line, path.dirname(resolvedPath));
            return;
        }
        if (!isMediaFile(resolvedPath)) throw new Error(`not a video, audio, folder or .txt list: ${trimmed}`);
        const source = fileSource(resolvedPath);
        seriesTitle ??= source.title;
        addVideo(source);
    };

    for (const input of inputs) await visit(input, options.baseFolder ?? process.cwd());
    if (videos.length === 0) throw new Error('no videos found in the inputs');
    return { videos, seriesTitle: seriesTitle ?? 'transcripts', seriesUrl };
}

/**
 * The folder name of one video inside the workspace: its two-digit position and a slug of its title.
 * @param {number} position - 1-based position in the series.
 * @param {string} title - The video title.
 * @returns {string} E.g. `07-creating-a-character-controller-in-bolt`.
 */
export function videoFolderName(position, title) {
    return `${String(position).padStart(2, '0')}-${slugify(title)}`;
}

/**
 * Reads an `--only` list such as `3`, `1,4`, `5-8` or `2,10-` into a test of 1-based positions.
 * @param {string | undefined} text - The list; undefined selects everything.
 * @returns {(position: number) => boolean} The test.
 * @throws {Error} When the list is not numbers and ranges.
 */
export function parseSelection(text) {
    if (text === undefined || text === '' || text === 'all') return () => true;
    const ranges = String(text).split(',').map((part) => {
        const match = /^\s*(\d+)\s*(?:-\s*(\d*)\s*)?$/.exec(part);
        if (!match) throw new Error(`--only takes positions and ranges such as 3,5-7,10- — got "${text}"`);
        const first = Number(match[1]);
        const last = match[2] === undefined ? first : match[2] === '' ? Infinity : Number(match[2]);
        return { first, last };
    });
    return (position) => ranges.some((range) => position >= range.first && position <= range.last);
}
