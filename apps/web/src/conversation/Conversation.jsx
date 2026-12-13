import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { api } from '../api';
import { LiveSession } from '../live/session';
import { summarizeMetrics } from '../live/metrics';
import { canReadAloud, readAloud, stopReading } from '../live/read-aloud';
import { categoryLabels, evidenceLabel, fields, formFactors, interpret, isAffirmative, isRejection, nextQuestion, validEvidence } from './intent';
import { exactPlacement, PlacementPreview } from './PlacementPreview';
import { deliveryOffer, isDeliveryField, missingPlacement, placementFields, recommendation, walkthroughStep } from './walkthrough';
import './conversation.css';

const rupees = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const greeting = 'What are you shopping for? Tell me the appliance and your budget.';
const statusText = { PASS: 'Pass', FAIL: 'Fail', PENDING: 'Pending' };
const storageKey = 'fitcheck-assessment';

function statusClass(status) {
  return `status ${status.toLowerCase()}`;
}

function downloadJson(name, data) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadReadiness({ id, revision, confirmed, products, review }) {
  downloadJson('fitcheck-readiness.json', { assessmentId: id, revision, confirmed, products, review });
}

const cm = millimetres => millimetres == null ? 'Unverified' : `${millimetres / 10} cm`;
const dimensions = size => size ? `${size.width / 10} × ${size.depth / 10} × ${size.height / 10} cm` : 'Unverified';
const readinessRank = { PASS: 0, PENDING: 1, FAIL: 2 };
const compareProducts = (left, right) => readinessRank[left.status] - readinessRank[right.status] ||
  (left.price ?? Infinity) - (right.price ?? Infinity) || left.name.localeCompare(right.name);
const styleLabel = sku => (sku.formFactor ?? sku.doorStyle ?? sku.loadStyle ?? '').replaceAll('-', ' ');
const capacityLabel = sku => sku.capacityKg ? `${sku.capacityKg} kg` :
  sku.placeSettings ? `${sku.placeSettings} place settings` : `${sku.capacityL} L`;
const checkLimit = ({ requiredMm, maximumMm }) => {
  if (requiredMm != null && maximumMm != null) return `${requiredMm / 10}–${cm(maximumMm)}`;
  if (maximumMm != null) return `Up to ${cm(maximumMm)}`;
  return requiredMm == null ? '' : `At least ${cm(requiredMm)}`;
};

function minimumPlacement(sku) {
  const limits = placementFields.map(field => sku.checks.find(check => check.field === field)?.requiredMm);
  if (limits.some(value => value == null)) return null;
  const [width, depth, height] = limits;
  return { width, depth, height };
}

function ProductSpecs({ sku }) {
  const placement = minimumPlacement(sku);
  const placementLabel = sku.placementBufferMm == null ? 'Minimum cabinet opening' :
    `Minimum space with ${cm(sku.placementBufferMm)} buffer`;
  return <dl className="sku-specs">
    <div><dt>Size (W × D × H)</dt><dd>{dimensions(sku.productMm)}</dd></div>
    <div><dt>{placementLabel}</dt><dd>{placement ? dimensions(placement) : 'Unavailable'}</dd></div>
    <div><dt>{sku.packaging?.kind === 'estimate' ? 'Estimated packaged size' : 'Packaged size'}</dt><dd>
      {dimensions(sku.packagedMm)}
      {sku.packaging?.sourceUrl && <> · <a href={sku.packaging.sourceUrl} target="_blank" rel="noreferrer">Packaging source</a></>}
    </dd></div>
    {sku.depthWithDoorOpenMm && <div><dt>Depth with door open</dt><dd>{cm(sku.depthWithDoorOpenMm)}</dd></div>}
    {sku.referencePriceInr && <div><dt>Manufacturer list price</dt><dd><a href={sku.referencePriceInr.sourceUrl}
      target="_blank" rel="noreferrer">{rupees.format(sku.referencePriceInr.amount)}</a></dd></div>}
    <div><dt>Power cord length</dt><dd>{cm(sku.power?.cordLengthMm)}</dd></div>
    <div><dt>Electrical supply</dt><dd>{sku.power?.supply ?? 'Unverified'}</dd></div>
    {['dishwasher', 'washing_machine'].includes(sku.category) && <>
      <div><dt>Water inlet</dt><dd>{sku.waterInlet?.requirement ?? 'Unverified'}</dd></div>
      <div><dt>Inlet hose length</dt><dd>{cm(sku.waterInlet?.hoseLengthMm)}</dd></div>
      <div><dt>Drain outlet</dt><dd>{sku.drain?.requirement ?? 'Unverified'}</dd></div>
      <div><dt>Drain hose length</dt><dd>{cm(sku.drain?.hoseLengthMm)}</dd></div>
      <div><dt>Drain height</dt><dd>{checkLimit({
        requiredMm: sku.drain?.heightMm?.min, maximumMm: sku.drain?.heightMm?.max,
      }) || 'Unverified'}</dd></div>
    </>}
  </dl>;
}

function ProductCard({ sku, expanded, onToggle, space, showDelivery }) {
  const doorway = sku.checks.find(check => check.field === 'doorway');
  const boundary = doorway.requiredMm == null ? null : doorway.requiredMm / 10;
  const range = doorway.boundsMm?.map(mm => mm / 10);
  const measured = range && (range[0] === range[1] ? range[0] : range.join('–'));
  const doorwayStatus = { PASS: 'Doorway passes', FAIL: 'Doorway fails', PENDING: 'Doorway pending' };
  const doorwayRequirement = doorway.estimated ? `Estimated minimum ${boundary} cm` :
    boundary == null ? 'Packaged width is unverified' : `Needs ${boundary} cm of clear width`;
  const doorwayDetail = measured ? `Measured ${measured} cm · ${doorwayRequirement}` : doorwayRequirement;
  const doorwayOverlap = !doorway.estimated && doorway.status === 'PENDING' && boundary != null && range && range[0] !== range[1];
  const visibleChecks = sku.checks.filter(check => showDelivery || check.group !== 'Reach');
  const fitChecks = sku.checks.filter(check => placementFields.includes(check.field));
  const installationFits = fitChecks.length === 3 && fitChecks.every(check => check.status === 'PASS');
  const next = visibleChecks.find(check => check.field === 'lift' && check.status === 'PENDING') ??
    visibleChecks.find(check => check.status === 'PENDING');
  return <article className="sku-card">
    <button type="button" className="sku-toggle" aria-expanded={expanded} aria-label={`Details for ${sku.name}`} onClick={onToggle}>
      <span><strong>{sku.name}</strong><span className="sku-capacity">{capacityLabel(sku)} · {styleLabel(sku)}{sku.market && ` · ${sku.market} model`} · {sku.price == null ? 'Price unverified' : rupees.format(sku.price)}</span></span>
      <span className="sku-chevron" aria-hidden="true">{expanded ? '−' : '+'}</span>
    </button>
    <div className="sku-status">
      {installationFits && <span className={statusClass('PASS')}>Installation space passes</span>}
      {showDelivery && <span className={statusClass(doorway.status)}>{doorwayStatus[doorway.status]}</span>}
      <span className={statusClass(sku.status)}>Overall {statusText[sku.status].toLowerCase()}</span>
    </div>
    {showDelivery && <p className="sku-reason">{doorwayDetail}
      {doorway.estimated && measured ? ` · ${doorway.reason}` : doorwayOverlap && ' · Confirm a narrower range.'}
    </p>}
    {sku.status === 'PENDING' && (!showDelivery || doorway.status !== 'PENDING') && next && <p className="sku-reason">Still to check · {next.label}</p>}
    {expanded && <>
      <ProductSpecs sku={sku} />
      <p className="sku-reason">{sku.sourceUrl ? <a href={sku.sourceUrl} target="_blank" rel="noreferrer">{sku.source}</a> : sku.source}
        {sku.installationSourceUrl && <> · <a href={sku.installationSourceUrl} target="_blank" rel="noreferrer">Installation manual</a></>}
      </p>
      {space && <PlacementPreview sku={sku} space={space} />}
      <ul className="sku-checks">
        {visibleChecks.map(check => <li key={check.field}>
          <span>{check.label}{checkLimit(check) && <small>{check.estimated ? 'Estimate · ' : ''}{checkLimit(check)}</small>}
            {check.status !== 'PASS' && <small>{check.reason}</small>}</span>
          <span className={statusClass(check.status)}>{statusText[check.status]}</span>
        </li>)}
      </ul>
    </>}
  </article>;
}

export function Conversation({ headingRef, startRef, voiceConfigured, accessCodeRequired }) {
  const [assessment, setAssessment] = useState(null);
  const assessmentRef = useRef(null);
  const loading = useRef(null);
  const queue = useRef(Promise.resolve());
  const [proposal, setProposal] = useState(null);
  const pending = useRef(null);
  const [history, setHistory] = useState([]);
  const [partial, setPartial] = useState({});
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const [voice, setVoice] = useState('idle');
  const [speaking, setSpeaking] = useState(false);
  const [muted, setMuted] = useState(false);
  const [readReplies, setReadReplies] = useState(canReadAloud);
  const readRepliesRef = useRef(readReplies);
  const [readAloudBlocked, setReadAloudBlocked] = useState(false);
  const lastTypedReply = useRef('');
  const [camera, setCamera] = useState('off');
  const [routeChoice, setRouteChoice] = useState(null);
  const routeDecision = useRef(null);
  const routeVoiceTimer = useRef(null);
  const [expanded, setExpanded] = useState(null);
  const [summary, setSummary] = useState(false);
  const [access, setAccess] = useState('');
  const [needsAccess, setNeedsAccess] = useState(false);
  const [working, setWorking] = useState(false);
  const session = useRef(null);
  const video = useRef(null);
  const scrollArea = useRef(null);
  const metrics = useRef([]);
  const [hasMetrics, setHasMetrics] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [frameMode] = useState(() => new URLSearchParams(window.location.search).get('frames') === 'fixed' ? 'fixed' : 'adaptive');
  const rehearsal = useRef(null);
  const usageWrites = useRef(new Set());

  function captureRun() {
    if (!rehearsal.current) {
      rehearsal.current = { id: crypto.randomUUID(), startedAt: new Date().toISOString(), frames: 0, model: null };
    }
    return rehearsal.current;
  }

  async function exportTimings() {
    setExporting(true);
    setError('');
    try {
      const run = captureRun();
      const state = assessmentRef.current;
      await Promise.allSettled(usageWrites.current);
      const cost = state && run.model
        ? await api(`/assessments/${state.id}/cost?rehearsal_id=${run.id}`)
        : null;
      downloadJson('fitcheck-rehearsal.json', {
        startedAt: run.startedAt, model: run.model, frameMode, cameraFrames: run.frames,
        usageSaveFailures: run.usageSaveFailures ?? 0,
        statistics: summarizeMetrics(metrics.current), cost, samples: metrics.current,
      });
    } catch (failure) {
      setError(`Unable to export rehearsal timings. ${failure.message}`);
    } finally { setExporting(false); }
  }

  function log(role, text) {
    if (text) setHistory(previous => [...previous.slice(-39), { role, text }]);
  }

  function speakTypedReply(text) {
    readAloud(text, () => setReadAloudBlocked(true));
  }

  function replyByText(text) {
    log('agent', text);
    lastTypedReply.current = text;
    if (readRepliesRef.current && (!session.current || session.current.closed)) speakTypedReply(text);
  }

  function toggleReadReplies() {
    const enabled = !readRepliesRef.current;
    readRepliesRef.current = enabled;
    setReadReplies(enabled);
    setReadAloudBlocked(false);
    if (enabled && lastTypedReply.current) speakTypedReply(lastTypedReply.current);
    if (!enabled) stopReading();
  }

  function markMetric(name, milliseconds) {
    captureRun();
    metrics.current.push({ name, milliseconds });
    setHasMetrics(true);
  }

  function apply(state) {
    if (assessmentRef.current && assessmentRef.current.category !== state.category) {
      updateProposal(null);
      routeDecision.current = null;
      clearTimeout(routeVoiceTimer.current);
      setRouteChoice(null);
      setExpanded(null);
      setSummary(false);
    }
    if (exactPlacement(state.confirmed) && state.products.length) {
      setExpanded(current => {
        if (state.products.some(sku => sku.id === current)) return current;
        return [...state.products].sort(compareProducts)[0].id;
      });
    }
    assessmentRef.current = state;
    setAssessment(state);
    try { localStorage.setItem(storageKey, state.id); } catch { /* storage unavailable */ }
    return state;
  }

  function savedAssessment() {
    if (!loading.current) {
      let id;
      try { id = localStorage.getItem(storageKey); } catch { /* storage unavailable */ }
      loading.current = id ? api(`/assessments/${id}`).catch(failure => {
        if (failure.status !== 404) throw failure;
        return null;
      }) : Promise.resolve(null);
    }
    return loading.current;
  }

  async function ensureAssessment(preferences = {}) {
    if (assessmentRef.current) return assessmentRef.current;
    const existing = await savedAssessment();
    if (assessmentRef.current) return assessmentRef.current;
    return apply(existing ?? await api('/assessments', 'POST', preferences));
  }

  useEffect(() => {
    let mounted = true;
    savedAssessment().then(existing => {
      if (mounted && existing && !assessmentRef.current) apply(existing);
    }).catch(failure => { if (mounted) setError(failure.message); });
    return () => { mounted = false; };
  }, []);

  useEffect(() => () => {
    session.current?.close();
    clearTimeout(routeVoiceTimer.current);
    stopReading();
  }, []);

  useEffect(() => {
    const area = scrollArea.current;
    if (area) area.scrollTop = area.scrollHeight;
  }, [history, proposal, assessment?.revision, expanded, summary]);

  function updateProposal(next) {
    pending.current = next;
    setProposal(next);
  }

  function propose(items) {
    const state = assessmentRef.current;
    const placement = item => placementFields.includes(item.field);
    if (!items.length || items.some(item => !validEvidence(item, state))) return { error: 'Give a valid value and unit for each measurement.' };
    if (items.some(item => blockDelivery(item.field, state))) return { ...shortlist(state), error: nextPrompt(state) };
    const isPlacement = items.every(placement);
    if (missingPlacement(state?.confirmed) && !isPlacement) return { ...shortlist(state), error: nextPrompt(state) };
    const previous = isPlacement ? (pending.current?.items ?? []).filter(placement) : [];
    const distinct = new Map([...previous, ...items].map(item => [item.field, item]));
    const proposed = [...distinct.values()];
    const existing = pending.current;
    const same = existing?.items.length === proposed.length && proposed.every((item, index) => {
      const prior = existing.items[index];
      return item.field === prior.field && item.low === prior.low && (item.high ?? item.low) === (prior.high ?? prior.low) &&
        item.unit === prior.unit && item.observation === prior.observation;
    });
    if (!same) updateProposal({ id: crypto.randomUUID(), items: proposed });
    return {
      status: 'awaiting_explicit_confirmation',
      label: fields[proposed[0].field],
      value: proposed.length === 1 ? evidenceLabel(proposed[0]) : proposalLabel(proposed),
      unchanged: same === true,
    };
  }

  function proposalLabel(items) {
    return items.map(item => `${fields[item.field].toLowerCase()} ${evidenceLabel(item)}`).join(', ');
  }

  function serialize(action) {
    const operation = queue.current.then(action);
    queue.current = operation.catch(() => {});
    return operation;
  }

  async function mutate(path, method, data) {
    const current = await ensureAssessment();
    const started = performance.now();
    const body = data && { ...data, revision: current.revision, operation_id: crypto.randomUUID() };
    try {
      const updated = apply(await api(`/assessments/${current.id}${path}`, method, body));
      requestAnimationFrame(() => requestAnimationFrame(() => markMetric(path, performance.now() - started)));
      return updated;
    } catch (failure) {
      if (failure.status === 409) apply(await api(`/assessments/${current.id}`));
      throw failure;
    }
  }

  function nextPrompt(state) {
    const step = walkthroughStep(state, routeDecision.current);
    return step.offerRoute ? deliveryOffer : nextQuestion({ ...state, ...step, products: state?.products ?? [] });
  }

  function explicitlyRequestsRoute(text) {
    return /^(?:(?:let['’]?s|please|can we) )?(?:check|measure) (?:the )?(?:delivery )?route[.!?]*$/i.test(text.trim());
  }

  function routeDecisionFor(text, offered) {
    const reply = text.trim().toLowerCase().replace(/[’]/g, "'").replace(/[,!.?]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (explicitlyRequestsRoute(text)) return 'approved';
    if (!offered) return null;
    if (isAffirmative(text) || /^(?:yes )?(?:let'?s (?:check|do) it|go ahead|please do)$/.test(reply)) return 'approved';
    if (isRejection(text) || /^(?:no thanks|not now|maybe later|(?:no )?(?:let'?s )?skip (?:it|(?:the )?(?:delivery )?route))$/.test(reply)) return 'declined';
    return null;
  }

  function decideRoute(choice) {
    const state = assessmentRef.current;
    if (missingPlacement(state?.confirmed) || !state.walkthroughChecks?.delivery) return null;
    routeDecision.current = choice;
    setRouteChoice(choice);
    return choice === 'approved' ? nextPrompt(state) : `We’ll leave the delivery route pending. ${nextPrompt(state)}`;
  }

  function routeOfferContext() {
    const state = assessmentRef.current;
    return !pending.current && walkthroughStep(state, routeDecision.current).offerRoute
      ? `route:${state.id}:${state.category}` : null;
  }

  function continueRoute(choice) {
    const prompt = decideRoute(choice);
    if (!prompt) return false;
    const live = session.current;
    if (live?.connectedOnce && !live.closed) {
      log('agent', prompt);
      live.text(`App update: the customer ${choice} optional delivery checks. This was permission only. Say this next question now in the customer's language: ${prompt}`);
      clearTimeout(routeVoiceTimer.current);
      if (readRepliesRef.current) {
        routeVoiceTimer.current = setTimeout(() => {
          if (session.current === live && !live.closed) speakTypedReply(prompt);
        }, 1800);
      }
    } else {
      replyByText(prompt);
    }
    return true;
  }

  function blockDelivery(field, state) {
    return isDeliveryField(field) && (missingPlacement(state?.confirmed) || routeDecision.current !== 'approved');
  }

  function shortlist(state = assessmentRef.current, field) {
    if (!state) return null;
    const step = walkthroughStep(state, routeDecision.current);
    const header = {
      category: state.category, budget: state.budgetInr, next: step.nextCheck?.field,
      offerRoute: Boolean(step.offerRoute), routePermission: routeDecision.current,
    };
    if (missingPlacement(state.confirmed)) return header;
    const products = state.products.filter(sku => sku.status !== 'FAIL').sort(compareProducts);
    if (field && expanded) products.sort((left, right) => Number(right.id === expanded) - Number(left.id === expanded));
    return {
      ...header, count: products.length, excludedByFailedChecks: state.products.length - products.length,
      models: products.slice(0, 4).map(sku => {
        const check = field && sku.checks.find(check => check.field === field);
        return {
          id: sku.id, name: sku.name, type: sku.formFactor, price: sku.price, status: sku.status,
          ...(check && { check: {
            field, status: check.status, min: check.requiredMm, max: check.maximumMm,
            ...(check.estimated && { estimated: true, estimateStatus: check.estimateStatus }),
          } }),
        };
      }),
    };
  }

  function finalRecommendation(state) {
    if (missingPlacement(state?.confirmed)) {
      return { status: 'placement_needed', models: [], message: nextPrompt(state) };
    }
    return recommendation([...state.products].sort(compareProducts));
  }

  function showRecommendation(state, live) {
    setExpanded(null);
    setSummary(true);
    const result = finalRecommendation(state);
    if (live && live === session.current && !live.closed) {
      live.text(`Use only the app's final assessment to answer in the user's language: ${JSON.stringify(result)}. Never recommend models with failed checks. Describe pending models only as possibilities that need verification.`);
    }
    return result;
  }

  async function updatePreferences(preferences) {
    await ensureAssessment(preferences);
    return mutate('/preferences', 'PATCH', preferences);
  }

  function openProduct(state, name) {
    if (missingPlacement(state.confirmed)) return null;
    const normalize = value => value.toLowerCase().replace(/[^a-z0-9.]/g, '');
    const requested = normalize(name);
    const match = requested && state.products.find(sku => [sku.id, sku.name, String(sku.capacityL ?? sku.capacityKg ?? sku.placeSettings)]
      .some(value => normalize(value) === requested));
    if (match) {
        setExpanded(match.id);
    }
    return match;
  }

  async function confirmProposal(proposalId) {
    const current = pending.current;
    if (!current || current.id !== proposalId || current.items.some(item => blockDelivery(item.field, assessmentRef.current))) return null;
    const evidence = current.items.length === 1 ? current.items[0] : current.items;
    const updated = await mutate('/confirm', 'POST', { evidence });
    if (pending.current?.id === proposalId) updateProposal(null);
    return { updated, items: current.items };
  }

  async function confirmAndReply(proposalId, live) {
    const result = await confirmProposal(proposalId);
    if (!result) return;
    if (live && live === session.current && !live.closed) {
      log('system', `Confirmed ${proposalLabel(result.items)}`);
      const field = result.items.length === 1 ? result.items[0].field : undefined;
      live.text(`App update after explicit confirmation of ${proposalLabel(result.items)}. Rule results: ${JSON.stringify(shortlist(result.updated, field))}. Follow the next field. If offerRoute is true, ask permission to check the delivery route.`);
    } else {
      replyByText(savedReply(result));
    }
  }

  function savedReply({ updated, items }) {
    const evidence = items[0];
    const saved = `I saved ${items.length === 1 ? evidenceLabel(evidence) : proposalLabel(items)}.`;
    if (items.length > 1 || missingPlacement(updated.confirmed)) return `${saved} ${nextPrompt(updated)}`;
    const checks = updated.products.flatMap(sku => {
      const check = sku.checks.find(item => item.field === evidence.field);
      return check ? [{ name: sku.name, ...check }] : [];
    });
    const result = checks.slice(0, 3).map(check => `${check.name} is ${statusText[check.status].toLowerCase()}`).join(', ');
    const isInstallCheck = checks.some(check => check.group === 'Install');
    const outcome = isInstallCheck && result ? ` For ${fields[evidence.field].toLowerCase()}, ${result}.` : '';
    if (!walkthroughStep(updated, routeDecision.current).offerRoute && checks.some(check => !check.estimated && check.boundsMm?.[0] !== check.boundsMm?.[1] && check.status === 'PENDING' && (check.requiredMm != null || check.maximumMm != null))) {
      return `${saved}${outcome} The range crosses a model’s limit. Can you confirm a narrower measurement?`;
    }
    return `${saved}${outcome} ${nextPrompt(updated)}`;
  }

  function onUtterance(text, proposalId) {
    setPartial(previous => ({ ...previous, user: '' }));
    log('user', text);
    const routeApproval = !pending.current && routeDecisionFor(text, Boolean(proposalId && proposalId === routeOfferContext()));
    if (routeApproval && continueRoute(routeApproval)) return;
    const source = session.current;
    serialize(async () => {
      if (!source || source !== session.current || source.closed) return;
      if (isAffirmative(text) || isRejection(text)) {
        if (!proposalId || pending.current?.id !== proposalId) return;
        if (isRejection(text)) updateProposal(null);
        else await confirmAndReply(proposalId, source);
        return;
      }
      if (interpret(text, assessmentRef.current, pending.current).kind === 'summary') {
        showRecommendation(assessmentRef.current, source);
        return;
      }
      collectSpokenPlacement(text, source);
    }).catch(failure => setError(failure.message));
  }

  function collectSpokenPlacement(text, live) {
    const state = assessmentRef.current;
    const next = walkthroughStep(state, routeDecision.current);
    if (!state || !missingPlacement(state.confirmed)) return;
    const draft = pending.current;
    const intent = interpret(text, { ...state, ...next }, draft);
    if (intent.category && intent.category !== state.category) return;
    const items = intent.kind === 'placement' ? intent.measurements :
      intent.kind === 'measurement' ? [intent.evidence] : [];
    if (!items.length || items.some(item => !placementFields.includes(item.field))) return;
    if (draft && items.length === 1 && !/\b(?:width|wide|depth|deep|length|height|high|tall|actually|correct(?:ion)?|instead)\b/i.test(text)) return;
    const result = propose(items);
    if (!result.error && !result.unchanged) {
      live.text(`App update: the confirmation card shows ${proposalLabel(pending.current.items)}. Read these values back in the customer's language and ask for yes. Do not propose them again or treat them as saved.`);
    }
  }

  async function onTool(call, signal) {
    if (signal.aborted) return { status: 'cancelled' };
    const args = call.args ?? {};
    return serialize(async () => {
      if (signal.aborted) return { status: 'cancelled' };
      const state = await ensureAssessment();
      if (signal.aborted) return { status: 'cancelled' };
      if (call.name === 'propose_measurement' || call.name === 'propose_observation') return propose([args]);
      if (call.name === 'propose_placement') {
        if (!Array.isArray(args.measurements) || args.measurements.length > 3 ||
            !args.measurements.every(item => placementFields.includes(item?.field))) {
          return { error: 'Use one measurement per supplied placement axis.' };
        }
        return propose(args.measurements);
      }
      switch (call.name) {
        case 'offer_delivery_route':
        case 'get_assessment':
          return shortlist(state);
        case 'update_preferences': {
          const preferences = {};
          if (Number.isInteger(args.budget_inr) && args.budget_inr > 0 && args.budget_inr <= 10000000) preferences.budget_inr = args.budget_inr;
          if (typeof args.requires_lift === 'boolean' && (!args.category || args.category === state.category) &&
              !blockDelivery('lift', state)) preferences.requires_lift = args.requires_lift;
          if (Object.hasOwn(categoryLabels, args.category)) preferences.category = args.category;
          if (['single', 'double', 'side-by-side', 'french', 'multi-door', 'any'].includes(args.door_style)) preferences.door_style = args.door_style;
          if (formFactors[preferences.category ?? state.category]?.includes(args.form_factor)) {
            preferences.form_factor = args.form_factor;
          }
          const updated = Object.keys(preferences).length ? await updatePreferences(preferences) : state;
          return shortlist(updated);
        }
        case 'show_product': {
          if (missingPlacement(state.confirmed)) return shortlist(state);
          const product = openProduct(state, String(args.sku ?? ''));
          if (!product) return { error: 'No matching SKU. Use a model ID from the visible catalog.' };
          return {
            ...product,
            eligibleForRecommendation: product.status === 'PASS',
            excludedByFailedChecks: product.status === 'FAIL',
            placementMm: minimumPlacement(product),
            checks: routeDecision.current === 'approved' ? product.checks : product.checks.filter(check => check.group !== 'Reach'),
          };
        }
        case 'skip_check': {
          const field = pending.current?.items[0].field ?? walkthroughStep(state, routeDecision.current).nextCheck?.field;
          if (!field || blockDelivery(field, state)) return shortlist(state);
          updateProposal(null);
          if (field === 'lift') {
            setExpanded(null);
            setSummary(true);
          }
          return shortlist(await mutate(`/skip/${field}`, 'POST', {}));
        }
        case 'show_summary':
          return showRecommendation(state);
        case 'request_review':
          return showRecommendation(await mutate('/review', 'POST'));
        default:
          return { error: 'Unknown FitCheck action.' };
      }
    });
  }

  function startVoice(submitted = false) {
    if (!voiceConfigured || session.current && !session.current.closed) return;
    if ((accessCodeRequired || needsAccess) && !submitted) {
      setNeedsAccess(true);
      return;
    }
    const accessHeaders = { 'X-FitCheck-Access': access.trim() };
    stopReading();
    captureRun();
    setVoice('starting');
    setError('');
    setSummary(false);
    const live = new LiveSession(video.current, {
      onMetric: markMetric,
      onError: setError,
      fixedFrames: frameMode === 'fixed',
      onFrames: () => { captureRun().frames += 1; },
      onStatus: (status, model) => {
        if (status === 'live') captureRun().model = model;
        setVoice(status);
        if (status === 'idle') {
          clearTimeout(routeVoiceTimer.current);
          stopReading();
          setPartial({});
          setSpeaking(false);
          setMuted(false);
          setCamera('off');
        }
      },
      onCaption: (role, text) => {
        if (role === 'user') clearTimeout(routeVoiceTimer.current);
        setPartial(previous => ({ ...previous, [role]: text }));
      },
      onReply: text => {
        setPartial(previous => ({ ...previous, agent: '' }));
        log('agent', text);
      },
      onSpeaking: active => {
        if (active) {
          clearTimeout(routeVoiceTimer.current);
          stopReading();
        }
        setSpeaking(active);
      },
      inputContext: () => pending.current?.id ?? routeOfferContext(),
      onUtterance,
      onTool,
      shouldSendFrame: () => frameMode === 'fixed' || !pending.current,
      onUsage: (model, usage) => {
        const state = assessmentRef.current;
        if (!state) return;
        const run = captureRun();
        const writes = usageWrites.current;
        const write = api(`/assessments/${state.id}/usage/${crypto.randomUUID()}`, 'PUT',
          { ...usage, model, rehearsal_id: run.id }).catch(() => {
          run.usageSaveFailures = (run.usageSaveFailures ?? 0) + 1;
          setError('Could not save Live usage. You can continue the walkthrough.');
        });
        writes.add(write);
        write.finally(() => writes.delete(write));
      },
    });
    session.current = live;
    live.start(async handle => {
      const [credentials] = await Promise.all([
        api('/live/token', 'POST', handle ? { handle } : undefined, accessHeaders),
        serialize(() => ensureAssessment()),
      ]);
      return credentials;
    }, () => {
      const state = assessmentRef.current;
      if (pending.current) {
        return `Resume in the user's language. Reconfirm ${proposalLabel(pending.current.items)}. Do not assume it is saved.`;
      }
      return state && (state.category !== 'refrigerator' || state.revision > 0 || Object.keys(state.confirmed).length)
        ? `Resume the conversation from these confirmed checks: ${JSON.stringify({ ...shortlist(state), confirmed: state.confirmed })}.`
        : 'Greet the user and ask what appliance they are shopping for.';
    }, () => accessCodeRequired || needsAccess ? api('/live/access', 'POST', undefined, accessHeaders) : Promise.resolve()).catch(failure => {
      if (session.current !== live) return;
      setVoice('idle');
      if (failure.status === 403) setNeedsAccess(true);
      setError(failure.name === 'NotAllowedError' ? 'Microphone access was declined. You can continue by typing.' : failure.message);
    });
  }

  useImperativeHandle(startRef, () => ({ start: () => startVoice() }));

  async function toggleCamera() {
    const live = session.current;
    if (!live?.ready || camera === 'starting') return;
    if (camera === 'on') {
      live.stopCamera();
      setCamera('off');
      return;
    }
    setCamera('starting');
    try {
      setCamera(await live.startCamera() ? 'on' : 'off');
    } catch {
      setCamera('off');
      setError('Camera access is unavailable. You can continue by voice or text.');
    }
  }

  function endVoice() {
    session.current?.close();
    setExpanded(null);
    setSummary(true);
  }

  async function handleTyped(text) {
    const stateBefore = assessmentRef.current;
    const step = walkthroughStep(stateBefore, routeDecision.current);
    const choice = !pending.current && routeDecisionFor(text, step.offerRoute);
    if (choice) {
      if (!continueRoute(choice)) replyByText(nextPrompt(stateBefore));
      return;
    }
    const intent = interpret(text, { ...stateBefore, ...step }, pending.current);
    if (intent.kind === 'confirm') {
      await confirmAndReply(pending.current?.id);
      return;
    }
    if (intent.kind === 'reject') {
      const field = pending.current?.items[0].field;
      updateProposal(null);
      replyByText(`What is the correct ${fields[field].toLowerCase()}?`);
      return;
    }
    if (intent.kind === 'measurement' || intent.kind === 'placement') {
      if (intent.category) await updatePreferences({ category: intent.category });
      const result = propose(intent.measurements ?? [intent.evidence]);
      const items = pending.current?.items ?? [];
      replyByText(result.error ?? `I heard ${proposalLabel(items)}. Is that right?`);
      return;
    }
    if (intent.kind === 'separate_dimensions') {
      replyByText(`Let’s confirm one dimension at a time. ${nextPrompt(stateBefore)}`);
      return;
    }
    if (intent.kind === 'preferences') {
      const preferences = { ...intent.preferences };
      if (blockDelivery('lift', stateBefore) || (preferences.category && preferences.category !== stateBefore?.category)) {
        delete preferences.requires_lift;
      }
      const updated = await updatePreferences(preferences);
      replyByText(nextPrompt(updated));
      return;
    }
    if (intent.kind === 'clarify') {
      replyByText(pending.current ? 'Say yes to confirm, or give the corrected measurement with its unit.' :
        assessmentRef.current ? nextPrompt(assessmentRef.current) :
          'Tell me which appliance you want and your budget.');
      return;
    }
    const state = await ensureAssessment();
    if (intent.kind === 'product') {
      if (missingPlacement(state.confirmed)) {
        replyByText(nextPrompt(state));
        return;
      }
      const item = openProduct(state, intent.sku);
      if (!item) {
        replyByText('That model is outside the current shortlist.');
        return;
      }
      replyByText(`${item.name} is ${dimensions(item.productMm)} (width × depth × height). Overall readiness is ${statusText[item.status].toLowerCase()}.`);
    } else if (intent.kind === 'skip') {
      if (blockDelivery(intent.field, state)) {
        replyByText(nextPrompt(state));
        return;
      }
      const updated = await mutate(`/skip/${intent.field}`, 'POST', {});
      updateProposal(null);
      if (intent.field === 'lift') {
        setExpanded(null);
        setSummary(true);
      }
      replyByText(`I’ll leave ${fields[intent.field].toLowerCase()} pending. ${nextPrompt(updated)}`);
    } else if (intent.kind === 'review') {
      await mutate('/review', 'POST');
      setSummary(true);
      replyByText('I saved the staff review request with the checks still pending.');
    } else if (intent.kind === 'summary') {
      endVoice();
      replyByText(finalRecommendation(state).message);
    } else {
      replyByText(nextPrompt(state));
    }
  }

  function submit(event) {
    event.preventDefault();
    const text = input.trim();
    if (!text || working) return;
    setInput('');
    setError('');
    log('user', text);
    const live = session.current;
    if (live && !live.closed && live.connectedOnce) {
      const proposalId = pending.current?.id;
      const routeApproval = !proposalId && routeDecisionFor(text, walkthroughStep(assessmentRef.current, routeDecision.current).offerRoute);
      if (routeApproval) {
        if (!continueRoute(routeApproval)) live.text(text);
      } else if (isAffirmative(text) && proposalId) {
        serialize(() => confirmAndReply(proposalId, live)).catch(failure => setError(failure.message));
      } else if (interpret(text, assessmentRef.current, pending.current).kind === 'summary') {
        showRecommendation(assessmentRef.current, live);
      } else {
        live.text(text);
      }
      return;
    }
    stopReading();
    setWorking(true);
    serialize(() => handleTyped(text)).catch(failure => setError(failure.message)).finally(() => setWorking(false));
  }

  const visibleOptions = assessment && !missingPlacement(assessment.confirmed);
  const result = summary ? finalRecommendation(assessment) : null;
  const offerRoute = !proposal && walkthroughStep(assessment, routeChoice).offerRoute;
  const sorted = [...(assessment?.products ?? [])].sort(compareProducts);
  const space = exactPlacement(assessment?.confirmed);
  const codePrompt = (accessCodeRequired || needsAccess) && voice === 'idle';
  const stateText = voice === 'reconnecting' ? 'Reconnecting' : voice === 'starting' ? 'Connecting' :
    voice !== 'live' ? 'Text chat' : speaking ? 'Speaking' : muted ? 'Mic muted' : 'Listening';

  return <main className="conversation" aria-labelledby="chat-heading">
    <header className="conversation-header">
      <a href="#" className="conversation-home" aria-label="FitCheck home">✓</a>
      <h1 id="chat-heading" ref={headingRef} tabIndex={-1}>FitCheck</h1>
      <div className={`conversation-state ${voice === 'live' ? 'connected' : ''}`} role="status">
        {voice === 'live' && !muted && <span className={`voice-wave ${speaking ? 'speaking' : ''}`} aria-hidden="true">
          {[5, 9, 15, 10, 6].map((height, index) => <i key={index} style={{ height }} />)}
        </span>}
        {stateText}
      </div>
    </header>
    <div className="conversation-scroll" ref={scrollArea}>
      {camera === 'on' && <p className="camera-caption">Camera is sharing with FitCheck</p>}
      <video className="conversation-video" hidden={camera !== 'on'} ref={video} autoPlay muted playsInline aria-label="Camera preview" />
      <div className="conversation-messages" role="log" aria-label="Conversation" aria-live="polite">
        {history.length === 0 && voice !== 'live' && <p className="speech agent">{greeting}</p>}
        {history.map(({ role, text }, index) => <p key={index} className={`speech ${role}`}>
          {role !== 'system' && <span>{role === 'user' ? 'You' : 'FitCheck'}</span>}{text}
        </p>)}
      </div>
      {partial.user && <p className="speech user interim"><span>You</span>{partial.user}</p>}
      {partial.agent && <p className="speech agent interim"><span>FitCheck</span>{partial.agent}</p>}
      {assessment && !visibleOptions && <section className="measurement-receipt" aria-label="Placement measurements">
        <p>Confirm the placement dimensions to see appliance options.</p>
        {placementFields.map(field => {
          const draft = proposal?.items.find(item => item.field === field);
          const saved = assessment.confirmed[field];
          const status = draft ? `${evidenceLabel(draft)} (confirm to save)` :
            saved?.unit ? evidenceLabel(saved) : 'Still needed';
          return <p key={field}>{fields[field]} · {status}</p>;
        })}
      </section>}
      {proposal && <section className="measurement-receipt" aria-label="Measurement to confirm">
        {proposal.items.map(item => <div key={item.field}>
          <p>{fields[item.field]}</p><strong>{evidenceLabel(item)}</strong>
        </div>)}
        <p>Say or type “yes” to confirm, or give a correction.</p>
        <button type="button" disabled={working} onClick={() => {
          const active = session.current;
          setWorking(true);
          serialize(() => confirmAndReply(proposal.id, active?.connectedOnce ? active : null))
            .catch(failure => setError(failure.message)).finally(() => setWorking(false));
        }}>Confirm {proposal.items.length === 1 ? 'measurement' : 'measurements'}</button>
      </section>}
      {visibleOptions && <section className="chat-products" aria-labelledby="sku-heading">
        <div className="chat-options-head"><h2 id="sku-heading">{categoryLabels[assessment.category]} options</h2><p>Budget {rupees.format(assessment.budgetInr)}</p></div>
        {sorted.length ? <div className="sku-grid">{sorted.map(sku => <ProductCard key={sku.id} sku={sku}
          expanded={expanded === sku.id} space={space} showDelivery={routeChoice === 'approved'} onToggle={() => setExpanded(expanded === sku.id ? null : sku.id)} />)}</div> :
          <p className="chat-note">No catalog models match these preferences.</p>}
      </section>}
      {offerRoute && <section className="chat-summary" aria-label="Optional delivery route check">
        <p>{deliveryOffer}</p>
        <div className="call-controls">
          <button type="button" onClick={() => continueRoute('approved')}>Check delivery route</button>
          <button type="button" onClick={() => continueRoute('declined')}>Skip delivery route</button>
        </div>
      </section>}
      {summary && <section className="chat-summary" aria-labelledby="summary-heading">
        <h2 id="summary-heading">Readiness summary</h2>
        <p>{result.message}</p>
        {result.models.length > 0 && <ul>{result.models.map(model => <li key={model.id}>{model.name}</li>)}</ul>}
        {assessment?.review && <p>Review request saved · {assessment.review.id.slice(0, 8)}</p>}
        {visibleOptions && sorted.length > 0 && <button type="button" onClick={() => downloadReadiness(assessment)}>Save readiness report</button>}
      </section>}
    </div>
    <div className="chat-dock">
      {error && <p className="error" role="alert">{error}</p>}
      {codePrompt && voiceConfigured && <form className="live-access-form" onSubmit={event => {
        event.preventDefault();
        if (access.trim()) startVoice(true);
      }}>
        <label>Live access code
          <input type="password" required autoComplete="off" maxLength={256}
            value={access} onChange={event => setAccess(event.target.value)} />
        </label>
        <button type="submit" className="primary" disabled={!access.trim()}>Start voice</button>
      </form>}
      <div className="call-controls">
        {voice === 'live' ? <>
          <button type="button" aria-pressed={camera === 'on'} disabled={camera === 'starting'} onClick={toggleCamera}>{camera === 'on' ? 'Camera on' : camera === 'starting' ? 'Opening camera' : 'Camera off'}</button>
          <button type="button" className="primary" aria-pressed={muted} onClick={() => {
            session.current?.mute(!muted);
            setMuted(!muted);
          }}>{muted ? 'Unmute mic' : 'Mute mic'}</button>
          <button type="button" className="end-call" onClick={endVoice}>End call</button>
        </> : ['starting', 'reconnecting'].includes(voice) ? <button type="button" onClick={() => session.current?.close()}>Cancel connection</button> :
          <>
            {voiceConfigured ? !codePrompt && <button type="button" className="primary" onClick={() => startVoice()}>Start voice</button> :
              <p className="chat-note">Live calling is unavailable here. You can still chat by typing.</p>}
            {canReadAloud() && <button type="button" aria-pressed={readReplies} onClick={toggleReadReplies}>Read typed replies aloud</button>}
            {readAloudBlocked && lastTypedReply.current && <button type="button" onClick={() => {
              setReadAloudBlocked(false);
              speakTypedReply(lastTypedReply.current);
            }}>Play last reply</button>}
          </>}
      </div>
      <form className="chat-input" aria-label="Send a message" onSubmit={submit}>
        <input aria-label="Message" placeholder="Type a message" value={input} maxLength={500} onChange={event => setInput(event.target.value)} />
        <button type="submit" disabled={!input.trim() || working}>Send</button>
      </form>
      {summary && hasMetrics && <details className="chat-timings">
        <summary>Session timings</summary>
        <dl>{summarizeMetrics(metrics.current).map(metric => <div key={metric.name}>
          <dt>{metric.label}</dt><dd>p50 {metric.p50} ms · p95 {metric.p95} ms · n={metric.count}</dd>
        </div>)}</dl>
        <button type="button" disabled={exporting} onClick={exportTimings}>Export rehearsal</button>
      </details>}
    </div>
  </main>;
}
