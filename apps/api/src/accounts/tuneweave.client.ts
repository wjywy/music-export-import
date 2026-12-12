import { BadGatewayException, HttpException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { TuneWeavePlatform } from './account.types';

export const TUNEWEAVE_PROVIDER = { qishui: 'soda', kuwo: 'kuwo' } as const;
export type TuneWeaveProvider = typeof TUNEWEAVE_PROVIDER[TuneWeavePlatform];

interface CallerCredential {
  platform: string;
  value: string;
  expires_at?: string | null;
}

interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: { code?: string; retryable?: boolean; details?: { write_outcome?: string; challenge_consumed?: boolean } };
  meta?: { caller_credential?: CallerCredential };
}

export class TuneWeaveError extends HttpException {
  constructor(
    status: number,
    public readonly providerCode?: string,
    public readonly unconfirmed = false,
    public readonly challengeConsumed = false,
    public readonly retryable?: boolean,
  ) {
    super(
      unconfirmed ? '平台写入结果暂未确认，请先到目标 App 核对歌单。'
        : status === 401 ? '账号授权已失效，请重新连接。'
          : status === 429 ? '操作太频繁，请稍后再试。'
            : '平台暂时无法完成请求，请稍后再试。',
      status,
    );
  }
}

export function isCallerCredential(value: unknown): value is string {
  return typeof value === 'string' && /^twc1_[A-Za-z0-9_-]+$/.test(value);
}

@Injectable()
export class TuneWeaveClient {
  private readonly origin: string | null;
  private readonly sodaEnabled: boolean;

  constructor(config: ConfigService) {
    this.sodaEnabled = config.get<string>('TUNEWEAVE_SODA_ENABLED') === 'true';
    const endpoint = config.get<string>('TUNEWEAVE_URL')?.trim();
    if (!endpoint) {
      this.origin = null;
      return;
    }
    const url = new URL(endpoint);
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    const privateDockerService = url.origin === 'http://tuneweave:7832';
    if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:') && !privateDockerService) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('TUNEWEAVE_URL must be an HTTPS origin, a loopback HTTP origin, or http://tuneweave:7832.');
    }
    this.origin = url.origin;
  }

  available(platform: TuneWeaveProvider): boolean {
    return this.origin !== null && (platform !== 'soda' || this.sodaEnabled);
  }

  async request<T>(
    provider: TuneWeaveProvider,
    path: string,
    options: {
      body?: object;
      method?: 'GET' | 'POST' | 'PUT';
      credential?: string;
      onCredential?: (credential: string, expiresAt?: string | null) => Promise<void>;
      timeout?: number;
      write?: boolean;
    } = {},
  ): Promise<T> {
    if (!this.available(provider)) throw new ServiceUnavailableException('这个平台的账号连接暂未启用。');
    const { body, method = body ? 'POST' : 'GET', credential, timeout = 50_000 } = options;
    let response: Response;
    let result: Envelope<T>;
    try {
      response = await fetch(this.origin + path, {
        method,
        headers: {
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(credential ? { 'X-TuneWeave-Credential': credential } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeout),
        redirect: 'error',
      });
      result = await response.json() as Envelope<T>;
      if (!result || typeof result.ok !== 'boolean') throw new Error('Invalid envelope');
    } catch {
      if (options.write) throw new TuneWeaveError(502, undefined, true);
      throw new BadGatewayException('账号连接服务暂时无法响应。');
    }

    const rotation = response.headers.get('X-TuneWeave-Updated-Credential')
      ?.split(',').map((value) => value.trim()).find((value) => value.startsWith(provider + '='))
      ?.slice(provider.length + 1);
    const meta = result.meta?.caller_credential;
    const updated = rotation ?? (meta?.platform === provider ? meta.value : undefined);
    if (isCallerCredential(updated)) {
      try {
        await options.onCredential?.(updated, meta?.expires_at);
      } catch (error) {
        if (options.write) throw new TuneWeaveError(502, undefined, true);
        throw error;
      }
    }

    if (!response.ok || !result.ok || result.data === undefined) {
      const code = result.error?.code;
      const status = code === 'authentication_required' || response.status === 401 ? 401
        : response.status === 429 ? 429 : 502;
      const unconfirmed = options.write && (
        result.error?.details?.write_outcome === 'unconfirmed' || result.ok ||
        (result.error == null && response.status >= 500)
      );
      throw new TuneWeaveError(status, code, unconfirmed, result.error?.details?.challenge_consumed === true,
        result.error?.retryable);
    }
    return result.data;
  }
}
