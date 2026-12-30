const { defineConfig, devices } = require('@playwright/test');
const port = Number(process.env.PIC_BROWSER_PORT || 18191);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid PIC_BROWSER_PORT');
const origin = `http://127.0.0.1:${port}`;
module.exports = defineConfig({
  testDir: './test/browser', workers: 1, timeout: 60000,
  use: { baseURL: origin, trace: 'retain-on-failure', serviceWorkers: 'block' },
  webServer: { command: 'node test/browser-fixture.js', url: origin+'/api/health', reuseExistingServer: false, timeout: 60000, env:{PIC_BROWSER_PORT:String(port)} },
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
