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
            --static-tag.imported=mqsh2influx \
            --marker-file /state/marker-mqsh.json

Preparing the target database, and the options that apply to both schemas, are
described in [Migration to the v3 Schema](migration.md).

Two decisions cannot be revisited once the data is written, so make them before
the real run: `--static-tag` (see [Marking the imported
data](#marking-the-imported-data)) and, if both tools wrote to their databases
for an overlapping period, `--to` (see [If both tools ran in
parallel](#if-both-tools-ran-in-parallel)).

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
topic. Because that split exists either way, it is worth naming it with a tag of
your own - see [Marking the imported data](#marking-the-imported-data).

String values are converted again rather than copied over, because the
string -> boolean patterns were widened right after the fork from mqsh2influx:
`okay`, `failed` and `close` now produce the `__boolean`/`__number` fields that
the old data is missing.

One detail cannot be recovered: mqsh2influx derived the payload type from
JavaScript's `typeof`, so an unquoted string is indistinguishable from a JSON
string and keeps `payload__type = "string"` where v3 would write `"raw-string"`.
The values themselves (`payload__string`, `payload__number`, `payload__boolean`)
come out identical to what the current version writes for the same message.

`--keep-tag` has no effect for this schema, since mqsh2influx itself had no
`--static-tag` option and never stored MQTT user properties. (The migration's
own `--static-tag`, below, is a different thing: it *adds* a tag rather than
preserving one the source already carries.)

## Marking the imported data

The old data is close to what the current bridge writes, but not identical: the
payload type of an unquoted string stays `string` instead of `raw-string`, and
`mqtt.retain`, `mqtt.qos`, `mqtt.dup` and `mqtt.url` are missing entirely. Adding
a constant tag records where a point came from:

    --static-tag.imported=mqsh2influx

Recommended, for three reasons:

- **It costs nothing.** The migrated points are already in their own series,
  because they carry none of the `mqtt.*` tags that every live point has. The tag
  names that split instead of leaving it implicit. A constant value adds no
  cardinality either - each series key just grows by one key/value pair.
- **It makes the import undoable.** Tag equality is a positive predicate, so a
  run that went wrong can be removed in one statement, whatever time range it
  covered:

      DELETE WHERE "imported" = 'mqsh2influx'
- **It cannot be added later.** Tags are part of the series key, so neither
  adding, renaming nor removing this tag is possible afterwards - it would mean
  deleting and re-running the whole import.

Both directions are filterable, including the one the tag is *missing* from.
InfluxQL treats a tag that a point does not carry as an empty string, so all
three of these work, and `DELETE` accepts them as well:

    WHERE "imported" = 'mqsh2influx'     -- migrated points only
    WHERE "imported" = ''                -- live points only
    WHERE "imported" != 'mqsh2influx'    -- live points only

In Flux the column genuinely does not exist on a live point, and reading a
missing column is an error rather than an empty string, so there the test is
`exists`:

    |> filter(fn: (r) => not exists r.imported)

What the tag does not do is make queries safe by itself. A panel that does not
mention it still reads both sources and still double-counts across an overlap;
`--to` is what prevents that. The tag is what lets you audit and reverse it.

Do **not** use `--static-tag` for `--source-schema mqtt-json2influxdb`. That
migration reshapes this tool's own data, where the rewritten points are supposed
to land in the *same* series as the live data so the history stays continuous,
and a marker tag would fork it.

## If both tools ran in parallel

Running mqsh2influx and this bridge against the same broker for a while leaves
both databases holding the same messages for that period, and migrating across
it does **not** overwrite anything. Migrated points carry no tags while every
live v3 point carries `mqtt.retain`, so the two end up in different series of
the same measurement, both are returned, and anything that aggregates counts
them twice. If the tag sets matched, a re-migrated point would simply overwrite
its counterpart and the overlap would not matter; they do not, so stop the
migration where the current data begins.

The cutoff is the first timestamp in the *target* database. One query covers
every measurement, but it answers with one row *per measurement* - a few
thousand of them - and the cutoff is the smallest `time` across all of them, so
reduce it in the same pipeline rather than reading the JSON:

    curl -sG http://localhost:8086/query \
        -u migrate:migratepassword \
        --data-urlencode "db=mydatabasename" \
        --data-urlencode "epoch=ns" \
        --data-urlencode "q=SELECT first(payload__type) FROM /.*/" \
      | python3 -c 'import json,sys,datetime; s=json.load(sys.stdin)["results"][0].get("series",[]); r=sorted((x["values"][0][0],x["name"]) for x in s); print(len(r),"measurements"); print("--to",r[0][0]); print("    ",datetime.datetime.fromtimestamp(r[0][0]//10**9,datetime.timezone.utc).isoformat(),r[0][1])'

which prints the flag to pass, the date it stands for, and where it came from:

    2299 measurements
    --to 1736184507090000000
         2025-01-06T17:28:27+00:00 hue/maintenance/1/online

Four details make this work:

- `first()` is a *selector*, so each row's `time` is the real timestamp of that
  point. Aggregates such as `count()` return the start of the queried range
  instead and are useless here.
- `payload__type` is on every point this tool has ever written, so no series is
  missed. The same query against the source database with `__payload__type`
  shows how far back the old data reaches.
- `epoch=ns` is worth passing. `epoch=s` truncates downward, which is harmless
  for a cutoff but needlessly coarse.
- The reduction is `python3` rather than `jq` because its integers are exact.
  `jq -r '[.results[0].series[]|.values[0][0]]|min'` is equivalent on jq 1.7 or
  newer; older versions parse a nanosecond timestamp as a double and silently
  round it, those values being far past the 2^53 where doubles stop counting in
  ones.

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

    curl -sG http://localhost:8086/query \
        -u migrate:migratepassword \
        --data-urlencode "db=mydatabasename" \
        --data-urlencode "epoch=ns" \
        --data-urlencode 'q=SELECT count(payload__type) FROM "some/periodic/topic" WHERE time >= 1736184507090000000 GROUP BY time(1d) fill(0)' \
      | python3 -c 'import json,sys,datetime; s=json.load(sys.stdin)["results"][0].get("series",[]); v=s[0]["values"] if s else []; z=[t for t,c in v if c==0]; print(len(v),"days,",len(z),"with no data"); [print("  ",datetime.datetime.fromtimestamp(t//10**9,datetime.timezone.utc).date()) for t in z[:20]]'

`fill(0)` is what makes a missing day show up as a row at all, and the pipeline
reports only those days - one line per gap instead of one per day:

    485 days, 0 with no data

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

### Redoing an import

Because `--to` stops the import where the live data begins, everything in the
target below the cutoff came from the import and nothing else - the bridge's own
earliest point *is* the cutoff. So an import can be removed by time range,
without needing a tag to identify it:

    influx delete --bucket mydatabasename \
        --start 1970-01-01T00:00:00Z \
        --stop 2025-01-06T17:28:27.090Z

`--start` is inclusive and `--stop` exclusive, so the first live point survives.
Deletes are asynchronous, so a result that still looks wrong may just be one
that has not finished.

Re-run the cutoff query afterwards: it should report the original cutoff again,
which confirms the rollback removed exactly the import and nothing more.

The trap is measuring the cutoff *while* a partial import sits in the target.
`first()` would then report where the import starts rather than where the bridge
starts, and feeding that back into `--to` would stop the next run almost
immediately. Record the cutoff before the first import and keep it.
