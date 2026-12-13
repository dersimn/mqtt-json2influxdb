#!/usr/bin/env node
/* eslint-disable no-await-in-loop -- chunks are migrated strictly in sequence */
// Migrates data written by an older version of this tool, or by its
// predecessor dersimn/mqsh2influx, to the current (v3) schema — streaming
// directly from the old InfluxDB database into a new one, with no
// intermediate line-protocol files.
//
// --source-schema mqtt-json2influxdb (the default), this tool's own v1.x/v2.x:
//   v1: tag $RETAIN            → tag mqtt.retain
//       tag $BROKER_URL        → tag mqtt.url
//       user properties (tags) → typed fields userproperty.<key>__type/__string/…
//   v2: field userproperty.<key> (plain string) → same typed fields
//   v3: points pass through unchanged (safe to re-run)
//
// --source-schema mqsh2influx:
//   field __payload__type → field payload__type
//   raw payload:    val__*   → payload__*
//   object or array: <key>__* → payload.<key>__*
//   Measurement names need no change, mqsh2influx also stored the raw topic.
//   Both tags are dropped: `valid_timestamp` was debug output, and `retain`
//   means "replayed from the broker's retained store at subscribe time", not
//   the publisher's flag that v3 records — so those series are reconnect
//   dumps and are skipped entirely. String values are converted
//   again rather than copied, because the string → boolean patterns were
//   widened right after the fork.
//
// The string / raw-string problem, and --resolve-payload-type:
//   mqsh2influx only ever saw the *parsed* payload, so it recorded
//   __payload__type = 'string' both for a quoted JSON string ("x") and for a
//   bare one (x). v3 distinguishes them — 'string' and 'raw-string' — and
//   copying the source value verbatim therefore mislabels whichever case was
//   more common. In the reference estate that is not close: 438,417,820
//   raw-string points against 13 string ones, and all 13 are the payload '""'
//   from one publisher. Mislabelling would make payload__type answer the same
//   query differently on either side of the migration cutoff.
//   --resolve-payload-type decides per measurement from the payload__type
//   values the target (or --resolve-url) already holds for that topic: exactly
//   one of the two in its history means the publisher sends that, so the
//   migrated points get it too. No history, or both present, falls back to
//   'raw-string' and marks the point migration_note=unsafe_payload_type rather
//   than implying the value is known.
//   One case needs no reference and keeps 'string': a stored empty string can
//   only have come from the payload '""', since a zero-byte payload was typed
//   'empty' instead.
//   Verified against an hour where both tools ran in parallel — 2584 source
//   points typed 'string' became 2584 'raw-string', matching the live bridge's
//   own 2584 for the same hour across the same 47 measurements, with no
//   measurement left undecided.
//
// --static-tag.<key>=<value> attaches a constant tag to every migrated point,
// the same option index.js offers for live messages. Worth using for
// mqsh2influx: that data already lands in different series than the live
// bridge's, because it carries none of the mqtt.* tags, so a marker such as
// --static-tag.imported=mqsh2influx names a split that exists either way. It
// also makes the import undoable: DELETE WHERE "imported" = '…' removes the
// run whatever range it covered, as a positive predicate that does not rely on
// InfluxQL reading a tag a point does not carry as an empty string (which it
// does, so filtering for the tag's absence works too).
// A constant value costs no cardinality: each series key grows by one pair.
//   Do not use it for the mqtt-json2influxdb schema. There the rewritten
// points are meant to land in the *same* series as the live data, and a
// marker tag would fork a history that is supposed to be continuous.
//   Tags are part of the series key, so this cannot be added, removed or
// corrected afterwards without re-running the whole import — decide before
// the real run, not after it.
//
// Usage:
//   node migrate-database.js \
//       --source-url http://host:8086/mqtt \
//       --target-url http://host:8086/mqtt_v3 \
//       --keep-tag room --keep-tag host       # every key you used with --static-tag
//
//   node migrate-database.js \
//       --source-url http://host:8086/smarthome \
//       --target-url http://host:8086/mqtt_v3 \
//       --source-schema mqsh2influx \
//       --to 2025-01-06T17:28:27.090Z \
//       --static-tag.imported=mqsh2influx
//
// Progress is checkpointed to a marker file after every chunk; if the script
// crashes, run it again with the same options to resume where it left off.
// The marker file is deleted once the migration completes.
//
// Works against InfluxDB 1.x directly. An InfluxDB 2.x target/source works
// through the v1 compatibility API: create the bucket, a DBRP mapping and a
// v1-compatible authorization first (influx v1 dbrp create / influx v1 auth create).
//
// Shows a progress bar on an interactive terminal; plain per-measurement log
// lines otherwise. All progress output goes to stderr.

import {
    readFileSync,
    writeFileSync,
    renameSync,
    unlinkSync,
} from 'node:fs';
import process from 'node:process';
import Influx from 'influx';
import cliProgress from 'cli-progress';
import yargs from 'yargs';
import {hideBin} from 'yargs/helpers';
import processKeyValue from './lib/process-key-value.js';

const SOURCE_SCHEMAS = ['mqtt-json2influxdb', 'mqsh2influx'];

const config = yargs(hideBin(process.argv))
    .usage('Usage: $0 --source-url <url> --target-url <url> [options]')
    .describe('source-url', 'url of the old database to read from, e.g. http://host:8086/mqtt')
    .describe('target-url', 'url of the new (v3 schema) database, created if missing')
    .describe('source-schema', 'tool that wrote the source database').choices('source-schema', SOURCE_SCHEMAS)
    .describe('keep-tag', 'tag key that must stay an InfluxDB tag; repeat for every key you ever passed via --static-tag (mqtt-json2influxdb schema only)').array('keep-tag')
    .describe('static-tag', 'constant tag attached to every migrated point, e.g. --static-tag.imported=mqsh2influx. Part of the series key, so it cannot be corrected afterwards. Unlike --keep-tag, which preserves a tag the source already carries')
    .describe('resolve-payload-type', 'mqsh2influx only: decide string vs raw-string per measurement from the payload__type values the target already holds, rather than copying the source value (which recorded "string" for both). Measurements the target cannot decide get raw-string plus migration_note=unsafe_payload_type').boolean('resolve-payload-type')
    .describe('resolve-scope-tag', 'restricts the --resolve-payload-type lookup to target series carrying this tag, e.g. --resolve-scope-tag.mqtt.url=mqtt://broker:1883. Use it when the target holds more than one broker under the same topic names')
    .describe('resolve-url', 'database the --resolve-payload-type lookup reads, when that is not the target itself — needed when migrating into a fresh database, which holds no v3 history to decide from. Read-only').string('resolve-url')
    .describe('chunk-size', 'points per read/write batch')
    .describe('chunk-cells', 'cap on rows × columns per read; keeps responses small for measurements with very many field keys (e.g. zigbee2mqtt bridge topics)')
    .describe('from', 'only migrate points with time >= this (ISO 8601 or nanosecond epoch)').string('from')
    .describe('to', 'only migrate points with time < this (ISO 8601 or nanosecond epoch)').string('to')
    .describe('marker-file', 'checkpoint file used to resume an interrupted migration')
    .describe('request-timeout', 'HTTP timeout in milliseconds for single InfluxDB requests')
    .default({
        'source-schema': 'mqtt-json2influxdb',
        'keep-tag': [],
        'resolve-payload-type': false,
        'chunk-size': 5000,
        'chunk-cells': 2_000_000,
        'marker-file': 'migrate-database.marker.json',
        'request-timeout': 600_000,
    })
    .demandOption(['source-url', 'target-url'])
    .version(false)
    .help('help')
    .argv;

const RENAME_TAGS = new Map([
    ['$RETAIN', 'mqtt.retain'],
    ['$BROKER_URL', 'mqtt.url'],
]);
const KEEP_TAGS = new Set(['mqtt.retain', 'mqtt.qos', 'mqtt.dup', 'mqtt.url', ...config.keepTag]);

// Written into the series key of every migrated point, so a typo cannot be
// corrected later — reject anything suspect before a single point is written.
// `--static-tag=foo` (no key) parses as a string, which would otherwise spread
// into tags {0: 'f', 1: 'o', 2: 'o'}.
// yargs reads every dot as nesting, so --x.mqtt.url=y arrives as
// {mqtt: {url: 'y'}} — flatten it back to the dotted tag key it was written as.
function parseTagOption(value, option, example) {
    const tags = {};
    if (value === undefined) {
        return tags;
    }

    if (typeof value !== 'object' || Array.isArray(value)) {
        console.error(`--${option} needs a key, e.g. --${option}.${example}`);
        process.exit(1);
    }

    const walk = (object, prefix) => {
        for (const [k, v] of Object.entries(object)) {
            const key = prefix === '' ? k : `${prefix}.${k}`;
            if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
                walk(v, key);
            } else if (v === null || Array.isArray(v) || String(v) === '') {
                console.error(`--${option}.${key} needs a non-empty scalar value`);
                process.exit(1);
            } else {
                tags[key] = String(v);
            }
        }
    };

    walk(value, '');
    return tags;
}

const STATIC_TAGS = parseTagOption(config.staticTag, 'static-tag', 'imported=mqsh2influx');
const RESOLVE_SCOPE_TAGS = parseTagOption(config.resolveScopeTag, 'resolve-scope-tag', 'mqtt.url=mqtt://broker:1883');

// mqsh2influx put `typeof message` in __payload__type for anything that was
// not an object or array, plus 'null' and 'empty'
const MQSH_SCALAR_TYPES = new Set(['number', 'string', 'boolean', 'null', 'empty']);

// The two payload types that describe a string; the pair this tool can tell
// apart and mqsh2influx could not (see --resolve-payload-type)
const STRING_PAYLOAD_TYPES = new Set(['string', 'raw-string']);

// Every mqsh2influx field key ends in one of these. Anything else is
// corruption, and it does occur in real data: seven keys in the reference
// database are single-bit flips of the '_' separator (0x5F → 0x1F or 0x7F) and
// one is a valid key with ~40 bytes of binary appended. The separator comes
// from a string literal in the source code, never from the payload, so this
// happened below the application — RAM or the write path, not a publisher.
// The default schema is exempt: v2 wrote user properties as plain, unsuffixed
// string fields, so a missing suffix is normal there.
const FIELD_SUFFIXES = new Set(['__type', '__string', '__number', '__boolean']);

function isCorruptFieldKey(key) {
    const index = key.lastIndexOf('__');
    return index < 1 || !FIELD_SUFFIXES.has(key.slice(index));
}

// What payload__type a migrated 'string' point should carry, decided from the
// values the target already holds for the same measurement. mqsh2influx wrote
// 'string' for both a quoted JSON string and a bare one, so the source cannot
// answer this; the live bridge's own history for that topic can.
function resolvePayloadTypeFor(measurement, targetPayloadTypes) {
    const present = targetPayloadTypes.get(measurement);
    const strings = present === undefined
        ? []
        : [...present].filter(type => STRING_PAYLOAD_TYPES.has(type));

    // Exactly one of the two in the target's history: that is what this
    // publisher sends, so the migrated points get the same value.
    if (strings.length === 1) {
        return {value: strings[0], unsafe: false};
    }

    // No target history for the measurement, or both types present. 'raw-string'
    // is right for the overwhelming majority — 438,417,820 raw-string against 13
    // string in the reference database — but say so rather than imply certainty.
    return {value: 'raw-string', unsafe: true};
}

// Values of the migration_note tag. Points needing both carry them joined by
// '+', so a single tag key covers every combination.
const NOTE_CORRUPTED = 'corrupted';
const NOTE_UNSAFE_TYPE = 'unsafe_payload_type';

// One entry per --source-schema. `markerField` is a field every point of that
// schema carries, used to count points; the two transforms turn one source
// series into the tags and fields of a v3 point.
const SCHEMAS = {
    'mqtt-json2influxdb': {
        markerField: 'payload__type',

        transformTags(tags) {
            const outTags = {};
            const seriesFields = {};
            for (const [k, v] of Object.entries(tags)) {
                if (RENAME_TAGS.has(k)) {
                    outTags[RENAME_TAGS.get(k)] = v;
                } else if (KEEP_TAGS.has(k)) {
                    outTags[k] = v;
                } else {
                    // v1: a former MQTT user property stored as tag
                    Object.assign(seriesFields, processKeyValue(v, 'userproperty.' + k));
                }
            }

            return {outTags, seriesFields};
        },

        transformFields(row, tagKeySet) {
            const fields = {};
            for (const [k, v] of Object.entries(row)) {
                if (k === 'time' || tagKeySet.has(k) || v === null || v === undefined) {
                    continue;
                }

                if (k.startsWith('userproperty.') && !k.includes('__') && typeof v === 'string') {
                    // v2: plain string user property field
                    Object.assign(fields, processKeyValue(v, k));
                } else {
                    fields[k] = v;
                }
            }

            return {fields, notes: []};
        },
    },

    mqsh2influx: {
        markerField: '__payload__type',

        // Every field key this schema wrote carries a type suffix, so one that
        // does not is corrupt rather than merely unusual
        validateFieldKeys: true,

        // On MQTT 3.1.1 a received message carries retain=true only when the
        // broker replays it from its retained store at subscribe time, so these
        // series are reconnect dumps: duplicates of the last known value, stamped
        // with the reconnect time. They are not what v3's mqtt.retain records
        // (index.js subscribes with rh: 2, nl: true, rap: true, so it is the
        // publisher's own flag and these dumps never arrive), hence dropped.
        skipSeries: tags => tags.retain === 'true',
        skipReason: 'broker retained-state dumps at reconnect, which the current bridge never receives',

        transformTags(tags) {
            // Neither tag has a v3 equivalent: `retain` means something else
            // entirely (see skipSeries) and `valid_timestamp` was debug output,
            // so both are dropped and source series differing only in them
            // collapse into one. mqsh2influx had no --static-tag and stored no
            // user properties, so anything unexpected is carried over untouched
            // rather than turned into a field.
            const outTags = {};
            for (const [k, v] of Object.entries(tags)) {
                if (k !== 'retain' && k !== 'valid_timestamp') {
                    outTags[k] = v;
                }
            }

            return {outTags, seriesFields: {}};
        },

        transformFields(row, tagKeySet, payloadTypeOverride) {
            const raw = {};
            for (const [k, v] of Object.entries(row)) {
                if (k === 'time' || tagKeySet.has(k) || v === null || v === undefined) {
                    continue;
                }

                raw[k] = v;
            }

            // `val__*` is written both for a raw payload and for the `val` key
            // of an object, so only __payload__type tells the two apart
            const payloadType = raw.__payload__type;
            delete raw.__payload__type;
            const scalar = MQSH_SCALAR_TYPES.has(payloadType);

            // Group the suffixes per value: val__type, val__string and
            // val__number all describe the one value `val`
            const notes = [];
            const fields = {};
            const values = new Map();
            for (const [k, v] of Object.entries(raw)) {
                if (isCorruptFieldKey(k)) {
                    // Keep the value, but namespace it (the target schema should
                    // only ever carry payload* fields) and mark the point, so a
                    // corrupt key never passes silently.
                    fields['payload.' + k] = v;
                    notes.push(NOTE_CORRUPTED);
                    continue;
                }

                const index = k.lastIndexOf('__');
                const base = k.slice(0, index);
                if (!values.has(base)) {
                    values.set(base, {});
                }

                values.get(base)[k.slice(index)] = v;
            }

            for (const [base, suffixes] of values) {
                const key = scalar && base === 'val' ? 'payload' : 'payload.' + base;
                if (typeof suffixes.__string === 'string') {
                    // The string → boolean patterns were widened right after the
                    // fork from mqsh2influx ('okay', 'failed', 'close'), so derive
                    // the fields from the value again rather than copying them
                    Object.assign(fields, processKeyValue(suffixes.__string, key));
                } else {
                    for (const [suffix, v] of Object.entries(suffixes)) {
                        fields[key + suffix] = v;
                    }
                }
            }

            // Authoritative, and set last: for a zero-byte payload val__type
            // says 'null' while __payload__type says 'empty'
            if (payloadType !== undefined) {
                let outType = payloadType;

                // mqsh2influx recorded 'string' whether the payload was a quoted
                // JSON string or a bare one, because it only ever saw the parsed
                // value. --resolve-payload-type substitutes what the target's own
                // history says the publisher actually sends.
                if (payloadTypeOverride !== undefined && payloadType === 'string') {
                    // Except for one case that *is* knowable: a stored empty
                    // string can only have come from the payload '""', since a
                    // zero-byte payload was typed 'empty' instead. That one is a
                    // real JSON string and keeps its type.
                    if (values.get('val')?.__string === '') {
                        outType = 'string';
                    } else {
                        outType = payloadTypeOverride.value;
                        if (payloadTypeOverride.unsafe) {
                            notes.push(NOTE_UNSAFE_TYPE);
                        }
                    }
                }

                fields.payload__type = outType;
            }

            return {fields, notes};
        },
    },
};

const schema = SCHEMAS[config.sourceSchema];

// The DSN-string constructor cannot carry pool options, so parse the url ourselves
function influxFromUrl(value, requestTimeout) {
    const u = new URL(value);
    const options = {
        protocol: u.protocol.slice(0, -1),
        host: u.hostname,
        pool: {requestTimeout},
    };
    if (u.port) {
        options.port = Number(u.port);
    }

    if (u.username) {
        options.username = decodeURIComponent(u.username);
    }

    if (u.password) {
        options.password = decodeURIComponent(u.password);
    }

    if (u.pathname.length > 1) {
        options.database = decodeURIComponent(u.pathname.slice(1));
    }

    return new Influx.InfluxDB(options);
}

// Keep credentials out of terminal output and logs
function redactUrl(value) {
    const u = new URL(value);
    u.password &&= 'xxx';
    return u.toString();
}

const source = influxFromUrl(config.sourceUrl, config.requestTimeout);
const target = influxFromUrl(config.targetUrl, config.requestTimeout);

// InfluxQL quoting
const quoteId = s => '"' + s.replaceAll('"', '\\"') + '"';
const quoteString = s => '\'' + s.replaceAll('\\', '\\\\').replaceAll('\'', '\\\'') + '\'';

// ISO 8601 date or nanosecond epoch → nanosecond BigInt
function parseTime(value, name) {
    if (value === undefined) {
        return undefined;
    }

    if (/^\d+$/.test(value)) {
        return BigInt(value);
    }

    const ms = Date.parse(value);
    if (Number.isNaN(ms)) {
        throw new TypeError(`--${name}: cannot parse '${value}' as ISO 8601 or nanosecond epoch`);
    }

    return BigInt(ms) * 1_000_000n;
}

// The marker only fits the migration it was written for
const markerConfig = {
    sourceSchema: config.sourceSchema,
    sourceUrl: config.sourceUrl,
    targetUrl: config.targetUrl,
    from: config.from ?? null,
    to: config.to ?? null,
    // Both decide the tag set of every written point, so resuming with other
    // values would silently produce an import that is tagged one way up to the
    // crash and another way after it — unfixable, tags being in the series key
    keepTag: [...config.keepTag].sort(),
    staticTag: STATIC_TAGS,
    // Decides payload__type values and whether migration_note is written, so a
    // resume with a different setting would leave the import inconsistent in
    // exactly the same unfixable way a changed tag set would
    resolvePayloadType: config.resolvePayloadType,
    resolveScopeTag: RESOLVE_SCOPE_TAGS,
    resolveUrl: config.resolveUrl ?? null,
};

function loadMarker() {
    let raw;
    try {
        raw = readFileSync(config.markerFile, 'utf8');
    } catch {
        return {config: markerConfig, done: [], cursor: {}};
    }

    const marker = JSON.parse(raw);
    if (JSON.stringify(marker.config) !== JSON.stringify(markerConfig)) {
        throw new Error(`marker file ${config.markerFile} belongs to a different migration `
            + `(${JSON.stringify(marker.config)}) — delete it, or pass the matching options to resume it`);
    }

    console.error(`resuming from ${config.markerFile}: ${marker.done.length} series already migrated`);
    return marker;
}

function saveMarker(marker) {
    writeFileSync(config.markerFile + '.tmp', JSON.stringify(marker));
    renameSync(config.markerFile + '.tmp', config.markerFile);
}

// eslint-disable-next-line complexity
async function main() {
    const fromNs = parseTime(config.from, 'from');
    const toNs = parseTime(config.to, 'to');
    const startCursor = fromNs === undefined ? '0' : (fromNs - 1n).toString(); // Time > cursor ⇔ time >= from
    const toCondition = toNs === undefined ? '' : ` AND time < ${toNs}`;

    const interactive = process.stderr.isTTY;

    console.error(`source: ${redactUrl(config.sourceUrl)}`);
    console.error(`target: ${redactUrl(config.targetUrl)}`);

    const [sourcePing, targetPing] = await Promise.all([source.ping(10_000), target.ping(10_000)]);
    if (!sourcePing.some(host => host.online)) {
        throw new Error(`cannot reach the source InfluxDB at ${redactUrl(config.sourceUrl)}`);
    }

    if (!targetPing.some(host => host.online)) {
        throw new Error(`cannot reach the target InfluxDB at ${redactUrl(config.targetUrl)}`);
    }

    const marker = loadMarker();
    const done = new Set(marker.done);

    // Make sure the target database exists (CREATE DATABASE is idempotent).
    // InfluxDB 2.x serves the v1 compatibility API for reads/writes but cannot
    // create databases through it — there the database (bucket + DBRP mapping)
    // must exist beforehand, so treat creation as best-effort and verify instead.
    const targetDatabase = decodeURIComponent(new URL(config.targetUrl).pathname.slice(1));
    try {
        await target.createDatabase(targetDatabase);
    } catch (error) {
        let names = null;
        try {
            names = await target.getDatabaseNames();
        } catch {
            // SHOW DATABASES unavailable too — fall through to the warning below
        }

        if (names?.includes(targetDatabase)) {
            console.error(`target database '${targetDatabase}' already exists (CREATE DATABASE not supported: ${error.message})`);
        } else if (names) {
            throw new Error(`target database '${targetDatabase}' does not exist and cannot be created (${error.message}). `
                + `On InfluxDB 2.x, create the bucket and a DBRP mapping for '${targetDatabase}' first, e.g.: `
                + `influx v1 dbrp create --db '${targetDatabase}' --rp autogen --bucket-id <id> --default`);
        } else {
            console.error(`warning: cannot create or verify target database '${targetDatabase}' (${error.message}) — continuing; writes will fail if it does not exist`);
        }
    }

    const tagKeysResult = await source.query('SHOW TAG KEYS');
    const tagKeysByMeasurement = new Map();
    for (const group of tagKeysResult.groups()) {
        tagKeysByMeasurement.set(group.name, group.rows.map(row => row.tagKey));
    }

    // SELECT * returns every field key the measurement has ever seen, so wide
    // measurements (flattened zigbee2mqtt bridge topics reach tens of thousands
    // of field keys) need far fewer rows per read to keep responses manageable
    const fieldCountResult = await source.query('SHOW FIELD KEYS');
    const fieldCountByMeasurement = new Map();
    for (const group of fieldCountResult.groups()) {
        fieldCountByMeasurement.set(group.name, group.rows.length);
    }

    // Pre-flight, and free: the field keys are already in hand for the chunk
    // sizing above. A key without a valid type suffix is corruption, so list it
    // now instead of letting it pass unnoticed mid-run. The per-point
    // migration_note tag then records which points actually carried one — a key
    // can sit in the field-key index with every point behind it long deleted.
    const corruptFieldKeys = [];
    if (schema.validateFieldKeys) {
        for (const group of fieldCountResult.groups()) {
            for (const row of group.rows) {
                if (isCorruptFieldKey(row.fieldKey)) {
                    corruptFieldKeys.push({measurement: group.name, fieldKey: row.fieldKey});
                }
            }
        }

        if (corruptFieldKeys.length > 0) {
            console.error(`warning: ${corruptFieldKeys.length} corrupt field key(s) in the source; `
                + `any point carrying one is written with migration_note=${NOTE_CORRUPTED}`);
            for (const {measurement, fieldKey} of corruptFieldKeys) {
                console.error(`  ${measurement}: ${JSON.stringify(fieldKey)}`);
            }
        }
    }

    // Recorded in the checkpoint so an interrupted run keeps its tally, and
    // printed again at the end — the marker file is deleted on success, so the
    // final summary is the copy that survives
    marker.notes ??= {};
    marker.notes.corruptFieldKeys = corruptFieldKeys;
    const noteCounts = new Map(Object.entries(marker.notes.migrationNote ?? {}));

    // --resolve-payload-type: one query yields the payload__type values the
    // target already holds for every measurement, optionally scoped to a single
    // broker when several share topic names in the same database.
    const targetPayloadTypes = new Map();
    if (config.resolvePayloadType) {
        const scope = Object.entries(RESOLVE_SCOPE_TAGS)
            .map(([k, v]) => `${quoteId(k)} = ${quoteString(v)}`)
            .join(' AND ');
        const reference = config.resolveUrl === undefined
            ? target
            : influxFromUrl(config.resolveUrl, config.requestTimeout);
        console.error(`reading payload__type values from ${redactUrl(config.resolveUrl ?? config.targetUrl)}`
            + `${scope === '' ? '' : ` where ${scope}`} …`);

        // One counted query per string type rather than SELECT DISTINCT over the
        // whole field: DISTINCT has to build a set for every measurement and did
        // not return at all against a 2299-measurement, 880-million-point
        // reference, while these answer the only question that matters — does
        // this measurement ever carry that type — and return just the
        // measurements that do.
        for (const type of STRING_PAYLOAD_TYPES) {
            const conditions = [`"payload__type" = ${quoteString(type)}`, scope].filter(Boolean);
            const result = await reference.query(
                `SELECT count("payload__type") FROM /.*/ WHERE ${conditions.join(' AND ')}`,
            );
            for (const group of result.groups()) {
                if ((group.rows[0]?.count ?? 0) === 0) {
                    continue;
                }

                if (!targetPayloadTypes.has(group.name)) {
                    targetPayloadTypes.set(group.name, new Set());
                }

                targetPayloadTypes.get(group.name).add(type);
            }

            console.error(`  payload__type='${type}': ${[...targetPayloadTypes.values()].filter(s => s.has(type)).length} measurement(s)`);
        }

        console.error(`reference holds a string payload type for ${targetPayloadTypes.size} measurement(s)`);
    }

    const measurements = await source.getMeasurements();
    console.error(`counting points in ${measurements.length} measurements …`);

    let countBar = null;
    if (interactive) {
        countBar = new cliProgress.SingleBar({
            stream: process.stderr,
            format: ' {bar} {percentage}% | counting measurement {value}/{total}',
        }, cliProgress.Presets.shades_classic);
        countBar.start(measurements.length, 0);
    }

    const work = [];
    let total = 0;
    let skippedSeries = 0;
    let skippedPoints = 0;
    let lastCountLog = Date.now();

    try {
        for (const [index, measurement] of measurements.entries()) {
            // One aggregation per measurement yields each of its series
            // (exact tag set) together with its point count.
            const countsResult = await source.query(
                `SELECT count(${quoteId(schema.markerField)}) FROM ${quoteId(measurement)} WHERE time > ${startCursor}${toCondition} GROUP BY *`,
            );

            // Decided once per measurement: every series of a topic describes
            // the same publisher, so they all resolve the same way
            const payloadTypeOverride = config.resolvePayloadType
                ? resolvePayloadTypeFor(measurement, targetPayloadTypes)
                : undefined;

            for (const group of countsResult.groups()) {
                // GROUP BY * reports absent tags as empty strings — drop those
                const tags = {};
                for (const [k, v] of Object.entries(group.tags)) {
                    if (v !== '') {
                        tags[k] = v;
                    }
                }

                if (schema.skipSeries?.(tags)) {
                    skippedSeries++;
                    skippedPoints += group.rows[0]?.count ?? 0;
                    continue;
                }

                const key = JSON.stringify([measurement, Object.entries(tags).sort(([a], [b]) => a.localeCompare(b))]);
                if (done.has(key)) {
                    continue;
                }

                const tagKeys = tagKeysByMeasurement.get(measurement) ?? [];

                // Pin exactly this series: every tag key of the measurement must match,
                // absent tags match the empty string
                const pin = tagKeys.map(k => `${quoteId(k)} = ${quoteString(tags[k] ?? '')} AND `).join('');

                const cursor = marker.cursor[key] ?? startCursor;
                let count = group.rows[0]?.count ?? 0;
                if (marker.cursor[key] !== undefined) {
                    // Recount just the interrupted series so the total stays exact on resume
                    const countResult = await source.query(
                        `SELECT count(${quoteId(schema.markerField)}) FROM ${quoteId(measurement)} WHERE ${pin}time > ${cursor}${toCondition}`,
                    );
                    count = countResult[0]?.count ?? 0;
                }

                if (count === 0) {
                    continue;
                }

                // Transform the tag set once per series
                const {outTags, seriesFields} = schema.transformTags(tags);
                Object.assign(outTags, STATIC_TAGS);

                const columns = (fieldCountByMeasurement.get(measurement) ?? 0) + tagKeys.length + 1;
                work.push({
                    measurement,
                    // The influx client escapes tags and fields on write, but not
                    // the measurement — same reason index.js escapes the topic
                    escapedMeasurement: Influx.escape.measurement(measurement),
                    key,
                    tagKeySet: new Set(tagKeys),
                    pin,
                    cursor,
                    count,
                    chunkSize: Math.max(1, Math.min(config.chunkSize, Math.floor(config.chunkCells / columns))),
                    outTags,
                    seriesFields,
                    payloadTypeOverride,
                });
                total += count;
            }

            countBar?.increment();
            if (!interactive && Date.now() - lastCountLog > 10_000) {
                console.error(`counting: ${index + 1}/${measurements.length} measurements`);
                lastCountLog = Date.now();
            }
        }
    } finally {
        countBar?.stop();
    }

    console.error(`${total} points in ${work.length} series to migrate`);
    if (skippedSeries > 0) {
        console.error(`skipping ${skippedPoints} points in ${skippedSeries} series: ${schema.skipReason}`);
    }

    const reduced = new Set(work.filter(item => item.chunkSize < config.chunkSize).map(item => item.measurement));
    if (reduced.size > 0) {
        console.error(`reading ${reduced.size} measurement(s) with many field keys in smaller chunks (e.g. '${[...reduced][0]}')`);
    }

    let bar = null;
    if (interactive) {
        bar = new cliProgress.SingleBar({
            stream: process.stderr,
            format: ' {bar} {percentage}% | {value}/{total} points | {measurement}',
        }, cliProgress.Presets.shades_classic);
        bar.start(total, 0, {measurement: ''});
    }

    let migrated = 0;
    let measurementPoints = 0;
    let lastLog = Date.now();

    try {
        for (const [index, item] of work.entries()) {
            let cursor = item.cursor;

            // Page through the series by time; timestamps are unique within one series
            for (;;) {
                const rows = await source.query(
                    `SELECT * FROM ${quoteId(item.measurement)} WHERE ${item.pin}time > ${cursor}${toCondition} `
                    + `ORDER BY time ASC LIMIT ${item.chunkSize}`,
                );
                if (rows.length === 0) {
                    break;
                }

                const points = rows.map(row => {
                    const {fields: rowFields, notes} = schema.transformFields(row, item.tagKeySet, item.payloadTypeOverride);
                    const fields = {...item.seriesFields, ...rowFields};

                    if (notes.length === 0) {
                        return {
                            measurement: item.escapedMeasurement,
                            tags: item.outTags,
                            fields,
                            timestamp: row.time,
                        };
                    }

                    // One tag key covers every combination, de-duplicated and
                    // sorted so the same set always lands in the same series
                    const note = [...new Set(notes)].sort().join('+');
                    noteCounts.set(note, (noteCounts.get(note) ?? 0) + 1);
                    return {
                        measurement: item.escapedMeasurement,
                        tags: {...item.outTags, migration_note: note},
                        fields,
                        timestamp: row.time,
                    };
                });

                await target.writePoints(points, {precision: 'n'});
                migrated += rows.length;
                measurementPoints += rows.length;
                bar?.increment(rows.length, {measurement: item.measurement});

                if (!interactive && Date.now() - lastLog > 10_000) {
                    console.error(`progress: ${migrated}/${total} points`);
                    lastLog = Date.now();
                }

                // Checkpoint after every written chunk. A crash between write and
                // checkpoint only re-writes one chunk onto identical points.
                cursor = rows.at(-1).time.getNanoTime();
                marker.cursor[item.key] = cursor;
                marker.notes.migrationNote = Object.fromEntries(noteCounts);
                saveMarker(marker);

                if (rows.length < item.chunkSize) {
                    break;
                }
            }

            marker.done.push(item.key);
            delete marker.cursor[item.key];
            saveMarker(marker);

            if (!interactive && (index === work.length - 1 || work[index + 1].measurement !== item.measurement)) {
                console.error(`${item.measurement}: ${measurementPoints} points`);
                measurementPoints = 0;
            }
        }
    } finally {
        bar?.stop();
    }

    try {
        unlinkSync(config.markerFile);
    } catch {
        // No marker was written (nothing to migrate)
    }

    console.error(`done: migrated ${migrated} of ${total} points from ${redactUrl(config.sourceUrl)} to ${redactUrl(config.targetUrl)}`);

    if (corruptFieldKeys.length > 0) {
        console.error(`note: ${corruptFieldKeys.length} corrupt field key(s) seen in the source field-key index`);
    }

    for (const [note, count] of [...noteCounts].sort(([a], [b]) => a.localeCompare(b))) {
        console.error(`note: migration_note=${note} written on ${count} point(s)`);
    }

    if (corruptFieldKeys.length > 0 && !noteCounts.has(NOTE_CORRUPTED)) {
        console.error('note: no point carried a corrupt key — they exist only in the index, their points already deleted');
    }
}

// Errors thrown from stream event handlers (deep inside the influx client)
// bypass the try/catch below — still leave a resume hint instead of a bare stack
process.on('uncaughtException', error => {
    console.error('migration failed:', error.message);
    console.error(`fix the problem and re-run with the same options to resume from ${config.markerFile}`);
    process.exit(1);
});

try {
    await main();
} catch (error) {
    console.error('migration failed:', error.message);
    console.error(`fix the problem and re-run with the same options to resume from ${config.markerFile}`);
    process.exitCode = 1;
}
