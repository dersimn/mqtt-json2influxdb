# Migrating from mqsh2influx

Data written by the predecessor [mqsh2influx](https://github.com/dersimn/mqsh2influx)
is migrated by the same script, by adding `--source-schema mqsh2influx`:

    docker run --rm -it \
        -v "$(pwd)/migrate-influx":/state \
        --add-host=host.docker.internal:host-gateway \
        --entrypoint node \
        dersimn/mqtt-json2influxdb:3-alpine migrate-database.js \
            --source-schema mqsh2influx \
            --source-url http://migrate:migratepassword@host.docker.internal:8086/mqsh \
            --target-url http://migrate:migratepassword@host.docker.internal:8086/mydatabasename \
            --marker-file /state/marker-mqsh.json

Preparing the target database, and the options that apply to both schemas, are
described in [Migration to the v3 Schema](migration.md). If both tools wrote to
their databases for an overlapping period, decide on `--to` first - see
[If both tools ran in parallel](#if-both-tools-ran-in-parallel).

Measurement names need no change, because mqsh2influx also stored the raw topic,
so its points land in the same measurements as the current data. The rest is a
rename:

|                     | mqsh2influx                 | v3                    |
| ------------------- | --------------------------- | --------------------- |
| Payload type marker | field `__payload__type`     | field `payload__type` |
| Raw payload         | `val__*`                    | `payload__*`          |
| Object or array     | `<key>__*`                  | `payload.<key>__*`    |
| Tags                | `retain`, `valid_timestamp` | dropped, see below    |

Note that `val__*` was written both for a raw payload and for the `val` key of a
JSON object - `__payload__type` is what tells the two apart. `ts` and `lc` were
already dropped when the data was written.

## The retain flag means something else

mqsh2influx subscribed over MQTT 3.1.1, where a received message carries the
retain flag only when the broker replays it from its retained store at subscribe
time. So `retain=true` in the old data does **not** mean "the publisher wanted
this value kept" - it means "this is a state dump the broker sent because
mqsh2influx had just (re)connected". The current bridge subscribes with
`rh: 2, nl: true, rap: true` over MQTT 5, so its `mqtt.retain` is the
publisher's own flag, and those dumps never arrive in the first place.

The two tags cannot be mapped onto each other, so the migration does not try:

- Series with `retain=true` are **skipped entirely**. They duplicate the last
  known value but are stamped with the reconnect time, and the current bridge
  would never have recorded them. How many points this affects is printed when
  the migration starts.
- `mqtt.retain` is **not written** on migrated points. The publisher's flag was
  never recorded in that data, and it cannot be inferred from the topic either -
  in the v3 data even `*/status/*` topics are only about 76% `mqtt.retain=true`.
- `valid_timestamp` is dropped as debug output.

Migrated points therefore carry no tags at all and form their own series, rather
than joining the current series for the same measurement. Queries that do not
filter on tags - the usual case in Grafana - still see one continuous history per
topic.

String values are converted again rather than copied over, because the
string -> boolean patterns were widened right after the fork from mqsh2influx:
`okay`, `failed` and `close` now produce the `__boolean`/`__number` fields that
the old data is missing.

One detail cannot be recovered: mqsh2influx derived the payload type from
JavaScript's `typeof`, so an unquoted string is indistinguishable from a JSON
string and keeps `payload__type = "string"` where v3 would write `"raw-string"`.
The values themselves (`payload__string`, `payload__number`, `payload__boolean`)
come out identical to what the current version writes for the same message.

`--keep-tag` has no effect for this schema, since mqsh2influx had no
`--static-tag` and never stored MQTT user properties.

## If both tools ran in parallel

Running mqsh2influx and this bridge against the same broker for a while leaves
both databases holding the same messages for that period, and migrating across
it does **not** overwrite anything. Migrated points carry no tags while every
live v3 point carries `mqtt.retain`, so the two end up in different series of
the same measurement, both are returned, and anything that aggregates counts
them twice. If the tag sets matched, a re-migrated point would simply overwrite
its counterpart and the overlap would not matter; they do not, so stop the
migration where the current data begins.

The cutoff is the first timestamp in the *target* database:

    curl -sG http://localhost:8086/query \
        -u migrate:migratepassword \
        --data-urlencode "db=mydatabasename" \
        --data-urlencode "epoch=ns" \
        --data-urlencode "q=SELECT first(payload__type) FROM /.*/"

One query covers every measurement; the smallest `time` in the result is the
answer. Three details make it work:

- `first()` is a *selector*, so each row's `time` is the real timestamp of that
  point. Aggregates such as `count()` return the start of the queried range
  instead and are useless here.
- `payload__type` is on every point this tool has ever written, so no series is
  missed. The same query against the source database with `__payload__type`
  shows how far back the old data reaches.
- `epoch=ns` is worth passing. `epoch=s` truncates downward, which is harmless
  for a cutoff but needlessly coarse.

Pass the value to `--to`, which is exclusive (`time < value`), so the first
live point is never included:

    --to 1736184507090000000

Use a `--marker-file` that no earlier run used, or the migration resumes from
that run's cursor instead of starting at the beginning.

### Checking that the cutoff loses nothing

A single global cutoff is only safe if the current bridge really was running
for the whole overlap, since then every message published in that window is
already in the new database. That is worth confirming rather than assuming, on
a topic that publishes periodically:

    SELECT count(payload__type) FROM "some/periodic/topic"
        WHERE time >= <cutoff> GROUP BY time(1d) fill(0)

Days with a zero count mean either a bridge outage - in which case the old data
for that window deserves its own run with `--from`/`--to` - or just a quiet
topic. Check a second topic before concluding anything; a gap on one topic and
continuous data on another is the topic being quiet, not the bridge being down.

The one case a cutoff does drop is a topic that exists only as retained state
set before the cutoff: the old data has it (as a reconnect dump) and the new
data never will. Those series are skipped as dumps anyway, so nothing changes.

For reference, in the installation this was developed against the two databases
overlapped by 485 days: mqsh2influx data ran from 2021-01-04 to 2026-05-05 and
the current bridge started at 2025-01-06T17:28:27.090Z. Of 4061 source
measurements, 2954 had data before that point; the remaining 1107 started later
and were all reconnect-dump series that the migration skips.
