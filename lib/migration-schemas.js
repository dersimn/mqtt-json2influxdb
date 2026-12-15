// The source-schema definitions used by migrate-database.js, separated from it
// so they can be unit-tested: migrate-database.js is a script that runs its
// migration on import and exports nothing to reach.
//
// `transformTags` takes the set of tag keys that must stay tags as an argument
// (the mqtt-json2influxdb schema's --keep-tag) because that is the only thing
// these transforms need from the command line.

import processKeyValue from './process-key-value.js';

export const SOURCE_SCHEMAS = ['mqtt-json2influxdb', 'mqsh2influx'];

export const DEFAULT_KEEP_TAGS = ['mqtt.retain', 'mqtt.qos', 'mqtt.dup', 'mqtt.url'];

const RENAME_TAGS = new Map([
    ['$RETAIN', 'mqtt.retain'],
    ['$BROKER_URL', 'mqtt.url'],
]);
// Mqsh2influx put `typeof message` in __payload__type for anything that was
// not an object or array, plus 'null' and 'empty'
export const MQSH_SCALAR_TYPES = new Set(['number', 'string', 'boolean', 'null', 'empty']);

// The two payload types that describe a string; the pair this tool can tell
// apart and mqsh2influx could not (see --resolve-payload-type-from-target-db)
export const STRING_PAYLOAD_TYPES = new Set(['string', 'raw-string']);

// Every mqsh2influx field key ends in one of these. Anything else is
// corruption, and it does occur in real data: seven keys in the reference
// database are single-bit flips of the '_' separator (0x5F → 0x1F or 0x7F) and
// one is a valid key with ~40 bytes of binary appended. The separator comes
// from a string literal in the source code, never from the payload, so this
// happened below the application — RAM or the write path, not a publisher.
// The default schema is exempt: v2 wrote user properties as plain, unsuffixed
// string fields, so a missing suffix is normal there.
export const FIELD_SUFFIXES = new Set(['__type', '__string', '__number', '__boolean']);

export function isCorruptFieldKey(key) {
    // Index 0 is legitimate, not a missing base: the JSON key '' flattens to an
    // empty base, so {"":1} really did produce the field keys '__type' and
    // '__number'. v3 writes those as payload.__type / payload.__number, which is
    // what an empty base reconstructs, so only a key with no '__' at all — or
    // one whose trailing suffix is not a type — is corrupt.
    const index = key.lastIndexOf('__');
    return index === -1 || !FIELD_SUFFIXES.has(key.slice(index));
}

// What payload__type a migrated 'string' point should carry, decided from the
// values the target already holds for the same measurement. mqsh2influx wrote
// 'string' for both a quoted JSON string and a bare one, so the source cannot
// answer this; the live bridge's own history for that topic can.
export function resolvePayloadTypeFor(measurement, targetPayloadTypes) {
    const present = targetPayloadTypes.get(measurement);
    const strings = present === undefined
        ? []
        : [...present].filter(type => STRING_PAYLOAD_TYPES.has(type));

    // Exactly one of the two in the target's history: that is what this
    // publisher sends, so the migrated points get the same value.
    if (strings.length === 1) {
        return {value: strings[0], undetermined: false};
    }

    // No target history for the measurement, or both types present. 'raw-string'
    // would be right for the overwhelming majority — 438,417,820 raw-string
    // against 13 string in the reference database — but a guess recorded as a
    // field value is indistinguishable afterwards from one that was known, so
    // these points get no payload__type at all.
    return {value: undefined, undetermined: true};
}

// What a migrated 'string' point's payload__type can be proved to be from the
// stored value alone, with no reference database. Returns undefined when the
// stored value cannot settle it.
//
// mqsh2influx stored the *parsed* payload, falling back to the raw text only
// when JSON.parse threw. So a stored string S came from either the quoted
// payload '"S"', or from the bare payload S with JSON.parse(S) throwing. Where
// JSON.parse(S) succeeds the second is impossible — that payload would have
// been stored as whatever it parsed to, not as S — which leaves the quoted
// form, a genuine JSON string. Verified against every shape in the test table.
export function recoverStringPayloadType(stored) {
    // A zero-byte payload was typed 'empty' rather than 'string', so a stored
    // empty string can only have come from the two-byte payload '""'. This one
    // needs its own branch: JSON.parse('') throws.
    if (stored === '') {
        return 'string';
    }

    try {
        JSON.parse(stored);
        return 'string';
    } catch {
        // Both origins remain possible; only a reference can narrow it further
        return undefined;
    }
}

// Values of the migration_note tag. Points needing both carry them joined by
// '+', so a single tag key covers every combination.
export const NOTE_CORRUPTED = 'corrupted';
export const NOTE_UNDETERMINED_TYPE = 'undetermined_payload_type';

// One entry per --source-schema. `markerField` is a field every point of that
// schema carries, used to count points; the two transforms turn one source
// series into the tags and fields of a v3 point.
export const SCHEMAS = {
    'mqtt-json2influxdb': {
        markerField: 'payload__type',

        transformTags(tags, keepTags = new Set(DEFAULT_KEEP_TAGS)) {
            const outTags = {};
            const seriesFields = {};
            for (const [k, v] of Object.entries(tags)) {
                if (RENAME_TAGS.has(k)) {
                    outTags[RENAME_TAGS.get(k)] = v;
                } else if (keepTags.has(k)) {
                    outTags[k] = v;
                } else {
                    // V1: a former MQTT user property stored as tag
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
                    // V2: plain string user property field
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
        // Only this layout has an ambiguous payload type to resolve: it recorded
        // 'string' for both a quoted JSON string and a bare one. v3's own data
        // already carries the distinction, so the resolve options are refused
        // there rather than running a slow probe whose result is then ignored.
        resolvesPayloadType: true,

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

                // Mqsh2influx recorded 'string' whether the payload was a quoted
                // JSON string or a bare one, because it only ever saw the parsed
                // value. Copying that through would assert as fact something the
                // source cannot answer, so the type is recovered where it can be
                // and left off where it cannot — with or without a reference.
                if (payloadType === 'string') {
                    const stored = values.get('val')?.__string;
                    const recovered = stored === undefined
                        ? undefined
                        : recoverStringPayloadType(stored);

                    if (recovered !== undefined) {
                        // Provable from the stored value alone
                        outType = recovered;
                    } else if (payloadTypeOverride !== undefined && !payloadTypeOverride.undetermined) {
                        // --resolve-payload-type-from-target-db found the topic's
                        // own history in the target, and it is unambiguous
                        outType = payloadTypeOverride.value;
                    } else {
                        // Nothing in the target decides it. Write no
                        // payload__type rather than a plausible guess: the value
                        // itself is still in payload__string, and an absent type
                        // is visibly absent, where a guessed one reads exactly
                        // like a known one. It also keeps these points from
                        // voting in a later --resolve-payload-type-from-target-db run against
                        // this database, which would otherwise take this tool's
                        // own guess as evidence.
                        outType = undefined;
                        notes.push(NOTE_UNDETERMINED_TYPE);
                    }
                }

                if (outType === undefined) {
                    // ProcessKeyValue already wrote its own payload__type while
                    // re-deriving the typed fields above; drop it, or the guess
                    // this branch exists to avoid survives anyway
                    delete fields.payload__type;
                } else {
                    fields.payload__type = outType;
                }
            }

            return {fields, notes};
        },
    },
};
