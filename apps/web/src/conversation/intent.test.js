import assert from 'node:assert/strict';
import test from 'node:test';
import { evidenceLabel, interpret, isAffirmative, validEvidence } from './intent.js';

const assessment = { nextCheck: { field: 'doorway' }, requiresLift: true };
const proposal = { evidence: { field: 'doorway', low: 75, high: 80, unit: 'cm' } };

test('shopping budgets and dimensions use separate intents', () => {
  assert.deepEqual(interpret('A fridge under ₹50,000', null, null), {
    kind: 'preferences', preferences: { category: 'refrigerator', budget_inr: 50000 },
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


test('fridge style and washer category filter the shortlist', () => {
  assert.deepEqual(interpret('A double-door fridge under ₹50000', assessment, null), {
    kind: 'preferences', preferences: { category: 'refrigerator', door_style: 'double', budget_inr: 50000 },
  });
  assert.deepEqual(interpret('A washing machine under ₹30000', assessment, null), {
    kind: 'preferences', preferences: { category: 'washing_machine', budget_inr: 30000 },
  });
});

test('washer installation evidence uses the intended distance or height', () => {
  const washer = { ...assessment, category: 'washing_machine' };
  const cases = [
    ['Socket is 155 cm away', 'power_distance'],
    ['Water inlet hose route is 1.4 m', 'inlet_distance'],
    ['Washer drain hose route is 150 to 170 cm', 'drain_distance'],
    ['Drain height is 80 cm above the floor', 'drain_height'],
  ];
  for (const [utterance, field] of cases) {
    const intent = interpret(utterance, washer, null);
    assert.equal(intent.kind, 'measurement');
    assert.equal(intent.evidence.field, field);
    assert.ok(validEvidence(intent.evidence, washer));
  }
  assert.equal(interpret('Washer drain hose is 150 cm', null, null).category, 'washing_machine');
  assert.equal(evidenceLabel({ low: 160, high: 160, unit: 'cm' }), '160 cm');
  assert.equal(validEvidence({ field: 'drain_distance', low: 100, unit: 'cm' }, assessment), false);
  assert.deepEqual(interpret('Tell me about Cascade 6.5', washer, null), { kind: 'product', sku: 'cascade 6.5' });
});

test('typed preferences route dishwasher and microwave options to their own categories', () => {
  assert.deepEqual(interpret('A slimline dish washer under ₹45,000'), {
    kind: 'preferences', preferences: { category: 'dishwasher', form_factor: 'slimline', budget_inr: 45000 },
  });
  assert.deepEqual(interpret('Show me a convection micro-oven'), {
    kind: 'preferences', preferences: { category: 'microwave', form_factor: 'convection' },
  });
  const dishwasher = { category: 'dishwasher', nextCheck: { field: 'drain_distance' } };
  const measurement = interpret('The drain hose route is 160 cm', dishwasher);
  assert.equal(measurement.evidence.field, 'drain_distance');
  assert.equal(validEvidence(measurement.evidence, dishwasher), true);
  assert.equal(validEvidence(measurement.evidence, { category: 'microwave' }), false);
});
