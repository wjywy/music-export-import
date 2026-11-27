import type { PlaylistDetail } from '../playlists/playlists.service';

type Item = PlaylistDetail['items'][number];

export type TrackIssueReason = 'unmatched' | 'match_error' | 'duplicate' | 'unresolved' | 'write_failed' |
  'not_written' | 'privacy_unconfirmed' | 'unverified' | 'already_present';

export interface TrackIssue {
  title: string;
  artist: string;
  position: number;
  reason: TrackIssueReason;
}

export class TransferTracks {
  readonly targets = new Map<string, Item>();
  readonly issues: TrackIssue[] = [];

  add(item: Item, id: string | null | undefined): boolean {
    if (!id || this.targets.has(id)) {
      this.record(item, id ? 'duplicate' : 'unmatched');
      return false;
    }
    this.targets.set(id, item);
    return true;
  }

  record(item: Item, reason: TrackIssueReason) {
    this.issues.push({ title: item.title, artist: item.artist, position: item.position, reason });
  }

  mark(ids: Iterable<string>, reason: TrackIssueReason) {
    for (const id of ids) {
      const item = this.targets.get(id);
      if (item) this.record(item, reason);
    }
  }

  details(): { trackIssues?: TrackIssue[] } {
    return this.issues.length ? { trackIssues: this.issues.sort((a, b) => a.position - b.position) } : {};
  }
}
