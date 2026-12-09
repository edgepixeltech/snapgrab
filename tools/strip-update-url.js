// Removes gecko.update_url from a manifest.json (addons.mozilla.org listed versions may not have one).
// Usage: node tools/strip-update-url.js path/to/manifest.json
'use strict';
const fs = require('fs');
const file = process.argv[2];
const m = JSON.parse(fs.readFileSync(file, 'utf8'));
delete m.browser_specific_settings?.gecko?.update_url;
fs.writeFileSync(file, JSON.stringify(m, null, 2) + '\n');
