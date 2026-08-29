const { defineConfig } = require("@playwright/test");

module.exports = defineConfig({
  testDir: "./tests/live",
  workers: 1,
  fullyParallel: false,
  reporter: [["list"], ["html", { outputFolder: "test-results/html", open: "never" }]],
  use: { trace: "retain-on-failure", screenshot: "only-on-failure" },
});
