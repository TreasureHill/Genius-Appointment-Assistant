const express = require('express');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { requireAdmin, invalidateUser } = require('../middleware/auth');
const { MODULES, LEVELS, profileFor, validateUserInput, validatePassword } = require('../services/access');

// Staff accounts (docs/users-modules-design.md §4.3), admins only — index.js
// mounts it behind requireAuth + requireAdmin and the router checks again.
//
//   GET   /                     → { items: [profile + createdAt, createdBy, updatedAt, updatedBy] }
//   POST  /                     { username, name, email, role, modules, password } → 201 user
//                               (mustChangePassword: true — the password is a temporary one)
//   PATCH /:id                  { name, email, role, modules, active } → user
//   POST  /:id/reset-password   { password } → user (mustChangePassword: true, tokenVersion + 1)
//
// Rules (409 invalid_state, with `field` when one is to blame):
//   - an admin can neither deactivate nor demote themself
//   - no change may leave the system without an active admin (checked before
//     the write, and again after it so two admins demoting each other at the
//     same moment cannot both win: the loser's change is undone whole, its
//     target keeps every field and its sessions)
//   - usernames and emails are unique; an email may not equal another
//     account's username either (login tries usernames first, so that
//     account could never sign in by email)
// A change to role, modules (members only: an admin is manager of both
// whatever is stored) or active bumps tokenVersion, which ends the user's
// sessions; every change calls invalidateUser so this process sees it at once
// (the others within the 30 s cache). A password reset always bumps it.
// Validation is access.validateUserInput / validatePassword: 400
// validation_failed { field, message, problems } for create / update, 400
// weak_password for a reset. No staff emails are ever sent from here.
const router = express.Router();
router.use(requireAdmin);

// Model and bcrypt behind a seam so the tests run the handlers on stubs.
const deps = {
  User: () => require('../models/User'),
  hash: (password) => bcrypt.hash(password, 10),
};

const who = (req) => (req.user && req.user.username) || '';
const plain = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);

// The stored levels (junk → 'none'), whatever the role.
function storedModules(u) {
  const m = (u && u.modules) || {};
  return Object.fromEntries(MODULES.map((k) => [k, LEVELS.includes(m[k]) ? m[k] : 'none']));
}
const sameModules = (a, b) => MODULES.every((k) => a[k] === b[k]);

const listItem = (u) => ({
  ...profileFor(u),
  createdAt: u.createdAt || null,
  createdBy: u.createdBy || '',
  updatedAt: u.updatedAt || null,
  updatedBy: u.updatedBy || '',
});

function validationResponse(res, problems) {
  const first = problems[0];
  return res.status(400).json({ error: 'validation_failed', field: first.field, message: first.message, problems });
}
const conflict = (res, message, field) => res.status(409).json({ error: 'invalid_state', message, ...(field ? { field } : {}) });
const notFound = (res) => res.status(404).json({ error: 'not_found', message: 'User not found' });
const LAST_ADMIN = 'This is the last active admin; make another user an admin first';

const activeAdmins = (User, exceptId) =>
  User.countDocuments({ ...(exceptId ? { _id: { $ne: exceptId } } : {}), role: 'admin', active: { $ne: false } });

// The first clash with another account, or null.
async function findDuplicate(User, { id, username, email }) {
  const others = id ? { _id: { $ne: id } } : {};
  if (username && (await User.findOne({ ...others, username }).select('_id').lean())) {
    return { field: 'username', message: `The username "${username}" is already taken` };
  }
  if (email && (await User.findOne({ ...others, $or: [{ email }, { username: email }] }).select('_id').lean())) {
    return { field: 'email', message: `Another user already uses ${email}` };
  }
  return null;
}

// E11000 from the unique indexes (a race past findDuplicate).
function duplicateConflict(res, err) {
  const field = Object.keys((err && err.keyPattern) || {})[0] || '';
  return conflict(res, field === 'email' ? 'Another user already uses that email' : 'That username is already taken', field);
}

router.get('/', async (req, res) => {
  const users = await deps.User().find({}).select('-passwordHash').sort({ username: 1 }).lean();
  res.set('Cache-Control', 'private, no-store');
  res.json({ items: users.map(listItem) });
});

router.post('/', async (req, res) => {
  const { value, problems } = validateUserInput(req.body, { creating: true });
  if (problems.length) return validationResponse(res, problems);
  const User = deps.User();
  const dup = await findDuplicate(User, { username: value.username, email: value.email });
  if (dup) return conflict(res, dup.message, dup.field);
  const passwordHash = await deps.hash(value.password);
  let created;
  try {
    created = await User.create({
      username: value.username,
      name: value.name,
      email: value.email,
      passwordHash,
      role: value.role,
      modules: value.modules,
      active: value.active !== false,
      mustChangePassword: true,
      tokenVersion: 0,
      createdBy: who(req),
      updatedBy: who(req),
    });
  } catch (err) {
    if (err && err.code === 11000) return duplicateConflict(res, err);
    throw err;
  }
  res.status(201).json(listItem(plain(created)));
});

router.patch('/:id', async (req, res) => {
  const id = String(req.params.id);
  if (!mongoose.isValidObjectId(id)) return notFound(res);
  const { value, problems } = validateUserInput(req.body, { creating: false });
  if (problems.length) return validationResponse(res, problems);
  const User = deps.User();
  const current = await User.findById(id).select('-passwordHash').lean();
  if (!current) return notFound(res);

  const before = { role: current.role === 'admin' ? 'admin' : 'member', active: current.active !== false, modules: storedModules(current) };
  const after = {
    role: value.role !== undefined ? value.role : before.role,
    active: value.active !== undefined ? value.active : before.active,
    modules: value.modules ? { ...before.modules, ...value.modules } : before.modules,
  };
  const self = String(current._id) === String(req.user.id);
  if (self && !after.active) return conflict(res, 'You cannot deactivate your own account', 'active');
  if (self && before.role === 'admin' && after.role !== 'admin') return conflict(res, 'You cannot remove your own admin role', 'role');
  const losesAdmin = before.role === 'admin' && before.active && !(after.role === 'admin' && after.active);
  const lastAdminField = after.role === 'admin' ? 'active' : 'role';
  if (losesAdmin && !(await activeAdmins(User, current._id))) return conflict(res, LAST_ADMIN, lastAdminField);
  if (value.email && value.email !== (current.email || '')) {
    const dup = await findDuplicate(User, { id: current._id, email: value.email });
    if (dup) return conflict(res, dup.message, dup.field);
  }

  const $set = { updatedBy: who(req) };
  for (const k of ['name', 'email', 'role', 'active']) if (value[k] !== undefined) $set[k] = value[k];
  if (value.modules) $set.modules = after.modules;
  const accessChanged =
    before.role !== after.role || before.active !== after.active || (after.role !== 'admin' && !sameModules(before.modules, after.modules));

  // Taking an admin away is written in two steps: role / active alone, then
  // the last-admin rule again (two admins demoting each other at the same
  // moment both pass the check above; the one that would leave none is
  // refused here), then everything else with the tokenVersion bump. The
  // second step never writes role / active again: the check only covered the
  // first write (a concurrent refused change may have put this user back
  // since). Undoing the first step puts back exactly what it wrote, so a
  // refused change leaves the user as it was: no other field, no session
  // ended, same updatedAt. A change that fails after the check is undone the
  // same way.
  const putBackAdmin = async () => {
    await User.updateOne({ _id: current._id }, { $set: { role: 'admin', active: true } }, { timestamps: false });
    invalidateUser(current._id);
  };
  if (losesAdmin) {
    await User.updateOne({ _id: current._id }, { $set: { role: after.role, active: after.active } }, { timestamps: false });
    if (!(await activeAdmins(User))) {
      await putBackAdmin();
      return conflict(res, LAST_ADMIN, lastAdminField);
    }
    delete $set.role;
    delete $set.active;
  }
  let updated;
  try {
    updated = await User.findOneAndUpdate({ _id: current._id }, accessChanged ? { $set, $inc: { tokenVersion: 1 } } : { $set }, { new: true })
      .select('-passwordHash')
      .lean();
  } catch (err) {
    if (losesAdmin) await putBackAdmin().catch(() => {});
    if (err && err.code === 11000) return duplicateConflict(res, err);
    throw err;
  } finally {
    invalidateUser(current._id);
  }
  if (!updated) return notFound(res);
  res.json(listItem(updated));
});

router.post('/:id/reset-password', async (req, res) => {
  const id = String(req.params.id);
  if (!mongoose.isValidObjectId(id)) return notFound(res);
  const User = deps.User();
  const current = await User.findById(id).select('username').lean();
  if (!current) return notFound(res);
  const password = req.body && typeof req.body === 'object' ? req.body.password : undefined;
  const problem = validatePassword(password, current.username);
  if (problem) return res.status(400).json({ error: 'weak_password', field: 'password', message: problem });
  const passwordHash = await deps.hash(password);
  let updated;
  try {
    updated = await User.findOneAndUpdate(
      { _id: current._id },
      { $set: { passwordHash, mustChangePassword: true, updatedBy: who(req) }, $inc: { tokenVersion: 1 } },
      { new: true }
    )
      .select('-passwordHash')
      .lean();
  } finally {
    invalidateUser(current._id);
  }
  if (!updated) return notFound(res);
  res.json(listItem(updated));
});

router._deps = deps;

module.exports = router;
