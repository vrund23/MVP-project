// Preload only in the CLI tests. Ignore local .env files and keep the test API
// on loopback even when the normal server would listen on every interface.
require('dotenv').config = () => ({ parsed: {} });

if (process.env.PORT === '0') {
  const { application } = require('express');
  const listen = application.listen;
  application.listen = function (port) {
    return listen.call(this, port, '127.0.0.1');
  };
}
