export function kugouTrackKey(value: string | null | undefined) {
  const match = value?.match(/^([a-f0-9]{32})(?:\|(\d{0,20})\|(\d{0,20}))?$/i);
  return match ? { hash: match[1].toLowerCase(), albumId: match[2] || '', audioId: match[3] || '' } : null;
}

export function kugouKeyFromUrl(url: string | null): string | null {
  return url?.match(/^https:\/\/www\.kugou\.com\/song\/#hash=([a-f0-9]{32})(?:&|$)/i)?.[1] ?? null;
}
