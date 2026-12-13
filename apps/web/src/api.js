export async function api(path, method = 'GET', body, headers = {}) {
  const response = await fetch(`/api${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) {
    const message = typeof data.detail === 'string' ? data.detail :
      data.detail?.map(item => item.msg).join('. ') || 'The request failed.';
    throw Object.assign(new Error(message), { status: response.status });
  }
  return data;
}
