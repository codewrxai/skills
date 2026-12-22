'use strict';

/** Every place that names this package on npm must name the one package.json publishes: a wrong one is a 404. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { name } = require('../package.json');

const ROOT = path.join(__dirname, '..');
const SHIPPED = ['bin', 'lib', 'scripts', 'skills', 'README.md', 'persona.md'];
const TEXT = /\.(js|mjs|cjs|md|html|json|py|sh)$/;

function* textFiles(target) {
  if (fs.statSync(target).isDirectory()) {
    for (const entry of fs.readdirSync(target)) if (entry !== 'node_modules') yield* textFiles(path.join(target, entry));
  } else if (TEXT.test(target)) yield target;
}

test('every shipped mention of the desktop agent package uses its published name', () => {
  let mentions = 0;
  for (const shipped of SHIPPED) {
    for (const file of textFiles(path.join(ROOT, shipped))) {
      for (const [found] of fs.readFileSync(file, 'utf8').matchAll(/@codewrx\/[a-z-]*desktop-agent/g)) {
        mentions++;
        assert.equal(found, name, path.relative(ROOT, file));
      }
    }
  }
  assert.ok(mentions > 0, 'the scan found no mention at all');
});
