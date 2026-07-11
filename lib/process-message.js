const Influx = require('influx');
const flatten = require('flat');
const processKeyValue = require('./process-key-value.js');

function processMessage(topic, packet, receiveTimestamp, staticTags) {
    const point = {};
    point.measurement = Influx.escape.measurement(topic);
    point.timestamp = receiveTimestamp;
    point.tags = {
        'mqtt.retain': packet.retain,
        'mqtt.qos': packet.qos,
        'mqtt.dup': packet.dup,
        ...staticTags,
    };

    if (packet.payload.length === 0) {
        // Empty Message
        point.fields = {
            payload__type: 'empty',
        };
    } else {
        // Try parsing
        try {
            const message = JSON.parse(packet.payload);

            if (typeof message === 'object' && message !== null) {
                const flatMessage = flatten(message);
                let fieldSet = {};

                // Provide type casted versions
                for (const key of Object.keys(flatMessage)) {
                    fieldSet = {
                        ...fieldSet,
                        ...processKeyValue(flatMessage[key], 'payload.' + key),
                    };
                }

                point.fields = fieldSet;
                point.fields.payload__type = Array.isArray(message) ? 'array' : 'object';
            } else {
                point.fields = processKeyValue(message, 'payload');
            }
        } catch {
            try {
                const message = String(packet.payload);

                point.fields = processKeyValue(message, 'payload');
                point.fields.payload__type = 'raw-string';
            } catch {
                throw new Error('Unable to parse MQTT payload.');
            }
        }
    }

    // Add MQTT v5 user properties
    for (const [key, value] of Object.entries(packet?.properties?.userProperties ?? {})) {
        // A user property key may appear multiple times, in which case mqtt.js
        // returns an array of string values; otherwise it is a single string.
        if (Array.isArray(value)) {
            for (const [index, item] of value.entries()) {
                Object.assign(point.fields, processKeyValue(item, `userproperty.${key}.${index}`));
            }
        } else {
            Object.assign(point.fields, processKeyValue(value, `userproperty.${key}`));
        }
    }

    return point;
}

module.exports = processMessage;
