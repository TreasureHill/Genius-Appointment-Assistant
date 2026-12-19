const mongoose = require('mongoose');

// Homeowner login for the /portal pages. Entirely separate from admin `User`:
// own collection, own cookie (psid), own JWT audience (see
// middleware/portalAuth.js). One per unique email; a couple sharing an inbox
// shares one PortalUser, linked to every contract they signed.
const PortalUserSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true, trim: true, lowercase: true },
    name: { type: String, default: '' },
    // Edited on the portal Profile page (docs/clients-portal-design.md §5.2),
    // which also copies it to purchasers[i].phone on the user's current
    // contracts. '' = never set here.
    phone: { type: String, trim: true, default: '' },
    // bcryptjs (cost 12). Empty until the invite link is used.
    passwordHash: { type: String, default: '' },
    contracts: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'AlarmContract' }], default: [], index: true },
    // One live single-use token at a time (invite = set password, 7 days;
    // reset = forgot password, 1 hour). Only the sha256 hex is stored.
    tokenHash: { type: String, default: null, index: { sparse: true } },
    tokenPurpose: { type: String, enum: ['invite', 'reset', null], default: null },
    tokenExpiresAt: { type: Date, default: null },
    // Embedded in the session JWT as `pv`; bumped on every password set/reset,
    // which logs out every existing session.
    tokenVersion: { type: Number, default: 0 },
    passwordSetAt: { type: Date, default: null },
    // Which link set the current password (portalTokens.consumeToken writes
    // the consumed token's purpose). paylink.verifyPayLink tolerates the
    // single tokenVersion bump of an INVITE-link password set (the welcome
    // email's two links keep working together); a 'reset' ("Forgot password")
    // always revokes outstanding pay links. '' = set before this field existed.
    passwordSetVia: { type: String, enum: ['', 'invite', 'reset'], default: '' },
    lastLoginAt: { type: Date, default: null },
    failedLogins: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
    disabled: { type: Boolean, default: false },
  },
  { timestamps: true }
);

module.exports = mongoose.model('PortalUser', PortalUserSchema);
