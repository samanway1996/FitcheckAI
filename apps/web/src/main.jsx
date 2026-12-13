import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { api } from './api';
import { Conversation } from './conversation/Conversation';
import './styles.css';

const rupees = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const initialEconomics = {
  attempts_per_order: 1.25, attempt_cost_inr: 8, review_percent: 5, review_cost_inr: 100,
  baseline_percent: 4, projected_percent: 2.5, incident_cost_inr: 1600,
};
const economicsLabels = {
  attempts_per_order: 'Assessment attempts / order', attempt_cost_inr: 'Cost / attempt (₹)',
  review_percent: 'Orders reviewed (%)', review_cost_inr: 'Cost / review (₹)',
  baseline_percent: 'Baseline incident rate (%)', projected_percent: 'Projected incident rate (%)',
  incident_cost_inr: 'Cost / incident (₹)',
};
function Economics({ cost }) {
  const [inputs, setInputs] = useState(initialEconomics);
  const [projection, setProjection] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      const values = Object.fromEntries(Object.entries(inputs).map(([key, value]) => [key, Number(value)]));
      api('/economics', 'POST', values).then(result => {
        if (current) { setProjection(result); setError(''); }
      }).catch(failure => {
        if (current) { setProjection(null); setError(failure.message); }
      });
    }, 150);
    return () => { current = false; clearTimeout(timer); };
  }, [inputs]);

  return <section className="panel economics" aria-labelledby="economics-title">
    <div className="section-head"><div><h2 id="economics-title">Per-order economics</h2><p>Illustrative retailer scenario</p></div></div>
    {projection && <div className="economics-metrics">
      <div><span>Screening cost</span><strong>{rupees.format(projection.costPerOrder)}</strong></div>
      <div><span>Expected savings</span><strong>{rupees.format(projection.savingsPerOrder)}</strong></div>
      <div><span>Expected net</span><strong>{rupees.format(projection.netPerOrder)}</strong></div>
      <div><span>Break-even reduction</span><strong>{projection.breakEvenPoints === null ? '—' : `${projection.breakEvenPoints.toFixed(2)} pp`}</strong></div>
    </div>}
    {error && <p role="alert">{error}</p>}
    <p className="usage">This assessment’s Gemini cost estimate: {cost?.estimatedUsd == null ? 'Awaiting priced Live usage' :
      `US$${cost.estimatedUsd.toFixed(4)}${cost.estimatedInr == null ? '' : ` (≈ ${rupees.format(cost.estimatedInr)})`} across ${cost.pricedTurns} priced turns`}
      {cost?.unpricedTurns > 0 && ` · ${cost.unpricedTurns} unpriced turns`}</p>
    <details><summary>Edit scenario assumptions</summary><div className="assumptions">
      {Object.entries(economicsLabels).map(([key, label]) => <label key={key}>{label}<input type="number" min="0" max={key.endsWith('percent') ? 100 : undefined} step="any" value={inputs[key]} onChange={event => setInputs({ ...inputs, [key]: event.target.value })} /></label>)}
    </div></details>
  </section>;
}

function Brand() {
  return <span className="brand"><span aria-hidden="true">✓</span> FitCheck <b>AI</b></span>;
}

function Landing({ headingRef, onStart }) {
  return <div className="landing">
    <header className="landing-header"><Brand /></header>
    <main className="landing-main">
      <div className="landing-copy">
        <h1 ref={headingRef} tabIndex={-1}>Will it fit<br />your home?</h1>
        <p>Talk through the space, delivery route, and installation. FitCheck helps you compare appliances before you order.</p>
        <a className="landing-start" href="#chat" onClick={onStart}>Start chat <span aria-hidden="true">→</span></a>
      </div>
    </main>
  </div>;
}

function Retailer({ headingRef }) {
  const [cost, setCost] = useState(null);
  useEffect(() => {
    let active = true;
    let id;
    try { id = localStorage.getItem('fitcheck-assessment'); } catch { /* storage unavailable */ }
    if (id) api(`/assessments/${id}/cost`).then(value => {
      if (active) setCost(value);
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  return <>
    <header className="topbar"><a className="home-link" href="#" aria-label="FitCheck home"><Brand /></a></header>
    <main className="retailer"><h1 ref={headingRef} tabIndex={-1}>Retailer view</h1><Economics cost={cost} /></main>
  </>;
}

function Site() {
  const [route, setRoute] = useState(() => window.location.hash);
  const [liveHealth, setLiveHealth] = useState(null);
  const heading = useRef(null);
  const start = useRef(null);
  const previousView = useRef(route);

  useEffect(() => {
    let active = true;
    api('/health').then(data => {
      if (active) setLiveHealth(data);
    }).catch(() => { if (active) setLiveHealth({ liveConfigured: false }); });
    const onNavigation = () => setRoute(window.location.hash);
    window.addEventListener('hashchange', onNavigation);
    window.addEventListener('popstate', onNavigation);
    return () => {
      active = false;
      window.removeEventListener('hashchange', onNavigation);
      window.removeEventListener('popstate', onNavigation);
    };
  }, []);

  useEffect(() => {
    if (previousView.current === route) return;
    previousView.current = route;
    window.scrollTo(0, 0);
    heading.current?.focus({ preventScroll: true });
  }, [route]);

  function openChat(event) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    window.history.pushState(null, '', '#chat');
    flushSync(() => setRoute('#chat'));
    start.current?.start();
  }

  if (route === '#chat') return <Conversation headingRef={heading} startRef={start} voiceConfigured={liveHealth?.liveConfigured} accessCodeRequired={liveHealth?.accessCodeRequired} />;
  if (route === '#retailer') return <Retailer headingRef={heading} />;
  return <Landing headingRef={heading} onStart={openChat} />;
}

createRoot(document.getElementById('root')).render(<Site />);
