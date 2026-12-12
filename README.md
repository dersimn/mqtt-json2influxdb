Dumps MQTT messages to InfluxDB using InfluxQL (for InfluxDB < 2.0).  
It tries to parse JSON formatted messages with a fallback for raw strings (e.g. unquoted strings sent over MQTT).

# Usage

## Docker

```
docker run -d \
    --restart=always \
    --name=mqtt-json2influxdb \
    --add-host=host.docker.internal:host-gateway \
    dersimn/mqtt-json2influxdb \
        --mqtt-url mqtt://host.docker.internal \
        --influxdb-url http://username:password@host.docker.internal:8086/databasename
        --static-tag.foo=bar \
        --static-tag.baz=qux
```

Run `docker run --rm dersimn/mqtt-json2influxdb -h` for a list of options.

### ENVs

If you prefer configuring the script by ENVs the upper command can also be written as:

```
docker run -d \
    --restart=always \
    --name=mqtt-json2influxdb \
    --add-host=host.docker.internal:host-gateway \
    -e MQTTJSON2INFLUXDB_MQTT_URL=mqtt://host.docker.internal \
    -e MQTTJSON2INFLUXDB_INFLUXDB_URL=http://username:password@host.docker.internal:8086/databasename \
    -e MQTTJSON2INFLUXDB_STATIC_TAG__FOO=bar \
    -e MQTTJSON2INFLUXDB_STATIC_TAG__BAR=qux \
    dersimn/mqtt-json2influxdb
```

# InfluxDB Type Conversions 

MQTT allows sending all types of binary data, but most users use it to send UTF-8 encoded strings or JSON strings.  
The InfluxDB line protocol (used by InfluxDB v1) allows storing the basic data types: [floats, integers, strings, or Booleans](https://docs.influxdata.com/influxdb/v1/write_protocols/line_protocol_reference/#syntax-description) - but not objects or arrays.  

A big problem with InfluxDB is that you can't switch data types. A field key once filled with an integer cannot be used to store a string afterwards. Therefore the data type is appended behind each field key and sometimes it is also tried to convert the data types. What I've tried to do here is to find a format that works in most cases and that allows you to store everything in an MQTT message without having to think too much.

For example, if you send the string `42` (without quotes) to topic `test/topic`, it can be interpreted as a JSON formatted number, so it will be written to InfluxDB: measurement=`test/topic`, field-key1=`payload__integer`, field-value1=`42` (as float). Because JSON does not distinguish between float and integer, JSON-numbers are always stored as InfluxDB-float.

If a larger JSON object is sent via MQTT, multiple field-key/value pairs are written per InfluxDB measurement, for example: `{"foo":42, "bar": "baz"}` → measurement=`test/topic`, field-key1=`payload.foo__integer`, field-value1=`42`, field-key2=`payload.bar__string`, field-value2=`"baz"`.

## Example conversions

    null → payload__type = "null"

    <zero bytes payload> → payload__type = "empty"

    true → payload__type = "boolean"
           payload__boolean = true
           payload__number = 1

    42 → payload__type = "number"
         payload__number = 42

    "42" → payload__type = "string"
           payload__string: "42"
           payload__number: 42

_Note:_ A quoted string `"42"` will be interpreted as JSON-string, a `42` (without quotes) will be interpreted as JSON-integer. For un-quoted strings that can't be converted to a JSON data type, we use `raw-string` in `payload__type`:

    foo → payload__type = "raw-string"
          payload__string = "foo"

    "foo" → payload__type = "string"
            payload__string = "foo"

    [42, "foo", 3.14, false] → payload__type = "array"
                               payload.0__type = "number"
                               payload.0__number = 42
                               payload.1__type = "string"
                               payload.1__string = "foo"
                               payload.2__type = "number"
                               payload.2__number = 3.14
                               payload.3__type = "boolean"
                               payload.3__boolean = false
                               payload.3__number = 0

    {"foo": "bar"} → payload__type = "object"
                     payload.foo__type = "string"
                     payload.foo__string = "bar"

    {"foo": {"bar": "baz"}} → payload__type = "object"
                              payload.foo.bar__type = "string"
                              payload.foo.bar__string = "baz"

    [1,[2,3,],{"foo": "bar"}] → payload__type = "array"
                                payload.0__type = "number"
                                payload.0__number = 1
                                payload.1.0__type = "number"
                                payload.1.0__number = 2
                                payload.1.1__type = "number"
                                payload.1.1__number = 3
                                payload.2.foo__type = "string"
                                payload.2.foo__string = "bar"

## Additional Type Conversions

- `boolean` → `number` (`0`, `1`), because Grafana can't display boolean values in a graph using InfluxQL (it only works using Flux with InfluxDB 2.x).
- We also try to convert `string` → `number`.
- Special strings like `yes`/`no`, `on`/`off`,… will be converted to boolean values.


# Development

## Build

Docker development build:

    docker build -t mqtt-json2influxdb -f Dockerfile-debian .
    docker run --rm mqtt-json2influxdb -v debug --mqtt-url mqtt://host.docker.internal --influxdb-url http://host.docker.internal:8086/mqtt

Docker Hub deploy:

    docker buildx create --name mybuilder
    docker buildx use mybuilder
    docker buildx build \
        --platform linux/amd64,linux/arm/v7 \
        -t dersimn/mqtt-json2influxdb \
        -t dersimn/mqtt-json2influxdb:2 \
        -t dersimn/mqtt-json2influxdb:2.x \
        -t dersimn/mqtt-json2influxdb:2.x.x \
        --push .

## Testing

MQTT:

    docker run -d --rm --name=mqtt -p 1883:1883 -p 9001:9001 -v "$(pwd)/contrib/mosquitto.conf":/mosquitto/config/mosquitto.conf:ro eclipse-mosquitto

InfluxDB v1 (no auth enabled by default):

    docker run -d --rm --name=influxdb -p 8086:8086 -e INFLUXDB_DB=mqtt influxdb:1.12-alpine

InfluxDB v2 (auth for v1 API must be created manually):

    docker run -d --rm --name influxdb2 \
        -e DOCKER_INFLUXDB_INIT_MODE=setup \
        -e DOCKER_INFLUXDB_INIT_USERNAME=myuser \
        -e DOCKER_INFLUXDB_INIT_PASSWORD=mypassword \
        -e DOCKER_INFLUXDB_INIT_ORG=myorg \
        -e DOCKER_INFLUXDB_INIT_BUCKET=mybucket \
        -e DOCKER_INFLUXDB_INIT_ADMIN_TOKEN=mytoken \
        influxdb:alpine

    docker exec -it influxdb2
    influx bucket list
    influx v1 auth create \
        --username v1user \
        --password v1password \
        --org myorg \
        --token mytoken \
        --read-bucket <bucket id from `influx bucket list`> \
        --write-bucket <bucket id from `influx bucket list`>

    docker run --rm mqtt-json2influxdb -v debug --mqtt-url mqtt://host.docker.internal --influxdb-url http://v1user:v1password@host.docker.internal:8086/mqtt

Grafana:

    docker run -d --rm --name=grafana -p 3000:3000 -e "GF_SERVER_ROOT_URL=http://localhost:3000" -e "GF_USERS_DEFAULT_THEME=system" -e "GF_AUTH_ANONYMOUS_ENABLED=true" -e "GF_AUTH_ANONYMOUS_ORG_ROLE=Admin" -e "GF_DATE_FORMATS_INTERVAL_DAY=DD.MM." -e "GF_DATE_FORMATS_INTERVAL_HOUR=DD.MM. HH:mm" -v "$(pwd)/contrib/grafana/provisioning":/etc/grafana/provisioning:ro grafana/grafana

Generate Simulation Data:

    docker run -d --name=logic -e "TZ=Europe/Berlin" -v "$(pwd)/contrib/scripts":/scripts:ro dersimn/mqtt-scripts:1 --url mqtt://host.docker.internal --dir /scripts


# Migration to the v3 Schema

Version 3 stores MQTT metadata differently than earlier versions:

|                         | v1.x              | v2.x                                | v3.x                                                                   |
| ----------------------- | ----------------- | ----------------------------------- | ---------------------------------------------------------------------- |
| Retain flag             | tag `$RETAIN`     | tag `mqtt.retain`                   | tag `mqtt.retain`                                                      |
| Broker URL              | tag `$BROKER_URL` | tag `mqtt.url`                      | tag `mqtt.url`                                                         |
| QoS, duplicate flag     | –                 | tags `mqtt.qos`, `mqtt.dup`         | tags `mqtt.qos`, `mqtt.dup`                                            |
| MQTT v5 user properties | tags `<key>`      | field `userproperty.<key>` (string) | fields `userproperty.<key>__type`, `__string`, `__number`, `__boolean` |

Measurement (topic) names and all `payload*` fields are identical in every version.

Nothing breaks if you just point v3 at your existing database - InfluxDB is schemaless and will happily accept the new points. But old and new data end up in different series, so every query and dashboard has to handle both. `migrate-database.js` rewrites an old database into the v3 schema instead. Since InfluxDB can't rename tags in place, it copies into a *second* database; the old one stays untouched as a backup, which also means the v3 container can already run against the new database while the migration is still going.

## InfluxDB 2.x

Both sides can be InfluxDB 2.x through its v1 compatibility API, using a v1 auth as described under [Testing](#testing). `CREATE DATABASE` is not implemented there, so the target bucket has to exist before you start - InfluxDB 2.1+ automatically maps each bucket to a database of the same name, otherwise create the mapping manually:

    influx v1 dbrp create --db databasename --rp autogen --bucket-id <bucket id from `influx bucket list`> --default

## Migration Guide

Usually you want the *new* data to keep the bucket name that the bridge and your Grafana dashboards already use. So move the existing bucket out of the way first (rename to `*-v1`, then create a fresh one under the original name:

    docker exec -it influxdb2 bash
    export INFLUX_ORG=myorg
    export INFLUX_TOKEN=mytoken

    influx bucket list

    influx bucket update --id <bucket id from `influx bucket list`> --name mydatabasename-v1
    influx bucket create --name mydatabasename

Renaming only touches metadata: it is instant, no data is moved, and the automatic DBRP mapping follows along - the old data is immediately reachable as database `mydatabasename-v1`, and the old name stops resolving. The bridge keeps its unchanged `--influxdb-url` and starts writing v3 data into the new, empty bucket right away, while the migration backfills the old data around it.

v1 auths are bound to bucket *IDs* rather than names, so they keep working across the rename - but they grant no access to the newly created bucket, and their permissions cannot be edited afterwards. Delete and recreate them (`influx v1 auth list`, `influx v1 auth delete --id …`) so that services write to the new bucket from now on.

If a read or write fails with `{"code":"not found","message":"no dbrp mapping found"}` even though `influx v1 dbrp list` shows the mapping, the v1 auth is missing permission for that bucket - despite its wording the error is about visibility, not about the mapping.

Add a separate user for the migration:

    influx v1 auth create \
        --username migrate \
        --password migratepassword \
        --read-bucket <id of mydatabasename-v1> \
        --read-bucket <id of mydatabasename> --write-bucket <id of mydatabasename>

Exit the InfluxDB container, then start migration. You may want to do this inside of `screen` or `tmux`:

    mkdir migrate-influx
    docker run --rm -it \
        -v "$(pwd)/migrate-influx":/state \
        --add-host=host.docker.internal:host-gateway \
        --entrypoint node \
        dersimn/mqtt-json2influxdb:3-alpine migrate-database.js \
            --source-url http://migrate:migratepassword@host.docker.internal:8086/mydatabasename-v1 \
            --target-url http://migrate:migratepassword@host.docker.internal:8086/mydatabasename \
            --marker-file /state/marker.json

Run `docker run --rm --entrypoint node dersimn/mqtt-json2influxdb migrate-database.js --help` for a list of options.

The migration is resumable: progress is checkpointed to the marker file after every written chunk, so keep it on a mounted volume (`/state` above) and simply re-run the same command after a crash or `Ctrl-C`. Finished series are skipped, and re-writing points that were already copied is harmless because InfluxDB overwrites them in place. The marker file is deleted once the migration completes, and it refuses to resume if you pass different source/target/time options than the run that created it.

Expect this to take hours for a few hundred million points, with several minutes of counting before the progress bar appears - you may want to chain a notification command onto the `docker run`. With `-it` you get a progress bar, otherwise progress is logged as plain lines every 10 seconds.

## Options

- `--keep-tag` - **required if you ever used `--static-tag`.** v1 stored MQTT user properties as tags, and they are indistinguishable from your own static tags. Pass every static tag key you used (`--keep-tag room --keep-tag host`), otherwise those tags get converted into `userproperty.*` fields.
- `--from`, `--to` - migrate only a time range, e.g. `--from 2024-01-01T00:00:00Z`. Accepts ISO 8601 or a nanosecond epoch, `--from` is inclusive, `--to` is exclusive.
- `--chunk-size`, `--chunk-cells` - read/write batch size. `--chunk-cells` additionally caps rows × columns per read, because `SELECT *` returns every field key a measurement has ever seen: topics that flatten into thousands of fields (`zigbee/bridge/devices` and the like) would otherwise produce responses too large for Node to buffer. Lower it if you still hit `RangeError: Invalid string length`. The same cap also
  limits how many rows go into one write, so lower it as well if the target
  answers `Internal Server Error` and logs a `timeout`: InfluxDB has to index
  every distinct field key, and a measurement with tens of thousands of them can
  take longer than the server's write timeout. For the very widest measurements
  a value low enough to write one row at a time is fine - the script always
  keeps at least one.
- `--request-timeout` - raise it if a single query against a very large measurement times out.
- `--source-schema` - which tool wrote the source database: `mqtt-json2influxdb`
  (the default, this tool's own v1.x/v2.x data) or `mqsh2influx`, see below.

## Migrating from mqsh2influx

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

### The retain flag means something else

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
