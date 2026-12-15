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

## The payload type of a string, and `--resolve-payload-type-from-target-db`

mqsh2influx only ever saw the *parsed* payload, so it recorded
`__payload__type = "string"` both for a quoted JSON string (`"x"`) and for a bare
one (`x`). v3 tells those apart as `string` and `raw-string`. The source cannot
answer which it was, and copying the value over verbatim would mislabel
whichever case was more common - which in real data is not close:

| database | `payload__type` | measurements | points |
| --- | --- | ---: | ---: |
| `mqtt-json` (v3) | `raw-string` | 876 | 438,417,820 |
| `mqtt-json` (v3) | `string` | 1 | 13 |
| `smarthome` (mqsh) | `string` (ambiguous: either case) | 1530 | 203,111,045 |

All 13 of the v3 `string` points are the payload `""` from a single publisher.
Copying the source value would therefore make `payload__type = "string"` mean
"quoted JSON string" on one side of the cutoff and "any string payload" on the
other, so a dashboard filtering on `raw-string` would silently drop the whole
migrated era.

So the source value is **never copied through**. The type is established in
three steps, and a point that reaches the end of them is written with no
`payload__type` at all, tagged `migration_note=undetermined_payload_type`.

### 1. Proof from the stored value — always, no options needed

mqsh2influx stored the *parsed* payload and fell back to the raw text only where
`JSON.parse` threw. So a stored string `S` arrived either as the quoted payload
`"S"`, or as the bare payload `S` with `JSON.parse(S)` throwing. Where
`JSON.parse(S)` **succeeds**, the second is impossible — that payload would have
been stored as whatever it parsed to, not as the text `S` — which leaves the
quoted form, a real JSON string.

So these are provably `string`, with no reference database involved:

| stored value | why |
| --- | --- |
| `42`, `-3.5`, `1e309` | a bare payload would have been stored as a number |
| `true`, `false`, `null` | likewise, as a boolean or null |
| `{"a":1}`, `[1,2]`, `{}` | likewise, as an object or array |
| `"foo"` | likewise, as the string `foo` |
| *(empty)* | a zero-byte payload was typed `empty` instead |

And these cannot be decided from the value alone, because `JSON.parse` throws on
them and both origins stay possible: `foo`, `okay`, `4 2`, `0x10`, `+42`,
`undefined`, `{a:1}`, a single space.

### 2. The target's own history — only with the flag

    --resolve-payload-type-from-target-db

looks at the `payload__type` values the target already holds for that same
topic. Exactly one of `string` / `raw-string` in its history means the publisher
sends that, so the migrated points get it too. This is evidence rather than
proof, so step 1 outranks it where the two disagree.

### 3. Otherwise, no type at all

`raw-string` would be right for the overwhelming majority, but a guess stored as
a field value cannot afterwards be told apart from one that was known — and a
later `--resolve-payload-type-from-target-db` run against this database would
read it back as evidence. The payload itself is still written, in
`payload__string` and the derived `payload__number` / `payload__boolean`; only
the type label is left off.

**Without the flag, step 2 is skipped, and on this estate that leaves almost
everything undetermined.** Step 1 only ever fires on payloads that arrived as
quoted JSON, and this estate has essentially none: three sampled hours spread
across 2023, 2024 and 2025 hold 6448 string-typed points between them, of which
**0 are provable from the value alone**. They are bare strings throughout — ISO
timestamps, `del`, device states. The v3 side says the same thing from the other
direction: 13 `string` points against 438,417,820 `raw-string`.

So in practice the flag is not an optimisation here, it is the difference
between a typed import and an untyped one. Without it roughly 203 million points
would be written with no `payload__type` and — because `migration_note` is a tag
and tags are part of the series key — in their own series alongside the typed
ones for the same topic. With it, against a populated reference, the undetermined
set was exactly zero over the verified hour.

Step 1 still earns its place: it is what keeps the `""` publisher correct
without consulting anything, and it is the only step that stays right if the
reference is wrong.

This is the one case where a migrated point does not carry `payload__type`, so
it is the one case where `SELECT count("payload__type") FROM /.*/` undercounts.
To count those points, count a payload field filtered on the tag:

    SELECT count("payload__string") FROM /.*/ WHERE "migration_note" = 'undetermined_payload_type'

To fill the type in later, once there is something to decide from, write
`payload__type` onto the same series and timestamps: fields are not part of the
series key, so adding one does not create a parallel series.

When the target is a fresh database it holds no history to decide from, so point
the lookup at the live one instead - it is read-only:

    --resolve-url http://user:password@host:8086/mqtt-json

and, if several brokers share topic names in the same database, narrow it:

    --resolve-scope-tag.mqtt.url=mqtt://broker:1883

The lookup is two counted queries (`WHERE payload__type = 'raw-string'` and
`= 'string'`) over the whole reference database, run once at startup. Do not
reach for `SELECT DISTINCT(payload__type)` instead: it has to build a set per
measurement and does not return at all on a 2299-measurement, 880-million-point
database.

Verified on an hour where both tools ran in parallel (2025-01-07T10:00-11:00Z,
217 measurements): 2584 source points typed `string` became 2584 `raw-string`,
matching the live bridge's own 2584 across the same 47 measurements, with no
measurement left undecided and no `migration_note` written. Per-minute point
counts agreed within 1 in all 13,020 buckets, and all 4542 buckets with a
numeric mean on both sides matched exactly. The same migration without the flag
wrote 2584 `string` and zero `raw-string` - no overlap with the live data at all.

The values themselves (`payload__string`, `payload__number`, `payload__boolean`)
come out identical to what the current version writes for the same message.

`--keep-tag` has no effect for this schema, since mqsh2influx itself had no
`--static-tag` option and never stored MQTT user properties. (The migration's
own `--static-tag`, below, is a different thing: it *adds* a tag rather than
preserving one the source already carries.)

## Corrupt field keys

Every field key mqsh2influx wrote ends in `__type`, `__string`, `__number` or
`__boolean`, so one that does not is corruption. The migration checks this
before it writes anything - the field keys are already in hand for the chunk
sizing - lists what it finds, and tags any point that actually carries such a key
`migration_note=corrupted` rather than letting it pass unnoticed. The keys are
also recorded in the marker file; since that file is deleted on success, the
closing summary is the copy that survives.

The reference database has 19 of them, and they are hardware faults rather than
a bug. Seventeen are a single flipped bit in one byte - eleven inside the type
suffix (`__numbe2`, `__st2ing`, `__ty0e`, `__nu-ber`, `__4ype`, `__str)ng`,
`__n5mber`, `__3tring`) and six on the `__` separator itself (`_<0x1f>string`,
`<0x1f>_number`) - and in sixteen of those the same bit, `0x40`, is cleared. One
more sets `0x20` instead, and one key has roughly 40 bytes of binary appended,
which is a length error rather than a flip. The `__` separator comes from a
string literal in this tool's source, never from the payload, and an unescaped
`0x1f` inside a JSON string would have made `JSON.parse` reject the message
outright - so the corruption happened below the application, in memory or on the
write path, not at a publisher.

All 19 carry **zero** points: they sit in the field-key index with their points
long deleted, which is why the migration reports them and then writes no
`migration_note=corrupted` at all. Checking the index is still worth it, because
eleven of the nineteen look structurally valid to a naive test - `val__nu-ber`
has a perfectly good `__` in it - and would otherwise be carried into the target
as a field named `payload__nu-ber`.

## Marking the imported data

The old data is close to what the current bridge writes, but not identical:
`mqtt.retain`, `mqtt.qos`, `mqtt.dup` and `mqtt.url` are missing entirely, and
without `--resolve-payload-type-from-target-db` an unquoted string gets no
`payload__type` at all rather than `raw-string`. Adding a constant tag records
where a point came from:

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

**Check whether the tag is still there by counting points, never with
`SHOW TAG VALUES`.** A tag key stays in the index after every point carrying it
has been deleted, and the v1 compatibility layer keeps reporting it until a
compaction. On a database whose import had been fully rolled back,
`SHOW TAG VALUES WITH KEY = "imported"` still listed 16 measurements while
`SELECT count(payload__type) ... WHERE "imported" = 'mqsh2influx'` and
`SHOW SERIES WHERE "imported" = 'mqsh2influx'` both returned nothing. Reproduced
on a clean InfluxDB 2.7, so it is normal behaviour rather than a damaged index.
Use:

    SELECT count("payload__type") FROM /.*/ WHERE "imported" = 'mqsh2influx'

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

### Checking the import afterwards

Dropping `valid_timestamp` merges series: where a measurement had both a
`valid_timestamp=true` and a `valid_timestamp=false` series under
`retain=false`, the two become one. That is harmless on its own, but two points
landing on the same timestamp in the merged series overwrite each other, and
mqsh2influx substituted `message.ts` at millisecond resolution, so a collision
needs two publishes in the same millisecond.

The series index says which measurements are exposed to it, at no scan cost -
`SHOW SERIES`, then group by measurement and count the surviving tag
combinations. On the reference database that is **152 of 4061** measurements.
Whether any of them actually collided is only answerable afterwards, by
comparing per-measurement point counts between source and target for those
topics; a shortfall in the target is a collision.

Comparing the two databases is worth doing in general when the tools ran in
parallel, because that overlap is the only place the migration can be checked
against an independent recording of the same messages. Timestamps will not line
up exactly - the two tools received each message separately - so compare
aggregates over time buckets rather than individual points:

    SELECT count("payload__type"), mean("payload__number") FROM /.*/
      WHERE time >= '<start>' AND time < '<end>' GROUP BY time(1m)

run against both, then compare per measurement and bucket. On a one-hour sample
this reported 217 measurements on both sides, identical counts in 12,990 of
13,020 buckets and within one in all of them (the source recorded 24 more object
payloads than the bridge over the hour), and exactly equal means in all 4542
buckets that had a numeric value on both sides.
