import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { api } from '../api';
import { LiveSession } from '../live/session';
import { summarizeMetrics } from '../live/metrics';
import { canReadAloud, readAloud, stopReading } from '../live/read-aloud';
import { categoryLabels, evidenceLabel, fields, formFactors, interpret, isAffirmative, isRejection, nextQuestion, validEvidence } from './intent';
import { exactPlacement, PlacementPreview } from './PlacementPreview';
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

function ProductSpecs({ sku }) {
  return <dl className="sku-specs">
    <div><dt>Size (W × D × H)</dt><dd>{dimensions(sku.productMm)}</dd></div>
    <div><dt>Installation space</dt><dd>{dimensions(sku.placementMm)}</dd></div>
    <div><dt>Packaged size</dt><dd>{dimensions(sku.packagedMm)}</dd></div>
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

function ProductCard({ sku, expanded, onToggle, space }) {
  const doorway = sku.checks.find(check => check.field === 'doorway');
  const boundary = doorway.requiredMm == null ? null : doorway.requiredMm / 10;
  const range = doorway.boundsMm?.map(mm => mm / 10);
  const measured = range && (range[0] === range[1] ? range[0] : range.join('–'));
  const doorwayStatus = { PASS: 'Doorway passes', FAIL: 'Doorway fails', PENDING: 'Doorway pending' };
  const next = sku.checks.find(check => check.field === 'lift' && check.status === 'PENDING') ??
    sku.checks.find(check => check.status === 'PENDING');
  return <article className="sku-card">
    <button type="button" className="sku-toggle" aria-expanded={expanded} aria-label={`Details for ${sku.name}`} onClick={onToggle}>
      <span><strong>{sku.name}</strong><span className="sku-capacity">{capacityLabel(sku)} · {styleLabel(sku)}{sku.market && ` · ${sku.market} model`} · {sku.price == null ? 'Price unverified' : rupees.format(sku.price)}</span></span>
      <span className="sku-chevron" aria-hidden="true">{expanded ? '−' : '+'}</span>
    </button>
    <div className="sku-status">
      <span className={statusClass(doorway.status)}>{doorwayStatus[doorway.status]}</span>
      <span className={statusClass(sku.status)}>Overall {statusText[sku.status].toLowerCase()}</span>
    </div>
    <p className="sku-reason">{boundary == null ? 'Packaged doorway requirement unverified' : measured ? `Needs ${boundary} cm · measured ${measured} cm` : `Needs ${boundary} cm of clear doorway width`}</p>
    {sku.status === 'PENDING' && doorway.status !== 'PENDING' && next && <p className="sku-reason">Still to check · {next.label}</p>}
    {expanded && <>
      <ProductSpecs sku={sku} />
      <p className="sku-reason">{sku.sourceUrl ? <a href={sku.sourceUrl} target="_blank" rel="noreferrer">{sku.source}</a> : sku.source}
        {sku.installationSourceUrl && <> · <a href={sku.installationSourceUrl} target="_blank" rel="noreferrer">Installation manual</a></>}
      </p>
      {space && <PlacementPreview sku={sku} space={space} />}
      <ul className="sku-checks">
        {sku.checks.slice(0, 3).map(check => <li key={check.field}>
          <span>{check.label}{checkLimit(check) && <small>{checkLimit(check)}</small>}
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
  const [showOptions, setShowOptions] = useState(false);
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

  useEffect(() => () => {
    session.current?.close();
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

  function propose(evidence) {
    if (!validEvidence(evidence, assessmentRef.current)) return { error: 'Ask for a valid value and unit.' };
    const next = { id: crypto.randomUUID(), evidence, voiceArmed: false };
    updateProposal(next);
    return { status: 'awaiting_explicit_confirmation', label: fields[evidence.field], value: evidenceLabel(evidence) };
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

  function shortlist(state = assessmentRef.current, field) {
    if (!state) return null;
    const products = [...state.products].sort(compareProducts);
    if (field && expanded) products.sort((left, right) => Number(right.id === expanded) - Number(left.id === expanded));
    return {
      category: state.category, budget: state.budgetInr,
      next: state.nextCheck?.field, count: products.length,
      models: products.slice(0, 4).map(sku => {
        const check = field && sku.checks.find(check => check.field === field);
        return {
          id: sku.id, name: sku.name, type: sku.formFactor, price: sku.price, status: sku.status,
          ...(check && { check: { field, status: check.status, min: check.requiredMm, max: check.maximumMm } }),
        };
      }),
    };
  }

  async function updatePreferences(preferences) {
    await ensureAssessment(preferences);
    const updated = await mutate('/preferences', 'PATCH', preferences);
    setShowOptions(true);
    return updated;
  }

  function openProduct(state, name) {
    const normalize = value => value.toLowerCase().replace(/[^a-z0-9.]/g, '');
    const requested = normalize(name);
    const match = requested && state.products.find(sku => [sku.id, sku.name, String(sku.capacityL ?? sku.capacityKg ?? sku.placeSettings)]
      .some(value => normalize(value) === requested));
    if (match) {
      setShowOptions(true);
      setExpanded(match.id);
    }
    return match;
  }

  async function confirmProposal(proposalId) {
    const current = pending.current;
    if (!current || current.id !== proposalId) return null;
    const updated = await mutate('/confirm', 'POST', { evidence: current.evidence });
    if (pending.current?.id === proposalId) updateProposal(null);
    setShowOptions(true);
    return { updated, evidence: current.evidence };
  }

  function savedReply({ updated, evidence }) {
    const checks = updated.products.flatMap(sku => {
      const check = sku.checks.find(item => item.field === evidence.field);
      return check ? [{ name: sku.name, ...check }] : [];
    });
    const saved = `I saved ${evidenceLabel(evidence)}.`;
    const result = checks.slice(0, 3).map(check => `${check.name} is ${statusText[check.status].toLowerCase()}`).join(', ');
    const isInstallCheck = checks.some(check => check.group === 'Install');
    const outcome = isInstallCheck && result ? ` For ${fields[evidence.field].toLowerCase()}, ${result}.` : '';
    if (checks.some(check => check.boundsMm?.[0] !== check.boundsMm?.[1] && check.status === 'PENDING' && (check.requiredMm != null || check.maximumMm != null))) {
      return `${saved}${outcome} The range crosses a model’s limit. Can you confirm a narrower measurement?`;
    }
    return `${saved}${outcome} ${nextQuestion(updated)}`;
  }

  function onUtterance(text, proposalId) {
    setPartial(previous => ({ ...previous, user: '' }));
    log('user', text);
    if (!proposalId || pending.current?.id !== proposalId) return;
    if (isRejection(text)) {
      updateProposal(null);
      return;
    }
    if (!isAffirmative(text)) return;
    const source = session.current;
    serialize(async () => {
      const result = await confirmProposal(proposalId);
      if (!result) return;
      log('system', `Confirmed ${fields[result.evidence.field].toLowerCase()} · ${evidenceLabel(result.evidence)}`);
      if (source && source === session.current && !source.closed) {
        source.text(`App update after explicit spoken confirmation. New rule results: ${JSON.stringify(shortlist(result.updated, result.evidence.field))}. Read back the outcome briefly and ask for the next useful check.`);
      }
    }).catch(failure => setError(failure.message));
  }

  async function onTool(call, signal) {
    if (signal.aborted) return { status: 'cancelled' };
    const args = call.args ?? {};
    if (call.name === 'propose_measurement' || call.name === 'propose_observation') return propose(args);
    return serialize(async () => {
      if (signal.aborted) return { status: 'cancelled' };
      const state = await ensureAssessment();
      if (signal.aborted) return { status: 'cancelled' };
      switch (call.name) {
        case 'get_assessment':
          setShowOptions(true);
          return shortlist(state);
        case 'update_preferences': {
          const preferences = {};
          if (Number.isInteger(args.budget_inr) && args.budget_inr > 0 && args.budget_inr <= 10000000) preferences.budget_inr = args.budget_inr;
          if (typeof args.requires_lift === 'boolean') preferences.requires_lift = args.requires_lift;
          if (Object.hasOwn(categoryLabels, args.category)) preferences.category = args.category;
          if (['single', 'double', 'side-by-side', 'french', 'multi-door', 'any'].includes(args.door_style)) preferences.door_style = args.door_style;
          if (formFactors[preferences.category ?? state.category]?.includes(args.form_factor)) {
            preferences.form_factor = args.form_factor;
          }
          const updated = Object.keys(preferences).length ? await updatePreferences(preferences) : state;
          return shortlist(updated);
        }
        case 'show_product':
          return openProduct(state, String(args.sku ?? '')) ?? {
            error: 'No matching SKU. Use a model ID from the visible catalog.',
          };
        case 'skip_check': {
          const field = pending.current?.evidence.field ?? state.nextCheck?.field;
          if (!field) return shortlist(state);
          updateProposal(null);
          setShowOptions(true);
          if (field === 'lift') {
            setExpanded(null);
            setSummary(true);
          }
          return shortlist(await mutate(`/skip/${field}`, 'POST', {}));
        }
        case 'show_summary':
          setExpanded(null);
          setSummary(true);
          setShowOptions(true);
          return shortlist(state);
        case 'request_review':
          setSummary(true);
          return shortlist(await mutate('/review', 'POST'));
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
          setPartial({});
          setSpeaking(false);
          setMuted(false);
          setCamera('off');
        }
      },
      onCaption: (role, text) => setPartial(previous => ({ ...previous, [role]: text })),
      onReply: (text, interrupted) => {
        if (pending.current && !interrupted) pending.current.voiceArmed = true;
        setPartial(previous => ({ ...previous, agent: '' }));
        log('agent', text);
      },
      onSpeaking: setSpeaking,
      inputContext: () => pending.current?.voiceArmed ? pending.current.id : null,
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
        const { evidence } = pending.current;
        return `Resume in the user's language. Reconfirm ${fields[evidence.field]}: ${evidenceLabel(evidence)}. Do not assume it is saved.`;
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
    setShowOptions(true);
  }

  async function handleTyped(text) {
    const intent = interpret(text, assessmentRef.current, pending.current);
    if (intent.kind === 'confirm') {
      const result = await confirmProposal(pending.current?.id);
      if (result) replyByText(savedReply(result));
      return;
    }
    if (intent.kind === 'reject') {
      const field = pending.current?.evidence.field;
      updateProposal(null);
      replyByText(`What is the correct ${fields[field].toLowerCase()}?`);
      return;
    }
    if (intent.kind === 'measurement') {
      if (intent.category) await updatePreferences({ category: intent.category });
      const result = propose(intent.evidence);
      replyByText(result.error ?? `I heard ${result.value} for ${result.label.toLowerCase()}. Is that right?`);
      return;
    }
    if (intent.kind === 'preferences') {
      const updated = await updatePreferences(intent.preferences);
      replyByText(nextQuestion(updated));
      return;
    }
    if (intent.kind === 'clarify') {
      replyByText(pending.current ? 'Say yes to confirm, or give the corrected measurement with its unit.' :
        assessmentRef.current ? nextQuestion(assessmentRef.current) :
          'Tell me your budget, or a doorway measurement such as “75 to 80 cm”.');
      return;
    }
    const state = await ensureAssessment();
    if (intent.kind === 'product') {
      const item = openProduct(state, intent.sku);
      if (!item) {
        replyByText('That model is outside the current shortlist.');
        return;
      }
      replyByText(`${item.name} is ${dimensions(item.productMm)} (width × depth × height). Overall readiness is ${statusText[item.status].toLowerCase()}.`);
    } else if (intent.kind === 'skip') {
      const updated = await mutate(`/skip/${intent.field}`, 'POST', {});
      updateProposal(null);
      setShowOptions(true);
      if (intent.field === 'lift') {
        setExpanded(null);
        setSummary(true);
      }
      replyByText(`I’ll leave ${fields[intent.field].toLowerCase()} pending. ${nextQuestion(updated)}`);
    } else if (intent.kind === 'review') {
      await mutate('/review', 'POST');
      setSummary(true);
      replyByText('I saved the staff review request with the checks still pending.');
    } else if (intent.kind === 'summary') {
      endVoice();
      replyByText('Here is the current readiness summary.');
    } else {
      setShowOptions(true);
      replyByText(nextQuestion(state));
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
      if (isAffirmative(text) && proposalId) {
        serialize(async () => {
          const result = await confirmProposal(proposalId);
          if (result) {
            log('system', `Confirmed ${fields[result.evidence.field].toLowerCase()} · ${evidenceLabel(result.evidence)}`);
            live.text(`The customer confirmed by typing. Current rule results: ${JSON.stringify(shortlist(result.updated, result.evidence.field))}. Explain briefly and continue.`);
          }
        }).catch(failure => setError(failure.message));
      } else {
        live.text(text);
      }
      return;
    }
    stopReading();
    setWorking(true);
    serialize(() => handleTyped(text)).catch(failure => setError(failure.message)).finally(() => setWorking(false));
  }

  const visibleOptions = assessment && showOptions;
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
      {proposal && <section className="measurement-receipt" aria-label="Measurement to confirm">
        <p>{fields[proposal.evidence.field]}</p><strong>{evidenceLabel(proposal.evidence)}</strong>
        <p>Say or type “yes” to confirm, or give a correction.</p>
      </section>}
      {visibleOptions && <section className="chat-products" aria-labelledby="sku-heading">
        <div className="chat-options-head"><h2 id="sku-heading">{categoryLabels[assessment.category]} options</h2><p>Budget {rupees.format(assessment.budgetInr)}</p></div>
        {sorted.length ? <div className="sku-grid">{sorted.map(sku => <ProductCard key={sku.id} sku={sku}
          expanded={expanded === sku.id} space={space} onToggle={() => setExpanded(expanded === sku.id ? null : sku.id)} />)}</div> :
          <p className="chat-note">No catalog models match these preferences.</p>}
      </section>}
      {summary && <section className="chat-summary" aria-labelledby="summary-heading">
        <h2 id="summary-heading">Readiness summary</h2>
        <p>{assessment?.products.length ? 'The options above show what passed, failed, and still needs checking.' :
          'Share a measurement to start checking delivery readiness.'}</p>
        {assessment?.review && <p>Review request saved · {assessment.review.id.slice(0, 8)}</p>}
        {assessment?.products.length > 0 && <button type="button" onClick={() => downloadReadiness(assessment)}>Save readiness report</button>}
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
