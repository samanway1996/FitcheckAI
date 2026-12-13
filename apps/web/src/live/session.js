import workletUrl from './capture.worklet.js?url';

import { liveSocketUrl } from './socket';

function base64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 8192) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  return btoa(binary);
}

const audioBacklogLimit = 48000;
const videoBacklogLimit = 12000;
const frameRefreshMs = 6500;

function changedFrame(previous, current) {
  if (!previous) return true;
  let changed = 0;
  for (let index = 0; index < current.length; index += 4) {
    const diff = Math.abs(current[index] - previous[index]) +
      Math.abs(current[index + 1] - previous[index + 1]) +
      Math.abs(current[index + 2] - previous[index + 2]);
    if (diff > 48) changed += 1;
  }
  return changed >= current.length / 4 * 0.075;
}

export class LiveSession {
  constructor(video, callbacks) {
    this.video = video;
    this.callbacks = callbacks;
    this.playing = new Set();
    this.pendingTools = new Map();
    this.inputText = '';
    this.outputText = '';
    this.nextAudio = 0;
    this.frames = 0;
    this.retryCount = 0;
    this.queuedText = [];
  }

  async start(getToken, context, authorize) {
    this.getToken = getToken;
    this.context = context;
    this.startedAt = performance.now();
    try {
      this.audio = new AudioContext();
      await Promise.all([this.audio.resume(), authorize()]);
      if (this.closed) return;
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
        video: false,
      });
      if (this.closed) {
        this.stream.getTracks().forEach(track => track.stop());
        return;
      }
      const [credentials] = await Promise.all([this.getToken(), this.audio.audioWorklet.addModule(workletUrl)]);
      if (!this.closed) this.connect(credentials);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  connect(credentials, handle) {
    this.model = credentials.setup.model.replace(/^models\//, '');
    const socket = new WebSocket(liveSocketUrl(credentials.token));
    this.socket = socket;
    let messages = Promise.resolve();
    socket.onopen = () => this.send({ setup: credentials.setup });
    socket.onmessage = event => {
      messages = messages.then(async () => {
        if (this.closed || this.socket !== socket) return;
        const raw = typeof event.data === 'string' ? event.data : await event.data.text();
        if (!this.closed && this.socket === socket) this.receive(JSON.parse(raw), handle);
      }).catch(() => {
        if (!this.closed && this.socket === socket) this.callbacks.onError('An invalid Live response was received.');
      });
    };
    socket.onclose = event => {
      if (this.closed || this.socket !== socket) return;
      if (handle && !this.ready) this.resumeHandle = null;
      if (this.connectedOnce) {
        this.reconnect();
      } else {
        this.callbacks.onError(`Voice connection closed (${event.code}). Reconnect or continue by typing.`);
        this.close();
      }
    };
    this.setupTimer = setTimeout(() => {
      if (this.closed || this.socket !== socket) return;
      if (handle) this.resumeHandle = null;
      if (this.connectedOnce) {
        this.reconnect();
      } else {
        this.callbacks.onError('Voice is taking too long to connect. You can retry or type.');
        this.close();
      }
    }, 12000);
  }

  async reconnect() {
    if (this.closed || this.reconnecting) return;
    if (++this.retryCount > 3) {
      this.callbacks.onError('Voice could not reconnect. You can retry or continue by typing.');
      this.close();
      return;
    }
    this.reconnecting = true;
    this.ready = false;
    this.goingAway = false;
    clearTimeout(this.goAwayTimer);
    clearTimeout(this.setupTimer);
    const socket = this.socket;
    this.socket = null;
    if (socket?.readyState < WebSocket.CLOSING) socket.close();
    for (const controller of this.pendingTools.values()) controller.abort();
    this.callbacks.onStatus('reconnecting');
    const handle = this.resumeHandle;
    this.lastFrame = null;
    this.startedAt = performance.now();
    try {
      const credentials = await this.getToken(handle);
      if (this.closed) return;
      this.reconnecting = false;
      this.connect(credentials, handle);
    } catch (error) {
      if (this.closed) return;
      this.reconnecting = false;
      if (handle && error.status !== 403) {
        this.resumeHandle = null;
        this.reconnect();
      } else {
        this.callbacks.onError(error.message);
        this.close();
      }
    }
  }

  receive(message, handle) {
    if (message.setupComplete) {
      clearTimeout(this.setupTimer);
      this.ready = true;
      this.connectedOnce = true;
      this.callbacks.onMetric('setup', performance.now() - this.startedAt);
      this.callbacks.onStatus('live', this.model);
      if (!handle) this.text(this.context());
      for (const text of this.queuedText.splice(0)) this.text(text);
      if (!this.capture) this.startCapture();
    }
    const update = message.sessionResumptionUpdate;
    if (update?.resumable && update.newHandle) this.resumeHandle = update.newHandle;
    if (message.goAway && !this.goingAway) {
      this.goingAway = true;
      const seconds = Number.parseFloat(message.goAway.timeLeft);
      this.goAwayTimer = setTimeout(() => this.reconnect(), Number.isFinite(seconds)
        ? Math.min(4000, Math.max(0, seconds * 1000 - 500)) : 2000);
    }

    const content = message.serverContent;
    if (message.toolCall?.functionCalls?.length) this.usedTool = true;
    if (content?.interrupted) {
      this.firstReply = undefined;
      const time = performance.now();
      this.clearAudio();
      this.callbacks.onMetric('interrupt', performance.now() - time);
      this.callbacks.onSpeaking(false);
    }
    const event = message.voiceActivity?.voiceActivityType;
    if (event === 'ACTIVITY_START') {
      this.lastSpeechEnd = undefined;
      this.firstReply = undefined;
      this.usedTool = false;
      this.lastFrame = null;
      if (!this.inputText) this.inputContext = this.callbacks.inputContext();
    }
    if (event === 'ACTIVITY_END') this.lastSpeechEnd = performance.now();
    const input = content?.inputTranscription;
    if (input?.text) {
      if (!this.inputText && this.inputContext === undefined) this.inputContext = this.callbacks.inputContext();
      this.inputText = this.appendTranscript(this.inputText, input.text);
      this.callbacks.onCaption('user', this.inputText);
    }
    if (input?.finished || content?.turnComplete) this.finishInput();
    const output = content?.outputTranscription;
    if (output?.text) {
      this.outputText = this.appendTranscript(this.outputText, output.text);
      this.callbacks.onCaption('agent', this.outputText);
    }
    if (output?.finished || content?.turnComplete || content?.interrupted) {
      if (this.outputText) this.callbacks.onReply(this.outputText.trim(), Boolean(content?.interrupted));
      this.outputText = '';
    }
    if (!content?.interrupted) {
      for (const part of content?.modelTurn?.parts ?? []) {
        if (part.inlineData?.mimeType?.startsWith('audio/pcm')) this.play(part.inlineData.data);
      }
    }
    for (const id of message.toolCallCancellation?.ids ?? []) {
      this.pendingTools.get(id)?.abort();
    }
    if (message.toolCall?.functionCalls) this.respondToTools(message.toolCall.functionCalls);

    if (message.usageMetadata) this.turnUsage = message.usageMetadata;
    if (content?.turnComplete) {
      this.retryCount = 0;
      if (this.firstReply !== undefined) {
        this.callbacks.onMetric(this.usedTool ? 'firstAudioWithTool' : 'firstAudio', this.firstReply);
      }
      this.firstReply = undefined;
      this.usedTool = false;
      if (this.turnUsage) this.callbacks.onUsage(this.model, this.turnUsage);
      this.turnUsage = null;
      if (this.goingAway) this.reconnect();
    }
  }

  appendTranscript(previous, text) {
    return (text.startsWith(previous) ? text : previous + text).slice(-2000);
  }

  finishInput() {
    const text = this.inputText.trim();
    const context = this.inputContext;
    this.inputText = '';
    this.inputContext = undefined;
    if (text) this.callbacks.onUtterance(text, context);
  }

  async respondToTools(calls) {
    const socket = this.socket;
    const responses = await Promise.all(calls.map(async call => {
      const controller = new AbortController();
      const started = performance.now();
      this.pendingTools.set(call.id, controller);
      try {
        const response = await this.callbacks.onTool(call, controller.signal);
        if (controller.signal.aborted) return null;
        this.callbacks.onMetric('tool', performance.now() - started);
        return { id: call.id, name: call.name, response };
      } catch {
        return controller.signal.aborted ? null : {
          id: call.id, name: call.name, response: { error: 'The app could not run that request.' },
        };
      } finally {
        if (this.pendingTools.get(call.id) === controller) this.pendingTools.delete(call.id);
      }
    }));
    const functionResponses = responses.filter(Boolean);
    if (functionResponses.length && this.ready && this.socket === socket) this.send({ toolResponse: { functionResponses } });
  }

  mute(value) {
    this.muted = value;
    this.stream?.getAudioTracks().forEach(track => { track.enabled = !value; });
    if (value) this.send({ realtimeInput: { audioStreamEnd: true } });
  }

  async startCamera() {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 640 }, frameRate: { ideal: 12, max: 20 } },
    });
    if (this.closed) {
      stream.getTracks().forEach(track => track.stop());
      return false;
    }
    this.lastFrame = null;
    this.camera = stream;
    this.video.srcObject = stream;
    return true;
  }

  stopCamera() {
    this.camera?.getTracks().forEach(track => track.stop());
    this.camera = null;
    this.video.srcObject = null;
  }

  startCapture() {
    this.input = this.audio.createMediaStreamSource(this.stream);
    this.capture = new AudioWorkletNode(this.audio, 'fitcheck-capture');
    this.input.connect(this.capture).connect(this.audio.destination);
    this.capture.port.onmessage = ({ data }) => {
      if (this.ready && !this.muted && this.socket?.bufferedAmount < audioBacklogLimit) {
        this.send({ realtimeInput: { audio: { data: base64(data), mimeType: 'audio/pcm;rate=16000' } } });
      }
    };
    const canvas = document.createElement('canvas');
    const sample = document.createElement('canvas');
    sample.width = 24;
    sample.height = 18;
    const sampleContext = sample.getContext('2d', { willReadFrequently: true });
    const context = canvas.getContext('2d');
    this.frameTimer = setInterval(async () => {
      const { videoWidth, videoHeight } = this.video;
      const camera = this.camera;
      const socket = this.socket;
      const eligible = () => this.ready && this.camera === camera && this.socket === socket &&
        socket?.bufferedAmount < videoBacklogLimit && this.callbacks.shouldSendFrame();
      if (!camera || !videoWidth || this.encodingFrame || !eligible()) return;

      const now = performance.now();
      let pixels;
      if (!this.callbacks.fixedFrames) {
        sampleContext.drawImage(this.video, 0, 0, sample.width, sample.height);
        pixels = sampleContext.getImageData(0, 0, sample.width, sample.height).data;
        if (now - this.lastFrameAt < frameRefreshMs && !changedFrame(this.lastFrame, pixels)) return;
      }

      this.encodingFrame = true;
      try {
        const scale = Math.min(512 / Math.max(videoWidth, videoHeight), 1);
        canvas.width = Math.round(videoWidth * scale);
        canvas.height = Math.round(videoHeight * scale);
        context.drawImage(this.video, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.61));
        const buffer = await blob?.arrayBuffer();
        if (!buffer || !eligible()) return;
        this.send({ realtimeInput: { video: { data: base64(buffer), mimeType: 'image/jpeg' } } });
        this.lastFrame = pixels;
        this.lastFrameAt = now;
        this.callbacks.onFrames(++this.frames);
      } catch {
        // The camera may switch or stop while a frame is being encoded.
      } finally {
        this.encodingFrame = false;
      }
    }, 1000);
  }

  play(data) {
    const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
    const view = new DataView(bytes.buffer);
    const length = Math.floor(view.byteLength / 2);
    if (!length) return;
    const buffer = this.audio.createBuffer(1, length, 24000);
    const samples = buffer.getChannelData(0);
    for (let index = 0; index < length; index += 1) {
      samples[index] = view.getInt16(index * 2, true) / 32768;
    }
    const source = this.audio.createBufferSource();
    source.buffer = buffer;
    source.connect(this.audio.destination);
    const at = Math.max(this.audio.currentTime + 0.02, this.nextAudio);
    source.start(at);
    this.nextAudio = at + buffer.duration;
    if (!this.playing.size) this.callbacks.onSpeaking(true);
    this.playing.add(source);
    source.onended = () => {
      this.playing.delete(source);
      if (!this.playing.size) this.callbacks.onSpeaking(false);
      source.disconnect();
    };
    if (this.lastSpeechEnd !== undefined) {
      this.firstReply = performance.now() - this.lastSpeechEnd +
        (at - this.audio.currentTime) * 1000 + (this.audio.outputLatency || 0) * 1000;
      this.lastSpeechEnd = undefined;
    }
  }

  clearAudio() {
    for (const source of this.playing) source.stop();
    this.playing.clear();
    this.nextAudio = 0;
  }

  text(text) {
    if (this.ready) this.send({ realtimeInput: { text } });
    else if (this.connectedOnce && !this.closed) this.queuedText = [...this.queuedText.slice(-7), text];
  }

  send(payload) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(payload));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    clearInterval(this.frameTimer);
    clearTimeout(this.goAwayTimer);
    clearTimeout(this.setupTimer);
    this.clearAudio();
    if (this.socket && this.socket.readyState < WebSocket.CLOSING) this.socket.close();
    this.capture?.disconnect();
    this.input?.disconnect();
    this.stream?.getTracks().forEach(track => track.stop());
    this.stopCamera();
    for (const controller of this.pendingTools.values()) controller.abort();
    this.audio?.close().catch(() => {});
    this.callbacks.onStatus('idle');
  }
}
