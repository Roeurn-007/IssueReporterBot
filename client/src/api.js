const API_BASE = '/api';

export function getToken() {
  return localStorage.getItem('issue_tracker_token') || '';
}

export function setToken(token) {
  if (token) {
    localStorage.setItem('issue_tracker_token', token);
  } else {
    localStorage.removeItem('issue_tracker_token');
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function apiFetch(path, options = {}) {
  const { maxRetries: retryOverride, ...requestOptions } = options;
  const token = getToken();
  const headers = { ...(requestOptions.headers || {}) };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (!(requestOptions.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  const method = String(requestOptions.method || 'GET').toUpperCase();
  const maxRetries = Number.isInteger(retryOverride)
    ? Math.max(0, retryOverride)
    : method === 'GET' ? 2 : 0;
  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const res = await fetch(`${API_BASE}${path}`, {
        ...requestOptions,
        headers,
      });

      if (res.status === 401) {
        setToken('');
        window.dispatchEvent(new CustomEvent('auth-expired'));
      }

      if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < maxRetries) {
        await sleep(2000 * (attempt + 1));
        continue;
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Request failed (${res.status})`);
      }
      return data;
    } catch (err) {
      lastError = err;
      const isNetworkWakeError = err instanceof TypeError;
      if (isNetworkWakeError && attempt < maxRetries) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }

  throw lastError || new Error('Request failed');
}

export function getAuthFileUrl(path) {
  const token = encodeURIComponent(getToken());
  return `${API_BASE}${path}${path.includes('?') ? '&' : '?'}token=${token}`;
}
