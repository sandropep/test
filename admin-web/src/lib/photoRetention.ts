/**
 * Photos of visits older than this are deleted by scripts/cleanup-old-photos.js.
 * Keep in sync with that script's --months value and admin-web/src/lib/photoRetention.ts.
 */
export const PHOTO_RETENTION_MONTHS = 3;

export const PHOTO_DELETED_TEXT = `ფოტო წაშლილია (${PHOTO_RETENTION_MONTHS} თვეზე ძველი ვიზიტი)`;

/** True when a visit (YYYY-MM-DD) is old enough that its photos may have been deleted. */
export function arePhotosExpired(visitDate: string | null | undefined): boolean {
  if (!visitDate) return false;
  const now = new Date();
  const cutoff = new Date(now.getFullYear(), now.getMonth() - PHOTO_RETENTION_MONTHS, now.getDate());
  if (cutoff.getDate() !== now.getDate()) cutoff.setDate(0);
  const [y, m, d] = visitDate.slice(0, 10).split('-').map(Number);
  return new Date(y, m - 1, d) < cutoff;
}
