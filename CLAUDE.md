# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

A bridge that subscribes to MQTT and writes every message into InfluxDB as a
point, using the InfluxQL / v1 line protocol. Topics become measurements,
payloads become fields. An InfluxDB 2.x server works through its v1
compatibility API.

## Commands

    npm test          # xo + the test suite (the full check)
    npm run test-only # tests only, skip linting
    npm run lint      # xo
    npm run lint-fix  # xo --fix
    npm run coverage  # the test suite plus a coverage report

Tests run on the built-in `node:test` runner, which needs no config and picks up
`test/*.test.js` by itself. Tests are generated in loops from table literals, so
single cases are selected by name rather than by file:

    node --test --test-name-pattern "user propert"

`npm test` passing with ~17 xo warnings is the normal, expected state. Several
rules (`camelcase`, `capitalized-comments`, `unicorn/prevent-abbreviations`) are
deliberately downgraded to warnings in the `xo` block of package.json because
the field-naming scheme below violates them on purpose. Do not "fix" them.
`testing/` and `contrib/` are scratch directories excluded from linting.

See the Testing section of README.md for the docker one-liners that bring up
Mosquitto, InfluxDB v1/v2, Grafana and a simulation-data generator.

## Architecture

- `index.js` — CLI and config (yargs), MQTT client, and the write loop. Points
  are pushed into an in-memory buffer and flushed to InfluxDB either when
  `--chunk-size` is reached or every `--max-interval` seconds, whichever comes
  first. SIGINT/SIGTERM flush the remaining buffer before exit.
- `lib/process-message.js` — the core: turns an MQTT packet into an InfluxDB
  point (measurement, tags, fields). This is what the test suite exercises.
- `lib/process-key-value.js` — takes one value and emits the type-suffixed
  field set for it. Shared with `migrate-database.js`, so the migration casts
  old values exactly the way the live bridge does.
- `migrate-database.js` — standalone one-off tool, streams an old database into
  a new one rewriting it to the current schema. It lives in the repo root (not
  `contrib/`) on purpose, so that the Dockerfiles can `COPY` it into the image
  and it can be run with `--entrypoint node`. `.dockerignore` is an allowlist,
  so a new runtime file has to be added there *and* to both Dockerfiles or it
  will silently not ship. `--source-schema` picks the source layout
  out of the `SCHEMAS` table: `mqtt-json2influxdb` (default, this tool's own
  v1/v2 data) or `mqsh2influx` (the predecessor). Each entry supplies a
  `markerField` for counting plus `transformTags`/`transformFields`, and
  optionally `skipSeries`; adding a layout means adding an entry, not branching
  inside the loops. The resolve options are refused outright where they would do nothing: with a
  schema whose `resolvesPayloadType` is unset (the v3 layout, whose
  `payload__type` is already unambiguous), and for `--resolve-scope-tag` /
  `--resolve-url` without the flag they narrow. The capability sits on the
  schema entry rather than in a branch naming schemas, and the check is worth
  having because the probe it guards is two counted queries over every
  measurement in the reference — minutes against the real estate — whose result
  would then be discarded.
    `--static-tag` mirrors the bridge's own option and writes a
  constant tag onto every migrated point; it is recommended for `mqsh2influx`
  (whose points already form their own series, so the tag only names that split
  and makes the import removable with a single tag-equality `DELETE`) and wrong
  for `mqtt-json2influxdb`, where rewritten points are meant to land in the
  *same* series as the live data. Anything that changes the written tag set —
  `--static-tag`, `--keep-tag`, and the `--resolve-*` options below, which decide
  `migration_note` — belongs in `markerConfig`, or a crash plus a
  resume with different options silently yields an import tagged one way before
  the crash and another way after it, which the series key makes unfixable.
    `--resolve-payload-type-from-target-db` exists because mqsh2influx recorded
  `__payload__type = 'string'` for both a quoted JSON string and a bare one, so
  copying it mislabels 203,111,045 points — the live estate splits 438,417,820
  `raw-string` against 13 `string`, and all 13 are the payload `""` from one
  publisher. It decides per measurement from the `payload__type` the *target*
  already holds for that topic. The source value is never copied either way.
  The type is settled in three steps: a proof from the stored value needing no
  reference (if `JSON.parse` of the stored string *succeeds*, a bare payload
  would have been stored as whatever it parsed to, so it must have arrived
  quoted — `42`, `true`, `{"a":1}` are provably `string`; a stored empty string
  likewise, a zero-byte payload having been typed `empty`), then the flag's
  per-measurement lookup, then nothing. Step one outranks the lookup, being
  proof rather than evidence. Where none of them settles it, the point is
  written with *no* `payload__type` at all plus
  `migration_note=undetermined_payload_type` — `raw-string` would be right for
  almost all of them, but a guess stored as a field reads exactly like a known
  value afterwards and a later resolve run against that database would take it
  as evidence. That is the sole exception to the "every point carries
  `payload__type`" invariant below, so a plain count misses those points; count
  `payload__string` filtered on the tag instead. Note what this costs without
  the flag: step one only fires on payloads that arrived as quoted JSON, and the
  estate has effectively none — three sampled hours across 2023-2025 hold 6448
  string-typed points, 0 of them provable. So without the flag ~203M points get
  no type at all, each in its own series since `migration_note` is a tag. The
  flag is not an optimisation here, it is what makes the import typed. It also means a row can end up
  with no field at all, which the write loop filters out and counts, since one
  field-less point would make InfluxDB reject the whole batch. The lookup
  is two counted queries, one per string type: `SELECT DISTINCT(payload__type)`
  is the obvious alternative and does not return at all against 2299
  measurements and 880M points. `--resolve-url` is needed whenever the target is
  a *fresh* database, which by definition holds no history to decide from.
  `valid_timestamp` is no help here — it is set only in mqsh2influx's object
  branch, so all 25,768,811 points carrying it are `object` and none is a string.
    Field keys are checked against the known suffix set, not merely for the
  presence of `__`: of 19 corrupt keys in the real source, 11 (e.g.
  `val__nu-ber`) contain a valid `__` and would otherwise reach the target as
  `payload__nu-ber`. All 19 hold zero points — field-key index residue — so this
  is a detector, and the code deliberately does not try to reconstruct the
  intended key.
  The user-facing guides are `docs/migration.md` (v1.x/v2.x)
  and `docs/migration-mqsh2influx.md`; `docs/features/mqtt2influx-migration.md`
  covers the older `mqtt2influx` layout, which is deliberately not implemented
  yet.

Config is also settable by environment variable, prefix `MQTTJSON2INFLUXDB_`
(derived from the package name in `index.js`).

Markdown lives in `docs/`, and `docs/features/` holds write-ups of ideas that
are deliberately *not* implemented yet — read the relevant one before designing
such a change, rather than re-deriving it. `contrib/` stays what it was: scratch
files and the docker-compose helpers. Neither reaches the Docker image, because
`.dockerignore` excludes everything that is not explicitly allowlisted.

## Schema rules

InfluxDB cannot change the type of an existing field key, so the type is
encoded in the key itself: `payload__type`, `payload__string`,
`payload__number`, `payload__boolean`, nested as `payload.foo.bar__*`, and MQTT
v5 user properties as `userproperty.<key>__*`. README.md has the full
conversion table; read it before touching the field layout, and keep the
`test/` tables in sync.

Three invariants worth knowing:

- Every point ever written by any version of *this* tool carries
  `payload__type`, with one deliberate exception: a migrated point whose type
  `--resolve-payload-type-from-target-db` could not determine (tagged
  `migration_note=undetermined_payload_type`) is written without it. Both the migration script's counting and any "count all
  points" query rely on it. `mqsh2influx` data carries `__payload__type`
  instead, which is why the counting query takes the name from the schema's
  `markerField` rather than hardcoding it — point it at a field the source does
  not have and every series counts zero, so nothing is migrated and nothing
  errors.
- Measurement names must be passed through `Influx.escape.measurement()` before
  writing. The influx client escapes tag and field keys/values but *not* the
  measurement, so topics containing spaces or commas (homebridge-style names)
  otherwise produce invalid line protocol and InfluxDB rejects the whole batch.
- The `retain` tag in `mqsh2influx` data is **not** `mqtt.retain`. That data was
  collected over MQTT 3.1.1, where retain=true on a *received* message means the
  broker replayed it from its retained store at subscribe time — so those series
  are reconnect dumps, not publisher intent. `index.js` subscribes with
  `rh: 2, nl: true, rap: true` over MQTT 5, so its `mqtt.retain` is the
  publisher's own flag and those dumps never arrive. The migration therefore
  skips those series and writes no `mqtt.retain` at all for that schema. Do not
  "fix" this by renaming the tag: it would put the migrated history in a
  different series than the live data for the same topic. That separation has an
  operational consequence worth knowing before advising on a migration: because
  the tag sets differ, re-migrating a period the live bridge already covered
  does *not* overwrite anything, it adds a parallel series that double-counts
  under aggregation. Where both tools ran in parallel the migration has to be
  stopped with `--to`, which is exclusive; `SELECT first(payload__type) FROM
  /.*/` against the target yields the cutoff in one query, because `first()` is
  a selector and so reports each point's real timestamp. See the "If both tools
  ran in parallel" section of `docs/migration-mqsh2influx.md`.

## ESM and tooling constraints

The package is `"type": "module"`, which forced a few non-obvious choices:

- Tests and coverage are the built-in `node:test` runner plus
  `--experimental-test-coverage`, so there is no test framework in
  devDependencies at all — `xo` is the only one left. Coverage is printed by the
  run rather than written to a directory. Worth knowing if you are tempted to
  reach for a framework again: `nyc` instruments through CJS `require` hooks and
  silently reports 0% for ESM, which is what pushed this project to `c8`, and
  c8 in turn needed a `yargs` override to run at all on current Node.
- yargs has no CJS singleton here; entry points use
  `yargs(hideBin(process.argv))`.
- `package.json` is read with `readFileSync(new URL(...))` rather than a JSON
  import, because xo 0.60 cannot parse import attributes yet.

## Release and CI

The semantic-release workflow runs on pushes to most branches, but the `release`
config sets no `branches`, so with the defaults only the default branch actually
cuts a release. Whether it cuts one is decided by the commit message prefix:
`fix:` and `feat:` do, `ci:` and `docs:` do not. The package is `private: true`,
so nothing is published to npm.

Docker images are built by `.github/workflows/docker-semver-tags-multiple-flavors.yaml`
on `v*.*.*` tags, in two flavors (alpine is the default flavor, plus debian).
The `tags` job decides whether this tag is the newest and therefore whether the
floating `latest`, `<major>` and `<major>.<minor>` Docker tags may move — that
is why it exists and why `docker/metadata-action` alone is not enough.

Two CI gotchas:

- A tag build runs the workflow file *as it exists in the tagged commit*, and
  re-running a failed run replays that same commit. A workflow fix therefore
  only takes effect for a new tag, never for the tag that failed.
- Pin anything a workflow installs. The `tags` job previously used an action
  that installed `latest` of several unpinned packages and broke permanently
  when one of them released a new major.

`.github/dependabot.yml` watches two ecosystems, with deliberately different
commit prefixes: `docker` uses `fix:` because a base-image bump changes the
shipped image and should cut a patch release, while `github-actions` uses `ci:`
because bumping an action changes no shipped file. Action updates are grouped
into one weekly PR. Both are still built before merging, since the Docker
workflow runs on every branch push — which is the only safe way to validate a
workflow change, given the tagged-commit gotcha above.

`semantic-release` does not commit the version bump it computes, so the repo has
no truthful value to hold: `version` in package.json is deliberately
`0.0.0-semantically-released`. The Docker build's "Stamp the release version"
step writes the real one in from the tag (`needs.tags.outputs.this-version`)
before building, so the image, `--version` and the startup log all agree. Branch
builds have no tag, skip the step, and ship the placeholder, which reads as
exactly what it is. Two things make that step safe: `npm ci` in the builder
stage compares dependencies and ignores the `version` field, and this package
defines no `version`/`preversion`/`postversion` scripts for `npm version` to
trigger.

`@semantic-release/git` would be the other route — it is already bundled by
`cycjimmy/semantic-release-action` — but committing the bump was rejected
deliberately: it puts a `chore(release)` commit in `master` for every release,
and this package is `private` and not published, so the version only ever needs
to be true inside the image.
