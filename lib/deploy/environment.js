'use strict';

/**
 * Reads an environment variable.
 * @param {NodeJS.ProcessEnv} variables
 * @param {string} name
 * @returns {string|null} Null when it is unset or blank.
 */
function readVariable(variables, name) {
  const value = variables[name];
  return value && value.trim() ? value : null;
}

module.exports = { readVariable };
