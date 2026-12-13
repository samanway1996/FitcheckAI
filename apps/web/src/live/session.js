import workletUrl from './capture.worklet.js?url';

import { liveSocketUrl } from './socket';

function base64(buffer) {
  return btoa(Array.from(new Uint8Array(buffer), byte => String.fromCharCode(byte)).join(''));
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
    this.messages = Promise.resolve();
  }

  async start(getToken, context) {
    this.startedAt = performance.now();
    try {
      this.audio = new AudioContext();
      await this.audio.resume();
      if (this.closed) return;
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
        video: false,
      });
      if (this.closed) {
        this.stream.getTracks().forEach(track => track.stop());
        return;
      }
      const [credentials] = await Promise.all([getToken(), this.audio.audioWorklet.addModule(workletUrl)]);
      if (this.closed) return;
      this.model = credentials.setup.model.replace(/^models\//, '');
      this.socket = new WebSocket(liveSocketUrl(credentials.token));
      this.socket.onopen = () => this.send({ setup: credentials.setup });
      this.socket.onmessage = event => {
        this.messages = this.messages.then(async () => {
          if (this.closed) return;
          const raw = typeof event.data === 'string' ? event.data : await event.data.text();
          if (!this.closed) this.receive(JSON.parse(raw), context);
        }).catch(() => this.callbacks.onError('An invalid Live response was received.'));
      };
      this.socket.onclose = event => {
        if (!this.closed) this.callbacks.onError(`Voice connection closed (${event.code}). Reconnect or continue by typing.`);
        this.close();
      };
      this.setupTimer = setTimeout(() => {
        this.callbacks.onError('Voice is taking too long to connect. You can retry or type.');
        this.close();
      }, 12000);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  receive(message, context) {
    if (message.setupComplete) {
      clearTimeout(this.setupTimer);
      this.ready = true;
      this.callbacks.onMetric('setup', performance.now() - this.startedAt);
      this.callbacks.onStatus('live', this.model);
      this.text(context());
      this.startCapture();
    }
    if (message.goAway) {
      this.callbacks.onError('The Live session is ending. Start Live again to continue.');
      this.close();
      return;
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
      if (this.firstReply !== undefined) {
        this.callbacks.onMetric(this.usedTool ? 'firstAudioWithTool' : 'firstAudio', this.firstReply);
      }
      this.firstReply = undefined;
      this.usedTool = false;
      if (this.turnUsage) this.callbacks.onUsage(this.model, this.turnUsage);
      this.turnUsage = null;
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
        this.pendingTools.delete(call.id);
      }
    }));
    const functionResponses = responses.filter(Boolean);
    if (functionResponses.length && !this.closed) this.send({ toolResponse: { functionResponses } });
  }

  mute(value) {
    this.muted = value;
    this.stream?.getAudioTracks().forEach(track => { track.enabled = !value; });
    if (value) this.send({ realtimeInput: { audioStreamEnd: true } });
  }

  async startCamera() {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 640 } },
    });
    if (this.closed) {
      stream.getTracks().forEach(track => track.stop());
      return false;
    }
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
      if (this.ready && !this.muted && this.socket?.bufferedAmount < 128000) {
        this.send({ realtimeInput: { audio: { data: base64(data), mimeType: 'audio/pcm;rate=16000' } } });
      }
    };
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    this.frameTimer = setInterval(() => {
      const { videoWidth, videoHeight } = this.video;
      if (!this.ready || !this.camera || !videoWidth || !this.callbacks.shouldSendFrame() || this.socket.bufferedAmount > 24000) return;
      canvas.width = Math.min(videoWidth, 512);
      canvas.height = Math.round(videoHeight * canvas.width / videoWidth);
      context.drawImage(this.video, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL('image/jpeg', 0.65).split(',')[1];
      if (data) {
        this.send({ realtimeInput: { video: { data, mimeType: 'image/jpeg' } } });
        this.callbacks.onFrames(++this.frames);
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
  }

  send(payload) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(payload));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    clearInterval(this.frameTimer);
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
