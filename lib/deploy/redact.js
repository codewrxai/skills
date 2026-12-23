'use strict';

/** What a key or password is replaced with. */
const HIDDEN_TEXT = '***';
/** Characters kept at each end of a shortened value. */
const VISIBLE_END_LENGTH = 4;
/** Characters kept of a value too short to show both ends. */
const VISIBLE_START_LENGTH = 2;

/**
 * Shortens a value that may be recognised but not read in full: a bucket name or a CloudFront ID.
 * @param {string} value
 * @returns {string} e.g. `mvrk…lkit`; a value of eight characters or fewer shows only its first two.
 */
function shorten(value) {
  if (value.length <= VISIBLE_END_LENGTH * 2) return `${value.slice(0, VISIBLE_START_LENGTH)}…`;
  return `${value.slice(0, VISIBLE_END_LENGTH)}…${value.slice(-VISIBLE_END_LENGTH)}`;
}

/**
 * Percent-encodes a value; a value that cannot be encoded (half of a surrogate pair) is returned as it is.
 * @param {string} value
 * @returns {string}
 */
function percentEncode(value) {
  try {
    return encodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Lists the ways a server may write a value back: as it is, inside a URL, a form, JSON or XML.
 * @param {string} value
 * @returns {string[]}
 */
function writtenForms(value) {
  const encoded = percentEncode(value);
  const fullyEncoded = encoded.replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  const urlForms = [encoded, fullyEncoded, encoded.replace(/%20/g, '+')];
  const lowerCaseForms = urlForms.map((form) => form.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase()));
  const jsonForm = JSON.stringify(value).slice(1, -1);
  const xmlForm = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const xmlQuotedForm = xmlForm.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  return [value, ...urlForms, ...lowerCaseForms, jsonForm, xmlForm, xmlQuotedForm];
}

/**
 * Pairs every written form of the values with its replacement, longest first, so a value that contains another one is
 * replaced as a whole.
 * @param {(string|null|undefined)[]} values - Empty values are ignored.
 * @param {(value: string) => string} replacementFor
 * @returns {[string, string][]}
 */
function replacementsFor(values, replacementFor) {
  const replacements = new Map();
  for (const value of values) {
    if (!value) continue;
    for (const form of writtenForms(value)) replacements.set(form, replacementFor(value));
  }
  return [...replacements].sort(([firstForm], [secondForm]) => secondForm.length - firstForm.length);
}

/**
 * Creates the filter for text this command did not write itself: error messages and server replies.
 * @param {{ hidden?: (string|null|undefined)[], shortened?: (string|null|undefined)[] }} secrets
 *   `hidden`: keys, tokens and passwords, replaced with `***`. `shortened`: the bucket name and CloudFront ID,
 *   replaced with their short form.
 * @returns {(text: string) => string}
 */
function createRedactor({ hidden = [], shortened = [] }) {
  // Hidden values go first: shortening a name that contains a password would leave the password's end readable.
  const replacements = [...replacementsFor(hidden, () => HIDDEN_TEXT), ...replacementsFor(shortened, shorten)];
  return (text) => replacements.reduce((cleanText, [form, replacement]) => cleanText.split(form).join(replacement), text);
}

module.exports = { shorten, createRedactor };
