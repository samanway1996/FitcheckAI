import assert from 'node:assert/strict';
import test from 'node:test';
import { interpret, isAffirmative, validEvidence } from './intent.js';

const assessment = { nextCheck: { field: 'doorway' }, requiresLift: true };
const proposal = { evidence: { field: 'doorway', low: 75, high: 80, unit: 'cm' } };

test('shopping budgets and dimensions use separate intents', () => {
  assert.deepEqual(interpret('A fridge under ₹50,000', null, null), {
    kind: 'preferences', preferences: { budget_inr: 50000 },
  });
  assert.deepEqual(interpret('under 50k', null, null), {
    kind: 'preferences', preferences: { budget_inr: 50000 },
  });
  assert.deepEqual(interpret('Actually, it’s 76 to 77 centimetres', assessment, proposal), {
    kind: 'measurement', evidence: { field: 'doorway', low: 76, high: 77, unit: 'cm' },
  });
});

test('confirmation must be affirmative without a competing value or qualification', () => {
  for (const answer of ['Yes.', "Yes, that’s right!", 'हाँ।', 'হ্যাঁ।']) assert.ok(isAffirmative(answer));
  for (const answer of ['Yes, actually 76–77 cm', 'Yes, I think so', 'Not yes', 'Yes? No.']) {
    assert.equal(isAffirmative(answer), false);
  }
  assert.equal(interpret('yes', assessment, proposal).kind, 'confirm');
  assert.equal(interpret('no', assessment, proposal).kind, 'reject');
});

test('a correction keeps the original location unless the customer identifies a new one', () => {
  const lift = { nextCheck: { field: 'lift' }, requiresLift: true };
  assert.equal(interpret('76–77 cm', lift, proposal).evidence.field, 'doorway');
  assert.equal(interpret('Lift is 80 cm', lift, proposal).evidence.field, 'lift');
  assert.equal(validEvidence({ field: 'lift', low: 80, unit: 'cm' }, { requiresLift: false }), false);
  assert.equal(validEvidence({ field: 'doorway', low: 80, high: 75, unit: 'cm' }, assessment), false);
});
