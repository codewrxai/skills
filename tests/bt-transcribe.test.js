'use strict';

// bt-transcribe: caption and Whisper parsing, keyframe picking, transcript-tier planning, the Markdown documents (note
// blocks survive re-rendering), input selection, and the command line end to end on a generated local video with a
// sidecar caption file (no network, no Whisper). The end-to-end test runs only when ffmpeg is installed.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SKILL_DIRECTORY = path.join(__dirname, '..', 'skills', 'bt-transcribe');
const SCRIPTS_DIRECTORY = path.join(SKILL_DIRECTORY, 'scripts');
const LAUNCHER = path.join(SCRIPTS_DIRECTORY, 'bt-transcribe.mjs');

/** Longest one command-line run may take. */
const RUN_TIMEOUT_MS = 120000;
/** Signature size the keyframe picker samples at. */
const SIGNATURE_PIXELS = 64 * 36;

/** Whether ffmpeg is on PATH, for the end-to-end test. */
const HAS_FFMPEG = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;
const NEEDS_FFMPEG = { skip: !HAS_FFMPEG && 'ffmpeg not found' };

/**
 * Imports one of the skill's ES modules.
 * @param {string} relativePath Path under scripts/.
 * @returns {Promise<any>} The module.
 */
function load(relativePath) {
  return import(path.join(SCRIPTS_DIRECTORY, relativePath));
}

/**
 * A scratch folder removed after the test.
 * @param {import('node:test').TestContext} t The test.
 * @returns {string}
 */
function scratch(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-transcribe-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

/**
 * Runs the launcher.
 * @param {string[]} commandArguments Its arguments.
 * @param {string} [workingFolder] Where to run it.
 * @returns {{ code: number, output: string }}
 */
function run(commandArguments, workingFolder) {
  const result = spawnSync(process.execPath, [LAUNCHER, ...commandArguments], { cwd: workingFolder, encoding: 'utf8', timeout: RUN_TIMEOUT_MS });
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

/**
 * A flat signature of one gray level, optionally with a block of another level in its top-left corner.
 * @param {number} time Seconds.
 * @param {number} level Background gray level.
 * @param {number} [changedPixels=0] How many leading pixels get `changedLevel`.
 * @param {number} [changedLevel=0] Their gray level.
 * @returns {{ time: number, pixels: Uint8Array }}
 */
function signature(time, level, changedPixels = 0, changedLevel = 0) {
  const pixels = new Uint8Array(SIGNATURE_PIXELS).fill(level);
  pixels.fill(changedLevel, 0, changedPixels);
  return { time, pixels };
}

test('clock times format and parse both ways', async () => {
  const { formatClock, parseClock } = await load('lib/captions.mjs');
  assert.equal(formatClock(0), '00:00');
  assert.equal(formatClock(252.9), '04:12');
  assert.equal(formatClock(3723), '1:02:03');
  assert.equal(parseClock('4:12'), 252);
  assert.equal(parseClock('1:02:03'), 3723);
  assert.equal(parseClock('00:04:12,500'), 252.5);
  assert.equal(parseClock('90'), 90);
  assert.throws(() => parseClock('four minutes'), /not a time/);
});

test('word-timed json3 captions group into segments at pauses, without false confidence', async () => {
  const { parseJson3, groupPieces } = await load('lib/captions.mjs');
  const json3 = {
    events: [
      { tStartMs: 0, dDurationMs: 600000 },
      { tStartMs: 1000, dDurationMs: 3000, segs: [{ utf8: 'welcome', acAsrConf: 255 }, { utf8: ' to', tOffsetMs: 400 }, { utf8: ' the', tOffsetMs: 600 }, { utf8: ' show', tOffsetMs: 900 }] },
      { tStartMs: 1950, dDurationMs: 1000, aAppend: 1, segs: [{ utf8: '\n' }] },
      { tStartMs: 6000, dDurationMs: 2000, segs: [{ utf8: 'next' }, { utf8: ' part', tOffsetMs: 300 }] },
    ],
  };
  const segments = groupPieces(parseJson3(json3));
  assert.equal(segments.length, 2, 'the four-second pause splits the segments');
  assert.equal(segments[0].text, 'welcome to the show');
  assert.equal(segments[0].start, 1);
  assert.equal(segments[1].text, 'next part');
  assert.equal(segments[0].confidence, undefined, 'YouTube reports 255 for every word, so it is not read');
});

test('rolling WebVTT captions are read once each, with tags and entities removed', async () => {
  const { parseTimedText, groupPieces } = await load('lib/captions.mjs');
  const vtt = [
    'WEBVTT', '',
    '00:00:01.000 --> 00:00:03.000', 'first line <c>here</c>', '',
    '00:00:03.000 --> 00:00:03.010', 'first line here', '',
    '00:00:03.010 --> 00:00:05.000', 'first line here', 'second &amp; last line.', '',
  ].join('\n');
  const pieces = parseTimedText(vtt);
  assert.deepEqual(pieces.map((piece) => piece.text), ['first line here', 'second & last line.']);
  assert.equal(groupPieces(pieces)[0].text, 'first line here second & last line.');
});

test('whisper.cpp JSON gives segments whose confidence ignores control tokens, and loops are cut', async () => {
  const { normalizeWhisperCpp, removeRepeatedSegments, normalizeWhisperSegments } = await load('lib/captions.mjs');
  const segments = normalizeWhisperCpp({
    transcription: [
      { offsets: { from: 0, to: 2000 }, text: ' Hello there.', tokens: [{ text: '[_BEG_]', p: 0.1 }, { text: ' Hello', p: 0.9 }, { text: ' there.', p: 0.7 }] },
      { offsets: { from: 2000, to: 4000 }, text: ' Thanks.', tokens: [] },
      { offsets: { from: 4000, to: 6000 }, text: ' Thanks.', tokens: [] },
      { offsets: { from: 6000, to: 8000 }, text: ' thanks.', tokens: [] },
    ],
  });
  assert.equal(segments[0].text, 'Hello there.');
  assert.ok(Math.abs(segments[0].confidence - 0.8) < 1e-9);
  assert.equal(removeRepeatedSegments(segments).length, 3, 'a third copy in a row is dropped');
  const offset = normalizeWhisperSegments({ segments: [{ start: 1, end: 2, text: ' Hi', avg_logprob: 0 }] }, 600);
  assert.deepEqual(offset, [{ start: 601, end: 602, text: 'Hi', confidence: 1 }]);
});

test('paragraphs never cross a chapter boundary', async () => {
  const { buildParagraphs } = await load('lib/captions.mjs');
  const segments = [
    { start: 0, end: 5, text: 'One.' },
    { start: 5, end: 10, text: 'Two.' },
    { start: 12, end: 15, text: 'Three.' },
  ];
  const paragraphs = buildParagraphs(segments, [11]);
  assert.deepEqual(paragraphs.map((paragraph) => paragraph.text), ['One. Two.', 'Three.']);
});

test('keyframes are the settled end of each shot; transitions, repeats and the budget are handled', async () => {
  const { selectKeyframes } = await load('lib/frames.mjs');
  const samples = [];
  for (let time = 0; time < 10; time += 1) samples.push(signature(time, 40));
  samples.push(signature(10, 200)); // a one-second flash: a transition
  for (let time = 11; time < 20; time += 1) samples.push(signature(time, 40, (time - 11) * 20, 255)); // a panel filling in slowly
  for (let time = 20; time < 30; time += 1) samples.push(signature(time, 120));
  const keyframes = selectKeyframes(samples);
  const times = keyframes.map((frame) => frame.time);
  // 9: the first screen settled. 10: a one-second flash, skipped. 17 and 19: the panel part-filled (it crossed the
  // threshold at 18) and finished; 17 is the same screen as 19, so only the finished state stays. 29: the last screen.
  assert.deepEqual(times, [9, 19, 29]);

  const budgeted = selectKeyframes(samples, { maxFrames: 2 });
  assert.equal(budgeted.length, 2);
  assert.equal(budgeted[budgeted.length - 1].time, 29, 'the budget keeps the last frame');
});

test('a long still shot with a flickering cursor is one frame; slow drift past the threshold starts a new shot', async () => {
  const { selectKeyframes } = await load('lib/frames.mjs');
  const flicker = [];
  for (let time = 0; time < 100; time += 1) flicker.push(signature(time, 40, time % 2 === 0 ? 0 : 30, 255));
  assert.deepEqual(selectKeyframes(flicker).map((frame) => frame.time), [99]);

  const drift = [];
  for (let time = 0; time < 100; time += 1) drift.push(signature(time, 40, time * 4, 255));
  const driftTimes = selectKeyframes(drift).map((frame) => frame.time);
  assert.ok(driftTimes.length >= 2, `slow drift is split into shots, got ${driftTimes.join(',')}`);
  assert.equal(driftTimes[driftTimes.length - 1], 99);
});

test('transcript tiers: creator captions, then Whisper, then automatic captions, then paid cloud only when allowed', async () => {
  const { planTranscriptSources, pickCaptionLanguage, buildWhisperPrompt } = await load('lib/pipeline.mjs');
  const everything = { hasCreatorCaptions: true, hasAutoCaptions: true, hasLocalEngine: true };
  assert.deepEqual(planTranscriptSources({ mode: 'auto', ...everything, cloudAllowed: false }), ['captions', 'whisper', 'auto-captions']);
  assert.deepEqual(planTranscriptSources({ mode: 'auto', ...everything, cloudAllowed: true }), ['captions', 'whisper', 'auto-captions', 'cloud']);
  assert.deepEqual(planTranscriptSources({ mode: 'auto', hasCreatorCaptions: false, hasAutoCaptions: true, hasLocalEngine: false, cloudAllowed: false }), ['auto-captions']);
  assert.deepEqual(planTranscriptSources({ mode: 'captions', ...everything, cloudAllowed: false }), ['captions', 'auto-captions']);
  assert.deepEqual(planTranscriptSources({ mode: 'whisper', hasCreatorCaptions: false, hasAutoCaptions: false, hasLocalEngine: false, cloudAllowed: false }), ['whisper']);

  assert.equal(pickCaptionLanguage(['en-orig', 'en', 'fr'], 'en', true), 'en-orig');
  assert.equal(pickCaptionLanguage(['en-orig', 'en'], 'en', false), 'en');
  assert.equal(pickCaptionLanguage(['en-US', 'de'], 'en', false), 'en-US');
  assert.equal(pickCaptionLanguage(['de'], 'en', false), undefined);

  const prompt = buildWhisperPrompt({ title: 'ChompMan #7', chapters: [{ start: 0, end: 60, title: 'Ghost AI' }] }, 'Chomp-Man');
  assert.match(prompt, /^ChompMan #7\. Ghost AI\. Terms: Chomp-Man, GameObject/);
  assert.ok(prompt.length <= 600);
});

test('video documents keep note blocks across re-renders and place frames in time order', async () => {
  const { renderVideoDocument, countNotes, TODO_MARKER } = await load('lib/document.mjs');
  const input = {
    position: 3,
    total: 20,
    seriesTitle: 'Series',
    metadata: { title: 'Ghosts', url: 'https://example.com/v', duration: 120, chapters: [{ start: 0, end: 60, title: 'Intro' }, { start: 60, end: 120, title: 'Logic' }], description: '' },
    transcript: { source: 'whisper', engine: 'whisper.cpp', confidence: 0.9, punctuated: true, segments: [{ start: 1, end: 5, text: 'Hello.' }, { start: 61, end: 70, text: 'Now the logic.' }] },
    frames: [{ time: 30, file: 'frames/t00030.jpg' }, { time: 90, file: 'frames/t00090.jpg' }],
  };
  const first = renderVideoDocument(input);
  assert.match(first, /^---\nbt_transcribe: 1\n/);
  assert.match(first, /transcript_source: whisper/);
  assert.ok(first.indexOf('**[00:01]** Hello.') < first.indexOf('![Frame 00:30]'));
  assert.ok(first.indexOf('## 2 · 01:00 Logic') < first.indexOf('![Frame 01:30]'));
  assert.deepEqual(countNotes(first), { total: 4, written: 0 });

  const edited = first.replace(new RegExp(`> ${TODO_MARKER} — \\*\\*Steps\\*\\*[^\\n]*`), '**Steps**\n1. [01:01] Wired the logic.');
  const second = renderVideoDocument({ ...input, frames: [], previousDocument: edited });
  assert.match(second, /1\. \[01:01\] Wired the logic\./);
  assert.ok(!second.includes('![Frame'), 'frames come from the new data');
  assert.deepEqual(countNotes(second), { total: 4, written: 1 });
});

test('a video without chapters is split into five-minute sections', async () => {
  const { videoSections } = await load('lib/document.mjs');
  const sections = videoSections({ duration: 660, chapters: [] }, 0);
  assert.deepEqual(sections.map((section) => section.title), ['00:00–05:00', '05:00–10:00', '10:00–11:00']);
});

test('selections, slugs and crop regions are read strictly', async () => {
  const { parseSelection, slugify, videoFolderName } = await load('lib/sources.mjs');
  const { parseRegion } = await load('lib/frames.mjs');
  const selected = parseSelection('2,5-7,10-');
  assert.deepEqual([1, 2, 5, 7, 8, 10, 99].map(selected), [false, true, true, true, false, true, true]);
  assert.throws(() => parseSelection('two'), /--only/);
  assert.equal(slugify('ChompMan - Games without Code Bolt'), 'chompman-games-without-code-bolt');
  assert.equal(videoFolderName(7, 'Créating a Character & Controller!'), '07-creating-a-character-and-controller');
  assert.deepEqual(parseRegion('0.2,0.4,0.5,0.25'), { x: 0.2, y: 0.4, width: 0.5, height: 0.25 });
  assert.throws(() => parseRegion('0.8,0,0.5,0.5'), /--region/);
});

test('the command line prints help and rejects bad arguments', () => {
  const help = run(['--help']);
  assert.equal(help.code, 2, 'no command is a usage error');
  assert.match(help.output, /Commands/);
  assert.equal(run(['help']).code, 0);
  assert.equal(run(['fetch', 'x', '--only']).code, 2);
  assert.match(run(['frobnicate']).output, /unknown command/);
});

test('a local folder runs end to end: sidecar captions, keyframes, documents, index, digest, status and zip', NEEDS_FFMPEG, (t) => {
  const project = scratch(t);
  const lessons = path.join(project, 'lessons');
  fs.mkdirSync(lessons);
  const videoPath = path.join(lessons, '1 - colours.mp4');
  const made = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=red:s=320x180:d=4:r=10',
    '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=4:r=10',
    '-filter_complex', '[0][1]concat=n=2:v=1:a=0,format=yuv420p', videoPath,
  ], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  fs.writeFileSync(path.join(lessons, '1 - colours.srt'), '1\n00:00:00,500 --> 00:00:03,000\nThe screen is red.\n\n2\n00:00:04,500 --> 00:00:07,000\nNow it is blue.\n');

  const result = run(['run', 'lessons', '--slug', 'colours', '--transcript', 'captions'], project);
  assert.equal(result.code, 0, result.output);
  const workspace = path.join(project, '.agents', 'transcripts', 'colours');
  for (const folder of ['specs', 'complete', 'followup', 'archived', 'profile', 'recon']) {
    assert.ok(fs.existsSync(path.join(project, '.agents', folder, '.gitkeep')), `.agents/${folder}/.gitkeep`);
  }
  const videoFolder = path.join(workspace, 'videos', '01-1-colours');
  const transcript = JSON.parse(fs.readFileSync(path.join(videoFolder, 'transcript.json'), 'utf8'));
  assert.equal(transcript.source, 'captions');
  assert.match(transcript.segments.map((segment) => segment.text).join(' '), /red\. Now it is blue/);
  const frames = JSON.parse(fs.readFileSync(path.join(videoFolder, 'frames.json'), 'utf8')).frames;
  assert.equal(frames.length, 2, `one settled frame per colour, got ${frames.map((frame) => frame.time).join(',')}`);
  assert.ok(frames.every((frame) => fs.existsSync(path.join(videoFolder, frame.file))));

  const document = fs.readFileSync(path.join(videoFolder, '01-1-colours.md'), 'utf8');
  assert.match(document, /!\[Frame 00:03\]\(frames\/t00003\.jpg\)/);
  assert.match(fs.readFileSync(path.join(workspace, 'index.md'), 'utf8'), /\/bt-spec Port the game taught in @\.agents\/transcripts\/colours\/digest\.md/);
  assert.match(fs.readFileSync(path.join(workspace, 'digest.md'), 'utf8'), /## 12\. Babylon Toolkit implementation/);

  const status = JSON.parse(run(['status', 'colours', '--json'], project).output);
  assert.equal(status.videos[0].transcript, 'captions');
  assert.equal(status.videos[0].frames, 2);

  const zoom = run(['frame', 'colours', '1', '--at', '6', '--region', '0,0,0.5,0.5', '--scale', '2'], project);
  assert.equal(zoom.code, 0, zoom.output);
  assert.ok(fs.existsSync(zoom.output.trim()));

  if (spawnSync('zip', ['-v'], { encoding: 'utf8' }).status === 0) {
    assert.equal(run(['zip', 'colours'], project).code, 0);
    assert.ok(fs.existsSync(path.join(workspace, 'colours.zip')));
  }
});
