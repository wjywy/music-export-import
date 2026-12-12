import { createHash } from 'node:crypto';

interface QQResponse {
  status: number;
  body: Record<string, unknown>;
  setCookie: string | null;
}

interface QQEnv {
  QQ_SESSION_SECRET: string;
  QQ_PTLOGIN_HTTP_ENABLED: string;
}

interface QQServerless {
  handleRequest(request: Request, env?: QQEnv): Promise<Response>;
}

// The package uses an exports map that this CommonJS tsconfig cannot resolve.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const qqServerless = require('@yakult-green-tea/qq-music-api/serverless') as QQServerless;

export async function callQQ(
  path: string,
  init?: RequestInit,
  token?: string,
): Promise<QQResponse> {
  const headers = new Headers(init?.headers);
  if (token) headers.set('x-qq-session', token);
  const request = new Request(`http://dukou.local${path}`, {
    ...init,
    headers,
  });
  const response = await qqServerless.handleRequest(request, env());
  const text = await response.text();
  let body: Record<string, unknown> = {};
  if (text) {
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      body = { message: text.slice(0, 200) };
    }
  }
  return {
    status: response.status,
    body,
    setCookie: response.headers.get('set-cookie'),
  };
}

function env(): QQEnv {
  const base =
    process.env.QQ_SESSION_SECRET?.trim() ||
    process.env.CREDENTIALS_SECRET?.trim() ||
    process.env.JWT_SECRET?.trim() ||
    'dukou-development-secret';
  return {
    QQ_SESSION_SECRET: createHash('sha256').update(base).digest('hex'),
    QQ_PTLOGIN_HTTP_ENABLED: '1',
  };
}

export function searchQQCatalog(query: string, limit: number, token?: string): Promise<QQResponse> {
  // The Lite catalog accepts at most 60 UTF-16 code units. Do not split a surrogate pair.
  const keyword = query.trim().slice(0, 60).replace(/[\uD800-\uDBFF]$/, '');
  const params = new URLSearchParams({ keyword, type: 'song', limit: String(Math.min(20, limit)) });
  return callQQ('/search?' + params, undefined, token);
}
