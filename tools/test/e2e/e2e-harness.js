'use strict';
// tools/test/e2e/e2e-harness.js - compat shim for tier1..3 (removed with them in WP-C3.3). The E2E session, world
// mocks and fixtures (incl. the golden DB2 timing sets) live in tools/test/session.js; new suites import that.

const { createE2ESession, FIXTURES, luaVal, luaStr } = require('../session');

module.exports = { createSession: createE2ESession, FIXTURES, luaVal, luaStr };
