export const categoryLabels = {
  refrigerator: 'Refrigerator', washing_machine: 'Washing machine',
  dishwasher: 'Dishwasher', microwave: 'Microwave',
};

export const formFactors = {
  refrigerator: ['compact', 'single-door', 'top-freezer', 'bottom-freezer', 'side-by-side', 'french-door', 'multi-door', 'any'],
  washing_machine: ['top-load', 'front-load', 'twin-tub', 'washer-dryer', 'any'],
  dishwasher: ['freestanding', 'built-in', 'slimline', 'countertop', 'any'],
  microwave: ['solo', 'grill', 'convection', 'built-in', 'any'],
};

export const fields = {
  doorway: 'Entrance clear width', doorway_height: 'Entrance clear height', lift: 'Lift clear width',
  placement_width: 'Placement width', placement_depth: 'Placement depth',
  placement_height: 'Placement height', route: 'Straight, step-free route', power: 'Outlet availability',
  power_distance: 'Power cord route length', electrical_match: 'Electrical requirements confirmed',
  water_inlet: 'Compatible water inlet', inlet_distance: 'Water inlet hose route length',
  drain_connection: 'Compatible drain connection', drain_distance: 'Drain hose route length',
  drain_height: 'Drain connection height',
};

const observations = new Set(['route', 'power', 'electrical_match', 'water_inlet', 'drain_connection']);
const plumbingChecks = new Set(['water_inlet', 'inlet_distance', 'drain_connection', 'drain_distance', 'drain_height']);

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
  return `${evidence.low}${(evidence.high == null || evidence.high === evidence.low) ? '' : `–${evidence.high}`} ${evidence.unit}`;
}

const aliases = {
  mm: 'mm', millimeter: 'mm', millimetre: 'mm', cm: 'cm', centimeter: 'cm',
  centimetre: 'cm', m: 'm', meter: 'm', metre: 'm', in: 'in', inch: 'in', inches: 'in',
};

export function validEvidence(evidence, assessment) {
  if (!evidence || !Object.hasOwn(fields, evidence.field) ||
      (evidence.field === 'lift' && assessment?.requiresLift === false) ||
      (plumbingChecks.has(evidence.field) && !['washing_machine', 'dishwasher'].includes(assessment?.category))) return false;
  if (observations.has(evidence.field)) {
    return ['yes', 'no', 'unknown'].includes(evidence.observation);
  }
  return ['mm', 'cm', 'm', 'in'].includes(evidence.unit) &&
    Number.isFinite(evidence.low) && evidence.low > 0 && evidence.low <= 100000 &&
    (evidence.high == null || (Number.isFinite(evidence.high) &&
      evidence.high >= evidence.low && evidence.high <= 100000));
}

function measuredField(text, current) {
  if (/\b(?:electric(?:al)?|voltage|grounding)\b/.test(text) && /\b(?:verify|checked|compatible|requirements)\b/.test(text)) return 'electrical_match';
  if (/\b(?:drain|outlet pipe)\b/.test(text)) {
    if (/\b(?:height|high|tall|above the floor)\b/.test(text)) return 'drain_height';
    return /\d|\b(?:distance|reach|hose route)\b/.test(text) ? 'drain_distance' : 'drain_connection';
  }
  if (/\b(?:water inlet|inlet hose|water tap|cold.water tap)\b/.test(text)) {
    return /\d|\b(?:distance|reach|hose route)\b/.test(text) ? 'inlet_distance' : 'water_inlet';
  }
  if (/\b(?:outlet|socket|switchboard|cord|power point)\b/.test(text)) {
    return /\d|\b(?:distance|reach|cord route)\b/.test(text) ? 'power_distance' : 'power';
  }
  if (/\b(?:door|doorway|entrance)\b/.test(text)) return /\b(?:height|tall)\b/.test(text) ? 'doorway_height' : 'doorway';
  if (/\b(?:lift|elevator)\b/.test(text)) return 'lift';
  if (/\b(?:depth|deep|length|long)\b/.test(text)) return 'placement_depth';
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
  if (/\b(?:arctic|cascade|option|show|about|details|choose)\b/.test(utterance)) {
    const model = assessment?.products?.find(sku => utterance.split(/\s+/).some(word =>
      word.replace(/[.,!?]$/, '') === sku.id.toLowerCase()));
    const candidate = utterance.match(/\b(?:r-420|r-330|w-650|w-800|330|420|cascade 6\.5|cascade 8|6\.5(?=\s?kg)|8(?=\s?kg))\b/);
    if (model || candidate) return { kind: 'product', sku: model?.id ?? candidate[0] };
  }
  const preferences = {};
  for (const [category, pattern] of Object.entries({
    dishwasher: /\bdish[ -]?washers?\b/,
    microwave: /\b(?:microwaves?|micro[ -]?ovens?)\b/,
    washing_machine: /\b(?:washing machines?|washers?)\b/,
    refrigerator: /\b(?:fridges?|refrigerators?)\b/,
  })) {
    if (pattern.test(utterance)) { preferences.category = category; break; }
  }
  const category = preferences.category ?? assessment?.category ?? 'refrigerator';
  const style = formFactors[category].find(value => value !== 'any' &&
    new RegExp(`\\b${value.replaceAll('-', '[ -]')}(?:er)?s?\\b`).test(utterance));
  if (style) {
    preferences.form_factor = style;
    if (category === 'refrigerator') preferences.door_style = 'any';
  }
  if (category === 'refrigerator' && /\b(?:triple|three|four|multiple)[ -]doors?\b/.test(utterance) &&
      style !== 'french-door') {
    preferences.form_factor = 'multi-door';
    preferences.door_style = 'any';
  }
  if (category === 'washing_machine' && /\bsemi[ -]automatic\b/.test(utterance)) preferences.form_factor = 'twin-tub';
  if (/\b(?:any|all) (?:types?|styles?|models)\b/.test(utterance)) {
    preferences.form_factor = 'any';
    if (category === 'refrigerator') preferences.door_style = 'any';
  }
  const doorStyle = utterance.match(/\b(single|double)[ -]door\b/);
  if (doorStyle && category === 'refrigerator') {
    preferences.category = 'refrigerator';
    preferences.door_style = doorStyle[1];
    if (assessment?.formFactor) preferences.form_factor = 'any';
    else delete preferences.form_factor;
  }
  if (category === 'refrigerator' && /\b(?:any|either) door(?: type| style)?\b/.test(utterance)) {
    preferences.door_style = 'any';
    preferences.form_factor = 'any';
  }
  const budget = utterance.match(/(?:₹\s*|(?:under|budget(?: is| of)?|up to|max(?:imum)?)\s+)(?:₹\s*)?([\d,]+(?:\.\d+)?)\s*(k\b)?/);
  const hasCurrency = Boolean(preferences.category) || /₹|\b(?:k|rupees?|inr|budget)\b/i.test(utterance);
  if (budget && (hasCurrency || budget[2]) && !/\b(?:mm|cm|metres?|meters?|inches)\b/.test(utterance)) {
    preferences.budget_inr = Math.round(Number(budget[1].replaceAll(',', '')) * (budget[2] ? 1000 : 1));
  }
  if (/\b(?:no lift|no elevator|ground floor|doesn't use a lift)\b/.test(utterance)) preferences.requires_lift = false;
  else if (/\b(?:uses? a lift|there is a lift|has a lift)\b/.test(utterance)) preferences.requires_lift = true;
  const measurement = utterance.match(/\b(\d+(?:\.\d+)?)\s*(?:(?:to|through|[-–—])\s*(\d+(?:\.\d+)?)\s*)?(mm|millimet(?:er|re)s?|cm|centimet(?:er|re)s?|m|met(?:er|re)s?|inches|inch|in)\b/u);
  if (measurement && preferences.budget_inr === undefined) {
    const unit = measurement[3];
    const category = preferences.category;
    return {
      kind: 'measurement', ...(category && category !== assessment?.category ? { category } : {}),
      evidence: {
        field: measuredField(utterance, current), low: Number(measurement[1]),
        ...(measurement[2] ? { high: Number(measurement[2]) } : {}),
        unit: aliases[unit] ?? aliases[unit.replace(/s$/, '')],
      },
    };
  }
  if (Object.keys(preferences).length) return { kind: 'preferences', preferences };
  if (/\b(?:options|models|fridges|refrigerators)\b/.test(utterance) && /\b(?:show|compare|options)\b/.test(utterance)) {
    return { kind: 'options' };
  }
  if (observations.has(current) && (isAffirmative(utterance) || isRejection(utterance))) {
    return { kind: 'measurement', evidence: { field: current, observation: isAffirmative(utterance) ? 'yes' : 'no' } };
  }
  return { kind: 'clarify' };
}

export function nextQuestion(assessment) {
  const next = assessment?.nextCheck;
  if (!assessment?.products.length) return 'What price range should I look in?';
  if (!next) return 'Would you like the readiness summary?';
  if (next.field === 'route') return 'Is the route straight and step-free?';
  if (next.field === 'power') return 'Is an outlet available at the installation spot?';
  if (next.field === 'power_distance') return 'How long is the path from the appliance’s power connection to the outlet?';
  if (next.field === 'electrical_match') return 'Has the outlet been checked against the model’s electrical requirements?';
  if (next.field === 'water_inlet') return 'Is a compatible cold-water tap available for the appliance?';
  if (next.field === 'inlet_distance') return 'How long is the hose path from the appliance to the water tap?';
  if (next.field === 'drain_connection') return 'Is there a compatible drain for the appliance?';
  if (next.field === 'drain_distance') return 'How long is the hose path from the appliance to the drain?';
  if (next.field === 'drain_height') return 'How high is the drain connection above the floor?';
  if (next.field === 'doorway') return 'What is the clear doorway width at its narrowest point?';
  return `What is the ${next.label.toLowerCase()}?`;
}
