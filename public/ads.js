// Advertising is intentionally disabled in the secure build. Never load third-party ad code
// in the game origin: it would inherit the player's authenticated page context.
(function () {
  'use strict';
  window.CHAOS_ADS = {
    disabled: true,
    roomCompleted: function () {},
    showNextRoom: function (continueRoom) {
      if (typeof continueRoom === 'function') continueRoom();
    },
    log: [],
    cfg: { disabled: true }
  };
})();
