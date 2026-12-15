const mongoose = require('mongoose');
const { LEVELS, ROLES } = require('../services/access');

// Staff accounts (docs/users-modules-design.md §3). Access rules live in
// services/access.js; this file is only the storage shape.
//
//   username            login name (lowercase, unique, never changes)
//   name / email        display name; optional email (login by email too).
//                       Unique when non-empty: a partial index, so any number
//                       of accounts can leave it blank
//   role                'admin' (everything) | 'member' (per-module levels)
//   modules.*           'none' | 'staff' | 'manager' per module
//   active              false = cannot log in; every session is refused
//   mustChangePassword  set by an admin create / reset; cleared by the user's
//                       own change-password. Until then requireAuth answers
//                       403 password_change_required
//   tokenVersion        the `tv` claim of every session; bumping it logs the
//                       user out everywhere (password change / reset, role,
//                       modules or active change)
//
// Documents written before roles existed have only username / passwordHash /
// role 'admin'; scripts/seedBoot.migrateUsers fills the rest at boot, and a
// missing role becomes 'admin' (every account then was an admin).
const level = () => ({ type: String, enum: LEVELS, default: 'none' });

const UserSchema = new mongoose.Schema(
  {
    username: { type: String, required: true, unique: true, trim: true, lowercase: true },
    name: { type: String, default: '', trim: true },
    email: { type: String, default: '', trim: true, lowercase: true },
    passwordHash: { type: String, required: true },
    role: { type: String, enum: ROLES, default: 'member' },
    modules: {
      appointments: level(),
      monitoring: level(),
    },
    active: { type: Boolean, default: true },
    mustChangePassword: { type: Boolean, default: false },
    tokenVersion: { type: Number, default: 0 },
    lastLoginAt: { type: Date, default: null },
    createdBy: { type: String, default: '' },
    updatedBy: { type: String, default: '' },
  },
  { timestamps: true }
);

// Unique email only when one is set ('' is never indexed).
UserSchema.index({ email: 1 }, { unique: true, partialFilterExpression: { email: { $gt: '' } } });

module.exports = mongoose.model('User', UserSchema);
