export function canReadAloud() {
  return typeof window.speechSynthesis?.speak === 'function' &&
    typeof window.SpeechSynthesisUtterance === 'function';
}

export function stopReading() {
  window.speechSynthesis?.cancel();
}

export function readAloud(text, onUnavailable) {
  if (!canReadAloud()) return;
  const speech = new window.SpeechSynthesisUtterance(text);
  speech.lang = 'en-IN';
  const voices = window.speechSynthesis.getVoices();
  const localVoice = voices.find(voice => voice.localService && voice.lang === speech.lang) ??
    voices.find(voice => voice.localService && /^en(?:-|$)/i.test(voice.lang));
  if (localVoice) {
    speech.voice = localVoice;
    speech.lang = localVoice.lang;
  }
  speech.onerror = ({ error }) => {
    if (error !== 'interrupted' && error !== 'canceled') onUnavailable();
  };
  stopReading();
  window.speechSynthesis.speak(speech);
}
