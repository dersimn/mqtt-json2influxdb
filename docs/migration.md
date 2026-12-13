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

Both sides can be InfluxDB 2.x through its v1 compatibility API, using a v1 auth as described under [Testing](../README.md#testing). `CREATE DATABASE` is not implemented there, so the target bucket has to exist before you start - InfluxDB 2.1+ automatically maps each bucket to a database of the same name, otherwise create the mapping manually:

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
- `--static-tag` - attach a constant tag to every migrated point, e.g.
  `--static-tag.imported=mqsh2influx`. Useful when migrating from `mqsh2influx`,
  whose points land in their own series anyway - see [Marking the imported
  data](migration-mqsh2influx.md#marking-the-imported-data). Avoid it for the
  default `mqtt-json2influxdb` schema, where migrated points are meant to land in
  the same series as the live data. Tags are part of the series key, so this
  cannot be corrected after the run.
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
  (the default, this tool's own v1.x/v2.x data) or `mqsh2influx`, see
  [Migrating from mqsh2influx](migration-mqsh2influx.md).
