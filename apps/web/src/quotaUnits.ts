export type QuotaUnit = 'MB' | 'GB' | 'TB';
const FACTOR: Record<QuotaUnit, number> = { MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };

/** "10" + "GB" -> bytes. Returns null for anything that is not a positive, finite amount. */
export function toBytes(value: string, unit: QuotaUnit): number | null {
  const n = Number(value.trim().replace(',', '.'));
  if (!Number.isFinite(n) || n <= 0) return null;
  const bytes = Math.round(n * FACTOR[unit]);
  return Number.isSafeInteger(bytes) ? bytes : null;
}

/** bytes -> the most natural value + unit for an input box (e.g. 5368709120 -> 5 GB). */
export function fromBytes(bytes: number): { value: string; unit: QuotaUnit } {
  const unit: QuotaUnit = bytes >= FACTOR.TB ? 'TB' : bytes >= FACTOR.GB ? 'GB' : 'MB';
  const v = bytes / FACTOR[unit];
  return { value: String(Number.isInteger(v) ? v : Number(v.toFixed(2))), unit };
}
