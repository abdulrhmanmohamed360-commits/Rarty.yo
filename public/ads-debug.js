// Debug helper: reports the intentional disabled state without inspecting or loading third-party scripts.
(function () {
  'use strict';
  if (!/[?&]adsdebug=1/.test(location.search)) return;
  const box = document.createElement('div');
  box.id = 'ads-debug';
  box.textContent = 'Advertising disabled: third-party code is isolated from the game origin.';
  document.body.appendChild(box);
})();
