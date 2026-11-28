// This tab holds UI priority, with its identity already resolved by bootstrap.
export const priorityTab = {
  _uiTabId: 't-test-tab',
  _inputClientId: 'c-test.t-test-tab',
  _uiHoldsPriority: () => true,
  _uiMaySendResize: () => true,
  _uiTabHeaders: (h = {}) => ({ ...h }),
  _uiIdentityReady: Promise.resolve(),
  _uiIdentityFrozen: true,
};
