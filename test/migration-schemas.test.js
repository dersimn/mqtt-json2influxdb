/* eslint quote-props: ["error", "consistent"] */
// Unit tests for the migration transforms, driven by fake InfluxDB rows.
//
// The strongest check available is a round trip: take the fields mqsh2influx
// actually wrote for a payload (captured from running its lib/process-message.js
// against that payload), migrate them, and compare with what this tool's
// processMessage writes for the *same* payload. Anything that differs is either
// a migration bug or a deliberate, documented limit.

import {Buffer} from 'node:buffer';
import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import processMessage from '../lib/process-message.js';
import {
    SCHEMAS,
    SOURCE_SCHEMAS,
    DEFAULT_KEEP_TAGS,
    isCorruptFieldKey,
    resolvePayloadTypeFor,
    recoverStringPayloadType,
    NOTE_CORRUPTED,
    NOTE_UNDETERMINED_TYPE,
} from '../lib/migration-schemas.js';

const mqsh = SCHEMAS.mqsh2influx;
const own = SCHEMAS['mqtt-json2influxdb'];

// A row as the influx client hands it over: 'time' plus one property per column
const row = fields => ({time: {getNanoTime: () => '1'}, ...fields});
const migrate = (schema, fields, {tagKeys = [], override} = {}) =>
    schema.transformFields(row(fields), new Set(tagKeys), override);

// What index.js would write for this payload today
const v3FieldsFor = payload => processMessage('topic', {payload: Buffer.from(payload)}, 123).fields;

describe('Source schemas', () => {
    it('every listed schema has an entry with the required shape', () => {
        for (const name of SOURCE_SCHEMAS) {
            const schema = SCHEMAS[name];
            assert.ok(schema, `missing schema ${name}`);
            assert.equal(typeof schema.markerField, 'string');
            assert.equal(typeof schema.transformTags, 'function');
            assert.equal(typeof schema.transformFields, 'function');
        }
    });
});

describe('mqsh2influx → v3: round trip against the live bridge', () => {
    // In:       the MQTT payload
    // stored:   what mqsh2influx wrote for it (its own observed output)
    // override: the --resolve-payload-type-from-target-db decision, where one applies
    const cases = [
        {
            in: 'null',
            stored: {'val__type': 'null', '__payload__type': 'null'},
        },
        {
            in: '',
            stored: {'val__type': 'null', '__payload__type': 'empty'},
        },
        {
            in: 'true',
            stored: {
                'val__type': 'boolean', 'val__boolean': true, 'val__number': 1, '__payload__type': 'boolean',
            },
        },
        {
            in: 'false',
            stored: {
                'val__type': 'boolean', 'val__boolean': false, 'val__number': 0, '__payload__type': 'boolean',
            },
        },
        {
            in: '42',
            stored: {'val__type': 'number', 'val__number': 42, '__payload__type': 'number'},
        },
        {
            in: '3.1415',
            stored: {'val__type': 'number', 'val__number': 3.1415, '__payload__type': 'number'},
        },
        {
            // A bare string: v3 calls it raw-string, mqsh2influx could not
            in: 'foo',
            stored: {'val__type': 'string', 'val__string': 'foo', '__payload__type': 'string'},
            override: {value: 'raw-string', undetermined: false},
        },
        {
            // V3 widened the boolean patterns after the fork, so the migration
            // re-derives them from the stored string instead of copying
            in: 'okay',
            stored: {'val__type': 'string', 'val__string': 'okay', '__payload__type': 'string'},
            override: {value: 'raw-string', undetermined: false},
        },
        {
            in: 'failed',
            stored: {'val__type': 'string', 'val__string': 'failed', '__payload__type': 'string'},
            override: {value: 'raw-string', undetermined: false},
        },
        {
            // Decidable without a reference: a zero-byte payload was typed
            // 'empty', so a stored empty string came from the payload '""'
            in: '""',
            stored: {'val__type': 'string', 'val__string': '', '__payload__type': 'string'},
        },
        {
            // Decidable without a reference: a bare 42 would have been stored
            // as a number, so the payload must have been the quoted form
            in: '"42"',
            stored: {
                'val__type': 'string', 'val__string': '42', 'val__number': 42, '__payload__type': 'string',
            },
        },
        {
            in: '"true"',
            stored: {
                'val__type': 'string', 'val__string': 'true',
                'val__boolean': true, 'val__number': 1, '__payload__type': 'string',
            },
        },
        {
            // A JSON document inside a JSON string: still provably a string
            in: '"{\\"a\\":1}"',
            stored: {'val__type': 'string', 'val__string': '{"a":1}', '__payload__type': 'string'},
        },
        {
            in: '{"a":null}',
            stored: {'a__type': 'null', '__payload__type': 'object'},
        },
        {
            in: '{"a":1}',
            stored: {'a__type': 'number', 'a__number': 1, '__payload__type': 'object'},
        },
        {
            // Val inside an object must not collapse onto payload__*
            in: '{"val":5}',
            stored: {'val__type': 'number', 'val__number': 5, '__payload__type': 'object'},
        },
        {
            in: '{"a":{"b":1}}',
            stored: {'a.b__type': 'number', 'a.b__number': 1, '__payload__type': 'object'},
        },
        {
            in: '[{"a":1},{"a":2}]',
            stored: {
                '0.a__type': 'number', '0.a__number': 1,
                '1.a__type': 'number', '1.a__number': 2,
                '__payload__type': 'array',
            },
        },
        {
            in: '[null]',
            stored: {'0__type': 'null', '__payload__type': 'array'},
        },
        {
            in: '{}',
            stored: {'__payload__type': 'object'},
        },
        {
            // An empty JSON key leaves an empty base; not corruption
            in: '{"":1}',
            stored: {'__type': 'number', '__number': 1, '__payload__type': 'object'},
        },
    ];

    for (const test of cases) {
        it(`${JSON.stringify(test.in)} migrates to exactly what v3 writes`, () => {
            const {fields, notes} = migrate(mqsh, test.stored, {override: test.override});
            assert.deepStrictEqual(fields, v3FieldsFor(test.in));
            assert.deepStrictEqual(notes, []);
        });
    }
});

describe('mqsh2influx → v3: the payload type decision', () => {
    const storedString = {'val__type': 'string', 'val__string': 'foo', '__payload__type': 'string'};

    it('writes no type when nothing decides it, with or without the flag', () => {
        // Without --resolve-payload-type-from-target-db there is no reference at
        // all, and 'foo' is not recoverable from the stored value: copying the
        // source's 'string' through would assert something unknowable
        const {fields, notes} = migrate(mqsh, storedString);
        assert.ok(!('payload__type' in fields));
        assert.equal(fields.payload__string, 'foo');
        assert.deepStrictEqual(notes, [NOTE_UNDETERMINED_TYPE]);
    });

    it('recovers a provable type without any reference', () => {
        const stored = {
            'val__type': 'string', 'val__string': '42', 'val__number': 42, '__payload__type': 'string',
        };
        const {fields, notes} = migrate(mqsh, stored);
        assert.equal(fields.payload__type, 'string');
        assert.deepStrictEqual(notes, []);
    });

    it('prefers the proof over a reference that disagrees', () => {
        const stored = {
            'val__type': 'string', 'val__string': '42', 'val__number': 42, '__payload__type': 'string',
        };
        const {fields, notes} = migrate(mqsh, stored, {override: {value: 'raw-string', undetermined: false}});
        assert.equal(fields.payload__type, 'string', 'a proof outranks the topic history');
        assert.deepStrictEqual(notes, []);
    });

    it('substitutes a decisive override without a note', () => {
        const {fields, notes} = migrate(mqsh, storedString, {override: {value: 'raw-string', undetermined: false}});
        assert.equal(fields.payload__type, 'raw-string');
        assert.deepStrictEqual(notes, []);
    });

    it('omits payload__type entirely when nothing decides it', () => {
        const {fields, notes} = migrate(mqsh, storedString, {override: {value: undefined, undetermined: true}});
        assert.ok(!('payload__type' in fields), 'no guessed type may be written');
        assert.deepStrictEqual(notes, [NOTE_UNDETERMINED_TYPE]);
    });

    it('keeps the value itself when the type is undetermined', () => {
        // The point still has to carry its payload, or the migration loses data
        const {fields} = migrate(mqsh, storedString, {override: {value: undefined, undetermined: true}});
        assert.equal(fields.payload__string, 'foo');
        assert.ok(Object.keys(fields).length > 0, 'a point with no fields cannot be written');
    });

    it('re-derives the other typed fields even when the type is undetermined', () => {
        const stored = {'val__type': 'string', 'val__string': 'okay', '__payload__type': 'string'};
        const {fields} = migrate(mqsh, stored, {override: {value: undefined, undetermined: true}});
        assert.ok(!('payload__type' in fields));
        assert.equal(fields.payload__string, 'okay');
        assert.equal(fields.payload__boolean, true);
        assert.equal(fields.payload__number, 1);
    });

    it('leaves an empty stored string as "string" even when told otherwise', () => {
        const stored = {'val__type': 'string', 'val__string': '', '__payload__type': 'string'};
        const {fields, notes} = migrate(mqsh, stored, {override: {value: undefined, undetermined: true}});
        assert.equal(fields.payload__type, 'string');
        assert.equal(fields.payload__string, '');
        assert.deepStrictEqual(notes, [], 'a decidable case must not be flagged');
    });

    it('never touches a non-string payload type', () => {
        for (const type of ['number', 'boolean', 'object', 'array', 'null', 'empty']) {
            const {fields} = migrate(mqsh, {'__payload__type': type}, {override: {value: undefined, undetermined: true}});
            assert.equal(fields.payload__type, type, `${type} must survive an undetermined override`);
        }
    });
});

describe('mqsh2influx → v3: corrupt field keys', () => {
    it('namespaces a corrupt key and flags the point', () => {
        const stored = {
            'val__type': 'number', 'val__number': 1, 'val__nu-ber': 7, '__payload__type': 'number',
        };
        const {fields, notes} = migrate(mqsh, stored);
        assert.equal(fields['payload.val__nu-ber'], 7);
        assert.deepStrictEqual(notes, [NOTE_CORRUPTED]);
        // The sound fields still migrate
        assert.equal(fields.payload__number, 1);
    });

    it('flags a key whose suffix carries trailing junk', () => {
        const stored = {'name__string\u0003\u0000': 'x', '__payload__type': 'object'};
        const {notes} = migrate(mqsh, stored);
        assert.deepStrictEqual(notes, [NOTE_CORRUPTED]);
    });

    it('reports one note however many corrupt keys a row carries', () => {
        const stored = {'a__numbe2': 1, 'b__st2ing': 'x', '__payload__type': 'object'};
        const {notes} = migrate(mqsh, stored);
        assert.deepStrictEqual([...new Set(notes)], [NOTE_CORRUPTED]);
    });

    it('does not flag an empty base', () => {
        const {notes} = migrate(mqsh, {'__type': 'number', '__number': 1, '__payload__type': 'object'});
        assert.deepStrictEqual(notes, []);
    });

    describe('isCorruptFieldKey', () => {
        const corrupt = [
            'val__nu-ber',
            'a__st2ing',
            'b__numbe2',
            'c__ty0e',
            'd__4ype',
            'e__str)ng',
            'f__n5mber',
            'g__3tring',
            'browser.version_\u001Fstring',
            'color.saturation\u001F_number',
            'name__string\u0003',
            'plain',
            '',
        ];
        const sound = ['val__type',
            'val__string',
            'val__number',
            'val__boolean',
            '__type',
            '__number',
            'a.b__type',
            '0.a__number',
            'a__b__string',
            '__payload__type'];

        for (const key of corrupt) {
            it(`${JSON.stringify(key)} is corrupt`, () => {
                assert.equal(isCorruptFieldKey(key), true);
            });
        }

        for (const key of sound) {
            it(`${JSON.stringify(key)} is sound`, () => {
                assert.equal(isCorruptFieldKey(key), false);
            });
        }
    });
});

describe('mqsh2influx → v3: tags', () => {
    it('drops retain and valid_timestamp, keeps anything else', () => {
        const {outTags, seriesFields} = mqsh.transformTags({
            retain: 'false',
            valid_timestamp: 'true',
            room: 'kitchen',
        });
        assert.deepStrictEqual(outTags, {room: 'kitchen'});
        assert.deepStrictEqual(seriesFields, {});
    });

    it('skips broker retained-state dumps and only those', () => {
        assert.equal(mqsh.skipSeries({retain: 'true'}), true);
        assert.equal(mqsh.skipSeries({retain: 'false'}), false);
        assert.equal(mqsh.skipSeries({}), false);
    });
});

describe('mqtt-json2influxdb → v3', () => {
    it('v1: renames the two reserved tags', () => {
        const {outTags} = own.transformTags(
            {'$RETAIN': 'true', '$BROKER_URL': 'mqtt://broker'},
            new Set(DEFAULT_KEEP_TAGS),
        );
        assert.deepStrictEqual(outTags, {'mqtt.retain': 'true', 'mqtt.url': 'mqtt://broker'});
    });

    it('v1: turns an unknown tag into typed user-property fields', () => {
        const {outTags, seriesFields} = own.transformTags({sender: '42'}, new Set(DEFAULT_KEEP_TAGS));
        assert.deepStrictEqual(outTags, {});
        assert.deepStrictEqual(seriesFields, {
            'userproperty.sender__type': 'string',
            'userproperty.sender__string': '42',
            'userproperty.sender__number': 42,
        });
    });

    it('--keep-tag keeps a tag that would otherwise become a field', () => {
        const keep = new Set([...DEFAULT_KEEP_TAGS, 'room']);
        const {outTags, seriesFields} = own.transformTags({room: 'kitchen'}, keep);
        assert.deepStrictEqual(outTags, {room: 'kitchen'});
        assert.deepStrictEqual(seriesFields, {});
    });

    it('keeps the v3 tags as tags', () => {
        const tags = {
            'mqtt.retain': 'false', 'mqtt.qos': '0', 'mqtt.dup': 'false', 'mqtt.url': 'mqtt://b',
        };
        const {outTags, seriesFields} = own.transformTags(tags, new Set(DEFAULT_KEEP_TAGS));
        assert.deepStrictEqual(outTags, tags);
        assert.deepStrictEqual(seriesFields, {});
    });

    it('v2: expands a plain user-property field', () => {
        const {fields, notes} = migrate(own, {'userproperty.sender': 'on', 'payload__type': 'number', 'payload__number': 1});
        assert.deepStrictEqual(fields, {
            'userproperty.sender__type': 'string',
            'userproperty.sender__string': 'on',
            'userproperty.sender__boolean': true,
            'userproperty.sender__number': 1,
            'payload__type': 'number',
            'payload__number': 1,
        });
        assert.deepStrictEqual(notes, []);
    });

    it('v3: passes an already-current point through unchanged', () => {
        // Re-running the migration over its own output must be a no-op
        const fields = v3FieldsFor('{"a":1}');
        assert.deepStrictEqual(migrate(own, fields).fields, fields);
    });

    it('v3: leaves an already-typed user property alone', () => {
        const fields = {'userproperty.x__type': 'string', 'userproperty.x__string': 'y', 'payload__type': 'empty'};
        assert.deepStrictEqual(migrate(own, fields).fields, fields);
    });

    it('drops tag columns and null fields from the row', () => {
        const {fields} = migrate(
            own,
            {
                'mqtt.retain': 'false', 'payload__type': 'number', 'payload__number': 1, 'payload__string': null,
            },
            {tagKeys: ['mqtt.retain']},
        );
        assert.deepStrictEqual(fields, {'payload__type': 'number', 'payload__number': 1});
    });
});

describe('recoverStringPayloadType', () => {
    // Provable: a bare payload of this text would have parsed to something else,
    // so it must have arrived quoted
    const provable = ['42',
        '-3.5',
        '1e309',
        'true',
        'false',
        'null',
        '{"a":1}',
        '[1,2]',
        '"foo"',
        '{}',
        '[]',
        ''];
    // Ambiguous: JSON.parse throws on these, so the payload could have been
    // either the bare text or its quoted form
    const ambiguous = ['foo',
        'okay',
        'failed',
        ' ',
        '4 2',
        '{a:1}',
        '0x10',
        '+42',
        '1,5',
        'undefined',
        'NaN'];

    for (const stored of provable) {
        it(`${JSON.stringify(stored)} is provably a JSON string`, () => {
            assert.equal(recoverStringPayloadType(stored), 'string');
        });
    }

    for (const stored of ambiguous) {
        it(`${JSON.stringify(stored)} cannot be decided from the value alone`, () => {
            assert.equal(recoverStringPayloadType(stored), undefined);
        });
    }
});

describe('resolvePayloadTypeFor', () => {
    const target = new Map([
        ['only-raw', new Set(['raw-string'])],
        ['only-quoted', new Set(['string'])],
        ['both', new Set(['string', 'raw-string'])],
        ['no-strings', new Set(['number', 'object'])],
        ['raw-plus-others', new Set(['raw-string', 'number', 'empty'])],
    ]);

    const expectations = [
        ['only-raw', {value: 'raw-string', undetermined: false}],
        ['only-quoted', {value: 'string', undetermined: false}],
        ['raw-plus-others', {value: 'raw-string', undetermined: false}],
        ['both', {value: undefined, undetermined: true}],
        ['no-strings', {value: undefined, undetermined: true}],
        ['absent-from-target', {value: undefined, undetermined: true}],
    ];

    for (const [measurement, expected] of expectations) {
        it(`${measurement} → ${expected.undetermined ? 'undetermined' : expected.value}`, () => {
            assert.deepStrictEqual(resolvePayloadTypeFor(measurement, target), expected);
        });
    }

    it('decides nothing from an empty reference', () => {
        assert.deepStrictEqual(
            resolvePayloadTypeFor('anything', new Map()),
            {value: undefined, undetermined: true},
        );
    });
});
