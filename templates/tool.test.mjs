// Tests for <name>. Run: psi tools test <name>   (node --test). Cover: typical inputs, inputs that must NOT match,
// malformed input, and edge cases you met in real material. A tool cannot be activated while these fail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detect, meta, normalize } from './<name>.mjs';

test('meta is complete', () => { for (const k of ['name', 'version', 'type', 'description', 'input', 'output', 'limitations']) assert.ok(meta[k], k); });
test('recognises its format', () => { assert.ok(detect({ text: '<typical input>', filename: 'x', ext: '' }) > 0.5); });
test('ignores other inputs', () => { assert.equal(detect({ text: 'something else', filename: 'x', ext: '' }), 0); });
test('normalises faithfully', () => { assert.match(normalize({ text: '<typical input>' }).text, /<expected>/); });
