// In-memory session token storage (never written to localStorage or sessionStorage)
let sessionToken: string | null = null;
let onUnauthorizedCallback: (() => void) | null = null;

export function setSessionToken(token: string | null) {
  sessionToken = token;
}

export function getSessionToken(): string | null {
  return sessionToken;
}

export function setOnUnauthorized(cb: (() => void) | null) {
  onUnauthorizedCallback = cb;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function apiRequest<T = unknown>(
  url: string,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  if (sessionToken) {
    headers.set('Authorization', `Bearer ${sessionToken}`);
  }
  if (typeof options.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, { ...options, headers });
  const text = await res.text();
  const contentType = res.headers.get('content-type') || '';
  let data: Record<string, unknown> | null = null;
  let isJson = false;
  try {
    if (text) {
      data = JSON.parse(text) as Record<string, unknown>;
      isJson = true;
    }
  } catch {
    data = null;
  }

  if (res.status === 401 && sessionToken && onUnauthorizedCallback && !url.includes('/auth/')) {
    setSessionToken(null);
    onUnauthorizedCallback();
  }

  if (!res.ok) {
    const message =
      (data && typeof data['error'] === 'string' && data['error']) ||
      `Request failed (${res.status})`;
    throw new ApiError(message, res.status);
  }

  if (text && !isJson) {
    throw new ApiError(
      `API endpoint returned non-JSON content (${contentType || 'unknown'}). Ensure /api routes are served by the backend.`,
      res.status,
    );
  }

  return (data as unknown) as T;
}
