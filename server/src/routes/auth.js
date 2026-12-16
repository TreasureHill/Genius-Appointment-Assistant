const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const { signToken, setAuthCookie, clearAuthCookie, authenticate, invalidateUser, userCacheMark } = require('../middleware/auth');
const { profileFor, validatePassword } = require('../services/access');

// Staff sign-in (docs/users-modules-design.md §4.3), mounted at /api/auth
// BEFORE the requireAuth wall:
//
//   POST /login            { username (or email), password } → profile + sid cookie
//   POST /logout           → { ok: true } (clears the cookie)
//   GET  /me               (authenticate) → profile
//   POST /change-password  (authenticate) { currentPassword, newPassword } → profile
//
// Login looks the name up as a username first, then (when it holds an '@')
// as an email, so an old username that happens to be an address still wins.
// Unknown user, wrong password and a deactivated account all answer the same
// 401 invalid_credentials, after the same bcrypt work (a dummy hash when there
// is no user), so the answer never tells which accounts exist.
//
// /me and /change-password use `authenticate`, not requireAuth: a user who
// must change their password reaches exactly these (and logout).
// change-password checks the current password (400 invalid_credentials),
// applies access.validatePassword and refuses the current one (400
// weak_password), then — in one atomic update that only applies while the
// session's tokenVersion is still the stored one — stores the new hash,
// clears mustChangePassword and bumps tokenVersion: every other session ends,
// this one gets a fresh cookie. Both sign with signToken(user, { since }) and
// a mark taken before the read, so an admin's change landing meanwhile is
// never cached over (middleware/auth).
const router = express.Router();

// Models and bcrypt behind a seam so the tests run the real handlers on stubs.
const deps = {
  User: () => require('../models/User'),
  compare: (password, hash) => bcrypt.compare(password, hash),
  hash: (password) => bcrypt.hash(password, 10),
};

// bcrypt of a random value nobody knows: compared against when there is no
// such user, so a miss costs the same time as a wrong password.
const DUMMY_HASH = '$2a$10$E2FPRvQCqf8F.tPeR33Hlu7z7eW.35SOciRXiBNMuWqa8CLpeABYS';

// Failed sign-ins only: a shared office IP with many staff signing in at the
// start of the day must not lock everyone out; guessing still stops after 20
// wrong passwords per 15 minutes per IP.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
});

const passwordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
});

const text = (v) => (typeof v === 'string' ? v : '');

async function findForLogin(User, login) {
  const byName = await User.findOne({ username: login }).lean();
  if (byName || !login.includes('@')) return byName;
  return User.findOne({ email: login }).lean();
}

router.post('/login', loginLimiter, async (req, res) => {
  const body = req.body || {};
  const login = text(body.username || body.email).trim().toLowerCase();
  const password = text(body.password);
  if (!login || !password) return res.status(400).json({ error: 'username_and_password_required' });
  const User = deps.User();
  const since = userCacheMark();
  const user = await findForLogin(User, login);
  const ok = await deps.compare(password, user ? user.passwordHash : DUMMY_HASH);
  if (!user || !ok || user.active === false) return res.status(401).json({ error: 'invalid_credentials' });
  const lastLoginAt = new Date();
  await User.updateOne({ _id: user._id }, { $set: { lastLoginAt } });
  const fresh = { ...user, lastLoginAt };
  setAuthCookie(res, signToken(fresh, { since }));
  res.json(profileFor(fresh));
});

router.post('/logout', (req, res) => {
  clearAuthCookie(res);
  res.json({ ok: true });
});

router.get('/me', authenticate, (req, res) => {
  res.json(profileFor(req.authUser));
});

router.post('/change-password', passwordLimiter, authenticate, async (req, res) => {
  const body = req.body || {};
  const currentPassword = text(body.currentPassword);
  const newPassword = body.newPassword;
  // The session's tokenVersion (authenticate matched it against the token):
  // the write below only applies while the stored one is still this.
  const sessionTv = req.authUser.tokenVersion;
  const User = deps.User();
  const user = await User.findById(req.user.id).lean();
  if (!user || user.active === false || (Number(user.tokenVersion) || 0) !== sessionTv) {
    invalidateUser(req.user.id);
    clearAuthCookie(res);
    return res.status(401).json({ error: 'invalid_token' });
  }
  if (!currentPassword || !(await deps.compare(currentPassword, user.passwordHash))) {
    return res.status(400).json({ error: 'invalid_credentials', field: 'currentPassword', message: 'The current password is not right' });
  }
  const problem =
    validatePassword(newPassword, user.username) || (newPassword === currentPassword ? 'Choose a password different from the current one' : null);
  if (problem) return res.status(400).json({ error: 'weak_password', field: 'newPassword', message: problem });

  const passwordHash = await deps.hash(newPassword);
  invalidateUser(user._id);
  const since = userCacheMark();
  const updated = await User.findOneAndUpdate(
    { _id: user._id, tokenVersion: sessionTv ? sessionTv : { $in: [0, null] } },
    { $set: { passwordHash, mustChangePassword: false, updatedBy: user.username }, $inc: { tokenVersion: 1 } },
    { new: true }
  ).lean();
  // The session was ended elsewhere (an admin reset or deactivated the
  // account) between the check and the write: nothing changed.
  if (!updated) {
    clearAuthCookie(res);
    return res.status(401).json({ error: 'invalid_token' });
  }
  setAuthCookie(res, signToken(updated, { since }));
  res.json(profileFor(updated));
});

router._deps = deps;

module.exports = router;
