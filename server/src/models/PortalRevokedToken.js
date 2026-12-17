const mongoose = require('mongoose');

// Portal session tokens revoked before they expire (logout,
// docs/clients-portal-design.md §5.4). A portal JWT carries a `jti`; logout
// stores it here and middleware/portalAuth refuses a token whose jti is
// listed. The row is only needed until the token would have expired anyway,
// so expiresAt is the token's own `exp` and the TTL index (expireAfterSeconds
// 0 = delete at that time) keeps the collection small. Written by
// POST /api/portal/auth/logout (routes/portal.js, through
// middleware/portalAuth.revokePortalToken). "Sign out of all devices" does not
// list tokens: it bumps PortalUser.tokenVersion instead.
const PortalRevokedTokenSchema = new mongoose.Schema(
  {
    jti: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: false }
);

PortalRevokedTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('PortalRevokedToken', PortalRevokedTokenSchema);
