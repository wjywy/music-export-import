import type { QishuiQrVerification as Verification } from '../lib/types';

interface Props {
  verification: Verification;
  busy: boolean;
  onVerify: () => void;
}

export function QishuiQrVerification({ verification, busy, onVerify }: Props) {
  const { destination, message } = verification.outgoingSms;

  return (
    <div className="account-cookie">
      <p className="field-hint">请用账号绑定的手机号，在手机短信 App 发送短信至 <strong>{destination}</strong>。</p>
      <p className="field-hint">短信内容 <code style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{message}</code></p>
      <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={onVerify}>
        {busy ? '正在核验…' : '我已发送，继续核验'}
      </button>
    </div>
  );
}
