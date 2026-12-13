# Idea: a `meta.writer` tag on every point

**Status: idea only.** The v3 schema stays as it is; nothing here is planned
work. It would be part of a v4 schema change, alongside
[storing per-message metadata as fields](message-metadata-as-fields.md), because
both need the same migration pass.

## The problem

Nothing in the data says which program wrote it. v3 solves this ad hoc: the
migration's `--static-tag` can mark imported points, and
`--static-tag.imported=mqsh2influx` is what the mqsh2influx guide recommends.
That works, but it is one-sided - only the migrated points carry it, live points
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

## The proposal

One tag, `meta.writer`, on **every** point, whose value names the program the
data came from:

| data                                      | `meta.writer`         |
| ----------------------------------------- | --------------------- |
| written live by the bridge                | `mqtt-json2influxdb`  |
| migrated from this tool's own v1/v2/v3    | `mqtt-json2influxdb`  |
| migrated from mqsh2influx                 | `mqsh2influx`         |
| migrated from mqtt2influx                 | `mqtt2influx`         |

The values are exactly the `--source-schema` names, so the vocabulary already
exists and a new importer gets its value by being added to `SCHEMAS`.

Two properties do the real work:

- **It is always present**, so both directions are positive predicates -
  `meta.writer = 'mqsh2influx'` and `meta.writer = 'mqtt-json2influxdb'` - with
  no absence test and no per-language special case.
- **It is derived, never typed.** The bridge writes its own name; the migration
  writes `config.sourceSchema`. Nobody can misspell it (the project is
  `mqtt-json2influxdb`, with the `db`, which is easy to get wrong), and nobody
  can forget to pass it - which matters, because a tag that is missing on some
  points is exactly the fragmentation this is meant to remove.

## What it costs in series

Nothing. A tag with one value across the whole database adds no series: every
series key grows by one key/value pair and the count stays put. The 2299
measurements / 4099 series measured in
[message-metadata-as-fields.md](message-metadata-as-fields.md) would stay 4099.

This is the one kind of tag that is free in that sense, and it is worth being
precise about why, since that document's whole argument is that tags fragment
series. They fragment when they are present on some points and absent on others,
or when their value varies per message. A universal constant is neither.

## The constraint that makes or breaks it

**The self-migration has to write the same value as the live bridge.** Points
reshaped from this tool's own v1/v2 data are supposed to land in the *same*
series as the live data, so that one topic has one continuous history. Giving
them their own value - `mqtt-json2influxdb-v1`, say - would fork every topic
that was ever migrated, which is the failure mode
[message-metadata-as-fields.md](message-metadata-as-fields.md) is written
against.

So the tag records *which tool* the data came from, at a granularity where all
of this tool's own output is one value. If the schema version a point was
written under is ever worth recording, it belongs in a field, not here.

## Why it cannot be switched on by itself

Tags are part of the series key, so enabling this on the bridge without
rewriting the existing history forks every series in the database at the moment
of the upgrade - the same double-counting-under-aggregation problem the
mqsh2influx overlap has, applied to everything at once. It only works as part of
a migration that writes the tag onto all existing points, which is why it is
listed here as a v4 item rather than a feature that could land in a v3.x.

That is also the argument for doing it together with the `qos`/`dup` move and
the `mqtt.url` backfill: three changes, one rewrite of the history.

## Migration detail worth not forgetting

v3 data imported with `--static-tag.imported=mqsh2influx` already carries a
provenance tag under a different key. The v3 -> v4 entry in `SCHEMAS` should map
`imported` onto `meta.writer` and drop the old key, or the result is a database
carrying both conventions - the thing this change exists to avoid.

## Other costs

- **`GROUP BY *` queries gain a dimension.** Panels that group explicitly or do
  not group at all are unaffected; `SHOW SERIES` output gets one pair longer.
- **One more column against InfluxDB 3's limit.** InfluxDB 3 counts tags and
  fields together against its per-table column limit, so this costs one column
  there rather than being free. Irrelevant next to the 30839 field keys of
  `zigbee/bridge/definitions`, but it is a cost rather than a saving, unlike the
  tag-to-field move which is net zero there.
- **An indexed tag on every series.** A constant value, so the index cost is
  one entry per series rather than per point.

## What it buys beyond tidiness

- Dashboards can exclude imported history from an aggregate without knowing
  which importer produced it, or how many there have been.
- A bad import is removable with one positive predicate regardless of the time
  range it covered, rather than relying on the empty-string convention.
- The data explains itself in three years, which is roughly the horizon on which
  these databases are actually read.
