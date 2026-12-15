const mongoose = require('mongoose');

// The panel codes of one alarm monitoring contract (passcode phrase, duress
// phrase, duress PIN, one PIN per user), encrypted at rest with AES-256-GCM
// (services/contracts/codes.js secretBox). Never populated into list
// endpoints; revealing is an explicit, audited admin action. A regenerate
// replaces the box and bumps `version` (AlarmContract.alarm.codesVersion
// mirrors it).
const AlarmSecretSchema = new mongoose.Schema(
  {
    contract: { type: mongoose.Schema.Types.ObjectId, ref: 'AlarmContract', required: true, unique: true },
    version: { type: Number, default: 1 },
    // 'v1:<iv>:<tag>:<ciphertext>' of the JSON codes object.
    box: { type: String, required: true },
    createdBy: { type: String, default: '' },
  },
  { timestamps: true }
);

module.exports = mongoose.model('AlarmSecret', AlarmSecretSchema);
