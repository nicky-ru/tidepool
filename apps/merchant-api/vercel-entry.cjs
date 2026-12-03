'use strict';
const mod = require('./dist/serverless.cjs');
module.exports = mod.default ?? mod;
