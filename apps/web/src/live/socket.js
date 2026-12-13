const ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';

export function liveSocketUrl(token) {
  const url = new URL(ENDPOINT);
  url.searchParams.set('access_token', token);
  return url;
}
