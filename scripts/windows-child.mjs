// Windows doesn't forward POSIX signals. Losing the launcher (also on window
// close) should invoke the Hub/console's own shutdown handler, not kill by port.
process.once('disconnect', () => {
  if (!process.emit('SIGINT')) process.exit(0);
  setTimeout(() => process.exit(1), 5000).unref();
});
