const { EventEmitter } = require('events');

const eventBus = new EventEmitter();
eventBus.setMaxListeners(100);

function emitDashboardEvent(type, payload = {}) {
  eventBus.emit('dashboard', {
    type,
    payload,
    timestamp: new Date().toISOString(),
  });
}

module.exports = {
  eventBus,
  emitDashboardEvent,
};
