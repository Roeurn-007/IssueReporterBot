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

export async function apiFetch(path, options = {}) {
  const token = getToken();
  const headers = { ...(options.headers || {}) };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (!(options.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });

  if (res.status === 401) {
    setToken('');
    window.dispatchEvent(new CustomEvent('auth-expired'));
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export function getAuthFileUrl(path) {
  const token = encodeURIComponent(getToken());
  return `${API_BASE}${path}${path.includes('?') ? '&' : '?'}token=${token}`;
}
