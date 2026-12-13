import { liveSocketUrl } from '../apps/web/src/live/socket.js';
import { loadLocalEnv } from './local-env.mjs';

loadLocalEnv();

const base = process.env.FITCHECK_LOCAL_URL || 'http://127.0.0.1:8000';

async function request(path, options) {
  const response = await fetch(new URL(path, base), { ...options, signal: AbortSignal.timeout(12000) });
  const body = await response.json();
  if (!response.ok) throw new Error(body.detail || `FitCheck API returned HTTP ${response.status}.`);
  return body;
}

function checkSocket({ token, setup }) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const socket = new WebSocket(liveSocketUrl(token));
    const timer = setTimeout(() => finish(new Error('Gemini Live setup timed out.')), 12000);

    function finish(error) {
      clearTimeout(timer);
      if (socket.readyState < WebSocket.CLOSING) socket.close();
      if (error) reject(error);
      else resolve(Math.round(performance.now() - started));
    }

    socket.addEventListener('open', () => socket.send(JSON.stringify({ setup })), { once: true });
    socket.addEventListener('message', async ({ data }) => {
      try {
        const payload = JSON.parse(typeof data === 'string' ? data : await data.text());
        if (payload.setupComplete) finish();
        else if (payload.error) finish(new Error('Gemini rejected the Live setup.'));
      } catch {
        finish(new Error('Gemini returned an unreadable setup response.'));
      }
    });
    socket.addEventListener('close', event => finish(new Error(`Gemini closed the setup connection (${event.code}).`)), { once: true });
    socket.addEventListener('error', () => finish(new Error('The Gemini Live WebSocket could not connect.')), { once: true });
  });
}

try {
  const health = await request('/api/health');
  if (!health.liveConfigured) throw new Error('Voice is not configured. Add GEMINI_API_KEY to .env and restart the API.');
  const credentials = await request('/api/live/token', {
    method: 'POST', headers: { 'X-FitCheck-Access': process.env.FITCHECK_LIVE_ACCESS_CODE || '' },
  });
  const milliseconds = await checkSocket(credentials);
  console.log(`Gemini Live setup accepted for ${credentials.setup.model} in ${milliseconds} ms (WebSocket setup only).`);
} catch (failure) {
  console.error(`Live setup check failed. ${failure.message}`);
  process.exitCode = 1;
}
