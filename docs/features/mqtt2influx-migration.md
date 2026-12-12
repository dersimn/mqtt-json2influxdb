# Notes: migrating mqtt2influx data (`--source-schema mqtt2influx`)

Not implemented yet. Deferred until the mqsh2influx migration has run.
All figures below were measured on 2026-12-12 against the live `mqtt-legacy`
bucket on 10.1.1.50 (3401 measurements), with `smarthome` (4062) and
`mqtt-json` (2299) as reference data.

## What mqtt2influx wrote

From `dersimn/mqtt2influx` `index.js`:

- **No tags at all.** Nothing to rename, and nothing to carry the retain flag.
- **Retained messages were skipped entirely** (`if (packet.retain) return;`), so
  unlike the mqsh data there are no reconnect-dump artifacts here. See the
  retain section below.
- **No type suffixes.** A scalar became `value`, plus `intValue` (0/1) when it
  was a boolean. The influx client returns these as real JS types, so
  `processKeyValue()` can re-derive the full v3 field set from them.
- **Measurement names were mangled**: `tpc[1] === 'status'` was replaced by
  `null` and the parts rejoined, so `foo/status/bar` became `foo//bar`; then
  `var//…` became `$…`.
- **Nested objects were dropped at write time**
  (`if (typeof message[key] === 'object') return;`). That data is gone and
  cannot be recovered by any migration.
- `message.ts` became the point timestamp; `val`/`ts`/`lc`/`ttl` were skipped
  as field keys. Arrays became `_0`, `_1`, …

## Un-mangling the measurement name

    $foo       -> var/status/foo
    foo//bar   -> foo/status/bar      (first '//' only)
    foo/bar    -> unchanged

Measured on the real bucket: 45 names start with `$`, 1844 contain `//`, 1512
pass through unchanged. Cross-checked against the other two buckets, e.g.
`chromecast//Livingroom Chromecast TV/current_app` un-mangles to
`chromecast/status/Livingroom Chromecast TV/current_app`, which exists verbatim
in `smarthome`. 14 of the legacy names need line-protocol escaping, so the
`Influx.escape.measurement()` call applies here too.

Caveat: a topic that genuinely contained `//` would be un-mangled wrongly into
`/status/`. Not observed, but there is no way to tell the two apart.

## The hard part: `value` is ambiguous

`point.fields.value` was written both for a raw scalar payload and for the
`val` key of a JSON object, with no marker to tell them apart - so it is not
knowable from the row alone whether it becomes `payload__*` or
`payload.val__*`. Getting it wrong is not data loss and causes no field-type
conflict (the type-suffixed scheme keeps both shapes side by side); the cost is
that the migrated half lands under a key the dashboards do not query, so
history appears to start at the migration date. Re-running into a fresh
database is the fix.

Resolution in order of strength, with measured coverage:

| evidence | topics | note |
| --- | --- | --- |
| sibling field keys present | 726 | 686 object, 40 array (`_0`, `_1`, …) - decisive |
| topic found in `smarthome` (mqsh) | 1173 | `val__*` vs `<key>__*` plus `__payload__type` - explicit |
| topic found in `mqtt-json` (v3) | 498 | `payload.val__*` vs `payload__*` |
| **evidence-based total** | **2397 of 3401 (70%)** | |
| unresolved but `*/status/*` | 712 | mqtt-smarthome says these carry `{val:…}` - convention, not evidence |
| genuinely undecidable | 292 (8%) | `*/connected`, `*/maintenance/*` and the like |

Note that `smarthome` is by far the better reference, not `mqtt-json`: only
606 of 3401 legacy topics still exist in the v3 bucket at all, because most are
retired devices. An earlier plan to resolve this from the v3 data alone was
based on the wrong assumption that the topics would still be active.

So: resolve from sibling keys, then `smarthome`, then `mqtt-json`, and leave the
remainder to an explicit option (`--default-shape scalar|object|skip`) rather
than guessing. Report the unresolved topics instead of silently picking.

## Retain flag

mqtt2influx dropped retained messages, and wrote no tags, so there is no retain
information to migrate and no `mqtt.retain` value that would be honest to
invent. Whatever is decided for the mqsh2influx data applies here too - see the
retain discussion for that schema.

## Counting

There is no equivalent of `payload__type` / `__payload__type` in this schema, so
the per-series counting query needs a different `markerField`. `value` is
present in 2978 of 3401 measurements - not all of them, so counting on `value`
alone would silently skip the rest. Options: `count(*)` and take the maximum per
series, or make `markerField` a list and sum. This needs solving before the
transform, otherwise series are skipped without any error.
