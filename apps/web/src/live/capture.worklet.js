class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.phase = 0;
    this.sum = 0;
    this.count = 0;
    this.offset = 0;
    this.chunk = new ArrayBuffer(1280);
    this.view = new DataView(this.chunk);
  }

  process(inputs) {
    const samples = inputs[0]?.[0];
    if (!samples) return true;
    for (const sample of samples) {
      this.sum += sample;
      this.count += 1;
      this.phase += 16000;
      if (this.phase < sampleRate) continue;
      this.phase -= sampleRate;
      const value = Math.max(-1, Math.min(1, this.sum / this.count));
      this.sum = 0;
      this.count = 0;
      this.view.setInt16(this.offset, value < 0 ? value * 32768 : value * 32767, true);
      this.offset += 2;
      if (this.offset === this.chunk.byteLength) {
        this.port.postMessage(this.chunk, [this.chunk]);
        this.chunk = new ArrayBuffer(1280);
        this.view = new DataView(this.chunk);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor('fitcheck-capture', CaptureProcessor);
