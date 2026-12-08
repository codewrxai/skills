/**
 * Keyframes for bt-transcribe. A screen-recorded tutorial is a run of "shots": the screen holds still while the
 * instructor works, then changes (a new window, a scrolled graph, a new node). The useful frame of each shot is its
 * LAST one, when the work on that screen is finished; frames in the middle of a scroll or zoom are blurred and
 * half-drawn. So the video is sampled as tiny grayscale signatures, cut into shots, and only each shot's settled last
 * frame is extracted at full resolution.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';

import { runCommand, lastLines } from './tools.mjs';

/** Width of a frame signature, in pixels. */
export const SIGNATURE_WIDTH = 64;
/** Height of a frame signature, in pixels (16:9). */
export const SIGNATURE_HEIGHT = 36;
/** A signature pixel counts as changed when its gray level moves by more than this (0..255); less is video noise. */
const PIXEL_CHANGE_TOLERANCE = 12;
/**
 * A frame whose signature differs from its shot's first frame in at least this fraction of pixels starts a new shot.
 * A changed fraction (not a mean difference) is used because a tutorial changes one panel at a time: a new graph in
 * one window moves the mean very little while most of the editor stays still.
 */
export const DEFAULT_CHANGE_THRESHOLD = 0.06;
/** A shot shorter than this, in seconds, is a transition (a scroll, a fade, a menu flashing open) and is skipped. */
export const DEFAULT_MIN_SHOT_SECONDS = 2;
/** Two kept frames closer than this fraction of the change threshold show the same screen; only the later one stays. */
const SAME_SCREEN_FRACTION = 0.5;
/** JPEG quality for extracted frames, on ffmpeg's 2 (best) to 31 scale. */
const FRAME_JPEG_QUALITY = 2;

/**
 * @typedef {object} FrameSignature A sampled frame reduced to a tiny grayscale image.
 * @property {number} time Time in seconds.
 * @property {Uint8Array} pixels SIGNATURE_WIDTH × SIGNATURE_HEIGHT grayscale values.
 */

/**
 * @typedef {object} KeyframeOptions How keyframes are picked.
 * @property {number} [changeThreshold] Changed fraction of the screen (0..1) that starts a new shot.
 * @property {number} [minShotSeconds] Shorter shots are transitions and are skipped.
 * @property {number} [maxFrames] Most frames to keep; the shortest shots are dropped first.
 * @property {number} [sampleInterval] Seconds between samples (1 / sample rate).
 */

/**
 * How different two signatures are: the fraction of pixels whose gray level changed noticeably, from 0 (the same
 * screen) to 1 (every pixel changed).
 * @param {Uint8Array} firstPixels - One signature.
 * @param {Uint8Array} secondPixels - The other, the same size.
 * @returns {number} The changed fraction, 0..1.
 */
export function frameDifference(firstPixels, secondPixels) {
    let changedPixels = 0;
    for (let i = 0; i < firstPixels.length; i += 1) {
        if (Math.abs(firstPixels[i] - secondPixels[i]) > PIXEL_CHANGE_TOLERANCE) changedPixels += 1;
    }
    return changedPixels / firstPixels.length;
}

/**
 * Cuts sampled signatures into shots: a new shot starts when a frame differs from the current shot's first frame by
 * at least the change threshold. Measuring from the shot's first frame (not the previous sample) means slow drift —
 * a panel filling in, code scrolling a line at a time — still starts a new shot once enough has changed.
 * @param {FrameSignature[]} signatures - The samples, in time order.
 * @param {number} changeThreshold - Difference that starts a new shot.
 * @returns {FrameSignature[][]} The shots, each a run of samples.
 */
function splitIntoShots(signatures, changeThreshold) {
    const shots = [];
    let currentShot = [];
    for (const signature of signatures) {
        const shotStart = currentShot[0];
        if (shotStart && frameDifference(shotStart.pixels, signature.pixels) >= changeThreshold) {
            shots.push(currentShot);
            currentShot = [];
        }
        currentShot.push(signature);
    }
    if (currentShot.length > 0) shots.push(currentShot);
    return shots;
}

/**
 * Picks the frames worth extracting: the settled last frame of every shot that lasts long enough, no two kept frames
 * of the same screen, and at most `maxFrames` (the shortest shots go first; the first and last frames always stay).
 * @param {FrameSignature[]} signatures - The samples, in time order.
 * @param {KeyframeOptions} [options] - Tuning.
 * @returns {Array<{ time: number, shotSeconds: number }>} The kept frames, in time order, with the length of the shot each settles.
 */
export function selectKeyframes(signatures, options = {}) {
    const changeThreshold = options.changeThreshold ?? DEFAULT_CHANGE_THRESHOLD;
    const minShotSeconds = options.minShotSeconds ?? DEFAULT_MIN_SHOT_SECONDS;
    const sampleInterval = options.sampleInterval ?? 1;
    const shots = splitIntoShots(signatures, changeThreshold);

    /** @type {Array<FrameSignature & { shotSeconds: number }>} */
    const candidates = [];
    shots.forEach((shot, shotIndex) => {
        const shotSeconds = shot[shot.length - 1].time - shot[0].time + sampleInterval;
        const isLastShot = shotIndex === shots.length - 1;
        if (shotSeconds < minShotSeconds && !isLastShot && shotIndex !== 0) return;
        candidates.push({ ...shot[shot.length - 1], shotSeconds });
    });

    const distinct = [];
    for (const candidate of candidates) {
        const previous = distinct[distinct.length - 1];
        const showsSameScreen = previous && frameDifference(previous.pixels, candidate.pixels) < changeThreshold * SAME_SCREEN_FRACTION;
        if (showsSameScreen) distinct[distinct.length - 1] = { ...candidate, shotSeconds: candidate.shotSeconds + previous.shotSeconds };
        else distinct.push(candidate);
    }

    let kept = distinct;
    const maxFrames = options.maxFrames ?? Infinity;
    if (kept.length > maxFrames) {
        const protectedTimes = new Set([kept[0].time, kept[kept.length - 1].time]);
        const byImportance = [...kept].sort((first, second) => {
            const firstProtected = protectedTimes.has(first.time) ? 1 : 0;
            const secondProtected = protectedTimes.has(second.time) ? 1 : 0;
            return secondProtected - firstProtected || second.shotSeconds - first.shotSeconds;
        });
        const keptTimes = new Set(byImportance.slice(0, Math.max(maxFrames, 0)).map((frame) => frame.time));
        kept = kept.filter((frame) => keptTimes.has(frame.time));
    }
    return kept.map((frame) => ({ time: frame.time, shotSeconds: frame.shotSeconds }));
}

/**
 * Samples a video into tiny grayscale signatures with one ffmpeg pass (no image files are written).
 * @param {string} ffmpeg - The ffmpeg executable.
 * @param {string} videoPath - The video.
 * @param {number} sampleRate - Samples per second.
 * @returns {Promise<FrameSignature[]>} The signatures in time order.
 * @throws {Error} When ffmpeg fails.
 */
export async function sampleSignatures(ffmpeg, videoPath, sampleRate) {
    const filter = `fps=${sampleRate},scale=${SIGNATURE_WIDTH}:${SIGNATURE_HEIGHT}:flags=area,format=gray`;
    const result = await runCommand(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', videoPath, '-an', '-sn', '-vf', filter, '-f', 'rawvideo', 'pipe:1'], { binary: true });
    if (result.code !== 0) throw new Error(`ffmpeg could not sample ${videoPath}: ${lastLines(result.stderr)}`);
    const frameBytes = SIGNATURE_WIDTH * SIGNATURE_HEIGHT;
    const signatures = [];
    for (let offset = 0; offset + frameBytes <= result.stdoutBytes.length; offset += frameBytes) {
        signatures.push({ time: signatures.length / sampleRate, pixels: new Uint8Array(result.stdoutBytes.subarray(offset, offset + frameBytes)) });
    }
    return signatures;
}

/**
 * @typedef {object} CropRegion Part of a frame, as fractions of its width and height.
 * @property {number} x Left edge, 0..1.
 * @property {number} y Top edge, 0..1.
 * @property {number} width Width, 0..1.
 * @property {number} height Height, 0..1.
 */

/**
 * Reads a crop region written as `x,y,width,height` fractions (`0.22,0.45,0.55,0.27`).
 * @param {string} text - The region.
 * @returns {CropRegion} The region.
 * @throws {Error} When it is not four fractions that stay inside the frame.
 */
export function parseRegion(text) {
    const values = String(text).split(',').map((part) => Number(part.trim()));
    const [x, y, width, height] = values;
    const isValid = values.length === 4 && values.every((value) => Number.isFinite(value) && value >= 0 && value <= 1)
        && width > 0 && height > 0 && x + width <= 1.0001 && y + height <= 1.0001;
    if (!isValid) throw new Error(`--region must be x,y,width,height as fractions of the frame inside 0..1, got "${text}"`);
    return { x, y, width, height };
}

/**
 * Extracts one full-resolution still from a video, optionally cropped to a region and enlarged (Lanczos plus a light
 * unsharp mask, which makes small UI text such as node titles and Inspector values readable).
 * @param {string} ffmpeg - The ffmpeg executable.
 * @param {string} videoPath - The video.
 * @param {number} time - Time in seconds.
 * @param {string} outputPath - The image to write (`.jpg` or `.png`).
 * @param {{ region?: CropRegion, scale?: number }} [options] - Crop and enlargement.
 * @returns {Promise<void>}
 * @throws {Error} When ffmpeg fails.
 */
export async function extractStill(ffmpeg, videoPath, time, outputPath, options = {}) {
    mkdirSync(path.dirname(outputPath), { recursive: true });
    const filters = [];
    if (options.region) {
        const { x, y, width, height } = options.region;
        filters.push(`crop=trunc(iw*${width}/2)*2:trunc(ih*${height}/2)*2:iw*${x}:ih*${y}`);
    }
    if (options.scale && options.scale !== 1) filters.push(`scale=iw*${options.scale}:ih*${options.scale}:flags=lanczos`, 'unsharp=5:5:0.8');
    const commandArguments = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-ss', time.toFixed(3), '-i', videoPath, '-frames:v', '1'];
    if (filters.length > 0) commandArguments.push('-vf', filters.join(','));
    if (outputPath.toLowerCase().endsWith('.jpg')) commandArguments.push('-q:v', String(FRAME_JPEG_QUALITY));
    commandArguments.push(outputPath);
    const result = await runCommand(ffmpeg, commandArguments);
    if (result.code !== 0) throw new Error(`ffmpeg could not extract a frame at ${time}s: ${lastLines(result.stderr)}`);
}

/**
 * The file name of the keyframe at a time: `t00468.jpg` (whole seconds, zero-padded so names sort in time order).
 * @param {number} time - Time in seconds.
 * @returns {string} The file name.
 */
export function keyframeFileName(time) {
    return `t${String(Math.floor(time)).padStart(5, '0')}.jpg`;
}
