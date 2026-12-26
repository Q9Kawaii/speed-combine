import type { NetworkView } from '../shared/types.js';

export const MB = 1024 * 1024;

export function size(bytes: number): string {
  if (bytes >= 1024 * MB) return `${(bytes / MB / 1024).toFixed(2)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(1)} MB`;
  return `${Math.ceil(bytes / 1024)} KB`;
}

export const speed = (bps: number): string => `${(bps / MB).toFixed(1)} MB/s`;

export function time(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return `${s} sec`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} sec`;
  return `${Math.floor(s / 3600)} hr ${Math.floor((s % 3600) / 60)} min`;
}

export function networkLabel(n: NetworkView): string {
  switch (n.kind) {
    case 'usb-tether':
      return 'Phone (USB)';
    case 'bluetooth':
      return 'Phone (Bluetooth)';
    case 'wifi':
      return 'Wi-Fi';
    case 'ethernet':
      return 'Network cable';
    default:
      return n.name;
  }
}
