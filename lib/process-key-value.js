function processKeyValue(value, key = '') {
    const tmp = {};

    if (typeof value === 'boolean') {
        tmp[key + '__type'] = 'boolean';
        tmp[key + '__boolean'] = value;
        tmp[key + '__number'] = value ? 1 : 0;
    } else if (typeof value === 'string') {
        tmp[key + '__type'] = 'string';
        tmp[key + '__string'] = value;

        if (/^\s*(true|on(line)?|enabled?|ok(ay)?|yes|open)\s*$/.test(value.toLowerCase())) {
            tmp[key + '__boolean'] = true;
            tmp[key + '__number'] = 1;
        }

        if (/^\s*(false|off(line)?|disabled?|fail(ed)?|error|no|closed?)\s*$/.test(value.toLowerCase())) {
            tmp[key + '__boolean'] = false;
            tmp[key + '__number'] = 0;
        }

        const numericValue = Number.parseFloat(value);
        if (Number.isFinite(numericValue)) {
            tmp[key + '__number'] = numericValue;
        }
    } else if (typeof value === 'number') {
        tmp[key + '__type'] = 'number';

        // JSON.parse turns an out-of-range literal such as 1e309 into ±Infinity,
        // which the line protocol cannot express. InfluxDB rejects the whole
        // batch with a 400 and index.js only logs the failure, so a single such
        // message would discard every point buffered alongside it — up to
        // --chunk-size, 5000 by default. Keep the type and drop the value, the
        // same way the string branch above omits a non-finite parseFloat result.
        if (Number.isFinite(value)) {
            tmp[key + '__number'] = value;
        }
    } else if (value === null) {
        tmp[key + '__type'] = 'null';
    }

    return tmp;
}

export default processKeyValue;
