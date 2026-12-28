/**
 * Sync published GitHub Issues into content.json.
 *
 * Rules:
 *   - Issue with label `blog`, open, and without label `draft` => published post.
 *   - Closing the issue or adding `draft` => post is removed from the site.
 *   - Title -> post title, body -> Markdown article body.
 *   - Optional first line `slug: my-custom-slug` overrides the URL slug.
 *   - Issue labels other than `blog`/`draft` become post tags.
 *   - Only Issue-generated posts are kept; manual entries in content.json are dropped.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { esc, markdownBlocks } = require('../assets/render.js');

const repo = process.env.GITHUB_REPOSITORY;
const token = process.env.GITHUB_TOKEN;
const api = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
const SITE_URL = 'https://abgrvw.pages.dev';
const contentPath = path.resolve(process.cwd(), 'content.json');
const feedPath = path.resolve(process.cwd(), 'feed.xml');

if (!repo || !token) {
  console.error('GITHUB_REPOSITORY and GITHUB_TOKEN are required.');
  process.exit(1);
}

function labelNames(issue) {
  return (issue.labels || []).map(function (l) {
    return typeof l === 'string' ? l : l.name;
  }).map(function (n) { return String(n || '').toLowerCase(); });
}

function tagNames(issue) {
  var reserved = { blog: true, draft: true };
  return (issue.labels || []).map(function (l) {
    return typeof l === 'string' ? l : l.name;
  }).map(function (n) { return String(n || '').trim(); })
    .filter(function (n) { return n && !reserved[n.toLowerCase()]; });
}

function readingMinutes(body) {
  const text = String(body || '');
  const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
  const words = (text.replace(/[\u3400-\u9fff]/g, ' ').match(/[A-Za-z0-9]+/g) || []).length;
  return Math.max(1, Math.round(cjk / 400 + words / 200));
}

function toPost(issue) {
  let body = String(issue.body || '').replace(/\r\n?/g, '\n').trim();
  const slugMatch = body.match(/^\s*slug:\s*([a-z0-9][a-z0-9-]{0,60})\s*(?:\n|$)/i);
  const slug = slugMatch ? slugMatch[1].toLowerCase() : 'issue-' + issue.number;
  if (slugMatch) body = body.slice(slugMatch[0].length).trim();
  body = body.replaceAll('https://abgrvw.vercel.app/images/', '/images/');

  return {
    slug: slug,
    title: String(issue.title || 'Untitled').trim(),
    date: String(issue.created_at || '').slice(0, 10) + ' · ' + readingMinutes(body) + ' min read',
    publishedAt: String(issue.created_at || new Date().toISOString()),
    body: body,
    tags: tagNames(issue),
    issueNumber: issue.number,
    issueUrl: issue.html_url
  };
}

async function fetchIssues() {
  const all = [];
  for (let page = 1; page <= 10; page += 1) {
    const url = api + '/repos/' + repo + '/issues?state=all&labels=blog'
      + '&sort=created&direction=desc&per_page=100&page=' + page;
    const res = await fetch(url, {
      headers: {
        'Accept': 'application/vnd.github+json',
        'Authorization': 'Bearer ' + token,
        'User-Agent': 'issues-to-blog'
      }
    });
    if (!res.ok) throw new Error('GitHub API ' + res.status + ': ' + (await res.text()).slice(0, 200));
    const items = await res.json();
    all.push(...items.filter(function (i) { return !i.pull_request; }));
    if (items.length < 100) break;
  }
  return all;
}

function cdata(value) {
  return '<![CDATA[' + String(value == null ? '' : value).replace(/]]>/g, ']]]]><![CDATA[>') + ']]>';
}

function rfc822(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? new Date().toUTCString() : d.toUTCString();
}

function buildFeed(data, posts) {
  var items = posts.map(function (p) {
    var link = SITE_URL + '/post?slug=' + encodeURIComponent(p.slug || '');
    var html = markdownBlocks(p.body).join('\n').replaceAll('src="/images/', 'src="' + SITE_URL + '/images/');
    var plain = html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    return ''
      + '    <item>\n'
      + '      <title>' + cdata(p.title) + '</title>\n'
      + '      <link>' + esc(link) + '</link>\n'
      + '      <guid isPermaLink="true">' + esc(link) + '</guid>\n'
      + '      <pubDate>' + rfc822(p.publishedAt) + '</pubDate>\n'
      + '      <description>' + cdata(plain.slice(0, 200)) + '</description>\n'
      + '      <content:encoded>' + cdata(html) + '</content:encoded>\n'
      + '    </item>';
  }).join('\n');

  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/">\n'
    + '  <channel>\n'
    + '    <title>' + cdata(data.siteName || 'Diary') + '</title>\n'
    + '    <link>' + SITE_URL + '/</link>\n'
    + '    <description>' + cdata((data.siteName || 'Diary') + ' 的日记') + '</description>\n'
    + '    <language>zh-CN</language>\n'
    + '    <atom:link href="' + SITE_URL + '/feed.xml" rel="self" type="application/rss+xml"/>\n'
    + items + '\n'
    + '  </channel>\n'
    + '</rss>\n';
}

const data = JSON.parse(fs.readFileSync(contentPath, 'utf8'));
const issues = await fetchIssues();
const published = issues
  .filter(function (i) {
    const labels = labelNames(i);
    return i.state === 'open' && labels.includes('blog') && !labels.includes('draft');
  })
  .map(toPost);

data.writings = published;
fs.writeFileSync(contentPath, JSON.stringify(data, null, 2) + '\n');
fs.writeFileSync(feedPath, buildFeed(data, published));

console.log('Published from Issues: ' + published.length + ' (manual posts are not kept)');
console.log('Feed written: ' + feedPath);
published.forEach(function (p) { console.log('  - #' + p.issueNumber + ' ' + p.title + ' -> ' + p.slug); });
