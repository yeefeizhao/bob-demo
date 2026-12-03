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
  // Circular reveal from the button (View Transitions API, where supported).
  var css = '::view-transition-old(root),::view-transition-new(root){animation:none;mix-blend-mode:normal}' +
    '::view-transition-new(root){z-index:2}';
  function injectCss() {
    if (document.getElementById('tendly-vt-css')) return;
    var st = document.createElement('style');
    st.id = 'tendly-vt-css';
    st.textContent = css;
    document.head.appendChild(st);
  }
  function reducedMotion() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  function toggle(btn) {
    var flip = function () {
      try { localStorage.setItem(KEY, resolved() === 'dark' ? 'light' : 'dark'); } catch (e) { /* private mode */ }
      apply();
    };
    if (!document.startViewTransition || reducedMotion()) return flip();
    injectCss();
    var r = btn.getBoundingClientRect();
    var x = r.left + r.width / 2, y = r.top + r.height / 2;
    var radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    var vt = document.startViewTransition(flip);
    vt.ready.then(function () {
      document.documentElement.animate(
        { clipPath: ['circle(0px at ' + x + 'px ' + y + 'px)', 'circle(' + radius + 'px at ' + x + 'px ' + y + 'px)'] },
        { duration: 550, easing: 'cubic-bezier(.4,0,.2,1)', pseudoElement: '::view-transition-new(root)' }
      );
    }).catch(function () {});
  }

  document.addEventListener('DOMContentLoaded', function () {
    apply();
    var b = document.getElementById('theme-btn');
    if (b) b.addEventListener('click', function () { toggle(b); });
  });
})();
