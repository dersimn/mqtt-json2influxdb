# Idea: record where a point came from and what wrote it

**Status: idea only.** The v3 schema stays as it is; nothing here is planned
work. It would be part of a v4 schema change, alongside
[storing per-message metadata as fields](message-metadata-as-fields.md), because
both need the same migration pass.

## The problem

Nothing in the data says which program wrote it. v3 solves this ad hoc: the
migration's `--static-tag` can mark imported points, and
`--static-tag.imported=mqsh2influx` is what the mqsh2influx guide recommends.
That works, but it is one-sided - only migrated points carry it, live points
carry nothing - which costs two things:

- **Selecting the live side needs an absence test.** InfluxQL reads a tag a
  point does not carry as an empty string, so `WHERE "imported" = ''` and
  `WHERE "imported" != 'mqsh2influx'` both work, and `DELETE` accepts them too
  (verified against InfluxDB 1.12 on a measurement holding both kinds). Flux
  needs `not exists r.imported`, because there a missing column is an error
  rather than an empty string. So it is workable - just a special case to
  remember, in a different form per query language.
- **It only describes one import.** A second importer means a second convention,
  agreed on by whoever happens to run it.

## The rule that decides tag vs field

Two different facts are worth recording, and they have opposite lifetimes:

| fact | changes? | belongs in |
| ---- | -------- | ---------- |
| which program's schema the data originally came from | never | a **tag** |
| which build last wrote these bytes | every migration | a **field** |

Tags are part of the series key, so a tag that changes has to be rewritten by
rewriting the series - and any value that distinguishes migrated points from
live ones splits every topic in two. Fields are not in the series key, so a
migration can overwrite one per point and leave series identity alone.

Putting the immutable fact in the tag and the mutable one in a field means the
tag is written once and never touched again, however many migrations follow.

## The tag: `meta.origin`

One tag, on **every** point, naming the program whose schema the data came from:

| data origin | `meta.origin` |
| ----------- | ------------- |
| this tool - live, or reshaped from any earlier schema of its own | `mqtt-json2influxdb` |
| mqsh2influx | `mqsh2influx` |
| mqtt2influx | `mqtt2influx` |

Flat, lowercase, the `--source-schema` names verbatim, so the vocabulary already
exists and a new importer gets its value by being added to `SCHEMAS`.

Two properties do the real work:

- **It is always present**, so both directions are positive predicates, with no
  absence test and no per-language special case.
- **It is derived, never typed.** The bridge writes its own name; the migration
  writes `config.sourceSchema`. Nobody can misspell it (the project is
  `mqtt-json2influxdb`, with the `db`, which is easy to get wrong), and nobody
  can forget to pass it - which matters, because a tag missing on some points is
  exactly the fragmentation this is meant to remove.

**Key name is the one open question.** `meta.origin` reads as "where this record
came from", which is what the values say. `meta.format` and `meta.source_schema`
are the alternatives; `meta.schema` is best avoided, because it invites being
read as the schema version the point is *currently* stored in, which is
deliberately not recorded here.

## Why no version, and no migration chain

The obvious next step is to put the schema version in the value, and it does not
survive contact with a second migration. Versioned values have to grow to stay
truthful, and each one differs from the native value of the day, so they split
series. One topic spanning both sources, after a v4 -> v5 migration:

    versioned values:            3 series, growing by 1 per migration
      mqtt-json2influxdb_v5
      mqtt-json2influxdb_v5__migrated_mqtt-json2influxdb
      mqtt-json2influxdb_v5__migrated_mqtt-json2influxdb_v4__migrated_mqsh2influx

    flat origin values:          2 series, stable forever
      mqtt-json2influxdb
      mqsh2influx

Two is the honest minimum, because mqsh2influx data really is different: its
unquoted strings are stuck at `payload__type = 'string'` where v3 and later
write `'raw-string'`, so being able to filter it out has a reason. The
v4-against-v5 distinction does not: those migrations lose nothing, which is
exactly why the version does not need to be in the series key.

## The constraint that makes or breaks the tag

**The self-migration has to write the same value as the live bridge.** Points
reshaped from this tool's own v1/v2 data are supposed to land in the *same*
series as the live data, so that one topic has one continuous history. Giving
them their own value would fork every topic that was ever migrated, which is the
failure mode [message-metadata-as-fields.md](message-metadata-as-fields.md) is
written against.

So the tag records *which tool*, at a granularity where all of this tool's own
output is one value.

## The field: `meta.writer`

A string field naming the build that last wrote the point:

    meta.writer = "mqtt-json2influxdb@v3.2.0/migrate-database.js"

Package, version, entry point. The entry point is the part the tag cannot carry:
it distinguishes a live write from a migration write, and it is what makes
`meta.writer` an accurate name - the writer of a migrated mqsh2influx point is
`migrate-database.js`, not mqsh2influx.

It records the *last* writer, since a later migration overwrites it. That is the
useful reading - it tells you which code produced the bytes you are looking at -
and it is why this is a field: overwriting it costs nothing, where overwriting a
tag would mean rewriting the series key.

It should stay a bare field rather than take the `payload__*`/`__type` suffix
treatment, for the same reason `qos` and `dup` would: it is not payload data and
its type cannot drift. One string column per point, near-identical across long
runs, so it compresses well.

### Prerequisite: the version has to be stamped at build time

**This does not work today.** `semantic-release` does not commit the version
bump, so `package.json` stays `1.0.0` in git - and the published image agrees:

    $ docker run --rm dersimn/mqtt-json2influxdb:3-alpine --version
    1.0.0

That is the v3.2.0 image (checked 2026-12-13). A field filled from
`package.json` would therefore stamp `@v1.0.0` onto every point written by every
release, permanently, in data whose whole purpose is to be trustworthy later.

So this needs the release to put the real version into the image first: an `ARG`
in both Dockerfiles, set to an `ENV` the code reads, fed from the tag that
`.github/workflows/docker-semver-tags-multiple-flavors.yaml` already computes.
`git describe` is not an option - the hardened image has no `.git`.

And when the variable is absent, as when running `node migrate-database.js` from
a checkout, it should write `@unknown` rather than fall back to `package.json`.
A wrong version recorded with confidence is worse than an admitted gap.

## Why it cannot be switched on by itself

Tags are part of the series key, so enabling the tag on the bridge without
rewriting the existing history forks every series in the database at the moment
of the upgrade - the same double-counting-under-aggregation problem the
mqsh2influx overlap has, applied to everything at once. It only works as part of
a migration that writes the tag onto all existing points, which is why this is a
v4 item rather than something that could land in a v3.x.

That is also the argument for doing it together with the `qos`/`dup` move and the
`mqtt.url` backfill: three changes, one rewrite of the history.

## Migration detail worth not forgetting

v3 data imported with `--static-tag.imported=mqsh2influx` already carries a
provenance tag under a different key. The v3 -> v4 entry in `SCHEMAS` should map
`imported` onto `meta.origin` and drop the old key, or the result is a database
carrying both conventions - the thing this change exists to avoid.

## What it costs

- **No series at all for the tag.** A tag with one value across the whole
  database grows every series key by one key/value pair and leaves the count
  where it was. The 2299 measurements / 4099 series measured in
  [message-metadata-as-fields.md](message-metadata-as-fields.md) stay 4099. This
  is the one kind of tag that is free in that sense, and it is worth being
  precise about why, since that document's argument is that tags fragment
  series: they fragment when present on some points and absent on others, or
  when the value varies per message. A universal constant is neither.
- **`GROUP BY *` queries gain a dimension**, and `SHOW SERIES` output gets one
  pair longer. Panels that group explicitly, or not at all, are unaffected.
- **Two more columns against InfluxDB 3's limit.** InfluxDB 3 counts tags and
  fields together against its per-table column limit, so unlike the
  tag-to-field move - which is net zero there - this costs one column for the
  tag and one for the field. Irrelevant next to the 30839 field keys of
  `zigbee/bridge/definitions`, but a cost rather than a saving.
- **A field on every point.** Not indexed, so filtering on `meta.writer` is a
  scan. That is the right trade: it is for auditing, not for dashboards.

## What it buys

- Dashboards can exclude imported history from an aggregate without knowing
  which importer produced it, or how many there have been.
- A bad import is removable with one positive predicate regardless of the time
  range it covered, rather than relying on the empty-string convention.
- A bug found in a release can be chased to the points it wrote, which is the
  question the version actually answers and which a tag could never carry - one
  value per release would fork every series on every release.
- The data explains itself in three years, which is roughly the horizon on which
  these databases are actually read.
