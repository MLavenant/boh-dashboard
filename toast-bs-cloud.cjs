/** Cloud entrypoint for Toast BS - uses env secrets + DASHBOARD_PATH. */
'use strict';
require('./toast-bs-update.cjs').main().catch(e => {
  console.error(e);
  process.exit(1);
});
