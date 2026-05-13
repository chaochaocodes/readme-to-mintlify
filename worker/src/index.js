/**
 * ReadMe → Mintlify Preview Generator — Worker v4
 *
 * Architecture:
 *   POST /crawl   → returns nav structure + branding ONLY (fast, no page fetching)
 *   POST /fetch-page → fetches a single page, returns MDX + headings
 *   GET /health   → ok
 *
 * This avoids Cloudflare Worker CPU limits by NOT fetching all pages in /crawl.
 * The frontend drives page-by-page fetching with progress.
 */

const H = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export default {
  async fetch(req) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: H });
    const url = new URL(req.url);
    try {
      if (url.pathname === '/crawl' && req.method === 'POST') {
        const { url: docsUrl } = await req.json();
        if (!docsUrl) return jr({ error: 'Missing url' }, 400);
        return await handleCrawl(docsUrl);
      }
      if (url.pathname === '/fetch-page' && req.method === 'POST') {
        const { url: pageUrl } = await req.json();
        if (!pageUrl) return jr({ error: 'Missing url' }, 400);
        return await handleFetchPage(pageUrl);
      }
      if (url.pathname === '/health') return jr({ status: 'ok' });
      return jr({ error: 'Not found' }, 404);
    } catch (e) { return jr({ error: e.message }, 500); }
  }
};

function jr(d, s = 200) { return new Response(JSON.stringify(d), { status: s, headers: H }); }

// ─── /crawl: Return nav + branding only (no page fetching) ──────────────────

async function handleCrawl(docsUrl) {
  const origin = new URL(docsUrl).origin;
  const html = await fetchHtml(docsUrl);
  if (!html) return jr({ error: `Could not fetch ${docsUrl}` }, 502);

  // Detect top tabs
  const topTabs = detectTopTabs(html, origin, docsUrl);

  // For each tab, fetch its landing page and parse its sidebar
  const tabs = [];
  const guidesFirstPages = new Set();
  for (const tab of topTabs) {
    let tabHtml = html;
    if (tab.fetchUrl && tab.fetchUrl !== docsUrl) {
      const fetched = await fetchHtml(tab.fetchUrl);
      if (fetched) tabHtml = fetched;
    }
    const nav = parseNavigation(tabHtml, origin);
    const allPages = flattenPages(nav.groups);

    // Dedup: only skip if a GUIDES-type tab has same first page as another guides tab
    const firstPage = nav.groups[0]?.pages[0]?.href || '';
    if (tab.type === 'guides' && firstPage && guidesFirstPages.has(firstPage)) continue;
    if (tab.type === 'guides' && firstPage) guidesFirstPages.add(firstPage);

    // For tabs with no pages (Recipes, API Ref — JS-rendered), still include them as flagged
    if (allPages.length === 0) {
      tabs.push({
        name: tab.name, slug: tab.slug, type: tab.type,
        navigation: [{ title: tab.name, pages: [{ title: tab.name + ' (requires manual setup)', slug: tab.slug + '-landing', href: tab.fetchUrl, isRef: tab.type === 'reference', isEmpty: true }] }],
        pageCount: 0,
        notice: tab.type === 'reference' ? 'API Reference pages use OpenAPI — configure with Mintlify\'s OpenAPI integration' : 'This section may use JavaScript-rendered content that requires manual migration',
      });
    } else {
      tabs.push({ name: tab.name, slug: tab.slug, type: tab.type, navigation: nav.groups, pageCount: allPages.length });
    }
  }

  const branding = extractBranding(html, origin);
  const total = tabs.reduce((s, t) => s + t.pageCount, 0);

  return jr({ success: true, url: docsUrl, origin, branding, tabs, stats: { tabs: tabs.length, totalPages: total } });
}

// ─── /fetch-page: Fetch + parse a single page ───────────────────────────────

async function handleFetchPage(pageUrl) {
  const origin = new URL(pageUrl).origin;
  const html = await fetchHtml(pageUrl);
  if (!html) return jr({ error: 'Could not fetch page' }, 502);
  const result = parsePageContent(html, 'Page', origin);
  if (!result) return jr({ error: 'Could not parse content' }, 422);
  return jr({ success: true, ...result, status: 'live' });
}

async function fetchHtml(url) {
  try {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), 12000);
    const r = await fetch(url, {
      signal: c.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MintlifyBot/1.0)', Accept: 'text/html' },
      redirect: 'follow',
    });
    clearTimeout(t);
    if (!r.ok) return null;
    const text = await r.text();
    return text.length > 100 ? text : null;
  } catch { return null; }
}

// ─── Top Tab Detection ───────────────────────────────────────────────────────

function detectTopTabs(html, origin, docsUrl) {
  const tabs = [];
  const seen = new Set();
  const lp = /<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = lp.exec(html)) !== null) {
    const href = m[1];
    const rawText = stripTags(m[2]).trim();
    const text = rawText.replace(/[^\w\s\-]/g, '').trim();
    if (!text || text.length > 40 || text.length < 2) continue;
    const lt = text.toLowerCase();
    const nh = href.startsWith('http') ? new URL(href).pathname : href;

    let type = null;
    // Home tab: links to /hc/ or the root without /docs/ suffix
    if (/\/hc\/?$/.test(nh) && /^home$/i.test(lt)) type = 'home';
    // Guides
    else if (/\/(?:hc\/)?docs\/?$/.test(nh) && /^(guides|docs|documentation)$/i.test(lt)) type = 'guides';
    // Recipes
    else if (nh.includes('/recipes') && /recipe/i.test(lt)) type = 'recipes';
    // API Reference
    else if (nh.includes('/reference') && /api|reference/i.test(lt)) type = 'reference';
    // Changelog
    else if (nh.includes('/changelog') && /changelog/i.test(lt)) type = 'changelog';
    // Custom tabs (e.g. "Developer Journey" linking to a specific docs page)
    else if (nh.includes('/docs/') && !seen.has(lt) && text.length > 3) {
      // This is a custom page link in the top nav — treat as a custom tab
      type = 'custom-' + lt.replace(/\s+/g, '-');
    }

    if (type && !seen.has(type)) {
      seen.add(type);
      const fetchUrl = href.startsWith('http') ? href : origin + nh;
      tabs.push({ name: rawText || text, slug: type, type: type.startsWith('custom') ? 'custom' : type, fetchUrl });
    }
  }

  if (!seen.has('guides')) {
    tabs.unshift({ name: 'Guides', slug: 'guides', type: 'guides', fetchUrl: docsUrl });
  }
  return tabs;
}

// ─── Navigation Parser ──────────────────────────────────────────────────────

function parseNavigation(html, origin) {
  // Try sidebar HTML region first
  let sidebar = '';
  for (const p of [/<nav[^>]*class="[^"]*(?:sidebar|rm-Sidebar)[^"]*"[^>]*>([\s\S]*?)<\/nav>/i, /<aside[^>]*>([\s\S]*?)<\/aside>/i]) {
    const m = p.exec(html);
    if (m && m[1] && m[1].length > 300) { sidebar = m[1]; break; }
  }

  let groups = [];
  if (sidebar) groups = parseSidebarHtml(sidebar, origin);
  if (!groups.length || !hasNesting(groups)) {
    const fp = parseFullPage(html, origin);
    if (fp.length && (hasNesting(fp) || countPages(fp) > countPages(groups))) groups = fp;
  }
  if (!groups.length) {
    const flat = extractLinksFlat(html, origin);
    if (flat.length) groups = flat;
  }
  return { groups };
}

function hasNesting(g) { for (const gr of g) for (const p of gr.pages) if (p.children?.length) return true; return false; }
function countPages(g) { let c = 0; function w(pp) { for (const p of pp) { c++; if (p.children) w(p.children); } } for (const gr of g) w(gr.pages); return c; }

function parseSidebarHtml(html, origin) {
  const groups = [];
  const hp = /<h[23][^>]*>([\s\S]*?)<\/h[23]>/gi;
  const headings = []; let m;
  while ((m = hp.exec(html)) !== null) headings.push({ title: stripTags(m[1]).trim(), pos: m.index + m[0].length });
  if (!headings.length) {
    const pages = parseNestedLinks(html, origin);
    return pages.length ? [{ title: 'Documentation', pages }] : [];
  }
  for (let i = 0; i < headings.length; i++) {
    const start = headings[i].pos;
    const end = i < headings.length - 1 ? headings[i + 1].pos - 50 : html.length;
    const pages = parseNestedLinks(html.slice(start, end), origin);
    if (pages.length) groups.push({ title: headings[i].title, pages });
  }
  return groups;
}

function parseNestedLinks(html, origin) {
  const pages = []; const stack = [pages]; let last = null;
  const tp = /<(\/?)(ul|ol|li|a)(\s[^>]*)?\s*>/gi; let tok;
  while ((tok = tp.exec(html)) !== null) {
    const cl = tok[1] === '/', tag = tok[2].toLowerCase(), at = tok[3] || '';
    if (tag === 'a' && !cl) {
      const hm = at.match(/href="([^"]*)"/i);
      if (hm) {
        const closeA = html.indexOf('</a>', tok.index);
        if (closeA > tok.index) {
          const text = stripTags(html.slice(tok.index + tok[0].length, closeA)).trim();
          if (text && isDocLink(hm[1])) {
            const nh = hm[1].startsWith('http') ? new URL(hm[1]).pathname : hm[1];
            last = { title: text, slug: slugFromHref(nh), href: nh, isRef: hm[1].includes('/reference/') };
            stack[stack.length - 1].push(last);
          }
        }
      }
    } else if ((tag === 'ul' || tag === 'ol') && !cl) {
      if (last && !last.children) { last.children = []; stack.push(last.children); }
      else stack.push(stack[stack.length - 1]);
    } else if ((tag === 'ul' || tag === 'ol') && cl) {
      if (stack.length > 1) stack.pop(); last = null;
    } else if (tag === 'li' && cl) { last = null; }
  }
  return pages;
}

function parseFullPage(html, origin) {
  const groups = [];
  const cs = html.search(/<(?:main|article)[^>]*>/i);
  const region = cs > 0 ? html.slice(0, cs) : html;
  const hp = /<h2[^>]*>([\s\S]*?)<\/h2>/gi;
  const headings = []; let m;
  while ((m = hp.exec(region)) !== null) {
    const t = stripTags(m[1]).trim();
    if (t && t.length < 80) headings.push({ title: t, pos: m.index + m[0].length });
  }
  if (!headings.length) {
    hp.lastIndex = 0;
    while ((m = hp.exec(html)) !== null) {
      const t = stripTags(m[1]).trim();
      if (t && t.length < 80) headings.push({ title: t, pos: m.index + m[0].length });
    }
  }
  if (!headings.length) return [];
  const src = headings[0].pos < (cs > 0 ? cs : html.length) ? region : html;
  for (let i = 0; i < headings.length; i++) {
    const start = headings[i].pos;
    const end = i < headings.length - 1 ? headings[i + 1].pos - 30 : src.length;
    const pages = parseNestedLinks(src.slice(start, Math.min(end, src.length)), origin);
    if (pages.length) groups.push({ title: headings[i].title, pages });
  }
  return groups;
}

function extractLinksFlat(html, origin) {
  const lp = /<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  const links = []; const seen = new Set(); let m;
  while ((m = lp.exec(html)) !== null) {
    const href = m[1], text = stripTags(m[2]).trim();
    if (!text || !href || text.length > 80 || !isDocLink(href)) continue;
    const nh = href.startsWith('http') ? new URL(href).pathname : href;
    if (seen.has(nh)) continue; seen.add(nh);
    links.push({ title: text, slug: slugFromHref(nh), href: nh, isRef: href.includes('/reference/') });
  }
  return links.length ? [{ title: 'Documentation', pages: links }] : [];
}

function isDocLink(h) { return /\/(docs|hc|reference|recipes|changelog|discuss)\//.test(h) || /\/hc\/?$/.test(h); }
function slugFromHref(h) { return h.split('/').filter(Boolean).pop() || 'page'; }
function flattenPages(groups) {
  const all = [];
  (function w(pp) { for (const p of pp) { all.push(p); if (p.children) w(p.children); } })(groups.flatMap(g => g.pages));
  return all;
}

// ─── Page Content Parser ─────────────────────────────────────────────────────

function parsePageContent(html, fallbackTitle, origin) {
  let contentHtml = '';

  // Primary strategy for ReadMe: find the LAST h1 on the page (ReadMe puts it after the sidebar)
  // and take everything from there to the end, stopping at footer/pagination markers
  const allH1 = [];
  const h1p = /<h1[^>]*>([\s\S]*?)<\/h1>/gi;
  let h1m;
  while ((h1m = h1p.exec(html)) !== null) {
    allH1.push({ idx: h1m.index, title: stripTags(h1m[1]).trim() });
  }

  if (allH1.length > 0) {
    // Use the last h1 (the actual content title, not a sidebar h1)
    const lastH1 = allH1[allH1.length - 1];
    const afterH1 = html.slice(lastH1.idx);

    // Find end: look for footer markers, pagination, or end of main
    const endPatterns = [
      /<footer\b/i,
      /<div[^>]*class="[^"]*(?:PrevNext|rm-Pagination)[^"]*"/i,
      /Powered by\s*<a/i,
      /<\/main>/i,
    ];
    let endIdx = afterH1.length;
    for (const ep of endPatterns) {
      const em = ep.exec(afterH1);
      if (em && em.index > 100 && em.index < endIdx) endIdx = em.index;
    }
    contentHtml = afterH1.slice(0, endIdx);
  }

  // Fallback: try article/main with lazy matching for smaller content
  if (!contentHtml) {
    for (const p of [
      /<article[^>]*class="[^"]*rm-Article[^"]*"[^>]*>([\s\S]*?)<\/article>/i,
      /<div[^>]*class="[^"]*markdown-body[^"]*"[^>]*>([\s\S]*?)<\/div>/i,
    ]) {
      const m = p.exec(html);
      if (m && m[1] && m[1].length > 100) { contentHtml = m[1]; break; }
    }
  }

  if (!contentHtml || contentHtml.length < 50) return null;

  const h1Match = contentHtml.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const title = h1Match ? stripTags(h1Match[1]).trim() : fallbackTitle;
  const descMatch = html.match(/<meta[^>]*name="description"[^>]*content="([^"]*)"[^>]*>/i);
  const description = descMatch ? descMatch[1].slice(0, 150) : '';
  const headings = extractHeadings(contentHtml);
  const mdx = htmlToMdx(contentHtml, origin);

  let out = `---\ntitle: "${title.replace(/"/g, "'")}"\n`;
  if (description) out += `description: "${description.replace(/"/g, "'")}"\n`;
  out += `---\n\n${mdx}`;

  return { title, description, mdx: out, headings };
}

function extractHeadings(html) {
  const headings = [];
  const hp = /<h([2-4])[^>]*(?:id="([^"]*)")?[^>]*>([\s\S]*?)<\/h[2-4]>/gi;
  let m;
  while ((m = hp.exec(html)) !== null) {
    const text = stripTags(m[3]).trim();
    if (text && text.length < 100) {
      headings.push({ level: parseInt(m[1]), text, slug: m[2] || text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') });
    }
  }
  return headings;
}

// ─── HTML → MDX ──────────────────────────────────────────────────────────────

function htmlToMdx(html, origin) {
  let m = html;
  m = m.replace(/<script[\s\S]*?<\/script>/gi, '');
  m = m.replace(/<style[\s\S]*?<\/style>/gi, '');

  // Strip page chrome
  m = m.replace(/<div[^>]*class="[^"]*(?:PrevNext|prevnext|UpdatedAt|PageNav)[^"]*"[^>]*>[\s\S]*?<\/div>/gi, '');
  m = m.replace(/<(?:section|nav|footer)[^>]*class="[^"]*(?:page-nav|prev-next|pagination)[^"]*"[^>]*>[\s\S]*?<\/(?:section|nav|footer)>/gi, '');
  m = m.replace(/Updated\s+\d+\s+(?:days?|hours?|minutes?|months?|years?|weeks?)\s+ago/gi, '');
  m = m.replace(/<(?:ul|nav|div)[^>]*class="[^"]*(?:toc|table-of-contents|rm-PageToc)[^"]*"[^>]*>[\s\S]*?<\/(?:ul|nav|div)>/gi, '');

  // Tabbed code → CodeGroup
  m = m.replace(/<div[^>]*class="[^"]*(?:CodeTabs|code-tabs)[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/gi, (_, i) => convertCodeGroup(i));

  // details/summary → Accordion
  m = m.replace(/<details[^>]*>([\s\S]*?)<\/details>/gi, (_, inner) => {
    const sm = inner.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i);
    const t = sm ? stripTags(sm[1]).trim() : 'Details';
    return `\n<Accordion title="${t.replace(/"/g, "'")}">\n${stripTags(inner.replace(/<summary[\s\S]*?<\/summary>/i, '')).trim()}\n</Accordion>\n`;
  });

  // Callouts: class-based
  m = m.replace(/<blockquote[^>]*class="[^"]*callout[^"]*callout_(?:okay|success|tip)[^"]*"[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, i) => `\n<Tip>\n${cleanCallout(i)}\n</Tip>\n`);
  m = m.replace(/<blockquote[^>]*class="[^"]*callout[^"]*callout_(?:warn|warning|caution)[^"]*"[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, i) => `\n<Warning>\n${cleanCallout(i)}\n</Warning>\n`);
  m = m.replace(/<blockquote[^>]*class="[^"]*callout[^"]*callout_(?:info|note)[^"]*"[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, i) => `\n<Note>\n${cleanCallout(i)}\n</Note>\n`);
  m = m.replace(/<blockquote[^>]*class="[^"]*callout[^"]*callout_(?:error|danger)[^"]*"[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, i) => `\n<Warning>\n${cleanCallout(i)}\n</Warning>\n`);
  m = m.replace(/<blockquote[^>]*class="[^"]*callout[^"]*"[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, i) => `\n<Note>\n${cleanCallout(i)}\n</Note>\n`);

  // Callouts: emoji-prefix
  m = m.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (full, inner) => {
    const t = stripTags(inner).trim();
    if (/^[👍✅]/.test(t)) return `\n<Tip>\n${cleanCallout(inner)}\n</Tip>\n`;
    if (/^[🚧⚠]/.test(t)) return `\n<Warning>\n${cleanCallout(inner)}\n</Warning>\n`;
    if (/^[📘ℹ]/.test(t)) return `\n<Note>\n${cleanCallout(inner)}\n</Note>\n`;
    if (/^[❗🔴⛔]/.test(t)) return `\n<Warning>\n${cleanCallout(inner)}\n</Warning>\n`;
    if (t.length > 20) return `\n<Note>\n${cleanCallout(inner)}\n</Note>\n`;
    return full;
  });

  // Div callouts
  m = m.replace(/<div[^>]*class="[^"]*callout[^"]*"[^>]*>([\s\S]*?)<\/div>/gi, (f, inner) => {
    if (/tip|success|okay/i.test(f)) return `\n<Tip>\n${cleanCallout(inner)}\n</Tip>\n`;
    if (/warn|attention|caution/i.test(f)) return `\n<Warning>\n${cleanCallout(inner)}\n</Warning>\n`;
    return `\n<Note>\n${cleanCallout(inner)}\n</Note>\n`;
  });

  // Images
  m = m.replace(/<img[^>]*src="([^"]*)"[^>]*alt="([^"]*)"[^>]*\/?>/gi, (_, s, a) => `\n![${a||'image'}](${resolveUrl(s,origin)})\n`);
  m = m.replace(/<img[^>]*alt="([^"]*)"[^>]*src="([^"]*)"[^>]*\/?>/gi, (_, a, s) => `\n![${a||'image'}](${resolveUrl(s,origin)})\n`);
  m = m.replace(/<img[^>]*src="([^"]*)"[^>]*\/?>/gi, (_, s) => `\n![image](${resolveUrl(s,origin)})\n`);

  // Videos
  m = m.replace(/<iframe[^>]*src="([^"]*(?:youtube|vimeo|loom)[^"]*)"[^>]*>[\s\S]*?<\/iframe>/gi, '\n<iframe src="$1" />\n');

  // Headings
  m = m.replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, (_, c) => `\n# ${stripTags(c)}\n\n`);
  m = m.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, (_, c) => `\n## ${stripTags(c)}\n\n`);
  m = m.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, (_, c) => `\n### ${stripTags(c)}\n\n`);
  m = m.replace(/<h4[^>]*>([\s\S]*?)<\/h4>/gi, (_, c) => `\n#### ${stripTags(c)}\n\n`);

  // Code blocks
  m = m.replace(/<pre[^>]*>\s*<code[^>]*class="[^"]*language-(\w+)[^"]*"[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_, l, c) => `\n\`\`\`${l}\n${de(stripTags(c).trim())}\n\`\`\`\n\n`);
  m = m.replace(/<pre[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_, c) => `\n\`\`\`\n${de(stripTags(c).trim())}\n\`\`\`\n\n`);
  m = m.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, c) => `\n\`\`\`\n${de(stripTags(c).trim())}\n\`\`\`\n\n`);

  // Inline code
  m = m.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, c) => `\`${de(stripTags(c).trim())}\``);

  // Tables
  m = m.replace(/<table[^>]*>([\s\S]*?)<\/table>/gi, (_, t) => convertTable(t));

  // Lists
  m = m.replace(/<ul[^>]*>([\s\S]*?)<\/ul>/gi, (_, list) => {
    const items = []; const lp = /<li[^>]*>([\s\S]*?)<\/li>/gi; let li;
    while ((li = lp.exec(list)) !== null) items.push(`- ${stripTags(li[1]).trim()}`);
    return '\n' + items.join('\n') + '\n\n';
  });
  m = m.replace(/<ol[^>]*>([\s\S]*?)<\/ol>/gi, (_, list) => {
    const items = []; const lp = /<li[^>]*>([\s\S]*?)<\/li>/gi; let li; let idx = 1;
    while ((li = lp.exec(list)) !== null) items.push(`${idx++}. ${stripTags(li[1]).trim()}`);
    return '\n' + items.join('\n') + '\n\n';
  });

  // Links
  m = m.replace(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, h, t) => { const lt = stripTags(t).trim(); return lt ? `[${lt}](${h})` : ''; });

  // Bold / Italic
  m = m.replace(/<(?:strong|b)>([\s\S]*?)<\/(?:strong|b)>/gi, '**$1**');
  m = m.replace(/<(?:em|i)>([\s\S]*?)<\/(?:em|i)>/gi, '_$1_');

  m = m.replace(/<hr\s*\/?>/gi, '\n---\n\n');
  m = m.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, (_, c) => c.trim() ? `${c.trim()}\n\n` : '');
  m = m.replace(/<br\s*\/?>/gi, '\n');

  // Strip remaining HTML
  m = m.replace(/<div[^>]*>/gi, '\n').replace(/<\/div>/gi, '\n');
  m = m.replace(/<span[^>]*>([\s\S]*?)<\/span>/gi, '$1');
  m = m.replace(/<[^>]+>/g, '');

  m = de(m);

  // Protect underscored identifiers — but NOT inside code fences
  const lines = m.split('\n');
  let inCodeFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^```/.test(lines[i].trim())) { inCodeFence = !inCodeFence; continue; }
    if (inCodeFence) continue;
    // Only wrap identifiers that aren't already in backticks
    lines[i] = lines[i].replace(/(?<![`\\])(\b[a-zA-Z][a-zA-Z0-9]*(?:_[a-zA-Z0-9]+){2,}\b)(?!`)/g, '`$1`');
  }
  m = lines.join('\n');

  // Strip trailing ToC / prev-next
  m = stripTrailingToc(m);
  m = stripTrailingPrevNext(m);

  // Clean
  m = m.replace(/^[👍🚧📘❗✅⚠ℹ🔴⛔]\s*/gm, '');
  m = m.replace(/``([^`]+)``/g, '`$1`');
  m = m.replace(/\n{4,}/g, '\n\n\n');
  return m.trim();
}

function cleanCallout(html) {
  let t = html;
  t = t.replace(/<h[34][^>]*>([\s\S]*?)<\/h[34]>/gi, (_, h) => `**${stripTags(h).trim()}**\n`);
  t = t.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, '$1\n\n');
  t = t.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, c) => `\`${stripTags(c).trim()}\``);
  t = t.replace(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, h, tx) => `[${stripTags(tx).trim()}](${h})`);
  t = t.replace(/<(?:strong|b)>([\s\S]*?)<\/(?:strong|b)>/gi, '**$1**');
  t = t.replace(/<[^>]+>/g, '');
  t = t.replace(/^[👍🚧📘❗✅⚠ℹ🔴⛔]\s*/gm, '');
  return de(t).trim();
}

function convertCodeGroup(html) {
  const blocks = [];
  const pp = /<pre[^>]*>\s*<code[^>]*(?:class="[^"]*language-(\w+)[^"]*")?[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi;
  let mm;
  while ((mm = pp.exec(html)) !== null) blocks.push({ lang: mm[1] || '', code: de(stripTags(mm[2]).trim()) });
  if (blocks.length < 2) return html;
  let out = '\n<CodeGroup>\n';
  blocks.forEach((b, i) => { out += `\`\`\`${b.lang} Tab${i+1}\n${b.code}\n\`\`\`\n`; });
  return out + '</CodeGroup>\n\n';
}

function convertTable(t) {
  const rp = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  const rows = []; let rm;
  while ((rm = rp.exec(t)) !== null) {
    const cp = /<(?:th|td)[^>]*>([\s\S]*?)<\/(?:th|td)>/gi;
    const cells = []; let cm;
    while ((cm = cp.exec(rm[1])) !== null) {
      let cc = cm[1];
      cc = cc.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, c) => `\`${stripTags(c).trim()}\``);
      cc = cc.replace(/<(?:strong|b)>([\s\S]*?)<\/(?:strong|b)>/gi, '**$1**');
      cc = cc.replace(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, h, tx) => `[${stripTags(tx).trim()}](${h})`);
      cc = cc.replace(/<br\s*\/?>/gi, ' ');
      cells.push(stripTags(cc).trim().replace(/\|/g, '\\|').replace(/\n/g, ' '));
    }
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return '';
  const cols = Math.max(...rows.map(r => r.length));
  for (const row of rows) while (row.length < cols) row.push('');
  let md = `\n| ${rows[0].join(' | ')} |\n| ${rows[0].map(() => '---').join(' | ')} |\n`;
  for (let i = 1; i < rows.length; i++) md += `| ${rows[i].join(' | ')} |\n`;
  return md + '\n';
}

function stripTrailingToc(m) {
  const lines = m.split('\n'); let cut = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l) { cut = i; continue; }
    if (/^\[.*\]\(#[^)]+\)$/.test(l) || /^[+\-*]\s*\[.*\]\(#[^)]+\)$/.test(l)) { cut = i; continue; }
    break;
  }
  return cut < lines.length - 2 ? lines.slice(0, cut).join('\n') : m;
}

function stripTrailingPrevNext(m) {
  const lines = m.split('\n');
  while (lines.length) {
    const last = lines[lines.length - 1].trim();
    if (!last) { lines.pop(); continue; }
    if (/^\[.+\]\(.*\/(?:docs|hc|reference|recipes)\/[^)]+\)$/.test(last)) { lines.pop(); continue; }
    if (/^Powered by/.test(last) || /^Did this page/i.test(last) || /^Updated\s+\d/i.test(last)) { lines.pop(); continue; }
    break;
  }
  return lines.join('\n');
}

// ─── Branding ────────────────────────────────────────────────────────────────

function extractBranding(html, origin) {
  const b = { name:'', primaryColor:'', bgColor:'#FFFFFF', darkPrimaryColor:'', darkBgColor:'#0f172a', logoLight:'', logoDark:'', favicon:'', font:'', detected:{} };

  // Name
  const ogName = html.match(/<meta[^>]*property="og:site_name"[^>]*content="([^"]*)"[^>]*>/i);
  const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  b.name = ogName ? ogName[1].trim() : titleTag ? titleTag[1].split('|')[0].split('—')[0].split('-')[0].trim() : '';
  if (b.name) b.detected.name = true;

  // Logos
  for (const p of [/<img[^>]*class="[^"]*(?:logo|brand)[^"]*"[^>]*src="([^"]*)"[^>]*>/i, /<header[^>]*>[\s\S]*?<img[^>]*src="([^"]*)"[^>]*>/i, /<img[^>]*alt="[^"]*logo[^"]*"[^>]*src="([^"]*)"[^>]*>/i, /<img[^>]*src="([^"]*)"[^>]*alt="[^"]*logo[^"]*"[^>]*>/i]) {
    const m = p.exec(html); if (m) { b.logoLight = resolveUrl(m[1], origin); b.detected.logo = true; break; }
  }

  // Favicon
  for (const p of [/<link[^>]*rel="icon"[^>]*href="([^"]*)"[^>]*>/i, /<link[^>]*href="([^"]*)"[^>]*rel="icon"[^>]*>/i]) {
    const m = p.exec(html); if (m) { b.favicon = resolveUrl(m[1], origin); b.detected.favicon = true; break; }
  }
  if (!b.favicon) b.favicon = origin + '/favicon.ico';

  // Colors: scan all style blocks + full HTML for CSS vars
  const allCss = (html.match(/<style[^>]*>([\s\S]*?)<\/style>/gi) || []).map(s => s.replace(/<\/?style[^>]*>/gi, '')).join('\n') + '\n' + html;

  // ReadMe CSS vars
  for (const p of [/--Header-background\s*:\s*(#[0-9a-fA-F]{3,8})/i, /--project[-_]?color\s*:\s*(#[0-9a-fA-F]{3,8})/i, /--color-main\s*:\s*(#[0-9a-fA-F]{3,8})/i]) {
    const m = p.exec(allCss); if (m) { b.primaryColor = m[1]; b.detected.primaryColor = true; break; }
  }
  if (!b.primaryColor) {
    const tc = html.match(/<meta[^>]*name="theme-color"[^>]*content="([^"]*)"[^>]*>/i);
    if (tc) { b.primaryColor = tc[1]; b.detected.primaryColor = true; }
  }
  if (!b.primaryColor) {
    const cv = allCss.match(/--(?:primary|brand|accent|theme)[-_]?color\s*:\s*(#[0-9a-fA-F]{3,8})/i);
    if (cv) { b.primaryColor = cv[1]; b.detected.primaryColor = true; }
  }
  // Scan background-color declarations (skip whites/blacks)
  if (!b.primaryColor) {
    const bgp = /background(?:-color)?\s*:\s*(#[0-9a-fA-F]{3,8})/gi; let bm;
    while ((bm = bgp.exec(allCss)) !== null) {
      const c = bm[1].toLowerCase();
      if (!/^#(?:fff|ffffff|000|000000|f[0-9a-f]{5}|e[0-9a-f]{5})$/i.test(c)) { b.primaryColor = c; b.detected.primaryColor = true; break; }
    }
  }

  // Dark mode
  if (b.primaryColor) {
    try { const hex = b.primaryColor.replace('#',''); let r=parseInt(hex.slice(0,2),16),g=parseInt(hex.slice(2,4),16),bl=parseInt(hex.slice(4,6),16); r=Math.min(255,r+60);g=Math.min(255,g+60);bl=Math.min(255,bl+60); b.darkPrimaryColor='#'+[r,g,bl].map(c=>c.toString(16).padStart(2,'0')).join(''); } catch{}
  }

  // Font
  for (const p of [/--(?:font|heading|body)[-_]?family\s*:\s*['"]?([^'";},]+)/i, /font-family\s*:\s*['"]?([^'";},]+?)(?:['"],|\s*;)/i]) {
    const m = p.exec(allCss); if (m) { const f = m[1].trim(); if (!['system-ui','sans-serif','serif','monospace','-apple-system','BlinkMacSystemFont','Arial','Helvetica','inherit'].includes(f)) { b.font = f; b.detected.font = true; break; } }
  }
  const gf = html.match(/<link[^>]*href="[^"]*fonts\.googleapis\.com\/css[^"]*family=([^&"]+)/i);
  if (gf && !b.font) { b.font = decodeURIComponent(gf[1]).split('|')[0].split(':')[0].replace(/\+/g,' '); b.detected.font = true; }

  b.needsPrompt = { primaryColor: !b.detected.primaryColor, logoDark: !b.logoDark, darkPrimaryColor: !b.darkPrimaryColor, darkBgColor: true, font: !b.detected.font };
  return b;
}

// ─── Utils ───────────────────────────────────────────────────────────────────

function stripTags(h) { return h.replace(/<[^>]+>/g, '').trim(); }
function de(s) { return s.replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&#x27;/g,"'").replace(/&nbsp;/g,' ').replace(/&#(\d+);/g,(_,n)=>String.fromCharCode(parseInt(n))); }
function resolveUrl(u, o) { if (!u) return ''; if (u.startsWith('http')) return u; if (u.startsWith('//')) return 'https:'+u; if (u.startsWith('/')) return o+u; return o+'/'+u; }
function stubMdx(p) { return `---\ntitle: "${(p.title||'').replace(/"/g,"'")}"\n---\n\n${p.isRef?'<Warning>\nAPI Reference page — migrate with Mintlify OpenAPI integration.\n</Warning>\n\n':''}<!-- Content not fetched. -->\n`; }
