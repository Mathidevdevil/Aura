// In-memory access token store
let inMemoryAccessToken: string | null = null;
let refreshPromise: Promise<any> | null = null;

export interface ApiErrorProblem {
  type?: string;
  title: string;
  status: number;
  detail: string;
  code?: string;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  detail: string;

  constructor(problem: ApiErrorProblem) {
    super(problem.detail || problem.title || 'An error occurred');
    this.name = 'ApiError';
    this.status = problem.status;
    this.code = problem.code;
    this.detail = problem.detail;
  }
}

export function setAccessToken(token: string | null) {
  inMemoryAccessToken = token;
}

export function getAccessToken(): string | null {
  return inMemoryAccessToken;
}

let onUnauthorizedCallback: (() => void) | null = null;
export function setOnUnauthorized(cb: () => void) {
  onUnauthorizedCallback = cb;
}

const API_BASE = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '') || '/api/v1';

async function parseResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let errorProblem: ApiErrorProblem;
    try {
      const data = await response.json();
      errorProblem = {
        title: data.title || response.statusText,
        status: data.status || response.status,
        detail: data.detail || data.message || 'An unexpected error occurred.',
        code: data.code || `HTTP_${response.status}`,
      };
    } catch {
      errorProblem = {
        title: response.statusText,
        status: response.status,
        detail: `Request failed with status ${response.status}`,
        code: `HTTP_${response.status}`,
      };
    }
    throw new ApiError(errorProblem);
  }

  if (response.status === 204) {
    return {} as T;
  }

  return response.json();
}

/**
 * Deduplicated refresh call so React StrictMode double-mounts or concurrent 401s
 * never send two simultaneous POST /auth/refresh requests with the same cookie
 * (which would trigger refresh-token reuse detection and revoke the session family).
 */
export function refreshSession<T = { accessToken: string; user: any }>(): Promise<T> {
  if (refreshPromise) {
    return refreshPromise as Promise<T>;
  }

  refreshPromise = (async () => {
    const refreshRes = await fetch(`${API_BASE}/auth/refresh`, {
      method: 'POST',
      headers: { 'Accept': 'application/json' },
      credentials: 'include',
    });

    const data = await parseResponse<T & { accessToken: string }>(refreshRes);
    setAccessToken(data.accessToken);
    return data;
  })().finally(() => {
    refreshPromise = null;
  });

  return refreshPromise as Promise<T>;
}

export async function request<T = any>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T> {
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const url = endpoint.startsWith('http') ? endpoint : `${API_BASE}${cleanEndpoint}`;
  
  const headers = new Headers(options.headers || {});
  headers.set('Accept', 'application/json');
  if (options.body && !(options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }

  if (inMemoryAccessToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${inMemoryAccessToken}`);
  }

  // Include credentials (cookies for refresh tokens and CSRF)
  const fetchOptions: RequestInit = {
    ...options,
    headers,
    credentials: 'include',
  };

  let response: Response;
  try {
    response = await fetch(url, fetchOptions);
  } catch (err: any) {
    throw new ApiError({
      title: 'Network Error',
      status: 0,
      detail: 'Unable to connect to the authentication server.',
      code: 'NETWORK_ERROR',
    });
  }

  // Handle 401 Unauthorized with deduplicated token refresh
  if (response.status === 401 && !endpoint.includes('/auth/refresh') && !endpoint.includes('/auth/login')) {
    try {
      const refreshData = await refreshSession<{ accessToken: string }>();
      headers.set('Authorization', `Bearer ${refreshData.accessToken}`);
      const retryRes = await fetch(url, { ...options, headers, credentials: 'include' });
      return parseResponse<T>(retryRes);
    } catch {
      setAccessToken(null);
      if (onUnauthorizedCallback) {
        onUnauthorizedCallback();
      }
      throw new ApiError({
        title: 'Session Expired',
        status: 401,
        detail: 'Your session has expired. Please sign in again.',
        code: 'AUTH_SESSION_EXPIRED',
      });
    }
  }

  return parseResponse<T>(response);
}

