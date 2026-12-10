/**
 * Keep the scroll position when a form is sent.
 *
 * Saving something (an invoice line, a shift, a checklist…) posts a form and
 * the server redirects back to the same page, usually with ?success=… or
 * ?error=… added. Turbo treats that as a new page and jumps to the top, so
 * the person loses their place. Here we note where they were when any form
 * is sent and put them back there when the same page comes back.
 *
 * Loaded once in <head>; Turbo keeps it across page swaps.
 */
(function () {
  if (window.keepScrollInstalled) return;
  window.keepScrollInstalled = true;

  var KEY = 'keepScroll';
  var MAX_AGE_MS = 30000; // an upload on slow mobile data can take a while

  function remember() {
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ path: location.pathname, y: window.scrollY, at: Date.now() }));
    } catch (e) { /* private mode etc. */ }
  }

  function restore() {
    var saved;
    try {
      saved = JSON.parse(sessionStorage.getItem(KEY) || 'null');
      sessionStorage.removeItem(KEY);
    } catch (e) { return; }
    if (!saved || Date.now() - saved.at > MAX_AGE_MS) return;
    if (saved.path !== location.pathname) return; // went somewhere else: start at the top
    if (location.hash) return;                     // the page asked for a spot (#cash)
    var go = function () { window.scrollTo(0, saved.y); };
    go();
    requestAnimationFrame(go);
    setTimeout(go, 150); // after late images / icons change the layout
  }

  // Every form, whether Turbo, the upload script or a plain post sends it.
  // Capture phase so it runs before anything that cancels the event.
  document.addEventListener('submit', remember, true);
  // Buttons with formaction / formmethod still fire 'submit' on their form.

  document.addEventListener('turbo:load', restore);
  // Forms with data-turbo="false" reload the page the normal way
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', restore);
  else restore();
})();
