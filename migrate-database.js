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
// The string / raw-string problem:
//   mqsh2influx only ever saw the *parsed* payload, so it recorded
//   __payload__type = 'string' both for a quoted JSON string ("x") and for a
//   bare one (x). v3 distinguishes them — 'string' and 'raw-string' — and
//   copying the source value verbatim therefore mislabels whichever case was
//   more common. In the reference estate that is not close: 438,417,820
//   raw-string points against 13 string ones, and all 13 are the payload '""'
//   from one publisher. Mislabelling would make payload__type answer the same
//   query differently on either side of the migration cutoff.
//   So the source value is never copied. The type is established in this
//   order, and a point that reaches the end of it is written with no
//   payload__type at all plus migration_note=undetermined_payload_type:
//
//   1. Proof from the stored value, needing no reference. mqsh2influx stored
//      the parsed payload and fell back to the raw text only where JSON.parse
//      threw, so a stored string S came either from the quoted payload '"S"'
//      or from the bare payload S with JSON.parse(S) throwing. Where
//      JSON.parse(S) *succeeds* the latter is impossible — that payload would
//      have been stored as whatever it parsed to — leaving the quoted form, a
//      real JSON string. So '42', 'true', '{"a":1}' and friends are provably
//      'string'. A stored empty string is the same conclusion by a different
//      route: a zero-byte payload was typed 'empty', so '' can only have come
//      from the payload '""'.
//   2. --resolve-payload-type-from-target-db, when given: the payload__type
//      values the target (or --resolve-url) already holds for that same topic.
//      Exactly one of the two in its history means the publisher sends that.
//      This is evidence, not proof, so step 1 outranks it.
//   3. Nothing left. 'raw-string' would be right for the overwhelming
//      majority, but a guess stored as a field value cannot afterwards be told
//      from one that was known — and would be read back as evidence by a later
//      --resolve-payload-type-from-target-db run against this database.
//
//   Without the flag only step 1 applies, so every bare string is
//   undetermined. That is honest but costly at scale: on the reference estate
//   it would leave ~203 million points untyped and in their own series, the
//   migration_note tag being part of the series key. Passing the flag with a
//   populated reference is what keeps that set near zero.
//   Note the consequence for counting: payload__type is the field every other
//   point carries, so a plain "count all points" query misses the undetermined
//   ones. Count migration_note='undetermined_payload_type' separately, or
//   count a payload field instead.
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
import {
    SOURCE_SCHEMAS,
    DEFAULT_KEEP_TAGS,
    SCHEMAS,
    STRING_PAYLOAD_TYPES,
    isCorruptFieldKey,
    resolvePayloadTypeFor,
    NOTE_CORRUPTED,
} from './lib/migration-schemas.js';

const config = yargs(hideBin(process.argv))
    .usage('Usage: $0 --source-url <url> --target-url <url> [options]')
    .describe('source-url', 'url of the old database to read from, e.g. http://host:8086/mqtt')
    .describe('target-url', 'url of the new (v3 schema) database, created if missing')
    .describe('source-schema', 'tool that wrote the source database').choices('source-schema', SOURCE_SCHEMAS)
    .describe('keep-tag', 'tag key that must stay an InfluxDB tag; repeat for every key you ever passed via --static-tag (mqtt-json2influxdb schema only)').array('keep-tag')
    .describe('static-tag', 'constant tag attached to every migrated point, e.g. --static-tag.imported=mqsh2influx. Part of the series key, so it cannot be corrected afterwards. Unlike --keep-tag, which preserves a tag the source already carries')
    .describe('resolve-payload-type-from-target-db', 'mqsh2influx only: for string payloads whose type cannot be proved from the stored value, decide string vs raw-string per measurement from the payload__type values the target already holds for that topic. The source value is never copied either way — it recorded "string" for both. Points left undecided get no payload__type at all, plus migration_note=undetermined_payload_type; without this flag that is every bare string').boolean('resolve-payload-type-from-target-db')
    .describe('resolve-scope-tag', 'restricts the --resolve-payload-type-from-target-db lookup to target series carrying this tag, e.g. --resolve-scope-tag.mqtt.url=mqtt://broker:1883. Use it when the target holds more than one broker under the same topic names')
    .describe('resolve-url', 'database the --resolve-payload-type-from-target-db lookup reads, when that is not the target itself — needed when migrating into a fresh database, which holds no v3 history to decide from. Read-only').string('resolve-url')
    .describe('chunk-size', 'points per read/write batch')
    .describe('chunk-cells', 'cap on rows × columns per read; keeps responses small for measurements with very many field keys (e.g. zigbee2mqtt bridge topics)')
    .describe('from', 'only migrate points with time >= this (ISO 8601 or nanosecond epoch)').string('from')
    .describe('to', 'only migrate points with time < this (ISO 8601 or nanosecond epoch)').string('to')
    .describe('marker-file', 'checkpoint file used to resume an interrupted migration')
    .describe('request-timeout', 'HTTP timeout in milliseconds for single InfluxDB requests')
    .default({
        'source-schema': 'mqtt-json2influxdb',
        'keep-tag': [],
        'resolve-payload-type-from-target-db': false,
        'chunk-size': 5000,
        'chunk-cells': 2_000_000,
        'marker-file': 'migrate-database.marker.json',
        'request-timeout': 600_000,
    })
    .demandOption(['source-url', 'target-url'])
    .version(false)
    .help('help')
    .argv;

const KEEP_TAGS = new Set([...DEFAULT_KEEP_TAGS, ...config.keepTag]);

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

const schema = SCHEMAS[config.sourceSchema];

// Reject option combinations that would silently do nothing. The resolve
// options all feed one lookup, and that lookup costs two counted queries over
// every measurement in the reference — minutes against a large database — so
// running it for a schema that ignores the result, or without the flag that
// consumes it, is worth an error rather than a shrug.
function refuse(message) {
    console.error(message);
    process.exit(1);
}

if (config.resolvePayloadTypeFromTargetDb && !schema.resolvesPayloadType) {
    refuse(`--resolve-payload-type-from-target-db does not apply to --source-schema ${config.sourceSchema}: `
        + 'its payload__type is already unambiguous, so there is nothing to resolve');
}

for (const [option, value] of [['resolve-scope-tag', config.resolveScopeTag], ['resolve-url', config.resolveUrl]]) {
    if (value !== undefined && !config.resolvePayloadTypeFromTargetDb) {
        refuse(`--${option} only narrows the --resolve-payload-type-from-target-db lookup, `
            + 'which is not enabled — pass --resolve-payload-type-from-target-db, or drop this option');
    }
}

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
    resolvePayloadTypeFromTargetDb: config.resolvePayloadTypeFromTargetDb,
    resolveScopeTag: RESOLVE_SCOPE_TAGS,
    resolveUrl: config.resolveUrl ?? null,
    // Bumped when the written tag or field set changes for the same options, so
    // a marker file from an older build refuses to resume instead of continuing
    // an import under rules that no longer match the part already written
    tagFormat: 2,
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

    // --resolve-payload-type-from-target-db: one query yields the payload__type values the
    // target already holds for every measurement, optionally scoped to a single
    // broker when several share topic names in the same database.
    const targetPayloadTypes = new Map();
    if (config.resolvePayloadTypeFromTargetDb) {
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
            const payloadTypeOverride = config.resolvePayloadTypeFromTargetDb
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
                const {outTags, seriesFields} = schema.transformTags(tags, KEEP_TAGS);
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
    let fieldlessPoints = 0;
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

                // A point needs at least one field or the line protocol is
                // invalid and InfluxDB rejects the whole batch. Dropping
                // payload__type can empty a row that carried nothing else —
                // only reachable from damaged source data, but a single such
                // row would otherwise cost every point written alongside it.
                const writable = points.filter(point => Object.keys(point.fields).length > 0);
                fieldlessPoints += points.length - writable.length;

                await target.writePoints(writable, {precision: 'n'});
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

    if (fieldlessPoints > 0) {
        console.error(`warning: ${fieldlessPoints} point(s) had no field left to write and were skipped`);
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
