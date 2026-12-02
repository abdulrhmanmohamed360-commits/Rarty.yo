// Shared UI guard for actions that trigger server work.
(function () {
  'use strict';
  const active = new WeakSet();
  function run(button, task, loadingText) {
    if (!button || active.has(button) || button.disabled) return Promise.resolve(false);
    active.add(button);
    const original = button.innerHTML;
    button.disabled = true;
    button.classList.add('is-loading');
    button.setAttribute('aria-busy', 'true');
    button.innerHTML = '<span class="chaos-spinner" aria-hidden="true"></span><span>' +
      String(loadingText || 'جارٍ التنفيذ...').replace(/[&<>"\']/g, function (c) {
        return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
      }) + '</span>';
    return Promise.resolve().then(task).finally(function () {
      button.innerHTML = original;
      button.disabled = false;
      button.classList.remove('is-loading');
      button.removeAttribute('aria-busy');
      active.delete(button);
    });
  }
  window.CHAOS_BUTTONS = { run: run, isBusy: function (button) { return active.has(button); } };
})();
