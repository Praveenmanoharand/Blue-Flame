const { defineConfig, devices } = require('@playwright/test');
module.exports = defineConfig({
  testDir: './test/browser', workers: 1, timeout: 60000,
  use: { baseURL: 'http://127.0.0.1:18191', trace: 'retain-on-failure', serviceWorkers: 'block' },
  webServer: { command: 'node test/browser-fixture.js', url: 'http://127.0.0.1:18191/api/health', reuseExistingServer: false, timeout: 60000 },
  projects: process.env.PIC_FULL_BROWSER_MATRIX === '1' ? [
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
    { name: 'mobile-webkit', use: { ...devices['iPhone 13'] } }
  ] : [
    { name: 'chrome', use: { ...devices['Desktop Chrome'], channel: 'chrome' } },
    { name: 'edge', use: { ...devices['Desktop Edge'], channel: 'msedge' } },
    { name: 'mobile-chrome', use: { ...devices['Pixel 7'], channel: 'chrome' } },
    { name: 'tablet-chrome', use: { ...devices['iPad Mini'], browserName: 'chromium', channel: 'chrome' } }
  ]
});
