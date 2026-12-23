# CineStream Direct Streams hub

A Node 20+ Render backend with five provider files: 4KHDHub, CastleTV, MovieBox, MultiMovies and NetMirror. `matching.js` is the shared title guard, adapted from the supplied matching reference. Each provider collects its search results and sends them to the shared matcher before resolving accepted titles. Episode selection remains in each provider so a series request resolves the requested season and episode. The extraction paths retain available qualities, audio information, headers and subtitles; they do not guarantee the upstream actually has every quality or language.

## Render setup

Upload the contents of this folder to a new GitHub repository. Create a **new** Render web service connected to that repository. Use the included Dockerfile, or choose Node and use `npm start`. Do not put credentials in the repository. Set environment variables in Render:

- `TMDB_API_KEY`: TMDB API key, unless every caller sends `x-tmdb-key`.
- `HUB_API_KEY`: shared secret for `/api/streams` and `/api/providers`; send as `Authorization: Bearer <key>`. Set this explicitly for a publicly reachable service.
- `MOVIEBOX_API_KEY`: only needed if using the legacy `/v1/search` and `/v1/streams` endpoints.
- `NETMIRROR_TOKEN`: optional session token where required by the upstream provider. Do not commit this or `.netmirror-session.json`. The inherited NetMirror code may send its session cookie through the third-party `r.jina.ai` relay when direct playback access fails; assess that privacy and credential exposure before using a real token.
- `DISABLED_PROVIDERS`: optional comma-separated provider IDs.
- `VEGA_UNVERIFIED`: defaults to `always`, so 4KHDHub and MultiMovies include extracted but unverified links as well as verified links. Set to `never` to return only verified links, or `fallback` to return unverified links only if none verified. Verification here does not establish playback in the app.

## API

- `GET /api/health`
- `GET /api/providers`
- `GET /api/streams/movie/{tmdbId}`
- `GET /api/streams/series/{tmdbId}?season=1&episode=1`
- `GET /api/streams/{providerId}/movie/{tmdbId}` (also works for series)

Responses include `streams`, `providerTimings`, and `providerErrors` when applicable. Stream entries retain provider-specific headers, subtitles and other metadata. Series season 0 is accepted by the main API but availability depends on each provider and upstream source.

## Important test limitations

The shared guard passed the supplied 86 standalone tests. Mocked provider-flow tests covered movie and series matching and extraction paths for all five providers; mocked HTTP smoke tests covered API authorization, aggregation and stream metadata. Limited live extraction tests returned some links, but did not establish app playback or that each link is full-length and correct. The deployed Supabase function response available for review was truncated, so only the visible Render request/response contract was checked. Its independent MovieBox fallback is not changed by this repository. NetMirror's existing fallback may be labelled Preview; do not treat it as verified full playback. Upstream behavior and availability can change. Validate every provider on the new service before connecting production or changing any Supabase settings.

## Speed-work staging notes

This is a staged Beta implementation, not a verified production deployment. First response is targeted at 7 seconds with `complete:false`, `jobId` and `pendingProviders`; poll the same URL with `?jobId=...` (and the original season/episode/provider selection) until `complete:true`. Jobs and the Render cache live in one process: a restart or multiple unshared instances can produce `JOB_NOT_FOUND`. Provider errors are partial, not successful completeness. Configure `SEARCH_CONCURRENCY` to limit search operations (default 5). The provider timeout does not cancel every upstream operation. Verified checks only inspect an initial response, not playback in the app. The previous hard-coded HubCloud clearance cookie was removed; if legitimately required, configure `HUBCLOUD_COOKIE` in the server environment, never commit it.

Do not deploy this server alone to an existing app that does not poll: it will omit slow provider results. The staged Beta Edge implementation and its database migration must be reviewed and deployed together, and the app must call the Beta endpoint and poll. Live integration, application playback, and multi-instance polling have not been validated.

### Same-title variants

After the first query producing guard-approved matches, extraction continues through the approved results without searching further aliases. Each successful candidate is published into its pending provider job, so polling can merge later results. Exact search duplicates are retried until one succeeds; unknown metadata is not proof that two links are the same. Stream identity retains audio/language, quality, server, subtitles, URL and headers. Language and quality inferred from a candidate title are marked `languageInferred` / `qualityInferred`; they are not proof of separate playback tracks. The unchanged match guard can still reject an ambiguous result rather than guessing. Provider timeout or process shutdown can stop remaining background extraction and is reported as partial.
