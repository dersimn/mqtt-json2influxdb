/* eslint quote-props: ["error", "consistent"] */
// Payload shapes beyond the basics: everything JSON can express, everything it
// cannot (which MQTT publishers send anyway), and the places where two
// different payloads collapse onto the same field keys.
//
// Expectations here were taken from the code's actual output and then checked
// against what the line protocol can carry — not written from first principles.

import {Buffer} from 'node:buffer';
import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import processMessage from '../lib/process-message.js';
import processKeyValue from '../lib/process-key-value.js';

const fieldsFor = payload => processMessage('topic', {
    payload: Buffer.isBuffer(payload) ? payload : Buffer.from(payload),
}, 123).fields;

describe('Payloads that are not valid JSON', () => {
    // Every one of these is a bare word a publisher might send. JSON.parse
    // rejects them all, so they become raw-string — including the three that
    // look like JavaScript values but are not JSON ones.
    const tests = [
        {in: 'undefined', string: 'undefined'},
        {in: 'NaN', string: 'NaN'},
        {in: 'Infinity', string: 'Infinity'},
        {in: '-Infinity', string: '-Infinity'},
        {in: 'nul', string: 'nul'},
        {in: 'True', string: 'True'},
        {in: '{"a":1', string: '{"a":1'},
        {in: 'true false', string: 'true false'},
        {in: '  ', string: '  '},
        {in: '\n', string: '\n'},
    ];

    for (const test of tests) {
        it(`${JSON.stringify(test.in)} is a raw string`, () => {
            const fields = fieldsFor(test.in);
            assert.equal(fields.payload__type, 'raw-string');
            assert.equal(fields.payload__string, test.string);
        });
    }

    it('undefined is not confused with an empty payload', () => {
        assert.equal(fieldsFor('undefined').payload__type, 'raw-string');
        assert.equal(fieldsFor('').payload__type, 'empty');
        assert.equal('payload__string' in fieldsFor(''), false);
    });

    it('a bare word still yields the derived boolean, case-insensitively', () => {
        assert.deepStrictEqual(fieldsFor('ON'), {
            'payload__type': 'raw-string',
            'payload__string': 'ON',
            'payload__boolean': true,
            'payload__number': 1,
        });
        assert.deepStrictEqual(fieldsFor('Off'), {
            'payload__type': 'raw-string',
            'payload__string': 'Off',
            'payload__boolean': false,
            'payload__number': 0,
        });
    });

    it('keeps a non-UTF8 payload as a lossy string rather than throwing', () => {
        const fields = fieldsFor(Buffer.from([0xFF, 0xFE, 0x00, 0x41]));
        assert.equal(fields.payload__type, 'raw-string');
        assert.equal(typeof fields.payload__string, 'string');
    });
});

describe('Numbers the line protocol cannot carry', () => {
    // A field value InfluxDB cannot parse fails the *whole* write batch with a
    // 400, and index.js only logs that, so the type is recorded without the
    // value rather than poisoning up to --chunk-size points.
    for (const payload of ['1.7976931348623157e309', '-1e309']) {
        it(`${payload} records the type but omits the value`, () => {
            const fields = fieldsFor(payload);
            assert.equal(fields.payload__type, 'number');
            assert.equal('payload__number' in fields, false);
        });
    }

    it('the same applies to a nested out-of-range number', () => {
        const fields = fieldsFor('{"n":1e309}');
        assert.equal(fields['payload.n__type'], 'number');
        assert.equal('payload.n__number' in fields, false);
        assert.equal(fields.payload__type, 'object');
    });

    it('every emitted __number field is finite', () => {
        for (const value of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN]) {
            const out = processKeyValue(value, 'payload');
            assert.equal(out.payload__type, 'number');
            assert.equal('payload__number' in out, false);
        }
    });

    // These do fit, and must not be mistaken for the case above
    const fits = [
        {in: '0', out: 0},
        // Preserved as negative zero; deepStrictEqual distinguishes it from 0
        {in: '-0', out: -0},
        {in: '1e-400', out: 0}, // Underflows to zero, which is finite
        {in: '1e5', out: 100_000},
        {in: '-7', out: -7},
    ];

    for (const test of fits) {
        it(`${test.in} is kept as ${test.out}`, () => {
            assert.deepStrictEqual(fieldsFor(test.in), {
                'payload__type': 'number',
                'payload__number': test.out,
            });
        });
    }

    it('loses precision above 2^53 without losing the point', () => {
        // Not a bug this code can fix: the field type is a float64
        assert.deepStrictEqual(fieldsFor('9007199254740993'), {
            'payload__type': 'number',
            'payload__number': 9_007_199_254_740_992,
        });
    });
});

describe('Strings that look numeric', () => {
    // ParseFloat is deliberately lenient, so a string payload can carry a
    // __number that does not round-trip. Asserted so a change to the rule is a
    // visible decision rather than a surprise.
    const tests = [
        {
            in: '0x10', type: 'raw-string', number: 0, note: 'parseFloat stops at the x',
        },
        {
            in: '+42', type: 'raw-string', number: 42, note: 'JSON rejects a leading +',
        },
        {
            in: '1,5', type: 'raw-string', number: 1, note: 'a decimal comma truncates',
        },
        {in: '"42"', type: 'string', number: 42},
        {in: '"3.1415"', type: 'string', number: 3.1415},
    ];

    for (const test of tests) {
        it(`${JSON.stringify(test.in)} → ${test.type}, __number ${test.number}${test.note ? ` (${test.note})` : ''}`, () => {
            const fields = fieldsFor(test.in);
            assert.equal(fields.payload__type, test.type);
            assert.equal(fields.payload__number, test.number);
        });
    }

    it('a quoted number keeps both the text and the value', () => {
        assert.deepStrictEqual(fieldsFor('"  42  "'), {
            'payload__type': 'string',
            'payload__string': '  42  ',
            'payload__number': 42,
        });
    });

    it('an unquoted one parses as JSON and keeps no text', () => {
        assert.deepStrictEqual(fieldsFor('  42  '), {
            'payload__type': 'number',
            'payload__number': 42,
        });
    });
});

describe('Quoted versus bare strings', () => {
    // The distinction the mqsh2influx migration cannot recover; asserted here
    // because that migration's correctness is argued from it.
    it('a quoted string is "string", a bare one is "raw-string"', () => {
        assert.equal(fieldsFor('"foo"').payload__type, 'string');
        assert.equal(fieldsFor('foo').payload__type, 'raw-string');
        assert.equal(fieldsFor('"foo"').payload__string, fieldsFor('foo').payload__string);
    });

    it('an empty quoted string is "string" with an empty value, not "empty"', () => {
        // Two bytes, so it misses the zero-length short-circuit. This is the
        // one case the migration can decide without a reference database.
        assert.deepStrictEqual(fieldsFor('""'), {
            'payload__type': 'string',
            'payload__string': '',
        });
        assert.deepStrictEqual(fieldsFor(''), {
            'payload__type': 'empty',
        });
    });

    it('keeps unicode intact in both forms', () => {
        assert.equal(fieldsFor('"ä€🎉"').payload__string, 'ä€🎉');
        assert.equal(fieldsFor('ä€🎉').payload__string, 'ä€🎉');
    });
});

describe('Nested shapes', () => {
    it('records null at any depth', () => {
        assert.deepStrictEqual(fieldsFor('{"a":null}'), {
            'payload.a__type': 'null',
            'payload__type': 'object',
        });
        assert.deepStrictEqual(fieldsFor('[null]'), {
            'payload.0__type': 'null',
            'payload__type': 'array',
        });
    });

    it('drops an empty nested container, keeping only the outer type', () => {
        // Flat leaves {} and [] in place and processKeyValue emits nothing for
        // them, so the key disappears. Nothing is lost that could be written.
        assert.deepStrictEqual(fieldsFor('{"a":{}}'), {'payload__type': 'object'});
        assert.deepStrictEqual(fieldsFor('{"a":[]}'), {'payload__type': 'object'});
    });

    it('flattens arrays of objects and nested arrays by index', () => {
        assert.deepStrictEqual(fieldsFor('[{"a":1},{"a":2}]'), {
            'payload.0.a__type': 'number',
            'payload.0.a__number': 1,
            'payload.1.a__type': 'number',
            'payload.1.a__number': 2,
            'payload__type': 'array',
        });
    });

    it('keeps the last value when JSON repeats a key', () => {
        assert.deepStrictEqual(fieldsFor('{"a":1,"a":2}'), {
            'payload.a__type': 'number',
            'payload.a__number': 2,
            'payload__type': 'object',
        });
    });
});

describe('Field key collisions', () => {
    // Known and unavoidable with a dot-joined flattening scheme. Asserted so
    // the collision is documented rather than discovered in production.
    it('a dotted key and a nested object produce identical fields', () => {
        assert.deepStrictEqual(fieldsFor('{"a.b":1}'), fieldsFor('{"a":{"b":1}}'));
    });

    it('an empty object key yields payload.__type', () => {
        assert.deepStrictEqual(fieldsFor('{"":1}'), {
            'payload.__type': 'number',
            'payload.__number': 1,
            'payload__type': 'object',
        });
    });

    it('a key already containing __ is not re-interpreted', () => {
        assert.deepStrictEqual(fieldsFor('{"a__b":1}'), {
            'payload.a__b__type': 'number',
            'payload.a__b__number': 1,
            'payload__type': 'object',
        });
    });
});
