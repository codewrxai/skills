'use strict';

const { human } = require('../diskinfo/report');
const { prettyPath } = require('../paths');
const { createRedactor, shorten } = require('./redact');
const { compareOrdinal } = require('./source-files');

/** @typedef {import('./types').ResolvedDeploy} ResolvedDeploy */
/** @typedef {import('./deploy-plan').DeployPlan} DeployPlan */
/** @typedef {import('./upload-engine').UploadResult} UploadResult */
/** @typedef {import('./upload-engine').UploadProgress} UploadProgress */
/** @typedef {import('./manifest-refresh').PreparedManifest} PreparedManifest */
/** @typedef {import('./settings').TargetSummary} TargetSummary */

/** Uploads listed before a deploy; a dry run lists every file. */
const LISTED_UPLOADS = 20;
/** File names listed for one kind of manifest difference. */
const LISTED_DIFFERENCES = 10;
/** File names in the message about files that failed for one reason. */
const LISTED_FAILURES = 3;
const LABEL_WIDTH = 12;
const REASON_WIDTH = 17;
const SIZE_WIDTH = 9;
const DEFAULT_TERMINAL_WIDTH = 80;

const CONTROL_CHARACTERS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;
/** What separates "Could not upload <path>" from the reason; the message may also end there. */
const CAUSE_SEPARATOR = /^[:.](?:\s+|$)/;
/** Stands for the file's own name in a reason that several files share. */
const FILE_PLACEHOLDER = '<file>';
/** A name with neither a dot nor a folder, such as "data", may just as well be a word of the reason. */
const RECOGNIZABLE_NAME = /[./]/;
const REGEXP_CHARACTERS = /[.*+?^${}()|[\]\\]/g;
/** First character of the scripts that take two columns in a terminal (Hangul, Chinese, Japanese, emoji). */
const FIRST_WIDE_CHARACTER = 0x1100;
/** Moves to the start of the line and erases it. */
const ERASE_LINE = '\r\x1b[K';

const DESTINATION_NAMES = { aws: 'Amazon S3', ftp: 'FTP' };

const MANIFEST_STATE_TEXT = {
  current: 'up to date',
  rebuilt: 'out of date, rebuilt for this deploy',
  created: 'missing, created for this deploy',
  none: 'none in this folder',
};

/**
 * Makes text safe for the terminal: a file name or server reply must not move the cursor or change colors.
 * @param {string} text
 * @returns {string} Line breaks are kept.
 */
function printable(text) {
  return text.replace(CONTROL_CHARACTERS, '?');
}

/**
 * Makes a file name safe inside a sentence, where a line break would end the line.
 * @param {string} name
 * @returns {string}
 */
function singleLine(name) {
  return printable(name).replace(/\n/g, '?');
}

/**
 * @param {number} count
 * @param {string} noun - Singular.
 * @returns {string} e.g. "1 file", "12 files".
 */
function countOf(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * @param {string} label
 * @param {string} value
 * @returns {string} One line of a list of settings.
 */
function settingLine(label, value) {
  return `  ${label.padEnd(LABEL_WIDTH)} ${value}`;
}

/**
 * Cuts text to one line of the terminal, so the progress line can be erased again.
 * @param {string} text
 * @param {number} width - In columns.
 * @returns {string}
 */
function fitToWidth(text, width) {
  let usedColumns = 0;
  let fittingText = '';
  for (const character of text) {
    usedColumns += character.codePointAt(0) >= FIRST_WIDE_CHARACTER ? 2 : 1;
    if (usedColumns > width) return fittingText;
    fittingText += character;
  }
  return fittingText;
}

/**
 * Everything one run of the command prints. In text mode results go to stdout and warnings to stderr as they come. With
 * `--json` stdout gets one object at the end and nothing else.
 */
class DeployReport {
  /** @param {{ isJson: boolean }} options */
  constructor({ isJson }) {
    this.isJson = isJson;
    /** The `--json` object, filled while the command runs. @type {Record<string, unknown>} */
    this.data = {};
    /** @type {string[]} */
    this.warnings = [];
    this.hidden = [];
    this.shortened = [];
    this.redact = createRedactor({});
    this.hasProgressLine = false;
  }

  /**
   * Adds values that no text from a server or an error may show.
   * @param {{ hidden?: (string|null|undefined)[], shortened?: (string|null|undefined)[] }} secrets - As in `createRedactor`.
   */
  protect({ hidden = [], shortened = [] }) {
    this.hidden.push(...hidden);
    this.shortened.push(...shortened);
    this.redact = createRedactor({ hidden: this.hidden, shortened: this.shortened });
  }

  /**
   * Cleans text this command did not write itself.
   * @param {string} text
   * @returns {string}
   */
  clean(text) {
    return printable(this.redact(text));
  }

  /** @param {Record<string, unknown>} fields - Added to the `--json` object. */
  add(fields) {
    Object.assign(this.data, fields);
  }

  /** @param {string[]} lines - Results; not printed with `--json`. */
  print(lines) {
    if (this.isJson) return;
    this.clearProgress();
    process.stdout.write(`${printable(lines.join('\n'))}\n`);
  }

  /** @param {string} text - A note for the person at the terminal; never part of the result. */
  note(text) {
    this.clearProgress();
    process.stderr.write(`${printable(text)}\n`);
  }

  /** @param {string} message */
  warn(message) {
    const cleanMessage = this.clean(message);
    this.warnings.push(cleanMessage);
    if (!this.isJson) this.note(`Warning: ${cleanMessage}`);
  }

  /**
   * Shows what is happening on one line that is replaced by the next call. Only in a terminal.
   * @param {string} text
   */
  showProgress(text) {
    if (!process.stderr.isTTY) return;
    const width = (process.stderr.columns || DEFAULT_TERMINAL_WIDTH) - 1;
    process.stderr.write(ERASE_LINE + fitToWidth(printable(text), width));
    this.hasProgressLine = true;
  }

  /** Erases the progress line. */
  clearProgress() {
    if (!this.hasProgressLine) return;
    process.stderr.write(ERASE_LINE);
    this.hasProgressLine = false;
  }

  /**
   * Ends the run: prints the error, or the `--json` object.
   * @param {{ exitCode: number, error?: string, advice?: string }} outcome - `error` may quote a server and is cleaned.
   *   `advice` is this command's own text, printed below it as it is: a command line in it must stay correct.
   */
  finish({ exitCode, error, advice }) {
    this.clearProgress();
    const cleanError = error === undefined ? null : this.clean(error);
    if (this.isJson) {
      const result = { ok: exitCode === 0, exitCode, ...this.data, warnings: this.warnings, error: cleanError, advice: advice ?? null };
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }
    if (cleanError !== null) this.note(advice ? `${cleanError}\n\n${advice}` : cleanError);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The plan

/**
 * @param {ResolvedDeploy} resolvedDeploy
 * @returns {string[]} Where the files go, with the bucket and distribution ID shortened.
 */
function destinationLines({ aws, ftp, destinationUrl }) {
  const urlLine = settingLine('To', destinationUrl);
  if (ftp) {
    const modes = [ftp.secure ? 'encrypted (TLS)' : 'NOT encrypted', ftp.binary ? 'binary' : 'ASCII', ftp.passive ? 'passive' : 'active'];
    const transferLine = settingLine('Transfer', modes.join(', '));
    // Without a public address, "To" already shows the server's.
    return destinationUrl === ftp.address ? [urlLine, transferLine] : [urlLine, settingLine('Server', ftp.address), transferLine];
  }
  const bucketLine = settingLine('Bucket', `${shorten(aws.bucket)} in ${aws.region}, folder ${aws.keyPrefix || '/'}`);
  if (!aws.distributionId) return [urlLine, bucketLine];
  const invalidationText = aws.invalidate ? 'invalidated after the upload' : 'not invalidated (--no-invalidate)';
  return [urlLine, bucketLine, settingLine('CloudFront', `${shorten(aws.distributionId)}, ${invalidationText}`)];
}

/**
 * @param {PreparedManifest[]|null} manifests - Null with `--no-manifest`.
 * @returns {string[]}
 */
function manifestLines(manifests) {
  if (manifests === null) return [settingLine('Manifest', 'not checked (--no-manifest)')];
  return manifests.map(({ relativePath, state }) => settingLine(
    'Manifest',
    state === 'none' ? MANIFEST_STATE_TEXT.none : `${relativePath}: ${MANIFEST_STATE_TEXT[state]}`,
  ));
}

/**
 * @param {PreparedManifest} manifest
 * @returns {Record<string, unknown>} Its part of the `--json` object.
 */
function manifestData({ relativePath, state, listedVersion, version }) {
  return { path: relativePath, state, listedVersion, version };
}

/**
 * @param {DeployPlan} plan
 * @param {boolean} listsEveryFile
 * @returns {string[]}
 */
function planFileLines({ uploads, skippedFiles }, listsEveryFile) {
  const fileLine = (label, file) => `  ${label.padEnd(REASON_WIDTH)} ${human(file.sizeBytes).padStart(SIZE_WIDTH)}  ${file.relativePath}`;
  const listedUploads = listsEveryFile ? uploads : uploads.slice(0, LISTED_UPLOADS);
  const lines = listedUploads.map(({ file, reason }) => fileLine(reason, file));
  const hiddenCount = uploads.length - listedUploads.length;
  if (hiddenCount > 0) lines.push(`  … and ${hiddenCount} more (--dry-run lists every file)`);
  if (listsEveryFile) lines.push(...skippedFiles.map((file) => fileLine('skip', file)));
  return lines.length > 0 ? ['', ...lines] : [];
}

/**
 * Describes a deploy before it starts (FR19).
 * @param {object} options
 * @param {ResolvedDeploy} options.resolvedDeploy
 * @param {PreparedManifest[]|null} options.manifests
 * @param {string} options.loginSource
 * @param {DeployPlan} options.plan
 * @param {boolean} options.listsEveryFile
 * @returns {string[]}
 */
function planLines({ resolvedDeploy, manifests, loginSource, plan, listsEveryFile }) {
  const { kind, targetName, sourceFolder } = resolvedDeploy;
  const { uploads, skippedFiles, uploadBytes, skippedBytes, extraFileCount } = plan;
  const lines = [
    '',
    `Deploy to ${DESTINATION_NAMES[kind]}${targetName ? ` — target "${targetName}"` : ''}`,
    '',
    settingLine('From', prettyPath(sourceFolder)),
    ...destinationLines(resolvedDeploy),
    settingLine('Login', loginSource),
    ...manifestLines(manifests),
    settingLine('Upload', `${countOf(uploads.length, 'file')}, ${human(uploadBytes)}`),
    settingLine('Skip', `${countOf(skippedFiles.length, 'unchanged file')}, ${human(skippedBytes)}`),
  ];
  if (extraFileCount === null) lines.push(settingLine('Other files', 'unknown: this server cannot list its files'));
  else if (extraFileCount > 0) lines.push(settingLine('Other files', `${countOf(extraFileCount, 'file')} on the server not in this folder, left as they are`));
  return [...lines, ...planFileLines(plan, listsEveryFile), ''];
}

/**
 * The plan for `--json`: every file, and the bucket and distribution ID shortened.
 * @param {Parameters<typeof planLines>[0]} options
 * @returns {Record<string, unknown>}
 */
function planData({ resolvedDeploy, manifests, loginSource, plan }) {
  const { kind, targetName, sourceFolder, destinationUrl, aws, ftp } = resolvedDeploy;
  return {
    kind,
    target: targetName,
    sourceFolder,
    destinationUrl,
    ...(aws && {
      region: aws.region,
      bucket: shorten(aws.bucket),
      remotePath: aws.keyPrefix,
      distributionId: aws.distributionId && shorten(aws.distributionId),
    }),
    ...(ftp && { address: ftp.address, secure: ftp.secure, binary: ftp.binary, passive: ftp.passive }),
    login: loginSource,
    manifests: (manifests || []).map(manifestData),
    plan: {
      uploadCount: plan.uploads.length,
      uploadBytes: plan.uploadBytes,
      skipCount: plan.skippedFiles.length,
      skipBytes: plan.skippedBytes,
      otherRemoteFileCount: plan.extraFileCount,
      uploads: plan.uploads.map(({ file, reason }) => ({ path: file.relativePath, sizeBytes: file.sizeBytes, reason })),
      skips: plan.skippedFiles.map((file) => ({ path: file.relativePath, sizeBytes: file.sizeBytes })),
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The upload

/**
 * @param {UploadProgress} progress
 * @returns {string}
 */
function progressText({ relativePath, finishedCount, totalCount, finishedBytes, totalBytes }) {
  return `Uploading ${finishedCount}/${totalCount}, ${human(finishedBytes)} of ${human(totalBytes)}: ${relativePath}`;
}

/**
 * @param {number} milliseconds
 * @returns {string} e.g. "4.2 s" or "3 min 5 s".
 */
function formatDuration(milliseconds) {
  const seconds = milliseconds / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  return `${Math.floor(seconds / 60)} min ${Math.floor(seconds % 60)} s`;
}

/**
 * Describes how an upload ended.
 * @param {object} options
 * @param {UploadResult} options.result
 * @param {number} options.skippedCount
 * @param {number} options.durationMs
 * @returns {string[]}
 */
function uploadLines({ result, skippedCount, durationMs }) {
  const { uploadedFiles, failedFiles, unsentPaths } = result;
  const uploadedBytes = uploadedFiles.reduce((sum, file) => sum + file.sizeBytes, 0);
  const lines = [
    settingLine('Uploaded', `${countOf(uploadedFiles.length, 'file')}, ${human(uploadedBytes)}, in ${formatDuration(durationMs)}`),
    settingLine('Skipped', countOf(skippedCount, 'unchanged file')),
  ];
  if (failedFiles.length > 0) lines.push(settingLine('Failed', countOf(failedFiles.length, 'file')));
  if (unsentPaths.length > 0) lines.push(settingLine('Not sent', countOf(unsentPaths.length, 'file')));
  return lines;
}

/**
 * @param {UploadResult} result
 * @returns {boolean} True when every file arrived and is recorded, also when Ctrl+C came just after the last one.
 *   False when the manifest went out of date during the deploy: only another deploy can send a new one.
 */
function isUploadFinished({ failedFiles, unsentPaths, areManifestsOutdated, recordError }) {
  return failedFiles.length === 0 && unsentPaths.length === 0 && !areManifestsOutdated && recordError === null;
}

/**
 * Replaces a file's own name in a reason. An FTP server may repeat the name with or without its folders.
 * @param {string} cause
 * @param {string} relativePath
 * @returns {string}
 */
function hideFileName(cause, relativePath) {
  const fileName = relativePath.slice(relativePath.lastIndexOf('/') + 1);
  // The longer form comes first, so a full path is not replaced only in part.
  const namePatterns = [relativePath, singleLine(relativePath), fileName, singleLine(fileName)]
    .filter((name) => RECOGNIZABLE_NAME.test(name))
    .map((name) => name.replace(REGEXP_CHARACTERS, '\\$&'));
  if (namePatterns.length === 0) return cause;
  // Only whole names count: "a.js" is not part of "data.js", "a.js.map" or "a.json".
  const wholeName = new RegExp(`(?<![\\p{L}\\p{N}_.-])(?:${namePatterns.join('|')})(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, 'gu');
  return cause.replace(wholeName, FILE_PLACEHOLDER);
}

/**
 * Finds why a file failed, without the file's name, so equal reasons can be put together.
 * @param {{ relativePath: string, message: string }} failedFile
 * @returns {string} '' when the message gives no reason.
 */
function failureCause({ relativePath, message }) {
  // The FTP destination replaces control characters in the path; the S3 one keeps the path as it is.
  for (const writtenPath of [relativePath, singleLine(relativePath)]) {
    const failureText = `Could not upload ${writtenPath}`;
    if (!message.startsWith(failureText)) continue;
    const remainder = message.slice(failureText.length);
    if (CAUSE_SEPARATOR.test(remainder)) return hideFileName(remainder.replace(CAUSE_SEPARATOR, ''), relativePath);
  }
  return hideFileName(message, relativePath);
}

/**
 * @param {{ relativePath: string, message: string }} failedFile
 * @returns {string} The message, with the file's name in front when it does not say which file it is about.
 */
function singleFailureLine({ relativePath, message }) {
  const displayPath = singleLine(relativePath);
  if (message.includes(relativePath) || message.includes(displayPath)) return message;
  return `Could not upload ${displayPath}: ${message}`;
}

/**
 * Describes failed files, with one line for all files that failed for the same reason.
 * @param {UploadResult['failedFiles']} failedFiles
 * @returns {string[]} Sorted by file name: uploads run side by side, so the order in which they fail changes between runs.
 */
function failureLines(failedFiles) {
  /** @type {Map<string, UploadResult['failedFiles']>} */
  const filesByCause = new Map();
  const sortedFiles = [...failedFiles].sort((first, second) => compareOrdinal(first.relativePath, second.relativePath));
  for (const failedFile of sortedFiles) {
    const cause = failureCause(failedFile);
    filesByCause.set(cause, [...(filesByCause.get(cause) || []), failedFile]);
  }
  return [...filesByCause].map(([cause, files]) => {
    if (files.length === 1) return singleFailureLine(files[0]);
    const listedNames = files.slice(0, LISTED_FAILURES).map(({ relativePath }) => singleLine(relativePath)).join(', ');
    const hiddenCount = files.length - LISTED_FAILURES;
    const moreText = hiddenCount > 0 ? ` and ${hiddenCount} more` : '';
    const failureText = `Could not upload ${countOf(files.length, 'file')} (${listedNames}${moreText})`;
    return cause === '' ? `${failureText}.` : `${failureText}: ${cause}`;
  });
}

/**
 * Explains what kept an upload from finishing.
 * @param {UploadResult} result
 * @returns {{ error: string, advice: string }|null} Null when everything arrived and was recorded.
 */
function describeUploadProblem(result) {
  const { uploadedFiles, failedFiles, unsentPaths, changedPaths, areManifestsOutdated, isCancelled, recordError } = result;
  const problems = failureLines(failedFiles);
  if (isCancelled) {
    const isComplete = unsentPaths.length === 0 && failedFiles.length === 0;
    problems.push(isComplete ? 'Cancelled after the last file was uploaded.' : 'Cancelled before every file was uploaded.');
  }
  if (areManifestsOutdated) {
    problems.push(`Changed while the deploy was running: ${changedPaths.join(', ')}. The manifest lists the version before that, so it is out of date and was not sent.`);
  }
  if (recordError !== null) problems.push(`The upload record (checksum.json) could not be saved on the server: ${recordError}`);
  if (problems.length === 0) return null;

  if (recordError !== null) {
    return { error: problems.join('\n'), advice: 'The next deploy cannot tell what arrived. Run it with --force to upload every file again.' };
  }
  if (isUploadFinished(result)) {
    return { error: problems.join('\n'), advice: 'The files are live, and there is nothing left to upload.' };
  }
  const arrivedText = uploadedFiles.length > 0 ? `${countOf(uploadedFiles.length, 'file')} arrived and will be skipped. ` : '';
  return { error: problems.join('\n'), advice: `${arrivedText}Run the same command again to finish the deploy.` };
}

// ---------------------------------------------------------------------------------------------------------------------
// The other commands

/**
 * @typedef {object} LoginState
 * @property {boolean} isSet
 * @property {string|null} source - Where the login comes from, or why it cannot be used.
 */

/**
 * @param {TargetSummary} target
 * @param {LoginState} login
 * @returns {string[]}
 */
function targetLines(target, login) {
  const isAws = target.kind === 'aws';
  const missingFolderText = target.sourceFolder && !target.hasSourceFolder ? ' (does not exist yet)' : '';
  const lines = ['', `${target.kind}  "${target.name}"`];
  if (target.problem) lines.push(settingLine('Problem', target.problem));
  if (target.destinationUrl) lines.push(settingLine('URL', target.destinationUrl));
  if (isAws && target.bucket) lines.push(settingLine('Bucket', `${target.bucket} in ${target.region}`));
  if (target.server) lines.push(settingLine('Server', target.server));
  if (target.remotePath !== null) lines.push(settingLine('Remote path', target.remotePath || '(login folder)'));
  if (target.distributionId) lines.push(settingLine('CloudFront', target.distributionId));
  lines.push(settingLine('Folder', target.sourceFolder ? prettyPath(target.sourceFolder) + missingFolderText : 'not set: pass --folder'));
  lines.push(settingLine('Login', `${login.isSet ? 'set' : 'not set'}${login.source ? ` (${login.source})` : ''}`));
  return lines;
}

/**
 * Lists the targets of a `deploy.json`.
 * @param {string|null} configPath
 * @param {{ target: TargetSummary, login: LoginState }[]} entries
 * @returns {string[]}
 */
function targetListLines(configPath, entries) {
  if (configPath === null) return ['', 'No deploy.json found. Write a starter file with `codewrx deploy init`.', ''];
  if (entries.length === 0) return ['', `${prettyPath(configPath)} has no targets.`, ''];
  return ['', `Targets in ${prettyPath(configPath)}`, ...entries.flatMap(({ target, login }) => targetLines(target, login)), ''];
}

/**
 * @param {{ target: TargetSummary, login: LoginState }} entry
 * @returns {Record<string, unknown>}
 */
function targetData({ target, login }) {
  const { loginSettings, ...safeFields } = target;
  return { ...safeFields, login };
}

/**
 * Describes what a manifest no longer matches.
 * @param {PreparedManifest} manifest
 * @returns {string[]}
 */
function differenceLines({ differences, listedVersion, version }) {
  if (differences === null) return [];
  const sections = [
    ['changed', differences.changedFiles],
    ['not on disk', differences.missingFiles],
    ['not listed', differences.unlistedFiles],
    ['group differs', differences.changedGroups],
  ];
  const lines = sections.flatMap(([label, names]) => {
    const listedLines = names.slice(0, LISTED_DIFFERENCES).map((name) => settingLine(label, name));
    const hiddenCount = names.length - LISTED_DIFFERENCES;
    return hiddenCount > 0 ? [...listedLines, settingLine('', `… and ${hiddenCount} more`)] : listedLines;
  });
  return lines.length > 0 ? lines : [settingLine('version', `${listedVersion} is stated, ${version} is right`)];
}

module.exports = {
  DeployReport,
  countOf,
  describeUploadProblem,
  isUploadFinished,
  differenceLines,
  manifestData,
  planData,
  planLines,
  progressText,
  settingLine,
  targetData,
  targetListLines,
  uploadLines,
};
