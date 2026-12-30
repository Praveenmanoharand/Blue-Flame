const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;
const local = `http://127.0.0.1:${Number(process.env.PIC_BROWSER_PORT || 18191)}`;
const password = 'fixture-password-123';

test.beforeEach(async ({ context }) => {
  // All flows are local; do not send fixture data to an external service.
  await context.route('**/*', route => new URL(route.request().url()).origin === local ? route.continue() : route.abort());
});

async function signup(page, projectName) {
  await page.goto('/admin#/signup');
  await expect(page.locator('#p_signup')).toBeVisible();
  await essentialCookies(page);
  await page.locator('#s_go').click();
  await expect(page.locator('#s_n')).toBeFocused();
  await page.locator('#s_n').fill('Browser Audit');
  await page.locator('#s_e').fill(`audit-${projectName}-${Date.now()}-${Math.random().toString(36).slice(2)}@piccatchy.test`);
  await page.locator('#s_p').fill(password);
  await page.locator('#s_go').click();
  await expect(page.locator('#p_app')).toBeVisible();
}
async function essentialCookies(page) {
  const button = page.getByRole('button', {name:'Essential only'});
  if (await button.isVisible()) await button.click();
}
async function noHorizontalOverflow(page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
}

test('login validation, failed password, keyboard login and single slow submission', async ({ page }) => {
  await page.goto('/admin#/login');
  await expect(page.locator('#p_login')).toBeVisible();
  await essentialCookies(page);
  await page.locator('#l_go').click();
  await expect(page.locator('#l_e')).toBeFocused();
  await page.locator('#l_e').fill('fixture@piccatchy.test');
  await page.locator('#l_p').fill('incorrect-fixture-password');
  await page.locator('#l_go').click();
  await expect(page.locator('#l_m')).toContainText(/incorrect|invalid/i);
  await expect(page.locator('#l_go')).toBeEnabled();
  const offline = route => route.abort('internetdisconnected');
  await page.route('**/api/auth/login', offline);
  await page.locator('#l_go').click();
  await expect(page.locator('#l_m')).toContainText('Could not reach PicCatchy');
  await expect(page.locator('#l_go')).toBeEnabled();
  await page.unroute('**/api/auth/login', offline);
  let submits = 0;
  await page.route('**/api/auth/login', async route => {
    submits++;
    await new Promise(resolve => setTimeout(resolve, 650));
    await route.continue();
  });
  await page.locator('#l_p').fill(password);
  await page.locator('#l_p').press('Enter');
  await expect(page.locator('#l_go')).toBeDisabled();
  await page.locator('#l_p').press('Enter');
  await expect(page.locator('#p_app')).toBeVisible();
  expect(submits).toBe(1);
  await noHorizontalOverflow(page);
});

test('signup, dashboard to landing, back/forward and reduced motion', async ({ page }, info) => {
  await signup(page, info.project.name);
  await page.evaluate(() => { location.hash = '#/app/events'; });
  await expect(page.locator('#v_events')).toBeVisible();
  await page.locator('#ne').click();
  await page.locator('#e_go').click();
  await expect(page.locator('#e_err')).toContainText('Please enter an event name');
  await page.locator('#e_n').fill('Synthetic browser audit event');
  const offlineEvent = route => route.request().method() === 'POST' ? route.abort('internetdisconnected') : route.continue();
  await page.route('**/api/events', offlineEvent);
  await page.locator('#e_go').click();
  await expect(page.locator('#e_err')).toContainText('Could not reach PicCatchy');
  await expect(page.locator('#e_go')).toBeEnabled();
  await expect(page.locator('#e_n')).toHaveValue('Synthetic browser audit event');
  await expect(page.locator('#toast')).not.toHaveClass(/\bon\b/);
  const errorFits = await page.locator('#e_err').evaluate(el => {
    const error=el.getBoundingClientRect(), actions=el.nextElementSibling.getBoundingClientRect();
    return el.scrollHeight <= el.clientHeight+1 && error.bottom <= actions.top+1;
  });
  expect(errorFits).toBe(true);
  await page.unroute('**/api/events', offlineEvent);
  let eventPosts = 0;
  await page.route('**/api/events', async route => {
    if (route.request().method() === 'POST') { eventPosts++; await new Promise(resolve=>setTimeout(resolve,650)); }
    await route.continue();
  });
  // A rapid double action must produce exactly one event POST.
  await page.locator('#e_go').dblclick();
  await expect(page.locator('#mod')).not.toBeVisible();
  await expect(page.locator('#evl')).toContainText('Synthetic browser audit event');
  expect(eventPosts).toBe(1);
  const font = await page.locator('body').evaluate(el => getComputedStyle(el).fontFamily);
  await page.evaluate(() => { location.hash = '#/'; });
  await expect(page.locator('#p_home')).toBeVisible();
  expect(await page.locator('body').evaluate(el => getComputedStyle(el).fontFamily)).toBe(font);
  await expect(page.locator('#p_home')).toHaveClass(/pc-route-enter/);
  await noHorizontalOverflow(page);
  if (page.viewportSize().width <= 760) {
    await page.evaluate(() => window.scrollTo({top:document.documentElement.scrollHeight,behavior:'instant'}));
    const footer=await page.locator('#p_home .ftd').evaluate(el=>({bottom:el.getBoundingClientRect().bottom,viewport:innerHeight,padding:parseFloat(getComputedStyle(el).paddingBottom),bodyPadding:parseFloat(getComputedStyle(document.body).paddingBottom)}));
    expect(footer.bottom).toBeGreaterThanOrEqual(footer.viewport-2);
    expect(footer.padding).toBeGreaterThanOrEqual(84);
    expect(footer.bodyPadding).toBe(0);
  }
  await page.goBack();
  await expect(page.locator('#p_app')).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goForward();
  await expect(page.locator('#p_home')).toBeVisible();
  await expect(page.locator('#p_home')).not.toHaveClass(/pc-route-enter/);
});

test('public links, SEO, responsive layout and automated accessibility scan', async ({ page }, info) => {
  test.setTimeout(180000);
  for (const path of ['/admin#/', '/pricing', '/privacy', '/support', '/guest/privacy', '/admin/download']) {
    const response = await page.goto(path);
    expect(response.status()).toBe(200);
    await essentialCookies(page);
    await expect(page).toHaveTitle(/PicCatchy/i);
    await noHorizontalOverflow(page);
    const results = await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze();
    await info.attach(`axe-${path.replace(/[^a-z]/gi,'-')}`, {body: JSON.stringify(results.violations,null,2), contentType:'application/json'});
    expect.soft(results.violations.map(v => ({id:v.id, impact:v.impact, nodes:v.nodes.map(n=>n.target)})), path).toEqual([]);
  }
  expect((await page.goto('/audit-nonexistent-route')).status()).toBe(404);
  await expect(page).toHaveTitle(/Page Not Found \(404\).*PicCatchy/);
  await expect(page.getByRole('heading', {name: "We couldn't find that page", exact:true})).toBeVisible();
});
