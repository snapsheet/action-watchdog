const { runWatchdog } = require("./watchdog");

(async () => {
  try {
    await runWatchdog();
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
})();
