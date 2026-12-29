import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { readFileSync, readdirSync, statSync } from 'node:fs';

const dist = fileURLToPath(new URL('./dist/', import.meta.url));
const names = readdirSync(dist).filter((n) => n.endsWith('.html'));
const pages = new Map(names.map((n) => [n, readFileSync(join(dist, n), 'utf8')]));
const ids = (name) => [...pages.get(name).matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);

test('every link, picture and section the pages point to exists', () => {
  assert.deepEqual(names.sort(), ['404.html', 'index.html', 'privacy.html', 'security.html', 'terms.html']);
  for (const [name, html] of pages) {
    assert.equal(ids(name).length, new Set(ids(name)).size, `${name} repeats an id`);
    for (const [, ref] of html.matchAll(/(?:href|src|srcset)="([^"]+)"/g)) {
      if (ref.startsWith('https://') || ref === '/twinwork/') continue;
      const [file, id] = ref.split('#');
      if (file) assert.ok(statSync(join(dist, file)).isFile(), ref);
      if (id) assert.ok(ids(file || name).includes(id), `${name}: ${ref}`);
    }
  }
});

test('pages load nothing from other websites, as the privacy page promises', () => {
  const style = readFileSync(join(dist, 'style.css'), 'utf8');
  for (const [, ref] of style.matchAll(/url\(([^)]+)\)/g)) assert.ok(statSync(join(dist, ref)).isFile(), ref);
  for (const [name, html] of pages) {
    assert.doesNotMatch(html, /<(?:script|img|source|iframe|link)[^>]+(?:src|srcset|href)="(?:https?:)?\/\//, name);
    assert.doesNotMatch(html, /<form|document\.cookie/, name);
  }
});

test('every page links to privacy, terms and security', () => {
  for (const [name, html] of pages) {
    if (name === '404.html') continue;
    for (const to of ['privacy', 'terms', 'security']) assert.ok(html.includes(`href="${to}.html"`), `${name}: ${to}`);
  }
});
