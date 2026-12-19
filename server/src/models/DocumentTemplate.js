const mongoose = require('mongoose');

// Editable templates for the alarm monitoring documents (agreement text,
// welcome packet, code sheet, proof of monitoring) and every contract email.
// Bodies carry Handlebars placeholders ({{homeowner.name}}) and, for PDFs,
// block tags ([[usercodes]]) that position generated content. Seeded from
// services/contracts/templateDefaults.js at boot; "Reset to default" restores
// the code copy. The last HISTORY_LIMIT versions are kept on the document.
//
// Upgrades (templates.upgradeDefaults at boot): a row whose content is still a
// previous code default is moved to the new default (updatedBy
// 'system-upgrade'); an edited row, and always the agreement, only gets
// upgradeAvailable so the editor can offer "Use the new default".
// defaultFingerprint remembers which default the flag was raised for, so a
// dismissed banner stays dismissed until the code default changes again.
const TEMPLATE_KINDS = ['pdf', 'email'];
const HISTORY_LIMIT = 10;

const HistorySchema = new mongoose.Schema(
  {
    version: { type: Number, required: true },
    subject: { type: String, default: '' },
    title: { type: String, default: '' },
    subtitle: { type: String, default: '' },
    headerNote: { type: String, default: '' },
    cover: { type: Boolean, default: false },
    body: { type: String, default: '' },
    updatedAt: { type: Date, default: Date.now },
    updatedBy: { type: String, default: '' },
  },
  { _id: false }
);

const DocumentTemplateSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true }, // 'code_sheet', 'email_welcome', …
    kind: { type: String, enum: TEMPLATE_KINDS, required: true },
    name: { type: String, default: '' },
    description: { type: String, default: '' },
    // Email templates: the subject line (placeholders allowed).
    subject: { type: String, default: '' },
    // PDF templates: page title / subtitle (code sheet header) and the small
    // note printed top-right on every page; cover = dark cover band first.
    title: { type: String, default: '' },
    subtitle: { type: String, default: '' },
    headerNote: { type: String, default: '' },
    cover: { type: Boolean, default: false },
    body: { type: String, default: '' },
    enabled: { type: Boolean, default: true },
    version: { type: Number, default: 1 },
    updatedBy: { type: String, default: '' },
    history: { type: [HistorySchema], default: [] },
    upgradeAvailable: { type: Boolean, default: false },
    defaultFingerprint: { type: String, default: '' },
  },
  { timestamps: true }
);

DocumentTemplateSchema.statics.KINDS = TEMPLATE_KINDS;
DocumentTemplateSchema.statics.HISTORY_LIMIT = HISTORY_LIMIT;

module.exports = mongoose.model('DocumentTemplate', DocumentTemplateSchema);
