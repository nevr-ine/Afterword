'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const testsDir = __dirname;
const result = spawnSync(
  process.execPath,
  [
    '--test',
    path.join(testsDir, 'crypto.test.js'),
    path.join(testsDir, 'backend.test.js'),
    path.join(testsDir, 'ui.test.js'),
    path.join(testsDir, 'static-security.test.js')
  ],
  { stdio: 'inherit' }
);

process.exit(result.status === null ? 1 : result.status);
