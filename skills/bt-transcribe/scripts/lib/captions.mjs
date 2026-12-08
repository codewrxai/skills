/**
 * Caption and transcript parsing for bt-transcribe. Turns YouTube json3 captions, SRT / WebVTT files and the JSON the
 * Whisper engines write into one normalized list of timed segments, and groups segments into readable paragraphs.
 * Everything here is pure (no files, no processes), so the tests can drive it directly.
 */

/** Milliseconds in one second. */
const MILLISECONDS_PER_SECOND = 1000;
/** The last word of a word-timed json3 caption event is assumed to last at most this long, in seconds. */
const MAX_WORD_SECONDS = 0.8;
/** A silence longer than this, in seconds, always ends a segment. */
const SEGMENT_PAUSE_SECONDS = 1.2;
/** A segment ends at the first sentence end once it holds at least this many characters. */
const SEGMENT_MIN_SENTENCE_CHARACTERS = 40;
/** A segment ends at the next piece once it holds this many characters, sentence end or not. */
const SEGMENT_MAX_CHARACTERS = 180;
/** The same text repeated more often than this in a row is a Whisper hallucination loop; the extra copies are dropped. */
const MAX_REPEATED_SEGMENTS = 2;
/** A paragraph ends at the first sentence end after it has run this many seconds. */
const PARAGRAPH_TARGET_SECONDS = 45;
/** A paragraph ends at the next segment after this many seconds, even without a sentence end. */
const PARAGRAPH_MAX_SECONDS = 90;
/** Seconds in a minute and minutes in an hour. */
const SIXTY = 60;
/** Seconds in an hour. */
const SECONDS_PER_HOUR = 3600;

/** Text that ends a sentence. */
const SENTENCE_END = /[.!?…]["')\]]*$/;
/** One SRT / WebVTT timing line: `00:01:02.345 --> 00:01:04.000` (hours optional, comma or dot before milliseconds). */
const CUE_TIMING = /((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})/;
/** Markup inside caption text: WebVTT voice / class / timestamp tags and SRT font tags. */
const CAPTION_TAG = /<[^>]*>/g;
/** The HTML entities captions use. */
const CAPTION_ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&nbsp;': ' ' };

/**
 * @typedef {object} TimedPiece A word or caption line with its timing, before it is grouped into segments.
 * @property {number} start Start time in seconds.
 * @property {number} end End time in seconds.
 * @property {string} text The words, trimmed.
 * @property {number} [confidence] Recognition confidence from 0 to 1, when the source gives one.
 */

/**
 * @typedef {object} TranscriptSegment One timed stretch of speech in a normalized transcript.
 * @property {number} start Start time in seconds.
 * @property {number} end End time in seconds.
 * @property {string} text What was said.
 * @property {number} [confidence] Mean recognition confidence from 0 to 1, when the source gives one.
 */

/**
 * @typedef {object} Paragraph Consecutive segments joined for reading.
 * @property {number} start Start time in seconds.
 * @property {number} end End time in seconds.
 * @property {string} text The joined text.
 */

/**
 * Formats seconds as a clock: `mm:ss`, or `h:mm:ss` from one hour on.
 * @param {number} totalSeconds - Time in seconds; fractions are dropped.
 * @returns {string} The clock text, e.g. `04:12` or `1:02:03`.
 */
export function formatClock(totalSeconds) {
    const wholeSeconds = Math.max(0, Math.floor(totalSeconds));
    const hours = Math.floor(wholeSeconds / SECONDS_PER_HOUR);
    const minutes = Math.floor((wholeSeconds % SECONDS_PER_HOUR) / SIXTY);
    const seconds = wholeSeconds % SIXTY;
    const paddedSeconds = String(seconds).padStart(2, '0');
    if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${paddedSeconds}`;
    return `${String(minutes).padStart(2, '0')}:${paddedSeconds}`;
}

/**
 * Reads a time written as seconds (`252`, `252.5`) or as a clock (`4:12`, `1:02:03`, `00:04:12.500`, `00:04:12,500`).
 * @param {string | number} value - The time.
 * @returns {number} Seconds.
 * @throws {Error} When the value is not a time.
 */
export function parseClock(value) {
    if (typeof value === 'number') return value;
    const text = String(value).trim().replace(',', '.');
    if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
    const parts = text.split(':');
    if (parts.length < 2 || parts.length > 3 || parts.some((part) => !/^\d+(\.\d+)?$/.test(part))) {
        throw new Error(`not a time: "${value}" (use seconds, mm:ss or h:mm:ss)`);
    }
    return parts.reduce((total, part) => total * SIXTY + Number(part), 0);
}

/**
 * Removes caption markup and entities and collapses whitespace.
 * @param {string} text - Raw caption text.
 * @returns {string} Plain text.
 */
function cleanCaptionText(text) {
    let plain = text.replace(CAPTION_TAG, '');
    for (const [entity, character] of Object.entries(CAPTION_ENTITIES)) plain = plain.split(entity).join(character);
    return plain.replace(/\s+/g, ' ').trim();
}

/**
 * Reads YouTube json3 captions (creator captions or auto-captions) into timed pieces. Auto-captions carry one piece
 * per word with its own offset; creator captions carry one piece per caption line.
 * @param {{ events?: Array<{ tStartMs?: number, dDurationMs?: number, segs?: Array<{ utf8?: string, tOffsetMs?: number }> }> }} json3 - The parsed json3 file.
 * @returns {TimedPiece[]} The pieces in time order.
 */
export function parseJson3(json3) {
    const pieces = [];
    for (const event of json3.events ?? []) {
        if (!Array.isArray(event.segs)) continue;
        const eventStart = (event.tStartMs ?? 0) / MILLISECONDS_PER_SECOND;
        const eventEnd = eventStart + (event.dDurationMs ?? 0) / MILLISECONDS_PER_SECOND;
        const eventPieces = [];
        for (const captionSegment of event.segs) {
            const text = cleanCaptionText(captionSegment.utf8 ?? '');
            if (text === '') continue;
            // json3's acAsrConf is left out on purpose: YouTube reports 255 (certain) for nearly every word.
            eventPieces.push({ start: eventStart + (captionSegment.tOffsetMs ?? 0) / MILLISECONDS_PER_SECOND, end: eventEnd, text });
        }
        for (let i = 0; i < eventPieces.length - 1; i += 1) eventPieces[i].end = eventPieces[i + 1].start;
        // Word-timed events overlap the next event; give their last word a word's length so pauses stay visible.
        const isWordTimed = eventPieces.length > 1;
        if (isWordTimed) {
            const lastPiece = eventPieces[eventPieces.length - 1];
            lastPiece.end = Math.min(eventEnd, lastPiece.start + MAX_WORD_SECONDS);
        }
        pieces.push(...eventPieces);
    }
    return pieces.sort((first, second) => first.start - second.start);
}

/**
 * Reads SRT or WebVTT captions into timed pieces. Rolling captions, where each cue repeats the line before it (YouTube's
 * auto-caption VTT does this), are reduced to the new text of each cue, so no line is read twice.
 * @param {string} text - The caption file's contents.
 * @returns {TimedPiece[]} The pieces in time order.
 */
export function parseTimedText(text) {
    const pieces = [];
    let previousLines = [];
    const blocks = text.replace(/\r\n?/g, '\n').split(/\n{2,}/);
    for (const block of blocks) {
        const lines = block.split('\n');
        const timingIndex = lines.findIndex((line) => CUE_TIMING.test(line));
        if (timingIndex === -1) continue;
        const timing = CUE_TIMING.exec(lines[timingIndex]);
        const cueLines = lines.slice(timingIndex + 1).map(cleanCaptionText).filter((line) => line !== '');
        const newLines = cueLines.filter((line) => !previousLines.includes(line));
        if (cueLines.length > 0) previousLines = cueLines;
        if (newLines.length === 0) continue;
        pieces.push({ start: parseClock(timing[1]), end: parseClock(timing[2]), text: newLines.join(' ') });
    }
    return pieces.sort((first, second) => first.start - second.start);
}

/**
 * Joins pieces of text, closing up the space a word-by-word join leaves before punctuation.
 * @param {string[]} texts - The pieces.
 * @returns {string} One line of text.
 */
function joinTexts(texts) {
    return texts.join(' ').replace(/\s+([,.!?;:…])/g, '$1').replace(/\s+/g, ' ').trim();
}

/**
 * The mean of the confidences that are present.
 * @param {Array<{ confidence?: number }>} items - Items that may carry a confidence.
 * @returns {number | undefined} The mean, or undefined when none has one.
 */
function meanConfidence(items) {
    const values = items.map((item) => item.confidence).filter((value) => typeof value === 'number');
    if (values.length === 0) return undefined;
    return values.reduce((total, value) => total + value, 0) / values.length;
}

/**
 * Makes one segment from consecutive pieces.
 * @param {TimedPiece[]} pieces - The pieces, in order; at least one.
 * @returns {TranscriptSegment} The segment.
 */
function segmentFromPieces(pieces) {
    const segment = { start: pieces[0].start, end: pieces[pieces.length - 1].end, text: joinTexts(pieces.map((piece) => piece.text)) };
    const confidence = meanConfidence(pieces);
    if (confidence !== undefined) segment.confidence = confidence;
    return segment;
}

/**
 * Groups timed words or caption lines into sentence-sized segments: a segment ends at a pause, at a sentence end once
 * it is long enough, or when it gets too long. Unpunctuated auto-captions are split by pauses and length alone.
 * @param {TimedPiece[]} pieces - The pieces.
 * @returns {TranscriptSegment[]} The segments in time order.
 */
export function groupPieces(pieces) {
    const sorted = [...pieces].sort((first, second) => first.start - second.start);
    const segments = [];
    let currentPieces = [];
    for (let index = 0; index < sorted.length; index += 1) {
        const piece = { ...sorted[index] };
        const nextPiece = sorted[index + 1];
        if (nextPiece && piece.end > nextPiece.start) piece.end = Math.max(piece.start, nextPiece.start);
        currentPieces.push(piece);
        const currentLength = joinTexts(currentPieces.map((item) => item.text)).length;
        const pauseFollows = !nextPiece || nextPiece.start - piece.end > SEGMENT_PAUSE_SECONDS;
        const sentenceEnds = SENTENCE_END.test(piece.text) && currentLength >= SEGMENT_MIN_SENTENCE_CHARACTERS;
        const tooLong = currentLength >= SEGMENT_MAX_CHARACTERS;
        if (pauseFollows || sentenceEnds || tooLong) {
            segments.push(segmentFromPieces(currentPieces));
            currentPieces = [];
        }
    }
    return segments;
}

/**
 * Reads the full JSON whisper.cpp writes (`whisper-cli -ojf`) into segments. Each segment's confidence is the mean
 * probability of its text tokens (timestamp and control tokens such as `[_BEG_]` are left out).
 * @param {{ transcription?: Array<{ offsets: { from: number, to: number }, text: string, tokens?: Array<{ text: string, p: number }> }> }} json - The parsed file.
 * @returns {TranscriptSegment[]} The segments in time order.
 */
export function normalizeWhisperCpp(json) {
    const segments = [];
    for (const entry of json.transcription ?? []) {
        const text = entry.text.replace(/\s+/g, ' ').trim();
        if (text === '') continue;
        const segment = { start: entry.offsets.from / MILLISECONDS_PER_SECOND, end: entry.offsets.to / MILLISECONDS_PER_SECOND, text };
        const textTokens = (entry.tokens ?? []).filter((token) => !token.text.startsWith('[_') && token.text.trim() !== '');
        const confidence = meanConfidence(textTokens.map((token) => ({ confidence: token.p })));
        if (confidence !== undefined) segment.confidence = confidence;
        segments.push(segment);
    }
    return segments;
}

/**
 * Reads the segment JSON written by OpenAI's Python Whisper, mlx-whisper and the OpenAI transcription API
 * (`verbose_json`) into segments. Confidence is `exp(avg_logprob)`, clamped to 0..1.
 * @param {{ segments?: Array<{ start: number, end: number, text: string, avg_logprob?: number }> }} json - The parsed file.
 * @param {number} [offsetSeconds=0] - Added to every time, for audio that was cut into chunks.
 * @returns {TranscriptSegment[]} The segments in time order.
 */
export function normalizeWhisperSegments(json, offsetSeconds = 0) {
    const segments = [];
    for (const entry of json.segments ?? []) {
        const text = entry.text.replace(/\s+/g, ' ').trim();
        if (text === '') continue;
        const segment = { start: entry.start + offsetSeconds, end: entry.end + offsetSeconds, text };
        if (typeof entry.avg_logprob === 'number') segment.confidence = Math.min(1, Math.max(0, Math.exp(entry.avg_logprob)));
        segments.push(segment);
    }
    return segments;
}

/**
 * Drops the copies of a Whisper hallucination loop: the same text repeated many times in a row (it happens over long
 * silences and music). The first copies are kept, in case the speaker really did repeat themselves.
 * @param {TranscriptSegment[]} segments - The segments.
 * @returns {TranscriptSegment[]} The segments without the extra copies.
 */
export function removeRepeatedSegments(segments) {
    const kept = [];
    let repeatCount = 0;
    for (const segment of segments) {
        const previous = kept[kept.length - 1];
        const isRepeat = previous !== undefined && previous.text.toLowerCase() === segment.text.toLowerCase();
        repeatCount = isRepeat ? repeatCount + 1 : 0;
        if (repeatCount < MAX_REPEATED_SEGMENTS) kept.push(segment);
    }
    return kept;
}

/**
 * The mean confidence of a whole transcript, weighted by segment length.
 * @param {TranscriptSegment[]} segments - The segments.
 * @returns {number | undefined} 0..1, or undefined when no segment has a confidence.
 */
export function transcriptConfidence(segments) {
    let weightedTotal = 0;
    let totalWeight = 0;
    for (const segment of segments) {
        if (typeof segment.confidence !== 'number') continue;
        const weight = Math.max(segment.text.length, 1);
        weightedTotal += segment.confidence * weight;
        totalWeight += weight;
    }
    return totalWeight > 0 ? weightedTotal / totalWeight : undefined;
}

/**
 * Joins segments into paragraphs of about 45 seconds that end on a sentence, never crossing a boundary (a chapter start).
 * @param {TranscriptSegment[]} segments - The segments, in time order.
 * @param {number[]} [boundaries=[]] - Times in seconds a paragraph must not cross.
 * @returns {Paragraph[]} The paragraphs.
 */
export function buildParagraphs(segments, boundaries = []) {
    const paragraphs = [];
    let currentSegments = [];
    for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index];
        const nextSegment = segments[index + 1];
        currentSegments.push(segment);
        const elapsed = segment.end - currentSegments[0].start;
        const boundaryFollows = nextSegment !== undefined && boundaries.some((boundary) => boundary > segment.start && boundary <= nextSegment.start);
        const longEnough = elapsed >= PARAGRAPH_TARGET_SECONDS && SENTENCE_END.test(segment.text);
        const tooLong = elapsed >= PARAGRAPH_MAX_SECONDS;
        if (!nextSegment || boundaryFollows || longEnough || tooLong) {
            paragraphs.push({
                start: currentSegments[0].start,
                end: segment.end,
                text: joinTexts(currentSegments.map((item) => item.text)),
            });
            currentSegments = [];
        }
    }
    return paragraphs;
}
