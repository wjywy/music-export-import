import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight } from './Icons';
import { NeteaseQrImage } from './NeteaseQrImage';
import { Dialog } from './Dialog';
import { Loading } from './Loading';
import { PushProgress } from './PushProgress';
import { TransferTrackIssues } from './TransferTrackIssues';
import { QishuiQrVerification } from './QishuiQrVerification';
import { useToast } from '../context/ToastContext';
import { ACCOUNT_QR_TIMEOUT_SECONDS, ApiError, api } from '../lib/api';
import { platformName } from '../lib/platforms';
import {
  authorizeAppleMusic,
  preloadAppleMusic,
} from '../lib/musickit';
import type {
  AccountQr,
  AccountQrStatus,
  AppleImportLinks,
  Platform,
  PushResult,
  PushProgress as Progress,
  QishuiVerificationAction,
  Track,
  TrackIssue,
  TransferTarget,
} from '../lib/types';

const TARGETS: { value: TransferTarget; label: string; monogram: string }[] = [
  { value: 'qq', label: 'QQ 音乐', monogram: 'Q' },
  { value: 'netease', label: '网易云音乐', monogram: '网' },
  { value: 'apple', label: 'Apple Music', monogram: 'A' },
  { value: 'kugou', label: '酷狗音乐', monogram: '酷' },
  { value: 'qishui', label: '汽水音乐', monogram: '汽' },
  { value: 'kuwo', label: '酷我音乐', monogram: '我' },
];


const TUNEMYMUSIC_URL = 'https://www.tunemymusic.com/';
const TUNEMYMUSIC_FREE_LIMIT = 500;

function csvCell(value: string | null | undefined): string {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

function safeFileName(title: string): string {
  return (
    title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80).trim() || 'playlist'
  );
}

function downloadFile(name: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function downloadTracks(
  items: Track[],
  title: string,
  format: 'txt' | 'csv',
  start = 0,
  end = items.length,
): void {
  const slice = items.slice(start, end);
  const base = safeFileName(title);
  const range =
    start > 0 || end < items.length ? `-${start + 1}-${end}` : '';
  if (format === 'csv') {
    const rows = [
      ['Song', 'Artist', 'Album'],
      ...slice.map((item) => [item.title, item.artist, item.album ?? '']),
    ];
    const csv = rows
      .map((row) => row.map((cell) => csvCell(cell)).join(','))
      .join('\r\n');
    downloadFile(
      `${base}${range}.csv`,
      `\ufeff${csv}\r\n`,
      'text/csv;charset=utf-8',
    );
    return;
  }

  const lines = slice.map((item) =>
    item.artist ? `${item.title} - ${item.artist}` : item.title,
  );
  downloadFile(
    `${base}${range}.txt`,
    `${lines.join('\n')}\n`,
    'text/plain;charset=utf-8',
  );
}

interface Props {
  open: boolean;
  playlistId: string;
  title: string;
  sourcePlatform: Platform | null;
  onClose: () => void;
}

export function TransferDialog({
  open,
  playlistId,
  title,
  sourcePlatform,
  onClose,
}: Props) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [target, setTarget] = useState<TransferTarget>('qq');
  const [qr, setQr] = useState<AccountQr | null>(null);
  const [qrState, setQrState] = useState<AccountQrStatus['status'] | 'idle' | 'generating'>('idle');
  const qrRequest = useRef(0);
  const [qrVerification, setQrVerification] = useState<AccountQrStatus['verification']>();
  const [verificationBusy, setVerificationBusy] = useState(false);
  const [resendAt, setResendAt] = useState(0);
  const [oauthBusy, setOAuthBusy] = useState(false);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [cookieOpen, setCookieOpen] = useState(false);
  const [cookieInput, setCookieInput] = useState('');
  const [cookieBusy, setCookieBusy] = useState(false);
  const [cookieError, setCookieError] = useState<string | null>(null);
  const [smsPhone, setSmsPhone] = useState('');
  const [smsCode, setSmsCode] = useState('');
  const [smsKey, setSmsKey] = useState<string | null>(null);
  const [smsBusy, setSmsBusy] = useState(false);
  const [allowAccountCreation, setAllowAccountCreation] = useState(false);
  const [confirmPublic, setConfirmPublic] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [pushProgress, setPushProgress] = useState<Progress | null>(null);
  const pushRequest = useRef<AbortController | null>(null);
  const transferResults = useRef(new Map<string, { result: PushResult; progress: Progress }>());
  const [matching, setMatching] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [appleConnecting, setAppleConnecting] = useState(false);
  const [pushResult, setPushResult] = useState<PushResult | null>(null);
  const [importLinks, setImportLinks] = useState<AppleImportLinks | null>(null);
  const [creatingLinks, setCreatingLinks] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);

  const isApple = target === 'apple';
  const isTuneWeaveTarget = target === 'qishui' || target === 'kuwo';

  useEffect(() => {
    if (!open || disconnecting || pushRequest.current || transferResults.current.has(`${playlistId}:${target}`)) return;
    setTarget(sourcePlatform === 'qq' ? 'netease' : 'qq');
  }, [open, sourcePlatform]);

  useEffect(() => {
    if (pushRequest.current) return;
    setQr(null);
    setQrState('idle');
    setQrVerification(undefined);
    setVerificationBusy(false);
    setAccountError(null);
    setCookieOpen(false);
    setCookieInput('');
    setCookieError(null);
    setSmsPhone('');
    setSmsCode('');
    setSmsKey(null);
    setSmsBusy(false);
    setAllowAccountCreation(false);
    setConfirmPublic(false);
    const pending = transferResults.current.get(`${playlistId}:${target}`);
    setPushResult(pending?.result ?? null);
    setPushProgress(pending?.progress ?? null);
    setMatching(false);
    setAppleConnecting(false);
    setImportLinks(null);
    setCreatingLinks(false);
    setLinkError(null);
    return () => { qrRequest.current += 1; };
  }, [open, target, playlistId]);

  useEffect(() => () => pushRequest.current?.abort(), []);

  const playlist = useQuery({
    queryKey: ['playlist', playlistId],
    queryFn: () => api.playlist(playlistId),
    enabled: open,
    staleTime: 30_000,
    retry: false,
  });

  const accounts = useQuery({
    queryKey: ['accounts'],
    queryFn: api.accounts,
    enabled: !isApple,
    staleTime: 15_000,
    retry: false,
  });

  const appleConfig = useQuery({
    queryKey: ['apple-config'],
    queryFn: api.appleConfig,
    enabled: open,
    staleTime: 30_000,
    retry: false,
  });

  useEffect(() => {
    if (open && isApple && appleConfig.data?.developerToken) {
      preloadAppleMusic();
    }
  }, [open, isApple, appleConfig.data?.developerToken]);


  const account = isApple
    ? undefined
    : accounts.data?.accounts.find((entry) => entry.platform === target);

  useEffect(() => {
    const restored = () => setOAuthBusy(false);
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, []);

  async function connectWithOAuth() {
    setOAuthBusy(true);
    setAccountError(null);
    try {
      const next = await api.startNeteaseOAuth(`/app/playlists/${playlistId}`);
      const url = new URL(next.url);
      if (url.origin !== 'https://music.163.com' || url.pathname !== '/st/platform/oauth/authorize') {
        throw new Error('网易云授权地址无效，请稍后重试。');
      }
      window.location.assign(url.href);
    } catch (error) {
      setAccountError(error instanceof Error ? error.message : '无法打开网易云授权，请稍后重试。');
      setOAuthBusy(false);
    }
  }

  async function connect() {
    if (isApple || target === 'kuwo' || qrState === 'generating') return;
    const request = ++qrRequest.current;
    setAccountError(null);
    setQr(null);
    setQrVerification(undefined);
    setQrState('generating');
    try {
      const nextQr = await api.startAccountQr(target);
      if (request !== qrRequest.current) return;
      setQr(nextQr);
      setQrState('waiting');
    } catch (error) {
      if (request !== qrRequest.current) return;
      setQrState('idle');
      setAccountError(error instanceof Error ? error.message : '生成二维码失败。');
    }
  }

  async function verifyQishui(action: QishuiVerificationAction) {
    if (!qr || target !== 'qishui' || verificationBusy) return;
    const request = qrRequest.current;
    setVerificationBusy(true);
    setAccountError(null);
    try {
      const next = await api.verifyQishuiQr(qr.key, action);
      if (request !== qrRequest.current) return;
      setQrVerification(next.verification);
      setResendAt(Date.now() + (next.verification?.resendAfterSeconds ?? 0) * 1_000);
      setQrState(next.status);
      if (next.status === 'authorized') {
        setQr(null);
        await queryClient.invalidateQueries({ queryKey: ['accounts'] });
        if (request === qrRequest.current) toast('汽水音乐已连接。');
      } else if (next.status === 'expired' || next.status === 'failed') {
        setAccountError(next.message ?? '这次汽水登录已结束，请重新扫码。');
      }
    } catch (error) {
      if (request === qrRequest.current) {
        setAccountError(error instanceof Error ? error.message : '汽水短信验证暂时失败，请重试。');
      }
    } finally {
      if (request === qrRequest.current) setVerificationBusy(false);
    }
  }

  useEffect(() => {
    if (!open || !qr || !qrVerification || verificationBusy) return;
    const timer = window.setTimeout(() => {
      setQrVerification(undefined);
      setQrState('expired');
      setAccountError('这次汽水登录已超时，请重新扫码。');
    }, Math.max(0, Date.parse(qr.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [open, qr, qrVerification, verificationBusy]);

  async function connectKuwo() {
    if (smsBusy || target !== 'kuwo') return;
    const request = ++qrRequest.current;
    setAccountError(null);
    setSmsBusy(true);
    try {
      if (!smsKey) {
        const result = await api.startKuwoSms(smsPhone, allowAccountCreation);
        if (request === qrRequest.current) setSmsKey(result.key);
      } else {
        await api.verifyKuwoSms(smsKey, smsCode);
        await queryClient.invalidateQueries({ queryKey: ['accounts'] });
        if (request !== qrRequest.current) return;
        setSmsPhone('');
        setSmsCode('');
        setSmsKey(null);
        toast('酷我音乐已连接。');
      }
    } catch (error) {
      if (request !== qrRequest.current) return;
      if (smsKey) {
        setSmsKey(null);
        setSmsCode('');
      }
      setAccountError(error instanceof Error ? error.message : '酷我音乐连接失败。');
    } finally {
      if (request === qrRequest.current) setSmsBusy(false);
    }
  }

  async function connectWithCookie() {
    if (isApple) return;
    const cookie = cookieInput.trim();
    if (!cookie) {
      setCookieError('先把浏览器里的 Cookie 粘贴进来。');
      return;
    }
    setCookieBusy(true);
    setCookieError(null);
    setAccountError(null);
    try {
      await api.connectAccountCookie(target, cookie);
      await queryClient.invalidateQueries({ queryKey: ['accounts'] });
      qrRequest.current += 1;
      setQr(null);
      setQrState('idle');
      setCookieOpen(false);
      setCookieInput('');
      toast('已用 Cookie 连接账号。');
    } catch (error) {
      setCookieError(
        error instanceof Error ? error.message : 'Cookie 登录失败，请重试。',
      );
    } finally {
      setCookieBusy(false);
    }
  }

  async function connectApple() {
    setAccountError(null);
    const config = appleConfig.data;
    if (!config) {
      setAccountError('正在读取 Apple Music 配置，请稍候。');
      return;
    }
    if (!config.configured || !config.developerToken) {
      setAccountError('Apple Music 迁移暂未开放。');
      return;
    }

    setAppleConnecting(true);
    try {
      const musicUserToken = await authorizeAppleMusic(config.developerToken);
      await api.appleAuthorize(musicUserToken);
      await queryClient.invalidateQueries({ queryKey: ['apple-config'] });
      toast('Apple Music 已连接。');
    } catch (error) {
      setAccountError(
        error instanceof Error ? error.message : 'Apple Music 授权没有完成。',
      );
    } finally {
      setAppleConnecting(false);
    }
  }

  async function matchTarget() {
    if (matching || disconnecting || pushRequest.current) return;
    setMatching(true);
    setAccountError(null);
    if (!transferResults.current.get(`${playlistId}:${target}`)?.result.unverified) {
      transferResults.current.delete(`${playlistId}:${target}`);
      setPushResult(null);
      setPushProgress(null);
    }
    try {
      const result = await api.matchPlaylist(playlistId, target);
      await queryClient.invalidateQueries({ queryKey: ['playlist', playlistId] });
      toast(result.message);
    } catch (error) {
      setAccountError(
        error instanceof Error ? error.message : '匹配失败，请重试。',
      );
    } finally {
      setMatching(false);
    }
  }

  async function createAppleLinks() {
    setCreatingLinks(true);
    setLinkError(null);
    setImportLinks(null);
    try {
      const result = await api.appleImportLinks(playlistId);
      setImportLinks(result);
      toast(
        result.links.length > 1
          ? `已生成 ${result.links.length} 个导入链接，请逐段完成。`
          : '导入链接已生成。',
      );
    } catch (error) {
      setLinkError(
        error instanceof Error ? error.message : '生成 Soundiiz 导入链接失败。',
      );
    } finally {
      setCreatingLinks(false);
    }
  }

  async function pushNow(resumeEmpty = false) {
    const reviewKey = `${playlistId}:${target}`;
    if (disconnecting || pushRequest.current || transferResults.current.get(reviewKey)?.result.unverified ||
      (target === 'kuwo' && !confirmPublic)) return;
    transferResults.current.delete(reviewKey);
    const request = new AbortController();
    pushRequest.current = request;
    setPushing(true);
    setPushProgress({ stage: 'preparing', completed: 0, total: 0, percent: 0 });
    setAccountError(null);
    setPushResult(null);
    let latestProgress: Progress = { stage: 'preparing', completed: 0, total: 0, percent: 0 };
    const onProgress = (value: Progress) => { latestProgress = value; setPushProgress(value); };
    try {
      const result: PushResult =
        target === 'apple'
          ? await api.applePushPlaylist(playlistId, onProgress, request.signal)
          : await api.pushPlaylist(playlistId, target, onProgress, request.signal, {
              confirmPublic: target === 'kuwo' ? confirmPublic : undefined,
              resumeEmpty: resumeEmpty || undefined,
            });
      transferResults.current.set(reviewKey, { result, progress: latestProgress });
      setPushResult(result);
      await queryClient.invalidateQueries({ queryKey: ['playlist', playlistId] });
      toast(
        !result.playlistId
          ? result.warning ?? '没有可写入的曲目。'
          : result.unverified
          ? `已提交 ${result.added + result.unverified} 首，请打开目标歌单核对。`
          : result.failed > 0
          ? `写入 ${result.added} 首，失败 ${result.failed} 首。`
          : `已写入 ${result.added} 首。`,
        result.failed > 0 || !result.playlistId ? 'error' : 'default',
      );
    } catch (error) {
      if (request.signal.aborted) return;
      setAccountError(error instanceof Error ? error.message : '写入失败，请重试。');
    } finally {
      if (isTuneWeaveTarget) void queryClient.invalidateQueries({ queryKey: ['accounts'] });
      pushRequest.current = null;
      setPushing(false);
    }
  }

  async function disconnect() {
    if (disconnecting) return;
    setDisconnecting(true);
    setAccountError(null);
    try {
      if (isApple) {
        await api.appleDisconnect();
        await queryClient.invalidateQueries({ queryKey: ['apple-config'] });
        toast('已断开 Apple Music。');
      } else {
        await api.disconnectAccount(target);
        await queryClient.invalidateQueries({ queryKey: ['accounts'] });
        toast('已断开账号。');
      }
      transferResults.current.delete(`${playlistId}:${target}`);
      setPushResult(null);
      setPushProgress(null);
      setQr(null);
      setConfirmPublic(false);
    } catch (error) {
      setAccountError(error instanceof Error ? error.message : '断开失败。');
    } finally {
      setDisconnecting(false);
    }
  }

  const qrEnded = qrState === 'expired' || qrState === 'failed';
  const qrPollingPaused = Boolean(qrVerification) || qrEnded;
  useEffect(() => {
    if (!open || !qr || isApple || qrPollingPaused) return;
    let cancelled = false;
    let timer: number | undefined;
    let checking = false;
    let finished = false;
    let failures = 0;

    const tick = async () => {
      if (checking || cancelled || finished) return;
      checking = true;
      window.clearTimeout(timer);
      try {
        const status = await api.checkAccountQr(target, qr.key);
        if (cancelled) return;
        failures = 0;
        setAccountError(null);
        if (status.status === 'authorized') {
          finished = true;
          setQr(null);
          setQrState('authorized');
          await queryClient.invalidateQueries({ queryKey: ['accounts'] });
          if (target === 'kugou' || target === 'qishui') toast(`${platformName(target)}已连接。`);
          else void pushNow();
          return;
        }
        if (status.status === 'expired' || status.status === 'failed') {
          finished = true;
          setQrState(status.status);
          setAccountError(status.message ?? (status.status === 'expired' ? '二维码已过期。' : '这次扫码未能完成。'));
          return;
        }
        if (status.status === 'verification_required' && status.verification) {
          finished = true;
          setQrVerification(status.verification);
          setResendAt(Date.now() + (status.verification.resendAfterSeconds ?? 0) * 1_000);
          setQrState(status.status);
          return;
        }
        setQrState(status.status);
        timer = window.setTimeout(tick, 3000);
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiError && ['NETEASE_PROFILE_FORBIDDEN', 'NETEASE_QR_REJECTED'].includes(error.code ?? '')) {
          finished = true;
          setQr(null);
          setQrState('idle');
          setAccountError(error.message);
          return;
        }
        if (Date.now() >= new Date(qr.expiresAt).getTime()) {
          finished = true;
          setQrState('expired');
          setAccountError('二维码已过期，请重新生成。');
          return;
        }
        if (target === 'kugou' && ++failures >= 3) {
          finished = true;
          setQrState('failed');
          setAccountError(error instanceof Error ? error.message : '酷狗登录查询暂时无法完成。');
          return;
        }
        setAccountError(target === 'kugou' ? '酷狗登录状态暂时无法查询，正在重试…'
          : '检查登录状态暂时失败，正在重试…');
        timer = window.setTimeout(tick, 3000);
      } finally {
        checking = false;
      }
    };

    const onReturn = () => { if (document.visibilityState === 'visible') void tick(); };
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('pageshow', onReturn);
    void tick();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('pageshow', onReturn);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, qr, target, isApple, qrPollingPaused]);

  const data = playlist.data;
  const targetName = platformName(target);
  const total = data?.itemCount ?? 0;
  const matched = data?.matches[target] ?? 0;
  const unchecked = data?.items.filter((item) => item.sourcePlatform !== target &&
    !item.matches.some((entry) => entry.platform === target)).length ?? 0;
  const needsMatch = unchecked > 0;
  const matchIssues: TrackIssue[] = data?.items
    .filter((item) => item.sourcePlatform !== target &&
      item.matches.some((entry) => entry.platform === target && entry.status === 'missing'))
    .map(({ title, artist, position }) => ({ title, artist, position, reason: 'unmatched' })) ?? [];
  const missing = matchIssues.length;
  const availableTargets =
    sourcePlatform === 'apple'
      ? TARGETS.filter((entry) => entry.value !== 'apple')
      : TARGETS;
  const appleConfigured = Boolean(appleConfig.data?.configured);
  const appleAuthorized = Boolean(appleConfigured && appleConfig.data?.authorized);
  const appleOverLimit = isApple && total > 500;
  const scanHint = target === 'qq' ? '打开手机 QQ 扫一扫，确认登录。'
    : target === 'kugou' ? '打开酷狗音乐 App 扫一扫，确认登录。'
    : target === 'qishui' ? '用汽水音乐或抖音 App 扫码，按提示确认登录。'
    : '打开网易云音乐 App 扫一扫，确认登录。';
  const canPushApple =
    appleAuthorized && matched > 0 && !pushing && !matching && !disconnecting && !appleOverLimit;

  return (
    <Dialog
      open={open}
      wide
      title="迁移这张歌单"
      subtitle="连接目标账号后，渡口会匹配歌曲并新建歌单。"
      onClose={onClose}
      footer={
        <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>
          {pushing ? '收起，继续迁移' : '完成'}
        </button>
      }
    >
      <div className="segment transfer-targets" role="group" aria-label="目标平台">
        {availableTargets.map((entry) => (
          <button
            key={entry.value}
            type="button"
            className="segment-btn"
            aria-pressed={target === entry.value}
            disabled={pushing || matching || disconnecting || smsBusy}
            onClick={() => setTarget(entry.value)}
          >
            <span className="monogram">{entry.monogram}</span>
            {entry.label}
          </button>
        ))}
      </div>

      {playlist.isLoading ? <Loading label="正在读取歌单…" /> : null}

      {playlist.isError ? (
        <div className="form-error">
          {playlist.error instanceof Error ? playlist.error.message : '读取失败，请重试。'}
        </div>
      ) : null}

      {data ? (
        <>
          <div className="transfer-summary">
            <span>{total} 首</span>
            {!isTuneWeaveTarget ? <span>已匹配 {matched}</span> : null}
            {isTuneWeaveTarget ? <span>迁移时自动匹配</span> : isApple ? (
              <span>
                {appleConfigured
                  ? matched > 0 ? '沿用已有匹配' : '请先匹配'
                  : 'Soundiiz 免费导入'}
              </span>
            ) : needsMatch ? (
              <span>仅补查 {unchecked} 首新曲目</span>
            ) : <span>沿用已有匹配</span>}
            {missing > 0 && !isTuneWeaveTarget && (!isApple || appleConfigured) ? <span>{missing} 首未匹配，将跳过</span> : null}
          </div>

          {isApple ? (
            <section className="transfer-account">
              <div className="transfer-account-head">
                <h3>
                  {appleConfigured ? '写进 Apple Music' : '免费导入 Apple Music'}
                </h3>
                <span className="tag">
                  {appleAuthorized
                    ? `已连接 · ${appleConfig.data?.storefront ?? 'cn'}`
                    : appleConfigured
                      ? '未连接'
                      : 'Soundiiz'}
                </span>
              </div>

              {appleConfig.isLoading && !appleConfig.data ? (
                <Loading label="正在检查 Apple Music 直连配置…" />
              ) : !appleConfigured ? (
                <>
                  <div className="panel-actions">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={creatingLinks}
                      onClick={() => void createAppleLinks()}
                    >
                      {creatingLinks
                        ? '正在生成…'
                        : importLinks
                          ? '重新生成导入链接'
                          : '生成 Apple Music 导入链接'}
                    </button>
                  </div>

                  {linkError ? <div className="form-error">{linkError}</div> : null}

                  {importLinks ? (
                    <>
                      <div className="panel-actions">
                        {importLinks.links.map((link) => (
                          <a
                            key={link.index}
                            className="btn btn-primary btn-sm"
                            href={link.url}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {importLinks.links.length > 1
                              ? `第 ${link.index} 段（${link.from}–${link.to}）`
                              : '打开 Soundiiz 完成导入'}
                            <ArrowUpRight size={12} />
                          </a>
                        ))}
                      </div>
                      <ol
                        className="field-hint"
                        style={{ paddingLeft: 20, lineHeight: 1.8 }}
                      >
                        <li>打开链接，登录并连接 Apple Music。</li>
                        <li>确认匹配后开始导入；没匹配到的歌会在结果里列出。</li>
                      </ol>
                    </>
                  ) : null}

                  <details>
                    <summary className="field-hint">
                      备用：下载文件用 TuneMyMusic 导入
                    </summary>
                    <div className="panel-actions">
                      <button
                        type="button"
                        className="btn btn-quiet btn-sm"
                        onClick={() => downloadTracks(data.items, title, 'txt')}
                      >
                        下载 TXT
                      </button>
                      <button
                        type="button"
                        className="btn btn-quiet btn-sm"
                        onClick={() => downloadTracks(data.items, title, 'csv')}
                      >
                        下载 CSV
                      </button>
                      <a
                        className="btn btn-ghost btn-sm"
                        href={TUNEMYMUSIC_URL}
                        target="_blank"
                        rel="noreferrer"
                      >
                        打开 TuneMyMusic
                        <ArrowUpRight size={12} />
                      </a>
                    </div>
                    {total > TUNEMYMUSIC_FREE_LIMIT ? (
                      <>
                        <p className="field-hint">
                          分段文件（TuneMyMusic 免费版每次最多 500 首）：
                        </p>
                        <div className="panel-actions">
                          {Array.from(
                            {
                              length: Math.ceil(
                                total / TUNEMYMUSIC_FREE_LIMIT,
                              ),
                            },
                            (_, index) => {
                              const start = index * TUNEMYMUSIC_FREE_LIMIT;
                              const end = Math.min(
                                start + TUNEMYMUSIC_FREE_LIMIT,
                                total,
                              );
                              return (
                                <button
                                  key={start}
                                  type="button"
                                  className="btn btn-quiet btn-sm"
                                  onClick={() =>
                                    downloadTracks(
                                      data.items,
                                      title,
                                      'csv',
                                      start,
                                      end,
                                    )
                                  }
                                >
                                  第 {index + 1} 段（{start + 1}–{end}）
                                </button>
                              );
                            },
                          )}
                        </div>
                      </>
                    ) : null}
                    <ol
                      className="field-hint"
                      style={{ paddingLeft: 20, lineHeight: 1.8 }}
                    >
                      <li>
                        打开 TuneMyMusic，来源选「Upload file」并上传刚下载的文件。
                      </li>
                      <li>目标选 Apple Music，登录你的 Apple ID。</li>
                      <li>确认匹配后开始传输。</li>
                    </ol>
                  </details>
                </>
              ) : (
                <>
                  {appleConfig.isError ? (
                    <div className="form-error">
                      {appleConfig.error instanceof Error
                        ? appleConfig.error.message
                        : '读取 Apple Music 配置失败。'}
                    </div>
                  ) : null}

                  {!appleAuthorized ? (
                    <>
                      <p className="field-hint">
                        需要有效的 Apple Music 订阅；授权由 Apple 在浏览器弹窗完成。v1
                        只支持中国区账号。
                      </p>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={appleConnecting}
                        onClick={() => void connectApple()}
                      >
                        {appleConnecting ? '正在连接…' : '连接 Apple Music'}
                      </button>
                    </>
                  ) : null}

                  {appleAuthorized ? (
                    <>
                      <p className="field-hint">
                        会在资料库新建「{title} · 渡口」，不改动已有歌单。渡口的「删除」只删本地记录；如需删除 Apple Music 里的歌单，请到 Apple Music App 操作。
                      </p>
                      {appleOverLimit ? (
                        <div className="form-error">
                          Apple Music 直写目前最多支持 500 首，请先拆分歌单。
                        </div>
                      ) : null}
                      <div className="panel-actions">
                        <button
                          type="button"
                          className="btn btn-quiet btn-sm"
                          disabled={matching || pushing || disconnecting || appleOverLimit}
                          onClick={() => void matchTarget()}
                        >
                          {matching
                            ? '正在匹配…'
                            : matched > 0
                              ? `重新匹配（已匹配 ${matched}/${total}）`
                              : `匹配 Apple Music（${total} 首）`}
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={!canPushApple}
                          onClick={() => void pushNow()}
                        >
                          {pushing ? '正在写入…' : `写入资料库（${matched} 首）`}
                        </button>
                        <button
                          type="button"
                          className="btn btn-quiet btn-sm"
                          disabled={matching || pushing || disconnecting}
                          onClick={() => void disconnect()}
                        >
                          断开
                        </button>
                      </div>
                    </>
                  ) : null}

                  {matching ? (
                    <div className="panel-row">
                      <Loading label="正在搜索 Apple Music 曲库，可能要到 1 分钟…" />
                    </div>
                  ) : null}

                </>
              )}
            </section>
          ) : (
            <section className="transfer-account">
              <div className="transfer-account-head">
                <h3>写进 {targetName}</h3>
                <span className="tag">
                  {account?.connected
                    ? `已连接${account.nickname ? ` · ${account.nickname}` : ''}`
                    : '未连接'}
                </span>
              </div>

              {isTuneWeaveTarget && accounts.isLoading ? (
                <Loading label="正在检查账号连接…" />
              ) : isTuneWeaveTarget && accounts.isError ? (
                <div className="form-error">无法读取账号状态，请重新打开迁移面板。</div>
              ) : isTuneWeaveTarget && account?.available !== true ? (
                <>
                  <p className="field-hint">{targetName}账号写入暂未启用。</p>
                  {account?.connected ? <button type="button" className="btn btn-quiet btn-sm" onClick={() => void disconnect()} disabled={disconnecting}>断开账号</button> : null}
                </>
              ) : account?.connected ? (
                <>
                  <p className="field-hint">
                    {isTuneWeaveTarget ? `渡口会在你的${targetName}账号里创建以「渡口」结尾的歌单。`
                      : `会在你的${targetName}账号里新建一张「${title} · 渡口」歌单，不改动已有歌单。`}
                  </p>
                  {target === 'kuwo' ? (
                    <label className="field-hint">
                      <input type="checkbox" checked={confirmPublic} disabled={pushing}
                        onChange={(event) => setConfirmPublic(event.target.checked)} />
                      {' '}酷我当前只支持公开创建。我同意这张新歌单在酷我音乐公开显示。
                    </label>
                  ) : null}
                  <div className="panel-actions">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={pushing || matching || disconnecting || Boolean(pushResult?.unverified) ||
                        (target === 'kuwo' && !confirmPublic)}
                      onClick={() => void pushNow()}
                    >
                      {pushing
                        ? pushProgress?.stage === 'matching'
                          ? '正在补查新曲目…'
                          : '正在写入…'
                        : pushResult?.unverified ? '已提交，请先核对' : `一键迁移（${total} 首）`}
                    </button>
                    {target === 'qishui' ? (
                      <button type="button" className="btn btn-quiet btn-sm"
                        disabled={pushing || disconnecting || Boolean(pushResult?.unverified)}
                        onClick={() => void pushNow(true)}>继续写入同名空歌单</button>
                    ) : null}
                    {!isTuneWeaveTarget ? <button
                      type="button"
                      className="btn btn-quiet btn-sm"
                      disabled={pushing || matching || disconnecting}
                      onClick={() => void matchTarget()}
                    >
                      {matching ? '正在匹配…' : '重新匹配'}
                    </button> : null}
                    <button
                      type="button"
                      className="btn btn-quiet btn-sm"
                      disabled={pushing || matching || disconnecting}
                      onClick={() => void disconnect()}
                    >
                      {disconnecting ? '正在断开…' : '断开账号'}
                    </button>
                  </div>
                  {matching ? <Loading label="正在重新匹配歌曲…" /> : null}
                </>
              ) : target === 'kuwo' ? (
                <form className="auth-form" onSubmit={(event) => { event.preventDefault(); void connectKuwo(); }}>
                  <p className="field-hint">用酷我发送的短信验证码连接。授权信息加密保存，可随时断开。</p>
                  {smsKey ? (
                    <label className="field">
                      <span className="field-label">短信验证码</span>
                      <input className="input" inputMode="numeric" autoComplete="one-time-code" value={smsCode}
                        maxLength={5} onChange={(event) => setSmsCode(event.target.value.replace(/\D/g, ''))} />
                    </label>
                  ) : (
                    <>
                      <label className="field">
                        <span className="field-label">酷我账号手机号</span>
                        <input className="input" type="tel" inputMode="numeric" autoComplete="tel-national" value={smsPhone}
                          maxLength={11} onChange={(event) => setSmsPhone(event.target.value.replace(/\D/g, ''))} />
                      </label>
                      <label className="field-hint">
                        <input type="checkbox" checked={allowAccountCreation} disabled={smsBusy}
                          onChange={(event) => setAllowAccountCreation(event.target.checked)} />
                        {' '}若此号码尚未注册，我同意由酷我音乐创建账号。
                      </label>
                    </>
                  )}
                  <div className="panel-actions">
                    <button type="submit" className="btn btn-primary btn-sm"
                      disabled={smsBusy || (smsKey ? smsCode.length !== 5 : !allowAccountCreation || !/^1\d{10}$/.test(smsPhone))}>
                      {smsBusy ? '正在处理…' : smsKey ? '验证码登录' : '发送短信验证码'}
                    </button>
                    {smsKey ? <button type="button" className="btn btn-quiet btn-sm" disabled={smsBusy}
                      onClick={() => { setSmsKey(null); setSmsCode(''); setAccountError(null); }}>重新获取验证码</button> : null}
                  </div>
                </form>
              ) : (
                <>
                  <p className="field-hint">
                    {target === 'netease' ? '用网易云音乐扫一扫连接；同一手机可保存二维码后从相册识别。授权信息加密保存，可随时断开。' : '扫码一次，之后渡口直接建歌单；登录态加密保存，可随时断开。'}
                  </p>
                  <div className="panel-actions">
                    {target === 'netease' && account?.h5Available ? <button type="button" className="btn btn-quiet btn-sm"
                      disabled={oauthBusy || pushing} onClick={() => void connectWithOAuth()}>
                      {oauthBusy ? '正在前往网易云…' : '前往网易云授权'}
                    </button> : null}
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={oauthBusy || Boolean(qr) || qrState === 'generating' || pushing}
                      onClick={() => void connect()}
                    >
                      {qr ? '等待扫码…' : `扫码连接 ${targetName}`}
                    </button>
                    {target === 'netease' ? (
                      <button
                        type="button"
                        className="btn btn-quiet btn-sm"
                        onClick={() => {
                          setCookieOpen((open) => !open);
                          setCookieError(null);
                        }}
                      >
                        {cookieOpen ? '收起 Cookie 登录' : '扫码被拦截？用 Cookie'}
                      </button>
                    ) : null}
                  </div>
                </>
              )}

              {qrState === 'generating' ? (
                <div className="account-qr">
                  <Loading label={`正在生成二维码，最多等待 ${target === 'qishui' ? 55 : ACCOUNT_QR_TIMEOUT_SECONDS} 秒`} />
                </div>
              ) : qrVerification ? (
                <QishuiQrVerification verification={qrVerification} resendAt={resendAt}
                  busy={verificationBusy} onVerify={(action) => void verifyQishui(action)} />
              ) : qr ? (
                <div className="account-qr">
                  {target === 'netease'
                    ? <NeteaseQrImage image={qr.image} alt={`${targetName} 登录二维码`} expired={qrState === 'expired'} />
                    : <img src={qr.image} alt={`${targetName} 登录二维码`} />}
                  <p>
                    {qrState === 'scanned'
                      ? '已扫码，请在手机上确认。'
                      : qrState === 'failed' ? '这次扫码未能完成。'
                        : qrState === 'expired' ? '二维码已过期。' : scanHint}
                  </p>
                  {qrEnded ? (
                    <>
                      <p>{target === 'netease'
                        ? '请查看手机上的提示。若显示设备环境异常，可稍后重试或用 Cookie 连接。'
                        : '请查看手机上的登录提示，再生成新的二维码。'}</p>
                      <div className="panel-actions">
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => void connect()}
                        >
                          重新生成
                        </button>
                        {target === 'netease' ? (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => {
                              setQr(null);
                              setQrState('idle');
                              setCookieOpen(true);
                            }}
                          >
                            改用 Cookie 登录
                          </button>
                        ) : null}
                      </div>
                    </>
                  ) : null}
                </div>
              ) : null}

              {cookieOpen && target === 'netease' ? (
                <div className="account-cookie">
                  <p className="field-hint">
                    在电脑浏览器登录{' '}
                    <a
                      href="https://music.163.com"
                      target="_blank"
                      rel="noreferrer"
                    >
                      music.163.com
                    </a>
                    ，按 F12 打开开发者工具 → 切到 Network（网络）→ 刷新页面 →
                    点任意请求 → Headers（标头）里找到 Cookie，整行复制贴进来。
                    这一条完全绕开扫码，登录态同样是加密保存。
                  </p>
                  <textarea
                    className="textarea"
                    rows={3}
                    spellCheck={false}
                    value={cookieInput}
                    placeholder="MUSIC_U=...; __csrf=..."
                    onChange={(event) => setCookieInput(event.target.value)}
                  />
                  <div className="panel-actions">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={cookieBusy}
                      onClick={() => void connectWithCookie()}
                    >
                      {cookieBusy ? '正在验证…' : '用 Cookie 连接'}
                    </button>
                  </div>
                  {cookieError ? (
                    <div className="form-error">{cookieError}</div>
                  ) : null}
                </div>
              ) : null}

            </section>
          )}

          {pushProgress ? <PushProgress progress={pushProgress} failed={pushResult
            ? pushResult.added === 0 && (pushResult.failed > 0 || !pushResult.playlistId)
            : Boolean(accountError)} partial={Boolean(pushResult?.added && pushResult.failed)}
            awaitingVerification={Boolean(pushResult?.unverified)} /> : null}

          {pushResult ? (
            <div className="push-result">
              <p>
                {pushResult.unverified ? `已确认 ${pushResult.added} 首，${pushResult.unverified} 首待核对`
                  : `已写入 ${pushResult.added} 首`}
                {pushResult.skipped > 0 ? `，跳过 ${pushResult.skipped} 首` : ''}
                {pushResult.failed > 0 ? `，失败 ${pushResult.failed} 首` : ''}。
              </p>
              {pushResult.warning ? (
                <p className="field-hint">{pushResult.warning}</p>
              ) : null}
              {pushResult.url ? (
                <a href={pushResult.url} target="_blank" rel="noreferrer">
                  打开「{pushResult.name}」
                  <ArrowUpRight size={12} />
                </a>
              ) : pushResult.playlistId ? <p>在{targetName}的「我创建的歌单」中查看「{pushResult.name}」。</p> : null}
              <TransferTrackIssues issues={pushResult.trackIssues ?? matchIssues} />
            </div>
          ) : <TransferTrackIssues issues={matchIssues} />}

          {accountError ? <div className="form-error">{accountError}</div> : null}

        </>
      ) : null}
    </Dialog>
  );
}
