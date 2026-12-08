/**
 * Markdown output of bt-transcribe: one document per video (front matter, chapters, timestamped transcript paragraphs
 * with the keyframes placed where they occur, and note blocks the agent fills in), the series index and the porting
 * digest. Note blocks are delimited by HTML comments and survive every re-render, so re-running `assemble` after a
 * transcript or frame change never loses what the agent wrote.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildParagraphs, formatClock } from './captions.mjs';

/** The skill's templates folder. */
const TEMPLATES_FOLDER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'templates');
/** Marks a note block the agent has not written yet. */
export const TODO_MARKER = 'bt-transcribe:todo';
/** A whole note block: `<!-- bt-transcribe:notes:<key> -->` … `<!-- /bt-transcribe:notes:<key> -->`. */
const NOTES_BLOCK = /<!-- bt-transcribe:notes:([\w-]+) -->\n?([\s\S]*?)\n?<!-- \/bt-transcribe:notes:\1 -->/g;
/** Length of a synthetic section when a video has no chapters, in seconds. */
const SYNTHETIC_SECTION_SECONDS = 300;
/** Longest description shown, in characters. */
const MAX_DESCRIPTION_CHARACTERS = 3000;
/** The format version written into every document's front matter. */
const DOCUMENT_FORMAT_VERSION = 1;

/**
 * @typedef {object} Section A chapter, or a synthetic five-minute part when the video has none.
 * @property {number} start Start time in seconds.
 * @property {number} end End time in seconds.
 * @property {string} title Title.
 */

/**
 * Reads every note block out of a document.
 * @param {string | undefined} markdown - An existing document, if any.
 * @returns {Map<string, string>} Block key → its contents.
 */
export function extractNotes(markdown) {
    const notes = new Map();
    if (!markdown) return notes;
    for (const match of markdown.matchAll(NOTES_BLOCK)) notes.set(match[1], match[2]);
    return notes;
}

/**
 * Renders a note block, keeping what the agent already wrote in it.
 * @param {string} key - The block key.
 * @param {Map<string, string>} previousNotes - Blocks from the previous version of the document.
 * @param {string} placeholder - What an unwritten block says (it must contain TODO_MARKER).
 * @returns {string} The block.
 */
export function notesBlock(key, previousNotes, placeholder) {
    const contents = previousNotes.get(key) ?? placeholder;
    return `<!-- bt-transcribe:notes:${key} -->\n${contents}\n<!-- /bt-transcribe:notes:${key} -->`;
}

/**
 * Counts note blocks, and how many have been written.
 * @param {string} markdown - A document.
 * @returns {{ total: number, written: number }} The counts.
 */
export function countNotes(markdown) {
    const notes = [...extractNotes(markdown).values()];
    return { total: notes.length, written: notes.filter((contents) => !contents.includes(TODO_MARKER)).length };
}

/**
 * The sections a video is written in: its chapters, else five-minute parts.
 * @param {{ duration: number, chapters: Section[] }} metadata - The video.
 * @param {number} lastSpokenTime - When the transcript ends, in seconds (used when the duration is unknown).
 * @returns {Section[]} The sections.
 */
export function videoSections(metadata, lastSpokenTime) {
    if (metadata.chapters.length > 0) return metadata.chapters;
    const duration = Math.max(metadata.duration || 0, lastSpokenTime, 1);
    const sections = [];
    for (let start = 0; start < duration; start += SYNTHETIC_SECTION_SECONDS) {
        const end = Math.min(start + SYNTHETIC_SECTION_SECONDS, duration);
        sections.push({ start, end, title: `${formatClock(start)}–${formatClock(end)}` });
    }
    return sections;
}

/**
 * Quotes a value for YAML front matter.
 * @param {string} value - The value.
 * @returns {string} A double-quoted YAML string.
 */
function yamlString(value) {
    return JSON.stringify(String(value ?? ''));
}

/**
 * The anchor GitHub-style renderers give a heading, so the chapter table can link to it.
 * @param {string} heading - The heading text.
 * @returns {string} The anchor, without `#`.
 */
export function headingAnchor(heading) {
    return heading.toLowerCase().trim().replace(/[^\w\- ]+/g, '').replace(/\s/g, '-');
}

/**
 * The heading of one section, used for both the heading and the chapter table's link.
 * @param {number} sectionNumber - 1-based.
 * @param {Section} section - The section.
 * @returns {string} The heading text.
 */
function sectionHeading(sectionNumber, section) {
    return `${sectionNumber} · ${formatClock(section.start)} ${section.title}`;
}

/**
 * @typedef {object} VideoDocumentInput Everything one video's document is made from.
 * @property {number} position 1-based position in the series.
 * @property {number} total Videos in the series.
 * @property {string} seriesTitle The series title.
 * @property {import('./pipeline.mjs').VideoMetadata} metadata The video's metadata.
 * @property {{ source: string, engine: string, confidence: number | null, punctuated: boolean, segments: import('./captions.mjs').TranscriptSegment[] } | undefined} transcript The transcript, if made.
 * @property {Array<{ time: number, file: string }>} frames The keyframes, possibly empty.
 * @property {string} [previousDocument] The document as it is now, whose note blocks are kept.
 */

/**
 * Renders one video's document.
 * @param {VideoDocumentInput} input - The video's data.
 * @returns {string} The Markdown.
 */
export function renderVideoDocument(input) {
    const { metadata, transcript, frames } = input;
    const previousNotes = extractNotes(input.previousDocument);
    const segments = transcript?.segments ?? [];
    const lastSpokenTime = segments.length > 0 ? segments[segments.length - 1].end : 0;
    const sections = videoSections(metadata, lastSpokenTime);
    const paragraphs = buildParagraphs(segments, sections.map((section) => section.start));
    const positionLabel = String(input.position).padStart(2, '0');
    const lines = [];

    lines.push('---');
    lines.push(`bt_transcribe: ${DOCUMENT_FORMAT_VERSION}`);
    lines.push(`title: ${yamlString(metadata.title)}`);
    lines.push(`series: ${yamlString(input.seriesTitle)}`);
    lines.push(`part: ${input.position} of ${input.total}`);
    lines.push(`source: ${yamlString(metadata.url ?? metadata.path)}`);
    if (metadata.uploader) lines.push(`author: ${yamlString(metadata.uploader)}`);
    lines.push(`duration: ${yamlString(formatClock(metadata.duration || lastSpokenTime))}`);
    lines.push(`transcript_source: ${transcript ? transcript.source : 'none'}`);
    lines.push(`transcript_engine: ${yamlString(transcript?.engine ?? '')}`);
    lines.push(`transcript_confidence: ${transcript?.confidence ?? 'null'}`);
    lines.push(`frames: ${frames.length}`);
    lines.push(`chapters: ${metadata.chapters.length}`);
    lines.push('---', '');
    lines.push(`# ${positionLabel} · ${metadata.title}`, '');
    lines.push(notesBlock('summary', previousNotes, `> ${TODO_MARKER} — **Summary**: what this video builds and why, in three to six sentences (SKILL.md › Reading a video).`), '');

    if (!transcript) lines.push('> **No transcript** — every source failed; see `state.json`. Work from the frames.', '');
    else if (!transcript.punctuated) lines.push('> Transcript from **automatic captions**: unpunctuated, and names and jargon may be misheard. Trust the frames for names.', '');

    lines.push('## Chapters', '', '| # | Time | Chapter |', '|---|---|---|');
    sections.forEach((section, index) => {
        const heading = sectionHeading(index + 1, section);
        lines.push(`| ${index + 1} | [${formatClock(section.start)}](#${headingAnchor(heading)}) | ${section.title.replace(/\|/g, '\\|')} |`);
    });
    lines.push('');

    sections.forEach((section, index) => {
        const isLast = index === sections.length - 1;
        const inSection = (time) => time >= section.start && (isLast || time < sections[index + 1].start);
        lines.push(`## ${sectionHeading(index + 1, section)}`, '');
        lines.push(notesBlock(`chapter-${index + 1}`, previousNotes, `> ${TODO_MARKER} — **Steps**, **Values** and **Logic** for this chapter (SKILL.md › Reading a video).`), '');
        lines.push('#### Transcript and frames', '');
        const items = [
            ...paragraphs.filter((paragraph) => inSection(paragraph.start)).map((paragraph) => ({ time: paragraph.start, kind: 'paragraph', paragraph })),
            ...frames.filter((frame) => inSection(frame.time)).map((frame) => ({ time: frame.time, kind: 'frame', frame })),
        ].sort((first, second) => first.time - second.time || (first.kind === 'frame' ? -1 : 1));
        if (items.length === 0) lines.push('_Nothing said or shown in this section._', '');
        for (const item of items) {
            if (item.kind === 'frame') lines.push(`![Frame ${formatClock(item.frame.time)}](${item.frame.file})`, '');
            else lines.push(`**[${formatClock(item.paragraph.start)}]** ${item.paragraph.text}`, '');
        }
    });

    lines.push('## Porting notes', '');
    lines.push(notesBlock('port', previousNotes, `> ${TODO_MARKER} — what this video adds to the port: systems, objects, values and assets, each with its time (SKILL.md › Reading a video).`), '');
    if (metadata.description) {
        const description = metadata.description.length > MAX_DESCRIPTION_CHARACTERS ? `${metadata.description.slice(0, MAX_DESCRIPTION_CHARACTERS)} …` : metadata.description;
        lines.push('<details><summary>Video description</summary>', '', '```text', description.replace(/```/g, "'''"), '```', '', '</details>', '');
    }
    return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * @typedef {object} IndexEntry One video's line in the index.
 * @property {number} position 1-based.
 * @property {string} title Title.
 * @property {string} documentPath The document, relative to the workspace.
 * @property {string} [url] The source page.
 * @property {number} duration Seconds.
 * @property {string} transcriptSource Source used, or `none`.
 * @property {number | null} confidence Transcript confidence, 0..1.
 * @property {number} frames Keyframes.
 * @property {{ total: number, written: number }} notes Note blocks written so far.
 */

/**
 * Renders the series index: one row per video, the notes progress, and the next steps.
 * @param {{ seriesTitle: string, seriesUrl?: string, workspaceFromProject: string, entries: IndexEntry[] }} input - The series.
 * @returns {string} The Markdown.
 */
export function renderIndex(input) {
    const totalSeconds = input.entries.reduce((total, entry) => total + (entry.duration || 0), 0);
    const totalNotes = input.entries.reduce((total, entry) => total + entry.notes.total, 0);
    const writtenNotes = input.entries.reduce((total, entry) => total + entry.notes.written, 0);
    const lines = [`# ${input.seriesTitle}`, ''];
    if (input.seriesUrl) lines.push(`Source: ${input.seriesUrl}  `);
    lines.push(
        `${input.entries.length} videos · ${formatClock(totalSeconds)} · notes written: ${writtenNotes} of ${totalNotes} blocks · transcribed by bt-transcribe`, '',
        'Read **[digest.md](digest.md)** first: the whole series by game system, every claim linked to its video and time.', '',
        '| # | Video | Length | Transcript | Confidence | Frames | Notes |',
        '|---|---|---|---|---|---|---|',
    );
    for (const entry of input.entries) {
        const title = entry.title.replace(/\|/g, '\\|');
        const confidence = typeof entry.confidence === 'number' ? `${Math.round(entry.confidence * 100)}%` : '—';
        lines.push(`| ${entry.position} | [${title}](${entry.documentPath}) | ${formatClock(entry.duration)} | ${entry.transcriptSource} | ${confidence} | ${entry.frames} | ${entry.notes.written}/${entry.notes.total} |`);
    }
    lines.push('', '## Next step', '', 'Port the game with the spec workflow, using the digest as the brief:', '', '```');
    lines.push(`/bt-spec Port the game taught in @${input.workspaceFromProject}/digest.md to the Babylon Toolkit`);
    lines.push('```', '');
    return lines.join('\n');
}

/**
 * Renders the porting digest skeleton from the template (written once; the agent fills it in afterwards).
 * @param {{ seriesTitle: string, seriesUrl?: string, videoCount: number, totalSeconds: number, date: string }} input - The series.
 * @returns {string} The Markdown.
 */
export function renderDigestSkeleton(input) {
    const template = readFileSync(path.join(TEMPLATES_FOLDER, 'digest.md'), 'utf8');
    const values = {
        seriesTitle: input.seriesTitle,
        seriesUrl: input.seriesUrl ?? 'local files',
        videoCount: String(input.videoCount),
        totalDuration: formatClock(input.totalSeconds),
        date: input.date,
        todo: TODO_MARKER,
    };
    return template.replace(/\{\{(\w+)\}\}/g, (placeholder, name) => values[name] ?? placeholder);
}
