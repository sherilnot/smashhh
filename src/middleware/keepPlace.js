/**
 * Stay on the same page after saving.
 *
 * Many POST routes finish with a bare redirect to their page, e.g.
 * res.redirect('/manager/received-invoice?success=1'). That drops whatever the
 * person had open (the invoice's ?date=, the roster's ?date=&edit=1, a store,
 * a week…), so after saving they land on a different invoice or week.
 *
 * When a POST redirects to the same page it came from (same path as the
 * Referer) and the redirect only adds a message (?success= / ?error=) or
 * nothing at all, keep the page's own query and add the message to it.
 * Redirects that choose their own query (?date=X, ?day=Y…) are left alone.
 */
const MESSAGE_KEYS = new Set(['success', 'error']);

function keepPlaceUrl(req, url) {
  if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) return url;
  const referer = req.get('Referer');
  if (!referer) return url;

  let from, to;
  try {
    from = new URL(referer);
    to = new URL(url, from.origin);
  } catch (e) {
    return url;
  }
  if (from.host !== req.get('host')) return url;        // only our own pages
  if (from.pathname !== to.pathname) return url;         // going somewhere else on purpose
  for (const key of to.searchParams.keys()) {
    if (!MESSAGE_KEYS.has(key)) return url;               // the route picked its own place
  }

  const params = new URLSearchParams(from.search);
  MESSAGE_KEYS.forEach(k => params.delete(k));            // don't keep an old message
  to.searchParams.forEach((value, key) => params.set(key, value));
  const query = params.toString();
  return to.pathname + (query ? '?' + query : '') + to.hash;
}

function keepPlace(req, res, next) {
  if (req.method !== 'POST') return next();
  const redirect = res.redirect.bind(res);
  res.redirect = function (status, url) {
    if (typeof status !== 'number') return redirect(keepPlaceUrl(req, status));
    return redirect(status, keepPlaceUrl(req, url));
  };
  next();
}

module.exports = { keepPlace, keepPlaceUrl };
