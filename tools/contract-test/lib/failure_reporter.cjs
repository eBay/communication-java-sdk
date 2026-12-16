module.exports = async function* failureReporter(events) {
  for await (const event of events) {
    if (event.type === 'test:fail') {
      const error = event.data.details?.error;
      yield `FAIL ${event.data.name}\n${error?.stack || error || ''}\n`;
    }
  }
};
