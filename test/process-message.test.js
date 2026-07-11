/* eslint-env mocha */
/* eslint-disable prefer-arrow-callback, no-unused-vars */
/* eslint mocha/no-mocha-arrows: "error" */
/* eslint quote-props: ["error", "consistent"] */

const {Buffer} = require('node:buffer');
const chai = require('chai');
const processMessage = require('../lib/process-message.js');

const should = chai.should();
const expect = chai.expect;
const assert = chai.assert;

describe('Chai Sanity Test', function () {
    describe('#indexOf()', function () {
        it('should1 return -1 when the value is not present', function () {
            should.equal([1, 2, 3].indexOf(4), -1);
        });
        it('should2 return -1 when the value is not present', function () {
            [1, 2, 3].indexOf(4).should.equal(-1);
        });
    });
});

describe('Process Message', function () {
    describe('Parse simple values', function () {
        const tests = [
            // null
            {
                in: 'null',
                expected: {
                    'payload__type': 'null',
                },
            },

            // boolean
            {
                in: 'true',
                expected: {
                    'payload__type': 'boolean',
                    'payload__boolean': true,
                    'payload__number': 1,
                },
            },
            {
                in: 'false',
                expected: {
                    'payload__type': 'boolean',
                    'payload__boolean': false,
                    'payload__number': 0,
                },
            },

            // number
            {
                in: '42',
                expected: {
                    'payload__type': 'number',
                    'payload__number': 42,
                },
            },
            {
                in: '3.1415',
                expected: {
                    'payload__type': 'number',
                    'payload__number': 3.1415,
                },
            },

            // string
            {
                in: '"foo"',
                expected: {
                    'payload__type': 'string',
                    'payload__string': 'foo',
                },
            },
            {
                in: 'foo',
                expected: {
                    'payload__type': 'raw-string',
                    'payload__string': 'foo',
                },
            },
            {
                in: '',
                expected: {
                    'payload__type': 'empty',
                },
            },

            // number in string
            {
                in: '"42"',
                expected: {
                    'payload__type': 'string',
                    'payload__string': '42',
                    'payload__number': 42,
                },
            },
            {
                in: '"3.1415"',
                expected: {
                    'payload__type': 'string',
                    'payload__string': '3.1415',
                    'payload__number': 3.1415,
                },
            },

            // boolean in string
            {
                in: '"true"',
                expected: {
                    'payload__type': 'string',
                    'payload__string': 'true',
                    'payload__boolean': true,
                    'payload__number': 1,
                },
            },
            {
                in: '"false"',
                expected: {
                    'payload__type': 'string',
                    'payload__string': 'false',
                    'payload__boolean': false,
                    'payload__number': 0,
                },
            },
            {
                in: '" true"',
                expected: {
                    'payload__type': 'string',
                    'payload__string': ' true',
                    'payload__boolean': true,
                    'payload__number': 1,
                },
            },
            {
                in: 'enabled',
                expected: {
                    'payload__type': 'raw-string',
                    'payload__string': 'enabled',
                    'payload__boolean': true,
                    'payload__number': 1,
                },
            },
            {
                in: 'close',
                expected: {
                    'payload__type': 'raw-string',
                    'payload__string': 'close',
                    'payload__boolean': false,
                    'payload__number': 0,
                },
            },
        ];

        for (const test of tests) {
            it(`parses ${String(test.in)} → ${JSON.stringify(test.expected)}`, function () {
                const point = processMessage('topic', {
                    payload: Buffer.from(String(test.in)),
                }, 123);

                expect(point.fields).to.deep.equal(test.expected);
            });
        }
    });

    describe('Parse objects/arrays', function () {
        const tests = [
            // object
            {
                in: {},
                expected: {
                    'payload__type': 'object',
                },
            },
            {
                in: {
                    foo: 'bar',
                },
                expected: {
                    'payload__type': 'object',
                    'payload.foo__type': 'string',
                    'payload.foo__string': 'bar',
                },
            },
            {
                in: {
                    mynull: null,
                },
                expected: {
                    'payload__type': 'object',
                    'payload.mynull__type': 'null',
                },
            },
            {
                in: {
                    foo: {
                        bar: 'baz',
                    },
                },
                expected: {
                    'payload__type': 'object',
                    'payload.foo.bar__type': 'string',
                    'payload.foo.bar__string': 'baz',
                },
            },

            // array
            {
                in: [],
                expected: {
                    'payload__type': 'array',
                },
            },
            {
                in: [
                    1,
                    2,
                    3,
                ],
                expected: {
                    'payload__type': 'array',
                    'payload.0__type': 'number',
                    'payload.1__type': 'number',
                    'payload.2__type': 'number',
                    'payload.0__number': 1,
                    'payload.1__number': 2,
                    'payload.2__number': 3,
                },
            },
            {
                in: [
                    1,
                    null,
                ],
                expected: {
                    'payload__type': 'array',
                    'payload.0__type': 'number',
                    'payload.1__type': 'null',
                    'payload.0__number': 1,
                },
            },
            {
                in: [
                    1,
                    [
                        2,
                        3,
                    ],
                    {
                        foo: 'bar',
                    },
                ],
                expected: {
                    'payload__type': 'array',
                    'payload.0__type': 'number',
                    'payload.1.0__type': 'number',
                    'payload.1.1__type': 'number',
                    'payload.2.foo__type': 'string',
                    'payload.0__number': 1,
                    'payload.1.0__number': 2,
                    'payload.1.1__number': 3,
                    'payload.2.foo__string': 'bar',
                },
            },
        ];

        for (const test of tests) {
            it(`parses ${JSON.stringify(test.in)} → ${JSON.stringify(test.expected)}`, function () {
                const point = processMessage('topic', {
                    payload: Buffer.from(JSON.stringify(test.in)),
                }, 123);

                expect(point.fields).to.deep.equal(test.expected);
            });
        }
    });

    describe('Parse MQTT v5 user properties', function () {
        const tests = [
            // Plain string value
            {
                name: 'single string value',
                userProperties: {
                    foo: 'bar',
                },
                expected: {
                    'payload__type': 'empty',
                    'userproperty.foo__type': 'string',
                    'userproperty.foo__string': 'bar',
                },
            },

            // Numeric string value gets type casted
            {
                name: 'numeric string value',
                userProperties: {
                    count: '42',
                },
                expected: {
                    'payload__type': 'empty',
                    'userproperty.count__type': 'string',
                    'userproperty.count__string': '42',
                    'userproperty.count__number': 42,
                },
            },

            // Boolean-like string value gets type casted
            {
                name: 'boolean-like string value',
                userProperties: {
                    state: 'online',
                },
                expected: {
                    'payload__type': 'empty',
                    'userproperty.state__type': 'string',
                    'userproperty.state__string': 'online',
                    'userproperty.state__boolean': true,
                    'userproperty.state__number': 1,
                },
            },

            // Duplicate key results in an array of values
            {
                name: 'duplicate key (array of values)',
                userProperties: {
                    tag: [
                        'a',
                        '5',
                    ],
                },
                expected: {
                    'payload__type': 'empty',
                    'userproperty.tag.0__type': 'string',
                    'userproperty.tag.0__string': 'a',
                    'userproperty.tag.1__type': 'string',
                    'userproperty.tag.1__string': '5',
                    'userproperty.tag.1__number': 5,
                },
            },

            // Multiple user properties
            {
                name: 'multiple user properties',
                userProperties: {
                    foo: 'bar',
                    baz: 'true',
                },
                expected: {
                    'payload__type': 'empty',
                    'userproperty.foo__type': 'string',
                    'userproperty.foo__string': 'bar',
                    'userproperty.baz__type': 'string',
                    'userproperty.baz__string': 'true',
                    'userproperty.baz__boolean': true,
                    'userproperty.baz__number': 1,
                },
            },

            // Empty user properties object
            {
                name: 'no user properties',
                userProperties: {},
                expected: {
                    'payload__type': 'empty',
                },
            },
        ];

        for (const test of tests) {
            it(`parses ${test.name}`, function () {
                const point = processMessage('topic', {
                    payload: Buffer.from(''),
                    properties: {
                        userProperties: test.userProperties,
                    },
                }, 123);

                expect(point.fields).to.deep.equal(test.expected);
            });
        }

        it('combines user properties with a JSON payload', function () {
            const point = processMessage('topic', {
                payload: Buffer.from(JSON.stringify({foo: 'bar'})),
                properties: {
                    userProperties: {
                        source: 'sensor-1',
                    },
                },
            }, 123);

            expect(point.fields).to.deep.equal({
                'payload__type': 'object',
                'payload.foo__type': 'string',
                'payload.foo__string': 'bar',
                'userproperty.source__type': 'string',
                'userproperty.source__string': 'sensor-1',
            });
        });
    });
});
