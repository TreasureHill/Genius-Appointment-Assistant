const mongoose = require('mongoose');
const env = require('./env');

mongoose.set('strictQuery', true);

// The connection string carries the database password (mongodb+srv://user:pass@host):
// never print it. mongodb://user:pass@host/db -> mongodb://user:****@host/db; URLs
// without a password are returned unchanged.
function redactMongoUrl(url) {
  return String(url || '').replace(/(\/\/[^:/@]+):[^@/]*@/, '$1:****@');
}

async function connect() {
  await mongoose.connect(env.mongoUrl, {
    serverSelectionTimeoutMS: 10_000,
  });
  console.log(`[db] connected to ${redactMongoUrl(env.mongoUrl)}`);
}

module.exports = { connect, mongoose, redactMongoUrl };
