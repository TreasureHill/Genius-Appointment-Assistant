const mongoose = require('mongoose');

// Uploaded branding files (today: the logo, key 'logo'), stored in Mongo like
// contract documents so the box stays disposable. Served by GET /api/brand/logo
// (falls back to the bundled server/src/assets/apex-logo.png).
const MAX_ASSET_BYTES = 2 * 1024 * 1024;

const BrandAssetSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    contentType: { type: String, default: 'image/png' },
    data: { type: Buffer, required: true },
    size: { type: Number, required: true, max: MAX_ASSET_BYTES },
    sha256: { type: String, default: '' },
    uploadedBy: { type: String, default: '' },
  },
  { timestamps: true }
);

BrandAssetSchema.statics.MAX_BYTES = MAX_ASSET_BYTES;

module.exports = mongoose.model('BrandAsset', BrandAssetSchema);
