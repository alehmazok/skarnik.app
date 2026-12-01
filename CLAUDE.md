# Skarnik.app

Landing page and word-sharing surface for the Skarnik mobile app — a Belarusian dictionary. When users share a word from the mobile app, they get a link like `https://skarnik.app/r/belrus/27890`. This site renders that word for the web.

## Stack

- **Runtime:** Bun (dev + CI), Node.js 22-alpine (Docker runtime image)
- **Framework:** Next.js 15, App Router, TypeScript (strict)
- **Styling:** CSS custom properties + CSS Modules. No Tailwind.
- **Data:** Supabase (server-side only, never expose service key to client)
- **Analytics:** PostHog (client-side, browser only)
- **Deploy:** self-hosted VPS via Docker. GitHub Actions (`.github/workflows/deploy.yml`) builds a multi-stage Docker image (`Dockerfile`, `output: 'standalone'`), pushes to `ghcr.io/<repo>:latest`, then SSHes into the VPS and runs `docker compose pull && docker compose up -d` from `/opt/skarnik`. Not Vercel.

## Dev commands

```bash
bun install          # install deps
bun run dev          # local dev server
bun run build        # production build
bun run lint         # eslint
bun run typecheck    # tsc --noEmit
bun run test         # vitest run (single pass)
bun run test:watch   # vitest watch
```

## Routes

| Route | Rendering | Purpose |
|---|---|---|
| `/` | Static | Landing page |
| `/r/[dict]/[id]` | ISR `revalidate: 86400` | Shared word page |
| `/robots.txt` | Static (`app/robots.ts`) | Allows all, disallows `/api/` and `/ingest/`, points to the sitemap |
| `/sitemap.xml` | Dynamic route handler | Sitemap index: `/sitemaps/pages.xml` + one file per 50k `external_id`s per dictionary (`lib/sitemap.ts`) |
| `/sitemaps/[dict]/[n].xml` | ISR `revalidate: 86400` | Word URLs of one id span, aliases (`redirect_to`) left out |
| `/.well-known/assetlinks.json` | Static route handler | Android App Links verification (`lib/assetlinks.ts`, Play app signing key SHA-256) |
| `/manifest.webmanifest` | Static (`app/manifest.ts`) | Web app manifest: opens `/search?source=pwa`, icons in `public/icons/`, screenshots in `public/screenshots/` |
| `/search` | Dynamic | Search app and start page of the installed app; `?q=` pages are `noindex, follow`, canonical `/search` |
| `/api/search?q=&dict=` | Dynamic | Search over the in-memory index (`lib/search/`), same algorithm as the apps |
| `/api/word/[dict]/[id]` | Dynamic | One word for the search app: Supabase, then the admin API |
| `/offline-data/index/[dict]` | Dynamic | Offline search index for the installed app: `manifest` (JSON hashes) or one dictionary's gzipped `id\ttext` list |
| `/offline-data/manifest.json` | Dynamic | Offline dictionaries: every shard with words, gzip bytes and hash (#24) |
| `/offline-data/[dict]/[n].ndjson` | Dynamic | One shard: words with `external_id` in `[n·10000, (n+1)·10000)`, sanitized html, gzipped |
| `/offline-data/apps/manifest.json`, `/offline-data/apps/[dict]/[n].ndjson` | Dynamic | Same shards for skarnik_android/skarnik_ios, raw translation HTML (`encodeAppShard`), so the apps don't download from Supabase (#40) |
| `/api/revalidate-offline` | Dynamic | `POST`, `Authorization: Bearer $OFFLINE_REVALIDATE_SECRET`, `{dict?, ids?}`: rebuild those shards (404 while the secret is unset) |
| `/~offline` | Static | Fallback the service worker shows for pages not saved offline |
| `/sw.js` | Generated at build | Serwist service worker from `app/sw.ts` (see PWA below) |

Unknown `dict` values → 404 immediately (validated against enum).

Routes that read Supabase must not render at build time (the Docker build has no Supabase env): use
`generateStaticParams() { return [] }` + `revalidate` for ISR, or `force-dynamic`. Without
`generateStaticParams`, a dynamic segment is rendered on every request despite `revalidate`.

## SEO

- `lib/seo.ts` holds titles, descriptions, canonical paths and JSON-LD. Every page sets `alternates.canonical`.
- Word pages: `<title>` uses the plain headword (no stress mark, so it matches searches); `og:title` keeps the
  stress for share previews. Description = dictionary + plain-text start of the translation (≤160 chars).
- Aliases and non-canonical ids (`/r/belrus/027890`) redirect with `permanentRedirect` (308).
- Structured data: `DefinedTerm` on word pages, `WebSite` on the landing page, via `components/JsonLd.tsx`.

## PWA (installable app, #19)

- Service worker: Serwist (`@serwist/next`, webpack build). Source `app/sw.ts`, routing rules in `lib/sw-routes.ts`
  (unit-tested); output `public/sw.js` is generated and gitignored. Disabled in `next dev`.
- Precache: `/_next/static`, icons, badges, and the shell pages `/search` + `/~offline` (revision = `GIT_SHA`).
  Page navigations are network first (3 s), cached only when `200` and not redirected, LRU 200. `/api/`, `/ingest/`,
  sitemaps and OG images are never cached.
- Updates: a new worker waits; `components/ServiceWorkerManager.tsx` shows «Ёсць новая версія — Абнавіць», which sends
  `SKIP_WAITING` and reloads.
- Kill switch: set the repo variable `SW_KILL_SWITCH=1` and redeploy. The build then ships `app/sw-kill-switch.ts`,
  which clears every cache and unregisters itself. Unset it to bring the normal worker back.
- Install UI: `lib/pwa.ts` decides (`installUi`): button on desktop Chromium after `beforeinstallprompt`, «Файл → Дадаць у
  Dock» hint in Safari 17+ on macOS, nothing on phones/tablets or inside the installed app. `PWA_INSTALL_PROMOTED`
  gates the header button and the footer entry (on since #22).
- PostHog events: `pwa_install_prompt_shown` (`source`), `pwa_installed`.

## Search (#22)

- `lib/search/engine.ts` is a port of skarnik_android's `SearchWordsUseCase`: prefix on lowercased word, then on
  the letter mask (и→і, е→ё, щ→ў, ъ/'→‘), 15 per stage, then Damerau–Levenshtein on the first-letter bucket, then
  retry without a glued one-letter preposition. Ties on equal text: Рус-Бел, Бел-Рус, Тлумачальны, then id. Pure
  TS with no I/O, so the offline app (#23) runs the same code in the browser.
- The server holds the whole index in memory (`lib/search/server-index.ts`, ~50 MB heap): loaded from `main_word`
  in 1,000-id spans at server start (`instrumentation.ts`, ~15 s), refreshed daily. No Supabase query per keystroke.
- `bun scripts/check-search.ts <base-url>` compares `/api/search` with the apps' results in
  `lib/search/__fixtures__/app-search.json`.
- Word lookups (`getWord`, word page and `/api/word`): Supabase, then the admin API
  (`ADMIN_API_URL`, default `https://skarnik.play.of.by`, `GET /api/words/<dict>/<id>/` with `belrus|rusbel|tsbm`).

## Offline search (#23)

- The installed app (standalone display mode) downloads the index after first open and re-checks it once a day:
  `lib/offline/index-sync.ts` reads `/offline-data/index/manifest` and fetches only dictionaries whose hash changed.
  Files are built from the server's in-memory index (`getIndexFiles()`), so the hashes always match `/api/search`.
- Stored in IndexedDB `skarnik-offline` / `search-index` (`lib/offline/index-db.ts`), one record per dictionary.
- `lib/offline/search.worker.ts` runs the same `SearchEngine` in a Web Worker; `components/SearchApp.tsx` uses it
  (no debounce) whenever all three dictionaries are stored, online or not, and falls back to `/api/search` otherwise.
- Never `push(...words)` an index-sized array: Chrome overflows the stack at ~100k arguments.

## Offline dictionaries (#24)

- Server: `lib/offline/server-dictionaries.ts` reads all of `main_word` (1,000-id requests, 4 at a time) and writes
  two gzipped shard kinds to disk: web (sanitized; ~21 MB, tsbm 12.8 MB, belrus 3.9, rusbel 3.8) and app (raw HTML). Built
  at server start right after the search index (~70 s), rebuilt after 7 days, and per shard by
  `/api/revalidate-offline` (skarnik_admin will call it on save). Format in `lib/offline/dictionary-format.ts`.
- Supabase egress (#40): the Free plan allows 5 GB/month and every full `main_word` read costs ~45 MB. Shards
  and the search index (`search-index.json.gz`) are saved in `OFFLINE_DATA_DIR` (default `/app/data`, a volume
  in `/opt/skarnik/docker-compose.yml`) with their build time, so restarts and deploys read disk, not Supabase.
  Never add a code path that reads the whole table per request, per client or per start.
- Device: IndexedDB `skarnik-offline` v2 adds `words` (key `[dict, id]`) and `dictionaries` (hash per stored
  shard). `lib/offline/dictionary-sync.ts` downloads shards whose hash differs, so a cut-off download resumes and
  a daily update fetches only changed shards; each shard is replaced in one transaction.
- UI: «Афлайн доступ» button on /search opens `components/OfflinePanel.tsx` (texts from skarnik_android; the
  theme toggle lives there in the installed app). Downloading a dictionary also fetches the search index.
- Reading: the search pane tries IndexedDB first, then `/api/word`. The service worker's `/~offline` fallback
  renders a word page from IndexedDB (`components/OfflineWordShell.tsx`), else «Няма злучэння».
- `redirect_to` holds a path like `/tsbm/20127` (`redirectTarget()` in `lib/seo.ts` returns `{dict, id}`).
- PostHog: `offline_dictionary_download_click` (`dict_name` belRus|rusBel|tsbm, `dict_path`), as in the apps.

## Dictionary directions

```typescript
export type DictDirection = 'belrus' | 'rusbel' | 'tsbm'
// belrus = Belarusian → Russian
// rusbel = Russian → Belarusian
// tsbm   = Тлумачальны слоўнік беларускай мовы (explanatory)
```

## Design system

Theme engine uses CSS custom properties. Three axes:

- **Theme:** `auto` (OS) / `light` / `dark` — stored in `localStorage` key `skarnik-theme`, applied as `[data-theme]` on `<html>`
- **Accent:** `Crimson` | `Cobalt` | `Forest` | `Amber`
- **Paper tone:** `Cream` | `Cool` | `Mono`
- **Hero presence:** `Restrained` | `Bold` | `Monumental`

Core tokens: `--bg`, `--panel`, `--ink`, `--soft`, `--faint`, `--line`, `--accent`

Fonts: `Schibsted Grotesk` (UI), `Spline Sans Mono` (labels, meta) — loaded from Google Fonts.

Never hardcode colors. Always use CSS vars.

## Data layer (Supabase)

- All Supabase calls are **server-side** (Server Components or Route Handlers)
- Anon/publishable key (`SUPABASE_ANON_KEY`) is sufficient — dictionary data is public read
- Never expose any key client-side
- Schema is introspected via Supabase MCP — check current schema before writing queries

### Table: `main_word` (316k rows, RLS enabled)

| Column | Type | Notes |
|---|---|---|
| `id` | bigint PK | internal auto-increment |
| `external_id` | bigint | **URL ID** — used in sharing links |
| `direction` | varchar | `belrus` / `rusbel` / `tsbm` |
| `text` | varchar | the word |
| `translation` | text | **legacy HTML** — `<font>` tags, inline styles, `&nbsp;` — render with sanitization |
| `stress` | varchar nullable | word with embedded accent mark e.g. `заўсё́дны` |
| `letter` | varchar | first letter, for alphabetical grouping |
| `redirect_to` | varchar nullable | alias redirect to another word |

### Key query

```typescript
// external_id is NOT unique — must filter by both external_id AND direction
const { data } = await supabase
  .from('main_word')
  .select('*')
  .eq('external_id', id)
  .eq('direction', dict)
  .single()
```

### Translation HTML

`translation` contains legacy `<font color="...">` tags and inline styles. Must sanitize before rendering — use `isomorphic-dompurify` or strip on server before sending to client.

## Analytics (PostHog)

- Initialize in a client-side Provider wrapping the layout
- Track page views automatically
- Custom events use snake_case: `word_viewed`, `app_store_clicked`, `theme_changed`
- Include `dict` and `word_id` properties on `word_viewed`
- Never send PII

## File structure

```
app/
  globals.css         # CSS vars, reset, theme rules
  layout.tsx          # fonts, theme FOUC fix
  page.tsx            # landing page (hardcoded sample word)
  r/[dict]/[id]/
    page.tsx          # word page (ISR, Supabase fetch, DOMPurify sanitize)
components/
  Header.tsx
  Footer.tsx          # store buttons (App Store, Google Play, AppGallery)
  ThemeToggle.tsx     # client component, cycles auto/light/dark
lib/
  supabase.ts         # createServerClient() + WordRecord type
  words.ts            # getWord(dict, externalId) → WordRecord | null
  dict.ts             # DictDirection type + isValidDict()
  seo.ts              # titles, descriptions, canonical paths, JSON-LD
  sitemap.ts          # sitemap XML + Supabase queries for word sitemaps
  stress.ts           # splitAtStress() → StressParts | null — stressed letter highlighting
  __tests__/
    dict.test.ts
    words.test.ts
    stress.test.ts
```

## Conventions

- TypeScript strict mode, no `any`
- Server Components by default; add `'use client'` only when needed (event handlers, PostHog, theme toggle)
- No auth, no user sessions
- `notFound()` for unknown dict directions or missing word IDs
- ISR — do not use `export const dynamic = 'force-dynamic'` on word pages
- Keep Supabase query logic in `lib/`, not in page files
- CSS Modules for component styles, globals.css for tokens only

## Testing

- Every new feature or bug fix must include tests
- Unit tests for `lib/` utilities (dict validation, Supabase query helpers)
- Component tests with React Testing Library for UI components
- Test runner: Vitest (`bun run test`)
- Shallow mocks are acceptable for unit tests that validate query construction (see `words.test.ts`)
- Real-device e2e: `e2e/` (WebdriverIO on BrowserStack Automate, own `package.json`, specs `*.e2e.js`),
  run by `.github/workflows/browserstack.yml` against the live site after each deploy. The sponsored plan is
  Automate Mobile (iOS Safari + Android Chrome, 5 parallel), not desktop. Add a spec for every new page or
  user flow (e.g. `/search`). Keep "This project is tested with BrowserStack" in README.md (sponsorship condition).
- Do not use mocks as a substitute for real data shape validation — any new Supabase query shape must be manually verified against the live DB via MCP before writing tests

## GitHub issues

No GitHub Projects board is used (Aleh, 2026-11-12). Before an implementation task, open an issue in
`alehmazok/skarnik.app` with goal, approach and acceptance criteria; the PR closes it with `Closes #N`.
Large work gets an umbrella issue with one sub-issue per PR.

## Context not in code

- The `.dc.html` prototype in this repo is the original Claude Design export — reference for visual design only, not used in production
- `support.js` is the dc-runtime — ignore in production work
- Mobile app is separate codebase, not in this repo
- Word IDs are numeric, assigned by the mobile app's backend (Supabase)
