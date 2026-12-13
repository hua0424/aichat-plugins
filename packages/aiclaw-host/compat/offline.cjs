// pnpm may check registry metadata even during a frozen offline install.
const net = require('node:net');
net.Socket.prototype.connect = function () { throw Error('Network disabled during packaging'); };
