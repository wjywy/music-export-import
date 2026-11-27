import type { TrackIssue } from '../lib/types';

const labels: Record<TrackIssue['reason'], string> = {
  unmatched: '未匹配到',
  match_error: '曲库查询失败',
  duplicate: '目标歌曲重复',
  unresolved: '未查到目标歌曲标识',
  write_failed: '写入失败',
  not_written: '尚未提交',
  privacy_unconfirmed: '未确认私密，尚未提交',
  unverified: '已提交，待核对',
  already_present: '目标歌单已包含',
};

export function TransferTrackIssues({ issues }: { issues: TrackIssue[] }) {
  if (!issues.length) return null;
  return (
    <details className="transfer-issues">
      <summary>查看未迁移歌曲（{issues.length} 首）</summary>
      <ul className="transfer-issues-list">
        {issues.map((issue, index) => (
          <li key={`${issue.position}:${index}`}>
            <span>
              <strong>{issue.title}</strong>
              {issue.artist ? <span className="field-hint"> · {issue.artist}</span> : null}
            </span>
            <span className="field-hint">{labels[issue.reason]}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}
