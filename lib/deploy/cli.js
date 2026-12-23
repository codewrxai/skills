'use strict';

const fs = require('fs');
const path = require('path');

const { prettyPath } = require('../paths');
const { parseDeployArgs } = require('./args');
const { invalidateDistribution } = require('./aws/cloudfront');
const { checkProfileForKeys, saveProfileKeys } = require('./aws/profiles');
const { S3Destination } = require('./aws/s3-destination');
const {
  askAwsCredentials,
  askFtpCredentials,
  awsLoginName,
  findAwsCredentials,
  findFtpCredentials,
  removeLogin,
  saveLogin,
  savedLoginsPath,
} = require('./credentials');
const { createDeployPlan, readRemoteState } = require('./deploy-plan');
const { loadFileStamps } = require('./file-stamps');
const { FtpDestination } = require('./ftp/ftp-destination');
const { prepareManifests, writeManifests } = require('./manifest-refresh');
const { shorten } = require('./redact');
const {
  DeployReport,
  countOf,
  describeUploadProblem,
  differenceLines,
  isUploadFinished,
  manifestData,
  planData,
  planLines,
  progressText,
  settingLine,
  targetData,
  targetListLines,
  uploadLines,
} = require('./report');
const {
  listTargets,
  resolveAwsLogin,
  resolveDeploy,
  resolveFtpLogin,
  resolveInvalidation,
  resolveManifestSource,
} = require('./settings');
const { collectDeployFiles } = require('./source-files');
const { askYesNo } = require('./terminal-prompt');
const { CONFIG_FOLDER, findUnityProject } = require('./unity-project');
const { runInterruptible, uploadPlan } = require('./upload-engine');
const { usageFor } = require('./usage');
const { UsageError } = require('./usage-error');

/** @typedef {import('./types').ResolvedDeploy} ResolvedDeploy */
/** @typedef {import('./types').AwsCredentials} AwsCredentials */
/** @typedef {import('./types').FtpCredentials} FtpCredentials */
/** @typedef {import('./types').DeployDestination} DeployDestination */
/** @typedef {import('./args').DeployArguments} DeployArguments */
/** @typedef {import('./args').DeployOptions} DeployOptions */
/** @typedef {import('./deploy-plan').DeployPlan} DeployPlan */
/** @typedef {import('./file-stamps').FileStamps} FileStamps */
/** @typedef {import('./manifest-refresh').PreparedManifest} PreparedManifest */
/** @typedef {import('./upload-engine').UploadResult} UploadResult */

/**
 * What identifies a login: `AwsSettings` or `FtpSettings`, or the part of them that is known.
 * @typedef {object} LoginSettings
 * @property {string|null} [profile] - AWS only.
 * @property {string|null} [bucket] - AWS only.
 * @property {string|null} [endpoint] - AWS only.
 * @property {string} [address] - FTP only.
 * @property {string|null} [username] - FTP only.
 */

/**
 * A login that is ready to use.
 * @typedef {object} Login
 * @property {AwsCredentials|FtpCredentials} credentials
 * @property {string} source - Where it comes from; safe to print.
 * @property {boolean} [isTypedIn] - True when it was just asked for and is not saved yet.
 */

/**
 * How a command ended.
 * @typedef {object} Outcome
 * @property {number} exitCode - One of EXIT_CODES.
 * @property {string} [error] - What went wrong; cleaned of secrets before it is printed.
 * @property {string} [advice] - What to do about it.
 */

const EXIT_CODES = { success: 0, failure: 1, wrongUsage: 2 };

/** Environment variables that hold a key or password. */
const SECRET_VARIABLES = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'CODEWRX_FTP_PASSWORD'];

const INSECURE_FTP_WARNING = 'Encryption is off (--no-secure): your FTP password and files travel unencrypted. '
  + 'Use --secure when the server supports it.';

/** Shorter text is no bucket name or distribution ID; hiding it would only garble the message. */
const SHORTEST_NAME = 3;

/** The folder most web builds write to; the starter `deploy.json` names it outside a Unity project. */
const DEFAULT_BUILD_FOLDER = 'dist';

// ---------------------------------------------------------------------------------------------------------------------
// Secrets on the command line

/**
 * Finds the values given to an option, before the command line is checked.
 * @param {string[]} argv
 * @param {string} optionName
 * @returns {string[]}
 */
function rawOptionValues(argv, optionName) {
  const separateValues = argv.filter((_word, index) => argv[index - 1] === optionName);
  const joinedValues = argv.filter((word) => word.startsWith(`${optionName}=`)).map((word) => word.slice(optionName.length + 1));
  return [...separateValues, ...joinedValues].filter((value) => value.length >= SHORTEST_NAME);
}

/**
 * Finds keys and passwords typed where they do not belong, so the error about them does not repeat them: a password
 * inside an address, and loose words after `login`.
 * @param {string[]} argv
 * @returns {string[]}
 */
function misplacedSecrets(argv) {
  const addressPasswords = argv.map((word) => /:\/\/[^:@/]*:(.+)@/.exec(word)).filter(Boolean).map((match) => match[1]);
  const isLoginCommand = argv[0] === 'login' || argv[0] === 'logout';
  const looseWords = isLoginCommand
    ? argv.slice(1).filter((word, index) => !word.startsWith('-') && !argv[index].startsWith('-') && word !== 'aws' && word !== 'ftp')
    : [];
  return [...addressPasswords, ...looseWords];
}

// ---------------------------------------------------------------------------------------------------------------------
// Login

/**
 * Looks for a saved or configured login.
 * @param {'aws'|'ftp'} kind
 * @param {LoginSettings} settings
 * @returns {Login|null}
 * @throws {Error} When the configured login cannot be used.
 */
function findLogin(kind, settings) {
  return kind === 'aws' ? findAwsCredentials(settings) : findFtpCredentials(settings);
}

/**
 * @param {'aws'|'ftp'} kind
 * @param {LoginSettings} settings
 * @returns {string|null} The name the login is saved under; null when no bucket is known.
 */
function loginNameOf(kind, settings) {
  return kind === 'aws' ? awsLoginName(settings) : settings.address;
}

/**
 * Names a saved login in a message, with the bucket shortened.
 * @param {'aws'|'ftp'} kind
 * @param {string} loginName
 * @returns {string} e.g. `bucket my-b…cket` or `ftp://ftp.example.com/site`.
 */
function describeLogin(kind, loginName) {
  return kind === 'aws' ? `bucket ${loginName.replace(/[^/]+$/, (bucket) => shorten(bucket))}` : loginName;
}

/**
 * Writes the command that saves the login of a deploy. The bucket is never written in full.
 * @param {'aws'|'ftp'} kind
 * @param {LoginSettings} settings
 * @param {string|null} targetName
 * @param {DeployOptions} options - What the deploy was started with.
 * @returns {string}
 */
function loginCommand(kind, { address }, targetName, options) {
  if (kind === 'ftp') return `codewrx deploy login ftp --address "${address}"`;
  const words = ['codewrx deploy login aws', ...targetWords(targetName, options), ...bucketWords(targetName, options)];
  if (options.endpoint !== undefined) words.push(`--endpoint ${quoteForShell(options.endpoint)}`);
  return words.join(' ');
}

/**
 * Finds the login, or asks for it in a terminal (FR10).
 * @param {'aws'|'ftp'} kind
 * @param {LoginSettings} settings
 * @param {string} command - Saves the login; shown when nobody can be asked.
 * @param {DeployReport} report - Learns the keys, so no later message can show them.
 * @returns {Promise<Login>}
 * @throws {Error} When there is none and nobody to ask.
 */
async function requireLogin(kind, settings, command, report) {
  let login = findLogin(kind, settings);
  if (!login) {
    const loginName = loginNameOf(kind, settings);
    const missingText = loginName === null ? 'No AWS login found' : `There is no saved login for ${describeLogin(kind, loginName)}`;
    if (!process.stdin.isTTY) {
      const variableNames = kind === 'aws' ? 'AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY' : 'CODEWRX_FTP_USERNAME and CODEWRX_FTP_PASSWORD';
      throw new Error(`${missingText}. Set ${variableNames}, or save the login once with:\n  ${command}`);
    }
    report.note(`${missingText}. Enter it now${loginName === null ? '; it is used once.' : '; it is saved when the server accepts it.'}`);
    const credentials = kind === 'aws' ? await askAwsCredentials() : await askFtpCredentials(settings.username);
    login = { credentials, source: 'typed in', isTypedIn: true };
  }
  protectCredentials(login.credentials, report);
  return login;
}

/**
 * Saves a login that was typed in, once the server has accepted it: a mistyped key is asked for again next time.
 * @param {'aws'|'ftp'} kind
 * @param {LoginSettings} settings
 * @param {Login} login
 * @param {DeployReport} report
 */
function rememberLogin(kind, settings, login, report) {
  const loginName = loginNameOf(kind, settings);
  if (!login.isTypedIn || loginName === null) return;
  if (login.credentials.sessionToken) {
    report.note('These AWS keys are temporary, so they were not saved.');
    return;
  }
  try {
    saveLogin(kind, login.credentials, loginName);
    report.note(`Saved the login for ${describeLogin(kind, loginName)} in ${prettyPath(savedLoginsPath())}. You will not be asked again.`);
  } catch (error) {
    report.warn(`The login could not be saved, so the next deploy asks again: ${error.message}`);
  }
}

/**
 * @param {AwsCredentials|FtpCredentials} credentials
 * @param {DeployReport} report
 */
function protectCredentials({ accessKeyId, secretAccessKey, sessionToken, password }, report) {
  report.protect({ hidden: [accessKeyId, secretAccessKey, sessionToken, password] });
}

/**
 * Resolves which login `codewrx deploy login` or `logout` is about.
 * @param {DeployArguments} deployArguments
 * @param {DeployReport} report - Learns the bucket, and gets the warnings.
 * @returns {LoginSettings}
 */
function resolveLoginSettings(deployArguments, report) {
  if (deployArguments.kind === 'aws') {
    const { aws, warnings } = resolveAwsLogin(deployArguments);
    report.protect({ shortened: [aws.bucket] });
    warnings.forEach((warning) => report.warn(warning));
    return aws;
  }
  const { address, username, warnings } = resolveFtpLogin(deployArguments);
  warnings.forEach((warning) => report.warn(warning));
  return { address, username };
}

/**
 * `codewrx deploy login`: asks for a login and saves it, in place of the one saved before.
 * @param {DeployArguments} deployArguments
 * @param {DeployReport} report
 * @returns {Promise<Outcome>}
 */
async function runLogin(deployArguments, report) {
  const { kind, options } = deployArguments;
  if (options.profile !== undefined) return runProfileLogin(options.profile.trim(), options, report);
  const settings = resolveLoginSettings(deployArguments, report);
  const loginName = loginNameOf(kind, settings);
  const loginText = describeLogin(kind, loginName);
  if (settings.profile) report.warn(`This target uses the AWS profile "${settings.profile}". The saved login is only used after you remove "profile" from the target.`);
  if (process.stdin.isTTY) report.note(`Login for ${loginText}`);
  const credentials = kind === 'aws' ? await askAwsCredentials() : await askFtpCredentials(settings.username);
  protectCredentials(credentials, report);
  const filePath = saveLogin(kind, credentials, loginName);
  report.print([`Saved the login for ${loginText} in ${prettyPath(filePath)}, readable only by you.`]);
  return { exitCode: EXIT_CODES.success };
}

/**
 * `codewrx deploy login aws --profile`: creates a profile in the AWS credentials file, or replaces its keys.
 * @param {string} profileName
 * @param {DeployOptions} options
 * @param {DeployReport} report
 * @returns {Promise<Outcome>}
 */
async function runProfileLogin(profileName, options, report) {
  const { filePath, hasKeys } = checkProfileForKeys(profileName);
  if (hasKeys && !options.yes) {
    const existingText = `The AWS profile "${profileName}" already has keys.`;
    if (!process.stdin.isTTY) {
      return { exitCode: EXIT_CODES.wrongUsage, error: `${existingText} They were not changed.`, advice: 'Add --yes to replace them.' };
    }
    report.note(`${existingText} Other tools may use them too.`);
    if (!await askYesNo('Replace them?')) return { exitCode: EXIT_CODES.failure, error: 'Cancelled. Nothing was changed.' };
  }
  const credentials = await askAwsCredentials();
  protectCredentials(credentials, report);
  saveProfileKeys(profileName, credentials);
  report.print([
    `Saved the keys of AWS profile "${profileName}" in ${prettyPath(filePath)}, readable only by you.`,
    `Use them with \`codewrx deploy aws --profile ${profileName}\`, or put "profile": "${profileName}" in the target.`,
  ]);
  return { exitCode: EXIT_CODES.success };
}

/**
 * `codewrx deploy logout`: removes the saved login of one bucket or FTP address, or every one with `--all`.
 * @param {DeployArguments} deployArguments
 * @param {DeployReport} report
 * @returns {Outcome}
 */
function runLogout(deployArguments, report) {
  const { kind, options } = deployArguments;
  const loginName = options.all ? undefined : loginNameOf(kind, resolveLoginSettings(deployArguments, report));
  const removedNames = removeLogin(kind, loginName);
  const missingText = options.all ? `There are no saved ${kind.toUpperCase()} logins.` : `There is no saved login for ${describeLogin(kind, loginName)}.`;
  report.print(removedNames.length > 0 ? removedNames.map((name) => `Removed the saved login for ${describeLogin(kind, name)}.`) : [missingText]);
  return { exitCode: EXIT_CODES.success };
}

// ---------------------------------------------------------------------------------------------------------------------
// Deploy

/**
 * Asks before something is sent (FR20). `--yes` answers the question; without a terminal nobody can.
 * @param {string} question
 * @param {DeployOptions} options
 * @param {DeployReport} report
 * @returns {Promise<Outcome|null>} Null when the answer is yes, else how the command ends.
 */
async function askToContinue(question, options, report) {
  if (options.yes) return null;
  if (!process.stdin.isTTY) {
    report.add({ status: 'needs-confirmation' });
    return {
      exitCode: EXIT_CODES.wrongUsage,
      error: `Nothing was sent: "${question}" cannot be asked without a terminal.`,
      advice: 'Add --yes to go ahead, or --dry-run to only see the plan.',
    };
  }
  if (await askYesNo(question)) return null;
  report.add({ status: 'cancelled' });
  return { exitCode: EXIT_CODES.failure, error: 'Cancelled. Nothing was sent.' };
}

/**
 * @param {ResolvedDeploy} resolvedDeploy
 * @param {AwsCredentials|FtpCredentials} credentials
 * @returns {DeployDestination}
 */
function createDestination({ aws, ftp }, credentials) {
  return aws ? new S3Destination(aws, credentials) : new FtpDestination(ftp, credentials);
}

/**
 * Reads the source folder: its manifests, rebuilt in memory when out of date, and every file to deploy.
 * @param {ResolvedDeploy} resolvedDeploy
 * @param {DeployOptions} options
 * @param {FileStamps} stamps
 * @param {DeployReport} report
 * @returns {Promise<{ manifests: PreparedManifest[]|null, files: import('./types').DeployFile[] }>} `manifests` is null
 *   with `--no-manifest`.
 */
async function readSourceFolder(resolvedDeploy, options, stamps, report) {
  if (options.refreshManifest === false) return { manifests: null, files: await collectDeployFiles(resolvedDeploy, stamps) };
  const { manifests, warnings } = await prepareManifests(resolvedDeploy, stamps);
  warnings.forEach((warning) => report.warn(warning));
  return { manifests, files: await collectDeployFiles(resolvedDeploy, stamps, manifests) };
}

/**
 * Loads a folder's stamps, and shows which files have to be read.
 * @param {string} sourceFolder
 * @param {boolean} rehash
 * @param {DeployReport} report
 * @returns {FileStamps}
 */
function loadStampsWithProgress(sourceFolder, rehash, report) {
  let readCount = 0;
  const onFileRead = (absolutePath) => {
    readCount += 1;
    report.showProgress(`Reading file ${readCount}: ${path.relative(sourceFolder, absolutePath)}`);
  };
  return loadFileStamps(sourceFolder, { rehash, onFileRead });
}

/**
 * Saves the stamps. Losing them only costs time, so a failure is a warning.
 * @param {FileStamps} stamps
 * @param {DeployReport} report
 */
function saveStamps(stamps, report) {
  try {
    stamps.save();
  } catch (error) {
    report.warn(`The file hashes could not be remembered, so the next run reads every file again: ${error.message}`);
  }
}

/**
 * `codewrx deploy aws|ftp`.
 * @param {DeployArguments} deployArguments
 * @param {DeployReport} report
 * @returns {Promise<Outcome>}
 */
async function runDeploy(deployArguments, report) {
  const { kind, options } = deployArguments;
  const { resolvedDeploy, warnings } = resolveDeploy(deployArguments);
  const { aws, ftp, sourceFolder } = resolvedDeploy;
  if (aws) report.protect({ shortened: [aws.bucket, aws.distributionId] });
  warnings.forEach((warning) => report.warn(warning));
  if (ftp && !ftp.secure) report.warn(INSECURE_FTP_WARNING);

  const stamps = loadStampsWithProgress(sourceFolder, options.rehash === true, report);
  const { manifests, files } = await readSourceFolder(resolvedDeploy, options, stamps, report);
  report.clearProgress();
  const loginSettings = aws || ftp;
  const login = await requireLogin(kind, loginSettings, loginCommand(kind, loginSettings, resolvedDeploy.targetName, options), report);
  const destination = createDestination(resolvedDeploy, login.credentials);
  try {
    report.showProgress('Reading the files on the server…');
    await destination.connect();
    const remoteState = await readRemoteState(destination, files);
    rememberLogin(kind, loginSettings, login, report);
    remoteState.warnings.forEach((warning) => report.warn(warning));
    const plan = createDeployPlan({ files, remoteState, comparesSize: destination.comparesSize, force: options.force });
    return await carryOutPlan({ plan, destination, resolvedDeploy, manifests, stamps, login, options, report });
  } finally {
    await destination.close();
  }
}

/**
 * Shows the plan, asks, and uploads.
 * @param {object} deploy
 * @param {DeployPlan} deploy.plan
 * @param {DeployDestination} deploy.destination
 * @param {ResolvedDeploy} deploy.resolvedDeploy
 * @param {PreparedManifest[]|null} deploy.manifests
 * @param {FileStamps} deploy.stamps
 * @param {Login} deploy.login
 * @param {DeployOptions} deploy.options
 * @param {DeployReport} deploy.report
 * @returns {Promise<Outcome>}
 */
async function carryOutPlan({ plan, destination, resolvedDeploy, manifests, stamps, login, options, report }) {
  const listsEveryFile = options.dryRun === true;
  const planView = { resolvedDeploy, manifests, loginSource: login.source, plan, listsEveryFile };
  report.add(planData(planView));
  report.print(planLines(planView));
  // Only S3 has a limit; it is checked here so a dry run finds it too.
  if (destination.checkFiles) destination.checkFiles(plan.uploads.map(({ file }) => file));

  if (options.dryRun) {
    report.add({ status: 'dry-run' });
    report.print(['Dry run: nothing was uploaded.']);
    return { exitCode: EXIT_CODES.success };
  }
  if (plan.uploads.length === 0) {
    saveStamps(stamps, report);
    report.add({ status: 'nothing-to-upload' });
    report.print(['Nothing to upload: the server already has every file.']);
    return { exitCode: EXIT_CODES.success };
  }
  // With --json the plan is not on stdout yet, and nobody should answer without seeing it.
  if (report.isJson && !options.yes && process.stdin.isTTY) report.note(planLines(planView).join('\n'));
  const refusal = await askToContinue('Deploy now?', options, report);
  if (refusal) return refusal;

  writeManifests(manifests || []);
  const startTime = Date.now();
  const uploadAndFinish = async (signal) => {
    const onProgress = (progress) => report.showProgress(progressText(progress));
    const result = await uploadPlan({ plan, destination, stamps, signal, onProgress });
    saveStamps(stamps, report);
    reportUpload({ plan, result, durationMs: Date.now() - startTime, report });
    return finishDeploy({ result, resolvedDeploy, login, options, report, signal });
  };
  return runInterruptible(uploadAndFinish, {
    onStop: () => report.note('\nStopping, and saving what arrived. Press Ctrl+C again to exit at once.'),
    onExit: () => report.clearProgress(),
  });
}

/**
 * @param {{ plan: DeployPlan, result: UploadResult, durationMs: number, report: DeployReport }} upload
 */
function reportUpload({ plan, result, durationMs, report }) {
  report.print(uploadLines({ result, skippedCount: plan.skippedFiles.length, durationMs }));
  report.add({
    result: {
      uploaded: result.uploadedFiles.map((file) => file.relativePath),
      skippedCount: plan.skippedFiles.length,
      failed: result.failedFiles.map(({ relativePath, message }) => ({ path: relativePath, error: report.clean(message) })),
      notSent: result.unsentPaths,
      changedDuringDeploy: result.changedPaths,
      seconds: durationMs / 1000,
    },
  });
}

/**
 * Invalidates CloudFront after a complete upload, and says how the deploy ended.
 * @param {object} deploy
 * @param {UploadResult} deploy.result
 * @param {ResolvedDeploy} deploy.resolvedDeploy
 * @param {Login} deploy.login
 * @param {DeployOptions} deploy.options
 * @param {DeployReport} deploy.report
 * @param {AbortSignal} deploy.signal - Fires on Ctrl+C.
 * @returns {Promise<Outcome>}
 */
async function finishDeploy({ result, resolvedDeploy, login, options, report, signal }) {
  const { aws, destinationUrl } = resolvedDeploy;
  const needsInvalidation = Boolean(aws && aws.distributionId && aws.invalidate);
  const command = needsInvalidation ? invalidateCommand(resolvedDeploy, options) : null;

  const problem = describeUploadProblem(result);
  if (problem) {
    report.add({ status: result.isCancelled ? 'cancelled' : 'failed' });
    const isCacheStale = needsInvalidation && result.uploadedFiles.length > 0;
    if (isCacheStale) report.add({ invalidation: { status: 'not-sent', command } });
    // With every file in place the next deploy has nothing to upload, so it would never refresh CloudFront.
    const refreshAdvice = isUploadFinished(result)
      ? 'Refresh it with:'
      : 'A finished deploy refreshes it; to do it now, run:';
    const cacheAdvice = isCacheStale ? `\nCloudFront may still serve the old files. ${refreshAdvice}\n  ${command}` : '';
    return { exitCode: EXIT_CODES.failure, error: problem.error, advice: problem.advice + cacheAdvice };
  }

  if (needsInvalidation) {
    const failure = await invalidateAfterDeploy({ aws, credentials: login.credentials, command, report, signal });
    if (failure) return failure;
  }
  report.add({ status: 'deployed' });
  report.print(['', `Deployed to ${destinationUrl}`]);
  return { exitCode: EXIT_CODES.success };
}

/**
 * @param {object} invalidation
 * @param {import('./types').AwsSettings} invalidation.aws
 * @param {AwsCredentials} invalidation.credentials
 * @param {string} invalidation.command - What the user runs when this fails.
 * @param {DeployReport} invalidation.report
 * @param {AbortSignal} invalidation.signal - Fires on Ctrl+C.
 * @returns {Promise<Outcome|null>} Null when CloudFront accepted it.
 */
async function invalidateAfterDeploy({ aws, credentials, command, report, signal }) {
  report.showProgress('Invalidating CloudFront…');
  try {
    const invalidationId = await invalidateDistribution(aws, credentials, { signal });
    report.add({ invalidation: { status: 'started', id: invalidationId } });
    report.print([settingLine('CloudFront', `invalidation ${invalidationId} started; it takes a few minutes`)]);
    return null;
  } catch (error) {
    const reason = signal.aborted ? 'Cancelled before CloudFront answered.' : error.message;
    report.add({
      status: signal.aborted ? 'cancelled' : 'invalidation-failed',
      invalidation: { status: 'failed', error: report.clean(reason), command },
    });
    return {
      exitCode: EXIT_CODES.failure,
      error: `The files are live, but CloudFront may still serve the old ones. ${reason}`,
      advice: `Do not deploy again; invalidate CloudFront with:\n  ${command}`,
    };
  }
}

/**
 * Quotes a value for a command line the user can copy.
 * @param {string} value
 * @returns {string}
 */
function quoteForShell(value) {
  return /["$`\\!]/.test(value) ? `'${value.replace(/'/g, "'\\''")}'` : `"${value}"`;
}

/**
 * Writes the options that name the target of a deploy again.
 * @param {string|null} targetName
 * @param {DeployOptions} options - What the deploy was started with.
 * @returns {string[]} Empty when no target was used.
 */
function targetWords(targetName, { config }) {
  if (targetName === null) return [];
  const words = targetName ? [`--target ${quoteForShell(targetName)}`] : [];
  return config === undefined ? words : [...words, `--config ${quoteForShell(config)}`];
}

/**
 * Writes the option that names the bucket of a deploy again, with a placeholder for its name.
 * @param {string|null} targetName
 * @param {DeployOptions} options - What the deploy was started with.
 * @returns {string[]} Empty when the target already names the bucket.
 */
function bucketWords(targetName, { bucket }) {
  return targetName === null || bucket !== undefined ? ['--bucket <your bucket>'] : [];
}

/**
 * Writes the command that sends only the invalidation of a deploy. The distribution ID is never written in full.
 * @param {ResolvedDeploy} resolvedDeploy
 * @param {DeployOptions} options - What the deploy was started with.
 * @returns {string}
 */
function invalidateCommand({ targetName }, options) {
  const words = ['codewrx deploy invalidate', ...targetWords(targetName, options)];
  if (targetName === null || options.cloudfront !== undefined) words.push('--cloudfront <your distribution ID>');
  if (options.profile !== undefined) words.push(`--profile ${quoteForShell(options.profile)}`);
  // The bucket says whose saved login to use.
  else words.push(...bucketWords(targetName, options));
  return words.join(' ');
}

// ---------------------------------------------------------------------------------------------------------------------
// The other commands

/**
 * `codewrx deploy invalidate`.
 * @param {DeployArguments} deployArguments
 * @param {DeployReport} report
 * @returns {Promise<Outcome>}
 */
async function runInvalidate(deployArguments, report) {
  const { options } = deployArguments;
  const { targetName, distributionId, loginSettings, destinationUrl, warnings } = resolveInvalidation(deployArguments);
  report.protect({ shortened: [distributionId, loginSettings.bucket] });
  warnings.forEach((warning) => report.warn(warning));

  const lines = ['', `Invalidate CloudFront distribution ${shorten(distributionId)}: every file is fetched again`];
  if (targetName) lines.push(settingLine('Target', `"${targetName}"`));
  if (destinationUrl) lines.push(settingLine('URL', destinationUrl));
  report.print([...lines, '']);
  report.add({ target: targetName, distributionId: shorten(distributionId), destinationUrl });

  if (options.dryRun) {
    report.add({ status: 'dry-run' });
    report.print(['Dry run: nothing was sent.']);
    return { exitCode: EXIT_CODES.success };
  }
  if (report.isJson && !options.yes && process.stdin.isTTY) report.note(lines.join('\n'));
  const refusal = await askToContinue('Invalidate now?', options, report);
  if (refusal) return refusal;

  const login = await requireLogin('aws', loginSettings, loginCommand('aws', loginSettings, targetName, options), report);
  const invalidationId = await invalidateDistribution({ distributionId }, login.credentials);
  rememberLogin('aws', loginSettings, login, report);
  report.add({ status: 'started', invalidationId });
  report.print([`Invalidation ${invalidationId} started; it takes a few minutes.`]);
  return { exitCode: EXIT_CODES.success };
}

/**
 * Tells whether a target can sign in.
 * @param {import('./settings').TargetSummary} target
 * @param {DeployReport} report
 * @returns {import('./report').LoginState}
 */
function loginStateOf(target, report) {
  if (target.loginSettings === null) return { isSet: false, source: null };
  try {
    const login = findLogin(target.kind, target.loginSettings);
    return { isSet: login !== null, source: login && login.source };
  } catch (error) {
    return { isSet: false, source: report.clean(error.message.split('\n')[0]) };
  }
}

/**
 * `codewrx deploy targets`.
 * @param {DeployOptions} options
 * @param {DeployReport} report
 * @returns {Outcome}
 */
function runTargets(options, report) {
  const { configPath, targets, warnings } = listTargets(options);
  const entries = targets.map((target) => ({ target, login: loginStateOf(target, report) }));
  report.add({ configPath, targets: entries.map(targetData) });
  report.print(targetListLines(configPath, entries));
  warnings.forEach((warning) => report.warn(warning));
  return { exitCode: EXIT_CODES.success };
}

/**
 * Prints the help. `codewrx deploy` alone also shows the targets it can find (FR1).
 * @param {DeployArguments} deployArguments
 * @param {DeployReport} report
 * @returns {Outcome}
 */
function runHelp({ helpTopic, isBare }, report) {
  const help = usageFor(helpTopic);
  report.add({ help });
  report.print([help.trimEnd()]);
  if (!isBare) return { exitCode: EXIT_CODES.success };
  try {
    return runTargets({}, report);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    report.warn(error.message);
    return { exitCode: EXIT_CODES.success };
  }
}

/**
 * The starter `deploy.json`: the exporter's fields with its defaults.
 * @param {string} sourceFolder - Empty in a Unity project, where the export folder is the default.
 * @returns {Record<string, Record<string, string|boolean>[]>}
 */
function starterConfig(sourceFolder) {
  return {
    ftp: [{ deploy: 'Production', host: '', address: '', secure: true, binary: true, passive: true, folder: sourceFolder }],
    aws: [{
      deployType: 'Production', regionName: 'USEast1', bucketName: '', remotePath: '', cloudFront: '', hostAddress: '', sourceFolder,
    }],
  };
}

/**
 * `codewrx deploy init`: writes a starter `deploy.json` where the exporter and this command look for it.
 * @param {DeployReport} report
 * @returns {Outcome}
 */
function runInit(report) {
  const unityProject = findUnityProject(process.cwd());
  const folder = unityProject ? path.join(unityProject.rootFolder, CONFIG_FOLDER) : process.cwd();
  const filePath = path.join(folder, 'deploy.json');
  fs.mkdirSync(folder, { recursive: true });
  try {
    fs.writeFileSync(filePath, `${JSON.stringify(starterConfig(unityProject ? '' : DEFAULT_BUILD_FOLDER), null, 2)}\n`, { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return { exitCode: EXIT_CODES.failure, error: `${filePath} already exists. It was not changed.` };
  }
  report.print([
    `Wrote ${prettyPath(filePath)}.`,
    'Fill in the target you need and delete the other one; `codewrx deploy help aws` and `codewrx deploy help ftp` explain the fields.',
    'Then run `codewrx deploy aws` or `codewrx deploy ftp`. The first deploy asks for the login and saves it.',
  ]);
  return { exitCode: EXIT_CODES.success };
}

/** What `codewrx deploy manifest` says about each manifest, when it writes and when it only checks. */
const MANIFEST_RESULT_TEXT = {
  build: { current: 'already up to date', rebuilt: 'rebuilt', created: 'created' },
  check: { current: 'up to date', rebuilt: 'out of date', created: 'missing' },
};

/**
 * `codewrx deploy manifest`: builds the manifests of a folder, or checks them without writing.
 * @param {DeployArguments} deployArguments
 * @param {DeployReport} report
 * @returns {Promise<Outcome>}
 */
async function runManifest(deployArguments, report) {
  const { options } = deployArguments;
  const isCheck = options.check === true;
  const source = { ...resolveManifestSource(deployArguments), excludePatterns: [] };
  const stamps = loadStampsWithProgress(source.sourceFolder, isCheck || options.rehash === true, report);
  const { manifests, warnings } = await prepareManifests(source, stamps, { createMissing: true });
  warnings.forEach((warning) => report.warn(warning));
  if (!isCheck) {
    writeManifests(manifests);
    saveStamps(stamps, report);
  }

  const foundManifests = manifests.filter(({ state }) => state !== 'none');
  const resultText = isCheck ? MANIFEST_RESULT_TEXT.check : MANIFEST_RESULT_TEXT.build;
  report.add({
    sourceFolder: source.sourceFolder,
    manifests: manifests.map((manifest) => ({ ...manifestData(manifest), differences: manifest.differences })),
  });
  report.print(foundManifests.flatMap((manifest) => [
    `${manifest.relativePath}: ${resultText[manifest.state]}`,
    ...differenceLines(manifest),
  ]));

  if (foundManifests.length < manifests.length) {
    return {
      exitCode: EXIT_CODES.failure,
      error: `No scene file (.gltf or .glb) found in ${source.sourceFolder}, so it has no content manifest.`,
    };
  }
  const outdatedCount = manifests.filter(({ state }) => state !== 'current').length;
  if (!isCheck || outdatedCount === 0) return { exitCode: EXIT_CODES.success };
  return {
    exitCode: EXIT_CODES.failure,
    error: `${countOf(outdatedCount, 'manifest')} out of date or missing.`,
    advice: `Build it with:\n  codewrx deploy manifest --folder ${quoteForShell(options.folder)}`,
  };
}

/**
 * Runs the command the arguments name.
 * @param {DeployArguments} deployArguments
 * @param {DeployReport} report
 * @returns {Outcome|Promise<Outcome>}
 */
function runCommand(deployArguments, report) {
  switch (deployArguments.command) {
    case 'targets':
      return runTargets(deployArguments.options, report);
    case 'login':
      return runLogin(deployArguments, report);
    case 'logout':
      return runLogout(deployArguments, report);
    case 'init':
      return runInit(report);
    case 'manifest':
      return runManifest(deployArguments, report);
    case 'invalidate':
      return runInvalidate(deployArguments, report);
    case 'help':
      return runHelp(deployArguments, report);
    default:
      return runDeploy(deployArguments, report);
  }
}

/**
 * @param {Error} error
 * @returns {Outcome}
 */
function outcomeOfError(error) {
  if (error instanceof UsageError) {
    return { exitCode: EXIT_CODES.wrongUsage, error: error.message, advice: 'Run `codewrx deploy --help` for usage.' };
  }
  return { exitCode: EXIT_CODES.failure, error: error.message || String(error.code || error.name) };
}

/**
 * Waits until everything printed has left the process: the caller exits right after, which would cut off a long list
 * sent to another program.
 * @returns {Promise<void>}
 */
function flushOutput() {
  return new Promise((resolve) => {
    process.stdout.write('', () => resolve());
  });
}

/**
 * Entry point for `codewrx deploy`.
 * @param {string[]} argv - The words after `deploy`.
 * @returns {Promise<number>} The exit code: 0 done, 1 failed or cancelled, 2 wrong usage.
 */
async function runDeployCli(argv) {
  const report = new DeployReport({ isJson: argv.includes('--json') });
  report.protect({
    hidden: [...SECRET_VARIABLES.map((name) => process.env[name]), ...misplacedSecrets(argv)],
    shortened: [...rawOptionValues(argv, '--bucket'), ...rawOptionValues(argv, '--cloudfront')],
  });
  // A reader that closes early, such as `| head`, must not stop an upload before its record is saved.
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});

  let outcome;
  try {
    outcome = await runCommand(parseDeployArgs(argv), report);
  } catch (error) {
    outcome = outcomeOfError(error);
  }
  report.finish(outcome);
  await flushOutput();
  return outcome.exitCode;
}

module.exports = { runDeployCli };
