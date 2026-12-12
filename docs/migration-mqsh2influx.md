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
described in [Migration to the v3 Schema](migration.md).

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
