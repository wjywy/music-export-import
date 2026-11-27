import { useEffect, useState } from 'react';
import type { QishuiQrVerification as Verification, QishuiVerificationAction } from '../lib/types';

interface Props {
  verification: Verification;
  resendAt: number;
  busy: boolean;
  onVerify: (action: QishuiVerificationAction) => void;
}

export function QishuiQrVerification({ verification, resendAt, busy, onVerify }: Props) {
  const [code, setCode] = useState('');
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (resendAt <= Date.now()) return;
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= resendAt) window.clearInterval(timer);
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [resendAt]);
  const remaining = Math.max(0, Math.ceil((resendAt - now) / 1_000));
  const outgoing = verification.outgoingSms;

  return (
    <div className="account-cookie">
      <p className="field-hint">汽水要求完成短信验证，验证后将继续这次扫码登录。</p>
      {verification.sms ? (
        <form className="auth-form" onSubmit={(event) => {
          event.preventDefault();
          if (!busy && code.length === 6) onVerify({ action: 'submit_sms', code });
        }}>
          <div className="panel-actions">
            <button type="button" className="btn btn-quiet btn-sm" disabled={busy || remaining > 0}
              onClick={() => onVerify({ action: 'send_sms' })}>
              {remaining > 0 ? `${remaining} 秒后可重发` : '发送汽水验证码'}
            </button>
            {verification.maskedDestination ? <span className="field-hint">{verification.maskedDestination}</span> : null}
          </div>
          <label className="field">
            <span className="field-label">汽水短信验证码</span>
            <input className="input" inputMode="numeric" autoComplete="one-time-code" maxLength={6}
              value={code} disabled={busy} onChange={(event) => setCode(event.target.value.replace(/\D/g, ''))} />
          </label>
          <div className="panel-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy || code.length !== 6}>验证并连接</button>
          </div>
        </form>
      ) : null}
      {outgoing ? (
        <div>
          <p className="field-hint">用账号绑定手机发送短信至 <strong>{outgoing.destination}</strong>。</p>
          <p className="field-hint">短信内容 <code>{outgoing.message}</code></p>
          <button type="button" className="btn btn-quiet btn-sm" disabled={busy}
            onClick={() => onVerify({ action: 'verify_up_sms' })}>我已发送短信</button>
        </div>
      ) : null}
    </div>
  );
}
