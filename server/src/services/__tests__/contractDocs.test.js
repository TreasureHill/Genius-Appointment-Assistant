/**
 * The owner's docs against the code (review R3-01, R3-05, D5, D6):
 *  - README.md and docs/vps-deploy-runbook.md list every Stripe webhook event
 *    the app handles (billing.HANDLED_EVENTS), and the runbook gives the count;
 *  - neither says DocuSign is checked every 20 minutes (the poller runs every
 *    5 minutes, each agreement at most once every 15 minutes);
 *  - .env.example lists every variable the server reads (process.env.X under
 *    server/src), the README variable table names only real variables, and
 *    the JWT_SECRET placeholder is the one the server refuses in production;
 *  - the README links the runbook's "After you deploy this update" section
 *    and the design doc.
 * Reads files only: no database, no network.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { t, group, done } = require('./contractHarness')(__filename);
const env = require('../../config/env');
const billing = require('../contracts/billing');
const docusignPoller = require('../../workers/docusignPoller');

const EVENTS = [...billing.HANDLED_EVENTS]; // a Set in billing.js

const ROOT = path.resolve(__dirname, '../../../..');
const SERVER_SRC = path.resolve(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const README = read('README.md');
const RUNBOOK = read('docs/vps-deploy-runbook.md');
const ENV_EXAMPLE = read('.env.example');
const DOCS = [
  ['README.md', README],
  ['docs/vps-deploy-runbook.md', RUNBOOK],
];

// Paragraphs: text between blank lines (a list item or a table row stays with
// its neighbours, which is what "pairs X with Y" means here).
const paragraphs = (text) => text.split(/\n\s*\n/);

// Every process.env name read by server code (tests excluded).
function serverEnvNames() {
  const names = new Set();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__' && entry.name !== 'node_modules') walk(p);
      } else if (entry.name.endsWith('.js')) {
        const src = fs.readFileSync(p, 'utf8');
        for (const m of src.matchAll(/process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g)) names.add(m[1]);
        for (const m of src.matchAll(/process\.env\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g)) names.add(m[1]);
      }
    }
  };
  walk(SERVER_SRC);
  return names;
}
const exampleNames = () => new Set([...ENV_EXAMPLE.matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));

// ---- Stripe webhook events ----------------------------------------------------

group('Stripe webhook events in the docs');

t('billing handles 16 Stripe events (the count the docs give)', () => {
  assert.strictEqual(EVENTS.length, 16);
});

for (const [name, text] of DOCS) {
  t(`${name} lists every event in billing.HANDLED_EVENTS`, () => {
    const missing = EVENTS.filter((e) => !text.includes(`\`${e}\``) && !new RegExp(`^\\s*${e.replace(/\./g, '\\.')}\\s*$`, 'm').test(text));
    assert.deepStrictEqual(missing, [], `${name} does not list: ${missing.join(', ')}`);
  });
}

t('the runbook gives the event count and no old count', () => {
  assert.match(RUNBOOK, new RegExp(`\\b${EVENTS.length} events\\b`));
  for (const [name, text] of DOCS) assert.doesNotMatch(text, /\b1[34] events\b/, `${name} still gives an old event count`);
});

t('both name the 3 events an endpoint made for v2 must add', () => {
  for (const [name, text] of DOCS) {
    const upgrade = paragraphs(text).find((p) => /existing endpoint/i.test(p) && p.includes('invoice.payment_action_required'));
    assert.ok(upgrade, `${name} has no upgrade step for the existing endpoint`);
    for (const e of ['invoice.payment_action_required', 'refund.updated', 'refund.failed']) assert.ok(upgrade.includes(e), `${name}: upgrade step lacks ${e}`);
  }
});

// ---- DocuSign check timing ----------------------------------------------------

group('DocuSign check timing in the docs');

t('the poller really runs every 5 minutes with a 15-minute quiet time', () => {
  assert.strictEqual(docusignPoller.CRON, '*/5 * * * *');
  assert.strictEqual(docusignPoller.QUIET_MS, 15 * 60 * 1000);
});

for (const [name, text] of DOCS) {
  t(`${name} never pairs DocuSign checks with "20 minutes"`, () => {
    const bad = paragraphs(text).filter((p) => /\b20[\s-]*min(ute)?s?\b/i.test(p) && /docusign|poll|check|connect/i.test(p));
    assert.deepStrictEqual(bad.map((p) => p.trim().slice(0, 120)), [], `${name} pairs DocuSign checks with 20 minutes`);
  });
  t(`${name} gives the real timing (every 5 minutes, at most once every 15)`, () => {
    const ok = paragraphs(text).some((p) => /docusign/i.test(p) && /every\s+5\s+minutes/i.test(p) && /15\s+minutes/i.test(p));
    assert.ok(ok, `${name} does not say "every 5 minutes … 15 minutes" for DocuSign`);
  });
}

// ---- environment variables ----------------------------------------------------

group('environment variables');

t('.env.example lists every variable the server reads', () => {
  const read = serverEnvNames();
  const listed = exampleNames();
  assert.ok(read.size > 20, `found only ${read.size} variables: the scan is broken`);
  const missing = [...read].filter((n) => !listed.has(n)).sort();
  assert.deepStrictEqual(missing, [], `.env.example lacks: ${missing.join(', ')}`);
});

t('.env.example lists no variable the server does not read', () => {
  const read = serverEnvNames();
  const extra = [...exampleNames()].filter((n) => !read.has(n)).sort();
  assert.deepStrictEqual(extra, [], `.env.example lists unused: ${extra.join(', ')}`);
});

t('the README variable table names only variables the server reads', () => {
  const start = README.indexOf('### Environment variables');
  assert.ok(start >= 0, 'README has no "Environment variables" section');
  const section = README.slice(start, README.indexOf('\n#', start + 10));
  const rows = section.split('\n').filter((l) => /^\|\s*`/.test(l));
  assert.ok(rows.length >= 10, 'README variable table not found');
  const read = serverEnvNames();
  const named = new Set(rows.flatMap((l) => [...l.split('|')[1].matchAll(/`([A-Z][A-Z0-9_]+)`/g)].map((m) => m[1])));
  const unknown = [...named].filter((n) => !read.has(n)).sort();
  assert.deepStrictEqual(unknown, [], `README documents unknown variables: ${unknown.join(', ')}`);
});

t('the JWT_SECRET placeholder is the one production refuses', () => {
  const m = ENV_EXAMPLE.match(/^JWT_SECRET=(.*)$/m);
  assert.ok(m, '.env.example has no JWT_SECRET line');
  assert.strictEqual(m[1].trim(), env.EXAMPLE_JWT_SECRET);
});

t('.env.example holds placeholders only (no live keys)', () => {
  assert.doesNotMatch(ENV_EXAMPLE, /^(STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET|RESEND_API_KEY|DOCUSIGN_CONNECT_HMAC_KEYS|APP_ENCRYPTION_KEY|PORTAL_JWT_SECRET)=\S+/m);
  assert.doesNotMatch(ENV_EXAMPLE, /\b(sk|rk)_live_[A-Za-z0-9]{8,}|\bwhsec_[A-Za-z0-9]{8,}|\bre_[A-Za-z0-9]{12,}/);
});

// ---- links ----------------------------------------------------------------------

group('links between the docs');

t('the runbook has the "After you deploy this update" section', () => {
  assert.match(RUNBOOK, /^## After you deploy this update$/m);
  assert.match(RUNBOOK, /^### Owner decisions still open$/m);
});

t('the README links that section and the design doc', () => {
  assert.ok(README.includes('docs/vps-deploy-runbook.md#after-you-deploy-this-update'));
  assert.ok(README.includes('docs/clients-portal-design.md'));
  assert.match(README, /^## What's new in Alarm Monitoring v3$/m);
});

t('the README and the runbook name only real npm scripts', () => {
  const rootPkg = JSON.parse(read('package.json'));
  const serverPkg = JSON.parse(read('server/package.json'));
  assert.ok(rootPkg.scripts && rootPkg.scripts.build, 'root package.json has no build script');
  assert.ok(serverPkg.scripts['stripe:shared-customers'], 'the "After you deploy" steps run npm run stripe:shared-customers -w server');
  for (const [name, text] of DOCS) {
    for (const m of text.matchAll(/npm run ([a-z][a-z:-]*) -w server/g)) {
      assert.ok(serverPkg.scripts[m[1]], `${name}: server/package.json has no "${m[1]}" script`);
    }
  }
});

module.exports = done();
