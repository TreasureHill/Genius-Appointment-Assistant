// Public branding endpoints (no auth): the orchestrator mounts this router at
// /api/brand BEFORE the requireAuth wall, next to /api/portal. The logo is
// embedded by the homeowner portal, the login page and every email, so it must
// load without a session.
//
//   GET /api/brand/logo   the uploaded BrandAsset 'logo' or the bundled
//                         server/src/assets/apex-logo.png; Content-Type from
//                         the asset, ETag = sha256, Cache-Control public 1 h,
//                         304 on If-None-Match. SVGs get a no-script CSP.
const express = require('express');
const branding = require('../services/contracts/branding');

const router = express.Router();

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/svg+xml': 'svg' };

// If-None-Match may list several tags, weak ones included.
function etagMatches(header, etag) {
  return String(header || '')
    .split(',')
    .map((x) => x.trim().replace(/^W\//, ''))
    .includes(etag);
}

router.get('/logo', async (req, res) => {
  let logo;
  try {
    logo = await branding.getLogo();
  } catch (err) {
    console.warn('[brand] logo unavailable:', err.message);
    return res.status(503).json({ error: 'not_configured', message: 'Logo unavailable' });
  }
  const etag = `"${logo.sha256}"`;
  res.set('Cache-Control', 'public, max-age=3600');
  res.set('ETag', etag);
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Type', logo.contentType);
  res.set('Content-Disposition', `inline; filename="logo.${EXT[logo.contentType] || 'bin'}"`);
  if (logo.contentType === 'image/svg+xml') res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  if (etagMatches(req.headers['if-none-match'], etag)) return res.status(304).end();
  res.send(logo.buffer);
});

module.exports = router;
module.exports.etagMatches = etagMatches;
