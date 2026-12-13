export const fields = {
  doorway: 'Entrance clear width', doorway_height: 'Entrance clear height', lift: 'Lift clear width',
  placement_width: 'Placement width', placement_depth: 'Placement depth',
  placement_height: 'Placement height', route: 'Straight, step-free route', power: 'Required outlet',
};

const affirmative = /^(?:yes|yeah|yep|yup|correct|confirmed|confirm it|that'?s (?:right|correct)|yes (?:please|it is|that'?s (?:right|correct))|हाँ|हां|जी हाँ|जी हां|सही है|बिल्कुल|হ্যাঁ|হ্যা|ঠিক আছে|ঠিক বলেছেন|হ্যাঁ ঠিক আছে)$/iu;
const negative = /^(?:no|nope|incorrect|that'?s (?:wrong|not right)|नहीं|না)$/iu;
const confirmWords = text => text.normalize('NFKC').toLowerCase().replace(/['’]/g, "'")
  .replace(/[,.!?।…]/g, ' ').replace(/\s+/g, ' ').trim();

export function isAffirmative(text) {
  return affirmative.test(confirmWords(text));
}

export function isRejection(text) {
  return negative.test(confirmWords(text));
}

export function evidenceLabel(evidence) {
  if (evidence.observation) return { yes: 'Yes', no: 'No', unknown: 'Unsure' }[evidence.observation];
  return `${evidence.low}${evidence.high == null ? '' : `–${evidence.high}`} ${evidence.unit}`;
}

const aliases = {
  mm: 'mm', millimeter: 'mm', millimetre: 'mm', cm: 'cm', centimeter: 'cm',
  centimetre: 'cm', m: 'm', meter: 'm', metre: 'm', in: 'in', inch: 'in', inches: 'in',
};

export function validEvidence(evidence, assessment) {
  if (!evidence || !Object.hasOwn(fields, evidence.field) ||
      (evidence.field === 'lift' && assessment?.requiresLift === false)) return false;
  if (['route', 'power'].includes(evidence.field)) {
    return ['yes', 'no', 'unknown'].includes(evidence.observation);
  }
  return ['mm', 'cm', 'm', 'in'].includes(evidence.unit) &&
    Number.isFinite(evidence.low) && evidence.low > 0 && evidence.low <= 100000 &&
    (evidence.high == null || (Number.isFinite(evidence.high) &&
      evidence.high >= evidence.low && evidence.high <= 100000));
}

function measuredField(text, current) {
  if (/\b(?:door|doorway|entrance)\b/.test(text)) return /\b(?:height|tall)\b/.test(text) ? 'doorway_height' : 'doorway';
  if (/\b(?:lift|elevator)\b/.test(text)) return 'lift';
  if (/\b(?:depth|deep)\b/.test(text)) return 'placement_depth';
  if (/\b(?:height|tall)\b/.test(text)) return 'placement_height';
  if (/\b(?:space|niche|placement)\b/.test(text)) return 'placement_width';
  return current;
}

export function interpret(text, assessment, proposal) {
  const utterance = text.trim().toLowerCase().replace(/[’]/g, "'");
  const current = proposal?.evidence.field ?? assessment?.nextCheck?.field ?? 'doorway';
  if (proposal && isAffirmative(utterance)) return { kind: 'confirm' };
  if (proposal && isRejection(utterance)) return { kind: 'reject' };
  if (/\b(?:staff review|human review|request review)\b/.test(utterance)) return { kind: 'review' };
  if (/\b(?:readiness|summary|finish|that's all|end chat)\b/.test(utterance)) return { kind: 'summary' };
  if (/\b(?:skip|can't measure|cannot measure|don't know|not sure|can't check)\b/.test(utterance)) {
    return { kind: 'skip', field: measuredField(utterance, current) };
  }
  if (/\b(?:330|420)\b/.test(utterance) && /\b(?:arctic|option|show|about|details|choose)\b/.test(utterance)) {
    return { kind: 'product', sku: utterance.match(/\b(?:330|420)\b/)[0] };
  }
  const preferences = {};
  const budget = utterance.match(/(?:₹\s*|(?:under|budget(?: is| of)?|up to|max(?:imum)?)\s+)(?:₹\s*)?([\d,]+(?:\.\d+)?)\s*(k\b)?/);
  const hasCurrency = /₹|\b(?:k|rupees?|inr|budget|fridge|refrigerator)\b/i.test(utterance);
  if (budget && (hasCurrency || budget[2]) && !/\b(?:mm|cm|metres?|meters?|inches)\b/.test(utterance)) {
    preferences.budget_inr = Math.round(Number(budget[1].replaceAll(',', '')) * (budget[2] ? 1000 : 1));
  }
  if (/\b(?:no lift|no elevator|ground floor|doesn't use a lift)\b/.test(utterance)) preferences.requires_lift = false;
  else if (/\b(?:uses? a lift|there is a lift|has a lift)\b/.test(utterance)) preferences.requires_lift = true;
  if (Object.keys(preferences).length) return { kind: 'preferences', preferences };
  if (/\b(?:options|models|fridges|refrigerators)\b/.test(utterance) && /\b(?:show|compare|options)\b/.test(utterance)) {
    return { kind: 'options' };
  }
  const measurement = utterance.match(/\b(\d+(?:\.\d+)?)\s*(?:(?:to|through|[-–—])\s*(\d+(?:\.\d+)?)\s*)?(mm|millimet(?:er|re)s?|cm|centimet(?:er|re)s?|m|met(?:er|re)s?|inches|inch|in)\b/u);
  if (measurement) {
    const unit = measurement[3];
    return { kind: 'measurement', evidence: {
      field: measuredField(utterance, current), low: Number(measurement[1]),
      ...(measurement[2] ? { high: Number(measurement[2]) } : {}),
      unit: aliases[unit] ?? aliases[unit.replace(/s$/, '')],
    } };
  }
  if (['route', 'power'].includes(current) && (isAffirmative(utterance) || isRejection(utterance))) {
    return { kind: 'measurement', evidence: { field: current, observation: isAffirmative(utterance) ? 'yes' : 'no' } };
  }
  if (/\b(?:fridge|refrigerator)\b/.test(utterance)) return { kind: 'options' };
  return { kind: 'clarify' };
}

export function nextQuestion(assessment) {
  const next = assessment?.nextCheck;
  if (!assessment?.products.length) return 'What price range should I look in?';
  if (!next) return 'Would you like the readiness summary?';
  if (next.field === 'route') return 'Is the route straight and step-free?';
  if (next.field === 'power') return 'Is the required outlet available?';
  if (next.field === 'doorway') return 'What is the clear doorway width at its narrowest point?';
  return `What is the ${next.label.toLowerCase()}?`;
}
