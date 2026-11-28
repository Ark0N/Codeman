/**
 * @fileoverview UI priority wire types (opt-in Device priority, `uiPriorityEnabled`).
 *
 * The state is what `GET /api/ui-priority`, `POST /api/ui-priority/claim` and the
 * `ui:priorityChanged` SSE event carry; the claim is the strict body of the POST. The lease
 * itself lives in memory only (`src/web/ui-priority.ts`), nothing is persisted.
 *
 * Key exports:
 * - UiPriorityState, `{ bootId, rev, holder, enabled }`
 * - UiPriorityHolder, the tab holding the lease
 * - UiPriorityClaim, the claim request body
 * - UiViewport, the device class a tab reports
 */

export type UiViewport = 'mobile' | 'tablet' | 'desktop';

/** The tab that holds a user's lease. `since` is Unix ms; `live` means a tagged SSE/WS connection is open. */
export interface UiPriorityHolder {
  tabId: string;
  label: string;
  viewport: UiViewport;
  since: number;
  live: boolean;
}

/** Ordered by `rev` within one `bootId`; a new `bootId` resets ordering. */
export interface UiPriorityState {
  bootId: string;
  rev: number;
  holder: UiPriorityHolder | null;
  enabled: boolean;
}

/** `ifFree` declines when another tab already holds the lease. */
export interface UiPriorityClaim {
  tabId: string;
  label: string;
  viewport: UiViewport;
  ifFree?: boolean;
}
