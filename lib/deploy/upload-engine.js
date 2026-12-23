'use strict';

const { formatRecord } = require('./remote-record');

/** @typedef {import('./types').DeployFile} DeployFile */
/** @typedef {import('./types').DeployDestination} DeployDestination */
/** @typedef {import('./deploy-plan').DeployPlan} DeployPlan */
/** @typedef {import('./file-stamps').FileStamps} FileStamps */

/** The order files go live in (FR21): what a page or manifest names is there before it. */
const GROUP_ORDER = ['content', 'page', 'manifest'];

/** Exit code of a program stopped with Ctrl+C. */
const INTERRUPTED_EXIT_CODE = 130;

/**
 * How far an upload is.
 * @typedef {object} UploadProgress
 * @property {string} relativePath - The file that was started or finished last.
 * @property {number} finishedCount
 * @property {number} totalCount
 * @property {number} finishedBytes
 * @property {number} totalBytes
 */

/**
 * What became of a plan's uploads.
 * @typedef {object} UploadResult
 * @property {DeployFile[]} uploadedFiles
 * @property {{ relativePath: string, message: string }[]} failedFiles
 * @property {string[]} unsentPaths - Never sent, or cut off by a cancel.
 * @property {string[]} changedPaths - Uploaded, but edited after the plan was made.
 * @property {boolean} areManifestsOutdated - A manifest of the deploy describes a file as it was before such an edit. Its
 *   upload was held back.
 * @property {boolean} isCancelled
 * @property {string|null} recordError - Why checksum.json could not be saved.
 */

/** One run of the upload engine. */
class UploadRun {
  /**
   * @param {object} options
   * @param {DeployPlan} options.plan
   * @param {DeployDestination} options.destination
   * @param {FileStamps} options.stamps
   * @param {AbortSignal} options.signal
   * @param {(progress: UploadProgress) => void} options.onProgress
   */
  constructor({ plan, destination, stamps, signal, onProgress }) {
    this.plan = plan;
    this.destination = destination;
    this.stamps = stamps;
    this.signal = signal;
    this.onProgress = onProgress;
    this.recordEntries = new Map(plan.recordEntries);
    this.hasStartedUpload = false;
    this.finishedBytes = 0;
    /** @type {DeployFile[]} */
    this.uploadedFiles = [];
    /** @type {{ relativePath: string, message: string }[]} */
    this.failedFiles = [];
    /** @type {string[]} */
    this.changedPaths = [];
  }

  /** @returns {Promise<UploadResult>} */
  async run() {
    for (const group of GROUP_ORDER) {
      if (this.mustStop() || (group === 'manifest' && this.areManifestsOutdated())) break;
      await this.uploadGroup(this.plan.uploads.map(({ file }) => file).filter((file) => file.group === group));
    }
    const recordError = await this.saveRecord();
    const settledPaths = new Set([...this.uploadedFiles, ...this.failedFiles].map(({ relativePath }) => relativePath));
    return {
      uploadedFiles: this.uploadedFiles,
      failedFiles: this.failedFiles,
      unsentPaths: this.plan.uploads.map(({ file }) => file.relativePath).filter((relativePath) => !settledPaths.has(relativePath)),
      changedPaths: this.changedPaths,
      areManifestsOutdated: this.areManifestsOutdated(),
      isCancelled: this.signal.aborted,
      recordError,
    };
  }

  /** @returns {boolean} True after a cancel or a failed file: no new upload may start (P11). */
  mustStop() {
    return this.signal.aborted || this.failedFiles.length > 0;
  }

  /** @returns {boolean} True when a manifest of this deploy, sent now or already there, lists old content of a file. */
  areManifestsOutdated() {
    const files = [...this.plan.skippedFiles, ...this.plan.uploads.map(({ file }) => file)];
    return this.changedPaths.length > 0 && files.some((file) => file.group === 'manifest');
  }

  /**
   * Uploads the files of one group, several at a time, and returns when all of them have ended.
   * @param {DeployFile[]} files
   * @returns {Promise<void>}
   */
  async uploadGroup(files) {
    const waitingFiles = [...files];
    const uploadWaitingFiles = async () => {
      while (waitingFiles.length > 0 && !this.mustStop()) await this.uploadOne(waitingFiles.shift());
    };
    const workerCount = Math.min(this.destination.maximumParallelUploads, files.length);
    await Promise.all(Array.from({ length: workerCount }, uploadWaitingFiles));
  }

  /**
   * Uploads one file. Its record entry is gone from the start of the upload until its success, so the record never
   * promises content that did not arrive (FR17). Never throws: a failure is added to `failedFiles`.
   * @param {DeployFile} plannedFile
   * @returns {Promise<void>}
   */
  async uploadOne(plannedFile) {
    const { relativePath } = plannedFile;
    this.hasStartedUpload = true;
    this.recordEntries.delete(relativePath);
    this.reportProgress(relativePath);
    try {
      const file = await this.readCurrentState(plannedFile);
      this.signal.throwIfAborted();
      await this.destination.uploadFile(file, this.signal);
      await this.checkUnchanged(file);
      this.recordEntries.set(relativePath, file.md5Hash);
      this.uploadedFiles.push(file);
      this.finishedBytes += plannedFile.sizeBytes;
      if (file !== plannedFile) this.changedPaths.push(relativePath);
      this.reportProgress(relativePath);
    } catch (error) {
      // After a cancel every running upload ends with an error; that is not the file's failure.
      if (!this.signal.aborted) this.failedFiles.push({ relativePath, message: error.message });
    }
  }

  /**
   * Notices an edit made since the plan.
   * @param {DeployFile} plannedFile
   * @returns {Promise<DeployFile>} The same object when nothing changed, else one with the new size and hash.
   * @throws {Error} When the file is gone, or is a manifest that changed: what it lists is not what was planned.
   */
  async readCurrentState(plannedFile) {
    if (plannedFile.contents !== null) return plannedFile;
    const { sizeBytes, md5Hash } = await this.readStamp(plannedFile);
    if (md5Hash === plannedFile.md5Hash) return plannedFile;
    if (plannedFile.group === 'manifest') {
      throw new Error(`${plannedFile.relativePath} was changed after the plan was made. Run the deploy again.`);
    }
    return { ...plannedFile, sizeBytes, md5Hash };
  }

  /**
   * Refuses a file that was edited while it was being sent: the server may hold a mix of both versions.
   * @param {DeployFile} file
   * @returns {Promise<void>}
   * @throws {Error}
   */
  async checkUnchanged(file) {
    if (file.contents !== null) return;
    const { md5Hash } = await this.readStamp(file);
    if (md5Hash !== file.md5Hash) throw new Error(`${file.relativePath} was changed while it was being uploaded. Run the deploy again.`);
  }

  /**
   * @param {DeployFile} file
   * @returns {Promise<import('./file-stamps').FileStamp>}
   * @throws {Error} With a message for the user when the file is gone.
   */
  async readStamp(file) {
    try {
      return await this.stamps.readFile(file.absolutePath);
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error(`${file.relativePath} was deleted after the plan was made. Run the deploy again.`);
      throw error;
    }
  }

  /**
   * Saves the record, also after a failure or cancel. Without a started upload the one on the server is still true.
   * @returns {Promise<string|null>} Why it could not be saved.
   */
  async saveRecord() {
    if (!this.hasStartedUpload) return null;
    try {
      await this.destination.writeRecord(formatRecord(this.recordEntries, this.destination.recordKeyPrefix));
      return null;
    } catch (error) {
      return error.message;
    }
  }

  /** @param {string} relativePath */
  reportProgress(relativePath) {
    this.onProgress({
      relativePath,
      finishedCount: this.uploadedFiles.length,
      totalCount: this.plan.uploads.length,
      finishedBytes: this.finishedBytes,
      totalBytes: this.plan.uploadBytes,
    });
  }
}

/**
 * Uploads a plan's files in the order of FR21 and saves the record last. Never throws for a failed upload: the result
 * says what happened. With nothing to upload it writes nothing (P12).
 * @param {object} options
 * @param {DeployPlan} options.plan
 * @param {DeployDestination} options.destination - Connected.
 * @param {FileStamps} options.stamps - The stamps the plan's hashes came from.
 * @param {AbortSignal} [options.signal] - Stops new uploads and ends the running ones; the record is still saved.
 * @param {(progress: UploadProgress) => void} [options.onProgress]
 * @returns {Promise<UploadResult>}
 */
function uploadPlan({ plan, destination, stamps, signal = new AbortController().signal, onProgress = () => {} }) {
  return new UploadRun({ plan, destination, stamps, signal, onProgress }).run();
}

/**
 * Runs work that Ctrl+C stops in an orderly way: the first one fires the signal, the second one ends the program at once.
 * @template Result
 * @param {(signal: AbortSignal) => Promise<Result>} work
 * @param {{ onStop: () => void, onExit: () => void }} listeners - Called on the first and second Ctrl+C.
 * @returns {Promise<Result>}
 */
async function runInterruptible(work, { onStop, onExit }) {
  const controller = new AbortController();
  const handleInterrupt = () => {
    if (controller.signal.aborted) {
      onExit();
      process.exit(INTERRUPTED_EXIT_CODE);
    }
    onStop();
    controller.abort();
  };
  process.on('SIGINT', handleInterrupt);
  try {
    return await work(controller.signal);
  } finally {
    process.removeListener('SIGINT', handleInterrupt);
  }
}

module.exports = { uploadPlan, runInterruptible };
