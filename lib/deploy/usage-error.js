'use strict';

/**
 * A mistake in how the command was called or in `deploy.json`: the message says what to change.
 * The CLI prints the message alone and exits with code 2; any other error is a failure and exits with code 1.
 */
class UsageError extends Error {
  /** @param {string} message - Ready for the user; never holds a key or password. */
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

module.exports = { UsageError };
