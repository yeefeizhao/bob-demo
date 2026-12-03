/**
 * Tendly light/dark theme. Follows the operating system until the user picks
 * one with the ☀/🌙 button (#theme-btn); the choice is remembered and shared by
 * every open Tendly page, including the split-screen demo's frames.
 * Loaded in <head> so the theme is set before the first paint (no flash).
 */
(function () {
  var KEY = 'tendlyTheme';
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function saved() {
    try { return localStorage.getItem(KEY); } catch (e) { return null; }
  }
  function resolved() {
    var s = saved();
    if (s === 'dark' || s === 'light') return s;
    return mq && mq.matches ? 'dark' : 'light';
  }
  function apply() {
    var t = resolved();
    document.documentElement.setAttribute('data-theme', t);
    var b = document.getElementById('theme-btn');
    if (b) {
      var label = t === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
      b.textContent = t === 'dark' ? '☀️' : '🌙';
      b.setAttribute('aria-label', label);
      b.title = label;
    }
  }

  apply();
  if (mq && mq.addEventListener) mq.addEventListener('change', apply);
  // Fires in other open Tendly pages/frames when the choice changes.
  window.addEventListener('storage', function (e) { if (e.key === KEY) apply(); });
  document.addEventListener('DOMContentLoaded', function () {
    apply();
    var b = document.getElementById('theme-btn');
    if (b) b.addEventListener('click', function () {
      try { localStorage.setItem(KEY, resolved() === 'dark' ? 'light' : 'dark'); } catch (e) { /* private mode */ }
      apply();
    });
  });
})();
