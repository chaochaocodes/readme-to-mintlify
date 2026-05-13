# ReadMe → Mintlify Preview Generator

Converts any ReadMe-hosted developer docs site into a Mintlify-ready package: real content, real navigation hierarchy, real branding — with a live preview that looks like the finished Mintlify site.

---

## What this is

A two-part tool (Cloudflare Worker + browser frontend) that crawls a ReadMe docs site, converts every page to Mintlify MDX, maps the site structure to `mint.json`, extracts branding, and outputs a downloadable ZIP you can run with `mintlify dev`. It also opens a standalone "Preview Site" in a new tab — a full Mintlify-style docs site rendered in the browser with the converted content.

---

## What I built and why

### Architecture: Worker + Static Frontend

```
Browser (index.html)
  │
  ├─ POST /crawl ──────► Cloudflare Worker
  │   returns: tabs, nav structure, branding     (fast — no page fetching)
  │
  ├─ POST /fetch-page ─► Cloudflare Worker       (one per page, in batches of 4)
  │   returns: title, MDX, headings per page
  │
  └─ Renders everything client-side
      ├─ Mintlify-style preview (nav + content + ToC)
      ├─ mint.json with tabs + nested navigation
      ├─ Branding panel with prompts for missing values
      ├─ "Preview Site" → standalone HTML in new tab
      └─ "Download ZIP" → mint.json + all .mdx files
```

**Why a Cloudflare Worker instead of client-side fetch?** ReadMe sites don't set `Access-Control-Allow-Origin` headers, so browser-side `fetch()` fails with CORS errors. I tried five different CORS proxy services (allorigins, corsproxy.io, cors-anywhere) — they're unreliable, rate-limited, and several went down during development. A Cloudflare Worker fetches any URL directly from the edge with no CORS issues, zero cold starts, and 100K free requests/day.

**Why a two-phase crawl (nav first, then pages)?** The original design fetched all pages inside a single `/crawl` request. This hit Cloudflare's CPU time limit on sites with 100+ pages — the Worker would silently fail and return stubs for everything. Splitting into `/crawl` (nav + branding only) and `/fetch-page` (one page at a time) means each Worker invocation stays well under the CPU limit. The frontend drives page fetching in parallel batches of 4, showing real-time progress.

**Why a single HTML file for the frontend?** No build step, no dependencies (except JSZip via CDN), no framework. Open the file in a browser and it works. This matters for a tool that's meant to be handed to a solutions engineer or CSM who needs to run a migration demo — `open index.html` is the entire setup on the frontend side.

### ReadMe → Mintlify mapping

The tool maps ReadMe's site structure to Mintlify's configuration model:

| ReadMe concept | Mintlify equivalent | How it's handled |
|---|---|---|
| Top nav tabs (Guides, Recipes, API Reference, Changelog) | `tabs` array in `mint.json` | Worker detects tab links from the top nav HTML. Each tab's sidebar is crawled separately. |
| Left sidebar (H2 categories → parent → child → grandchild) | `navigation` groups with nested `{ page, pages }` | Stack-based `<ul>/<li>/<a>` parser preserves 3 levels of nesting. Falls back through multiple strategies if the primary parse fails. |
| Right-side page outline | Auto-generated ToC from headings | Worker extracts `h2/h3/h4` headings with IDs. Frontend renders them in a sticky "On this page" panel. Heading anchors link correctly. |
| Emoji blockquotes (👍 Tip, 🚧 Warning, 📘 Note) | `<Tip>`, `<Warning>`, `<Note>`, `<Info>` | Regex matches both class-based (`callout_okay`) and emoji-prefix patterns. Inner content preserves code, links, bold. |
| Tabbed code blocks | `<CodeGroup>` | Detects ReadMe's `CodeTabs` container, extracts each `<pre><code>` block with language + tab title. |
| `<details>/<summary>` | `<Accordion title="...">` | Direct conversion with title extraction from summary element. |
| Link card grids | `<CardGroup>/<Card>` | Detects styled link containers, extracts href + title into Card components. |
| Tab panels | `<Tabs>/<Tab>` | Extracts tab titles and panel content from ReadMe's tab markup. |
| Inline code identifiers with underscores | Backtick-wrapped code | `af_content_view`, `event_source_url` etc. are protected from markdown italic interpretation by wrapping in backticks after HTML tag stripping. |
| API Reference pages | Flagged for OpenAPI integration | Pages under `/reference/` get a `<Warning>` stub directing the user to Mintlify's OpenAPI setup. |
| Home page, custom pages | Detected as tabs, content crawled | The Worker detects Home (`/hc/`) and custom nav items (like "Developer Journey") as additional tabs. |

### Content extraction strategy

ReadMe's server-side HTML renders the sidebar navigation, then a "Powered by" divider, then the actual page content starting with an `<h1>`. The tool finds the **last `<h1>`** on the page (which is always the content title — the sidebar doesn't use h1 tags) and takes everything after it until hitting a footer marker (`<footer>`, `PrevNext`, `Powered by`, `</main>`). This cleanly separates content from sidebar on every page, including edge cases like SDK reference pages where the sidebar is very long.

---

## How branding parity works

### What it automates

| Signal | Where it looks | Reliability |
|---|---|---|
| Site name | `og:site_name` meta tag, `<title>` tag (splits on pipes/dashes) | High — present on virtually all ReadMe sites |
| Logo (light) | `<img>` in header with logo/brand CSS class, or first image in `<header>` | Medium — works when ReadMe uses standard logo markup |
| Favicon | `<link rel="icon">` or `<link rel="shortcut icon">` | High — standard HTML |
| Primary color | ReadMe CSS variables (`--Header-background`, `--project-color`, `--color-main`), `<meta name="theme-color">`, generic CSS variables (`--primary-color`, `--brand-color`), then background-color scan | Medium — ReadMe CSS variables are the most reliable source, but not all sites expose them in SSR HTML |
| Dark mode colors | `[data-color-mode="dark"]` CSS blocks, `.dark` class styles, `prefers-color-scheme: dark` media queries | Low — most ReadMe sites don't include dark mode CSS in the initial HTML render |
| Font family | CSS custom properties (`--font-family`), Google Fonts `<link>` tag | Low — many sites load fonts via JavaScript, not visible in SSR HTML |

### What it prompts for

The Branding tab shows a form with detected values pre-filled and "needs input" badges on fields the tool couldn't auto-detect:

- **Dark mode logo** — can never be auto-detected from a light-mode page render. The tool inverts the light logo with a CSS filter (`brightness(0) invert(1)`) as a placeholder, but this only works for simple logos.
- **Dark mode primary color** — derived by lightening the detected primary by 60 units. This is a rough approximation; the actual dark mode accent color requires design judgment.
- **Dark mode background** — defaults to `#0f172a` (Mintlify's standard dark bg). The user should confirm or adjust.
- **Font family** — when not detectable. Falls back to system font stack.
- **Primary color** — when no CSS variables, theme-color meta, or background-color scan yields a result. Defaults to `#434446` (ReadMe's own default gray) rather than an arbitrary purple.

### Where it falls short

**Logo variants.** The tool extracts one logo from the header. It can't determine whether the site has a separate white/dark variant without access to a CDN asset listing or brand guide. The CSS `filter: invert` fallback works for simple single-color logos (like AppsFlyer's) but breaks for multi-color or photographic logos.

**Color contrast validation.** The tool doesn't verify WCAG contrast ratios between primary color and background. A detected primary of `#434446` on white passes, but the auto-derived dark mode variant might not have sufficient contrast against `#0f172a`. This is a manual QA step.

**CSS-in-JS styles.** ReadMe sites using CSS-in-JS (styled-components, emotion) may not include their styles in the SSR HTML. The tool only scans `<style>` blocks and inline styles, so runtime-injected styles are invisible.

**Custom branding beyond colors.** Border radius, shadow depth, spacing scale, icon sets — these aren't extracted. Mintlify's `mint.json` supports some of these (`roundedCorners`, `backgroundImage`), but the tool doesn't map them.

---

## What breaks or degrades at scale

### Rate limits and performance

- **Cloudflare Worker free tier**: 100K requests/day. A 171-page site like AppsFlyer's dev hub uses ~173 requests (1 crawl + 171 page fetches + tab landing pages). You can run ~570 full migrations per day before hitting limits. The paid plan ($5/month) lifts this to 10M requests/day.
- **Page fetch throughput**: The frontend fetches 4 pages in parallel. A 171-page site takes 2-3 minutes. A 500-page site would take ~8 minutes. There's no queueing or retry logic — if a page fetch fails (timeout, server error), it becomes a stub.
- **Worker CPU time**: Each `/fetch-page` invocation does HTML parsing and MDX conversion, which takes 5-15ms of CPU time. The free tier allows 10ms CPU per invocation; the paid tier allows 50ms. Complex pages with large tables or many code blocks may occasionally exceed the free tier limit.

### Varied source formats

- **ReadMe-only**: The parser targets ReadMe's specific DOM patterns — sidebar `<h2>` + nested `<ul>/<li>/<a>`, emoji-prefix blockquotes, `callout_okay` CSS classes, the sidebar-then-h1-then-content page structure. Passing a Docusaurus, GitBook, or Notion-hosted URL will produce degraded results (flat navigation, missing components, possibly empty content).
- **ReadMe version differences**: ReadMe has evolved its HTML structure over time. The tool has multiple fallback strategies for navigation parsing (sidebar HTML → full-page H2+lists → flat link extraction), but a major ReadMe overhaul could break the primary parser.
- **Recipes and API Reference tabs**: These ReadMe sections use JavaScript-rendered content (React hydration) that isn't present in the SSR HTML. The tool detects these tabs and flags them with a notice ("API Reference pages use OpenAPI — configure with Mintlify's OpenAPI integration") rather than returning empty/broken content.
- **Gated content**: ReadMe supports password-protected and login-required pages. The Worker fetches with a generic User-Agent and no authentication, so gated pages return 403/404 and become stubs.

### Content fidelity gaps

- **Nested HTML structures**: The HTML → MDX converter uses regex-based parsing, not a DOM tree. Deeply nested structures (tables inside callouts inside tabs) may lose formatting. A proper HTML parser (like htmlparser2) would handle these correctly but adds a dependency to the Worker.
- **ReadMe custom embeds**: ReadMe supports custom HTML blocks, embedded Runkit notebooks, and API explorer widgets. These don't have Mintlify equivalents and are stripped during conversion.
- **Image URLs**: Images reference their original ReadMe/CDN URLs. If the source site goes down or changes URLs, images break. The tool doesn't download images into the ZIP.

---

## What I'd improve with more time

### High impact

1. **Image downloading and local references** — Download all images into a `/public/images/` directory in the ZIP and rewrite MDX image paths to local references. This makes the output fully self-contained and immune to source site changes.

2. **Internal link rewriting** — Map old ReadMe paths (`/hc/docs/slug`) to Mintlify paths (`/docs/slug`) across all pages. Currently internal links point to the source site, which means they break in the Mintlify preview.

3. **OpenAPI spec detection** — When the tool detects an API Reference tab, scan the page for OpenAPI/Swagger spec URLs and include them in `mint.json`'s `openapi` field. This would make the API Reference tab functional out of the box.

4. **Proper HTML parser** — Replace regex-based HTML → MDX conversion with a streaming HTML parser (htmlparser2 or a lightweight DOM builder). This would correctly handle nested structures, preserve attribute ordering, and eliminate the class of bugs where regex greediness/laziness produces wrong results.

### Medium impact

5. **Retry logic with exponential backoff** — When a page fetch fails, retry up to 3 times with increasing delays. Currently a single timeout produces a permanent stub.

6. **Diff mode for repeat migrations** — For docs that update weekly, show what changed since the last export (new pages, modified content, deleted pages) so you don't re-review everything.

7. **`docs.json` support** — Mintlify is migrating from `mint.json` to `docs.json`. The tool should output the newer format, or both.

8. **Batch mode** — A "paste multiple URLs" interface for migrating several client doc sites in one session, with a summary dashboard showing status across all sites.

### Nice to have

9. **Preview Site search** — The standalone preview has a search bar UI but it's non-functional. Implementing client-side full-text search (lunr.js or similar) across the converted content would make the preview more useful for stakeholder demos.

10. **Mintlify CLI integration** — Instead of downloading a ZIP, offer a "Push to GitHub" flow that creates a repo with the output files and triggers a Mintlify deployment directly.

11. **Source format detection** — Auto-detect whether a URL is ReadMe, Docusaurus, GitBook, or Notion-hosted, and use the appropriate parser. This would make the tool platform-agnostic rather than ReadMe-specific.

12. **Component-level validation** — After conversion, scan the MDX output for common issues (unclosed tags, invalid Mintlify component names, broken image URLs) and surface them in a validation report.

---

## Quick start

### Use the hosted version (no setup needed)

Visit **[icecreami.github.io/readme-to-mintlify](https://icecreami.github.io/readme-to-mintlify)** — paste any ReadMe docs URL and click Generate. The Worker is already deployed.

### Self-host: Deploy your own Worker

```bash
# Install Wrangler (Cloudflare CLI)
npm install -g wrangler

# Authenticate
wrangler login

# Deploy
cd worker
npm install
wrangler deploy
```

Copy the printed URL (e.g. `https://readme-to-mintlify.YOUR_SUBDOMAIN.workers.dev`).

### 2. Open the frontend

Open `frontend/index.html` in a browser. Paste your Worker URL and a ReadMe docs URL, then click Generate.

### 3. Preview or download

- **Preview Site** — opens a standalone Mintlify-style docs site in a new tab with all converted content, navigation, dark mode, and branding
- **Download ZIP** — downloads `mint.json` + all `.mdx` files, ready for `mintlify dev`

```bash
npm i -g mintlify
unzip appsflyer-developer-hub-mintlify.zip -d my-docs
cd my-docs
mintlify dev
```

---

## Project structure

```
readme-to-mintlify/
├── worker/
│   ├── src/
│   │   └── index.js          # Cloudflare Worker — crawl, fetch, parse, convert
│   ├── wrangler.toml          # Cloudflare config
│   └── package.json
├── frontend/
│   └── index.html             # Full UI + Preview Site generator (single file, no build)
└── README.md
```

---

## Local development

```bash
# Worker (runs at localhost:8787)
cd worker && npm install && wrangler dev

# Frontend (just open in browser)
open frontend/index.html
```

---

## License

MIT
