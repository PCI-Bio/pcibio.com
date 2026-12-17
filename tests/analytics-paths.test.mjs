// Run with: npm test (node's built-in test runner; no keys or network needed).
//
// Every page that loads Vercel Web Analytics or Speed Insights pastes one block
// before them. The block tells both to record the page path only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pages = readdirSync(root)
  .filter((name) => name.endsWith('.html'))
  .map((name) => ({ name, html: readFileSync(join(root, name), 'utf8') }));
const counted = pages.filter((page) => page.html.includes('/_vercel/'));

// The block is a plain inline script, so it has run by the time the deferred scripts start.
function blockOf(html) {
  const found = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].filter((m) => m[1].includes("'beforeSend'"));
  return found.length === 1 ? { code: found[0][1], at: found[0].index } : null;
}

// Runs the block in an empty window and reads the two queues the way the vendor scripts do.
function rules(code) {
  const window = {};
  vm.runInNewContext(code, { window, URL });
  const rule = (queue) => {
    let fn;
    (queue || []).forEach(([name, value]) => {
      if (name === 'beforeSend') fn = value;
    });
    return fn;
  };
  return [rule(window.vaq), rule(window.siq)];
}

const reference = blockOf(readFileSync(join(root, 'index.html'), 'utf8'));

test('every page that loads analytics has the same block before the analytics scripts', () => {
  assert.ok(reference, 'index.html has the block');
  assert.ok(counted.length > 0, 'some pages load analytics');
  for (const { name, html } of counted) {
    const block = blockOf(html);
    assert.ok(block, `${name} has the block once`);
    assert.equal(block.code, reference.code, `${name} has the same block as index.html`);
    assert.ok(block.at < html.indexOf('/_vercel/'), `${name} has the block before the analytics scripts`);
  }
});

test('page views and page-speed records keep the page path and nothing after it', () => {
  const cases = [
    ['https://pcibio.com/', 'https://pcibio.com/'],
    ['https://pcibio.com/product.html?code=EXAMPLE-1', 'https://pcibio.com/product.html'],
    ['https://pcibio.com/account.html#orders', 'https://pcibio.com/account.html'],
    ['https://pcibio.com/#first=made.up.value&second=made-up', 'https://pcibio.com/'],
    ['https://pcibio.com/index.html?first=made-up&utm_source=made-up#top', 'https://pcibio.com/index.html'],
    ['https://pcibio.com/contact.html?name=made-up&note=made%20up', 'https://pcibio.com/contact.html'],
  ];
  const [pageView, pageSpeed] = rules(reference.code);
  for (const rule of [pageView, pageSpeed]) {
    assert.equal(typeof rule, 'function');
    for (const [address, expected] of cases) {
      const sent = rule({ type: 'pageview', url: address, route: '/kept' });
      assert.equal(sent.url, expected);
      assert.equal(sent.type, 'pageview');
      assert.equal(sent.route, '/kept');
      assert.ok(!JSON.stringify(sent).includes('made'), 'nothing from the query string or after # is left');
    }
  }
});

test('an address that cannot be read sends nothing', () => {
  for (const rule of rules(reference.code)) {
    assert.equal(rule({ type: 'pageview', url: 'not an address' }), null);
    assert.equal(rule({ type: 'pageview' }), null);
  }
});

test("the site's script policy lets the block run", () => {
  const { headers } = JSON.parse(readFileSync(join(root, 'vercel.json'), 'utf8'));
  const policy = headers.flatMap((rule) => rule.headers).find((h) => h.key === 'Content-Security-Policy').value;
  const sources = policy.split(';').map((part) => part.trim().split(/\s+/)).find((part) => part[0] === 'script-src');
  const hash = `'sha256-${createHash('sha256').update(reference.code).digest('base64')}'`;
  // A browser ignores 'unsafe-inline' as soon as the policy lists a hash or a nonce.
  const listsHashes = sources.some((source) => /^'(sha(256|384|512)|nonce)-/.test(source));
  assert.ok(
    sources.includes(hash) || (sources.includes("'unsafe-inline'") && !listsHashes),
    `script-src must allow inline scripts or list ${hash}`,
  );
});
