# Idea: store per-message MQTT metadata as fields, not tags

**Status: idea only.** The v3 schema stays as it is; nothing here is planned
work. Figures were measured on 2026-12-12 against the live `mqtt-json` bucket
(InfluxDB v2.10.3, 2299 measurements, 4099 series).

## The problem

A series in InfluxDB is identified by its measurement plus its **tag set**, so
two points of the same topic land in different series whenever their tag sets
differ - by value *or* by which tags are present at all. `mqtt.retain`,
`mqtt.qos` and `mqtt.dup` are properties of an individual message rather than
of the stream, which is the textbook case for a field, and making them tags has
already fragmented the current bucket:

    dersimn/DevilRemote/291928/maintenance/config
       mqtt.dup=false,mqtt.qos=0,mqtt.retain=true,mqtt.url=mqtt://host.docker.internal
       mqtt.retain=true
       mqtt.retain=true,mqtt.url=mqtt://host.docker.internal

One topic, three series, all with the *same* `mqtt.retain` value. The split is
caused purely by tag presence: v1 had no `qos`/`dup` tags, so the v1 -> v3
migration had none to supply, and `$BROKER_URL` was missing for part of the
history too. 367 measurements are split across three or more series like this.

## What moving them would buy

| tag set                        | series | measurements with split history |
| ------------------------------ | -----: | ------------------------------: |
| all four as tags (today)       |   4099 |                            1392 |
| `qos` + `dup` as fields        |   3043 |                             670 |
| `retain` + `qos` + `dup`       |   2873 |                             574 |
| no tags at all                 |   2299 |                               0 |

The benefit is very lopsided:

- **`mqtt.qos` and `mqtt.dup` are the offenders.** Across the whole bucket each
  has exactly **one** observed value (`mqtt.qos=0`, `mqtt.dup=false`), so as
  tags they carry no query value whatsoever, yet they account for 722 of the 818
  split measurements that moving all three would fix. Worth asking whether
  constants are worth storing at all - as fields they cost almost nothing, since
  a constant column compresses away.
- **`mqtt.retain` is cheap to keep as a tag.** Moving it fixes only 96 more
  measurements (670 -> 574), and it is the one piece of metadata with real query
  value: 2892 `true` against 1207 `false`, and it is what you would filter or
  group by. Note it only became meaningful in v3, which subscribes with
  `rap: true`; see the retain invariant in CLAUDE.md.
- **`mqtt.url` should stay a tag.** One value, stable, and it genuinely
  identifies the source. See the backfill section below.

So the shape of the change would be: `qos` and `dup` become fields, `retain` and
`url` stay tags.

## What it costs

- **InfluxQL cannot `GROUP BY` a field**, only tags and time. Any
  `GROUP BY "mqtt.qos"` style query stops working. `GROUP BY *` in
  `migrate-database.js` keeps working and simply yields fewer series.
- **Fields are not indexed**, so a predicate on one is a scan rather than an
  index lookup.
- **Field types are immutable**, so `mqtt.qos` is an integer and `mqtt.dup` a
  boolean forever. That is safe here because the bridge generates both, unlike
  payload values. They should stay bare rather than take the `__type` suffix
  treatment - they are not payload data, and their types cannot drift.
- It is a schema change, so it needs its own migration of the existing data.
  That is cheaper than it used to be: `migrate-database.js` dispatches through
  the `SCHEMAS` table, so it means adding an entry (`markerField` stays
  `payload__type`, `transformTags` drops the two keys and `transformFields` adds
  them back as fields) rather than reworking the loops.

## This does *not* help InfluxDB 3

Worth stating explicitly, because it looks like it should. InfluxDB 3 counts
tags and fields **together** against its per-table column limit (500 in Core,
250 default in Clustered, 200 in Cloud Serverless), so moving three tags to
three fields is net zero there. The InfluxDB 3 problem is the flattened
zigbee2mqtt topics - `zigbee/bridge/definitions` has 30839 field keys - which no
tag/field reshuffle addresses. The win here is purely about series identity
under v2.

## The bigger remaining split is a backfill, not a reshuffle

After moving all three, 574 measurements are *still* split, and every one of
them is `mqtt.url` present against absent - v1 data from before `$BROKER_URL`
existed. Since `url` should stay a tag, the fix is to backfill it while
migrating rather than to demote it. A v3 -> v4 migration could do both in one
pass, which is the main argument for doing the two together rather than
separately. The same goes for [a `meta.origin` tag](provenance-tag.md), which
also only works if the existing history is rewritten to carry it.
