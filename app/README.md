# SongDNA app

A small, Spotify-inspired listening and research app. Everything for the app lives in this folder. Research notebooks and their outputs are only read when preparing the catalog; they are never edited.

**Public app:** [songdna-listen.rounakbanik.chatgpt.site](https://songdna-listen.rounakbanik.chatgpt.site)

The live deployment uses Sites-managed Cloudflare Workers, static assets, and a private D1 ratings database. Visitors do not need an account. `deployment.json` records the published version, source commit, corpus hash, and model recipe versions for reproducibility. `.openai/hosting.json` identifies the Site; `.sites-source/` is an ignored deployment-only checkout. Your research repository is separate.

The direct Cloudflare Pages instructions below remain an alternative for deploying into a Cloudflare account you control. For the current hosted database, use the connected Sites database tools with the project ID in `deployment.json`; its D1 instance is managed by Sites rather than your personal Wrangler login. The CSV export script accepts an SQL backup or a local SQLite database.

The prepared app includes all **1,007 NHS2 recordings**, **seven recommendation methods**, three matches per query, a linked interactive world map, and durable thumbs-up/down ratings. **Hybrid** is the default. Cross-region recommendations are enabled by default, with a toggle for all regions. There is no sign-in and no blind mode.

## Run locally

From `app/`:

```sh
npm run dev
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173).

Node 18+ and Python 3 are sufficient. The browser and server have **no installed package dependencies**. There is no `npm install` step for local use. Python's built-in SQLite stores ratings in `.local/ratings.sqlite`. The exact production API handler and SQL run locally through a small SQLite adapter.

The catalog and audio are already prepared in this checkout. On a fresh clone, prepare them as described below before running the app.

For an isolated test database:

```sh
PORT=4174 SONGDNA_DB=.local/browser-qa.sqlite npm run dev
```

Development databases are separate from the eventual Cloudflare production database. Browser checks use `browser-qa.sqlite`; those votes are test data.

On a hosted deployment, add `?qa=1` for a test session. It uses a fresh temporary participant identifier, labels its votes as internal QA, and displays a test-session notice in the footer. Research CSV exports automatically exclude these participants. The normal public URL collects real participant ratings.

## Interface and ratings

- Choose a song by NHS2 ID, region, behavioral context, or glottocode; “Surprise me” chooses another recording.
- Listen to the query and its three matches. Only one clip plays at a time. Waveforms come from the actual recordings; the seek control does not count skipped audio as listening.
- After at least three seconds of playback for both clips, answer **“Does this sound similar?”** with Yes or No. This minimum is a small usability guard, not a validated attention check.
- A vote is marked **Saved** only after database confirmation. A failed save has a Retry control. Changing an answer updates the same rating, rather than adding another vote for that presentation.
- The first rating saves a snapshot of all three shown matches. Unanswered matches in that snapshot remain distinct from negative ratings. Browsing without rating does not create a participant in the database.
- Pan and zoom the map, or select its numbered markers to highlight a recording. Markers retain usable sizes during zoom. Co-located recordings remain separately selectable. Map geometry is included locally; no tile service, map key, location permission, or external browser request is needed.
- A shared URL preserves the song, model, and region option. A fresh visit defaults to Hybrid.

The map's 39 representative coordinates are manually chosen anchors for the broad NHS2/HRAF region labels. They are **not recording coordinates or region boundaries**. See `data/regions.json`. The world outline is public-domain Natural Earth data, attributed in `public/data/land.json` and the About dialog.

One source excerpt, `NHS2-UF4Y`, is about **6.97 seconds** long. Its original audio and honest playback duration are preserved. Only model input is zero-padded to ten seconds. All other source clips are played for their first ten seconds.

## Full-corpus preparation

The original notebooks cover a 200-recording discovery subset. The app's separate preparation script reads the full manifest and expands the same recipes to all 1,007 recordings:

```sh
../.venv/bin/python -B scripts/prepare_catalog.py
```

Alternatively, create an environment **inside app/** using `requirements-data.txt`, then run that environment's Python. `--research-root /absolute/path/to/songdna` selects a different source checkout. Pinned MERT and CLAP checkpoints must already exist in that research checkout's Hugging Face cache; the script never downloads new checkpoints or changes research caches.

The script:

1. Verifies source audio SHA-256 checksums and copies original MP3 files into `public/audio/` with content hashes in their names.
2. Generates real waveform summaries and a searchable catalog.
3. Reuses matching original 200-track raw features and embeddings; computes the remaining 807 recordings with the pinned preprocessing, MERT checkpoint, and CLAP General checkpoint.
4. Refits acoustic feature scalers over the complete unlabeled corpus; normalizes cosine scores per query, excluding the query itself, before applying the region filter.
5. Computes the fixed fusion methods. Hybrid is **20% Acoustic / 50% MERT / 30% CLAP**; Neural Mix is 62.5% MERT / 37.5% CLAP.
6. Exports three neighbors for every query/method/filter combination. Ties use stable catalog order. The app performs lookup at runtime and never loads neural models.

Per-recording feature caches, the complete score matrices, recipe provenance, and progress logs stay in `.cache/`. Preparation is resumable. Use `--device cpu` to force CPU; the default selects MPS when available. A generated corpus hash and model recipe hashes accompany every comparison. Generated audio, recommendations, local databases, exports, and caches are Git-ignored.

## Checks and build

```sh
npm test
../.venv/bin/python -B scripts/validate_catalog.py
npm run build
```

The tests use temporary SQLite databases, exercising the actual API handler, durable writes, idempotent retries, vote edits, request validation, and public exports. Catalog validation checks all 42,294 exported recommendations against the full score matrices, both region filters, source audio checksums, and the hybrid weights.

`build` copies only public assets to `dist/`, verifies the full catalog, and checks Cloudflare's per-file and file-count limits. The Pages API is compiled separately from `functions/` by Wrangler during deployment. No database or model weights enter `dist/`.

## Deploy on Cloudflare's free plans

Deployment uses **Cloudflare Pages + Pages Functions + D1**. `npm run cloudflare -- …` runs the verified Wrangler 4.171.0 release with a temporary Node 22 runtime, caching tools inside `app/.cache/`. Your global Node installation is unchanged. Use an account you control and keep the Free plans selected. A `pages.dev` address avoids buying a domain.

1. Review the NHS2 audio hosting note below, then sign in:

   ```sh
   npm run cloudflare -- login
   npm run cloudflare -- d1 create songdna-ratings
   ```

2. Put the returned database ID into `wrangler.jsonc` in place of `REPLACE_WITH_YOUR_D1_DATABASE_ID`.

3. Apply the versioned schema to that production database:

   ```sh
   npm run cloudflare -- d1 migrations apply songdna-ratings --remote
   ```

4. Build and deploy from this folder:

   ```sh
   npm run build
   npm run cloudflare -- pages project create songdna --production-branch main
   npm run deploy
   ```

   If the project name is taken, choose another name and update both `wrangler.jsonc` and the deploy script's `--project-name` argument. The Wrangler upload path supports the roughly 2,000 assets; the dashboard's drag-and-drop path has a smaller file-count limit.

5. Confirm `/api/health` returns `{"ready":true}` and submit a real test vote before inviting participants. Export and review the stored row. Preview and production databases are independent.

`public/_routes.json` invokes Functions only for `/api/*`, so audio and static-file requests bypass the daily Functions quota. D1 is accessed through its server-side binding; no database credentials are sent to the browser. The browser never downloads the entire audio collection at once.

Published limits: [Pages files](https://developers.cloudflare.com/pages/platform/limits/), [Functions pricing](https://developers.cloudflare.com/pages/functions/pricing/), [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/), [D1 database limits](https://developers.cloudflare.com/d1/platform/limits/). This app fits the free storage and asset limits at launch; request, database, and abuse limits still apply. No unlimited-traffic or uptime guarantee is implied.

## Export the future research dataset

For local ratings:

```sh
python3 scripts/export_ratings.py
```

This writes `exports/ratings.csv` and `exports/ratings.metadata.json`. Add `--rated-only` to omit unanswered comparisons. Otherwise, **empty `similar` means unanswered**, `0` means a thumbs-down, and `1` means a thumbs-up.

For the production D1 database, first download a private SQL backup:

```sh
npm run cloudflare -- d1 export songdna-ratings --remote --output .local/production.sql
python3 scripts/export_ratings.py --sql-dump .local/production.sql --output exports/production-ratings.csv
```

The CSV contains the query and candidate IDs, model and corpus versions, recommendation rank and score, filter setting, judgment, playback telemetry, and timestamps. Raw browser IDs and presentation IDs are replaced with HMAC pseudonyms. Back up `.local/export-salt` privately to keep participant pseudonyms consistent across releases. Do not publish `.local/`, the salt, a raw SQL backup, or the raw database.

No personal name, email, fingerprint, precise location, or IP address is stored in the research tables. Cloudflare may maintain its own operational logs. Random browser IDs identify browser storage, not verified people; clearing storage or switching devices creates another identity. Local request checks and per-browser comparison limits provide basic abuse resistance, not authentication or protection against a coordinated attacker. External bot protection can be added if public traffic warrants it.

Each presentation preserves the actual shown candidate list, so repeated exposures and model-selection bias remain inspectable. Ratings concern recommendations selected by these models; they are not a uniform sample of all NHS2 pairs. The user's selected model is always visible, as requested.

## Source audio and release

[NHS2 v5](https://zenodo.org/records/15725182) describes these excerpts as made available for research under fair use, rather than an explicit open audio redistribution license. Confirm public rehosting for this research app with the corpus authors before publishing the clips. The ratings CSV references recording IDs and includes no audio; choose and document a license for the new ratings dataset when you are ready to release it.

## Folder layout

```text
app/
  public/              Browser UI, world geometry, generated catalog and clips
  functions/api/       Cloudflare Pages entry point
  server/api.js        Shared production/local rating handler
  migrations/          Versioned D1/SQLite schema
  scripts/             Local server, data preparation, validation, build, export
  tests/               API and export checks using actual SQLite
  data/regions.json    Explicit approximate map anchors
  .cache/              Ignored feature caches and provenance
  .local/              Ignored private development database and export salt
  dist/                Ignored build output
  exports/             Ignored dataset exports
```
