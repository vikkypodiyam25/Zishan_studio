import app from '../server/index.js';

export default function handler(req, res) {
  // Vercel may pass either the public /api/... URL or the catch-all suffix
  // to a filesystem function. Express routes include the /api prefix.
  const requestUrl = req.url || '/';
  const queryStart = requestUrl.indexOf('?');
  const pathname = queryStart < 0 ? requestUrl : requestUrl.slice(0, queryStart);
  const query = queryStart < 0 ? '' : requestUrl.slice(queryStart);

  if (pathname !== '/api' && !pathname.startsWith('/api/')) {
    req.url = `/api${pathname.startsWith('/') ? pathname : `/${pathname}`}${query}`;
  }

  return app(req, res);
}
