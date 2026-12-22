/** Row type aliases shared by restore-test modules (avoids circular imports). */
export type { servers as _servers } from '@/lib/db/schema';
import type { servers } from '@/lib/db/schema';

export type ServerRow = typeof servers.$inferSelect;
