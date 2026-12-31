const {test,expect}=require('@playwright/test');
const origin=`http://127.0.0.1:${Number(process.env.PIC_BROWSER_PORT||18191)}`;
test('USB camera capability and cancellation preserve the existing camera wizard',async({page,context})=>{
  await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  await page.addInitScript(()=>{
    // Only a synthetic browser chooser; never open a real attached camera.
    Object.defineProperty(navigator,'usb',{configurable:true,value:{requestDevice:async options=>{
      window.__usbFilters=options.filters;throw new DOMException('No selection','NotFoundError');
    },addEventListener(){}}});
  });
  await page.goto('/admin#/login');
  const essential=page.getByRole('button',{name:'Essential only'});if(await essential.isVisible())await essential.click();
  await page.locator('#l_e').fill('fixture@piccatchy.test');await page.locator('#l_p').fill('fixture-password-123');await page.locator('#l_go').click();
  await expect(page.locator('#p_app')).toBeVisible();await page.evaluate(()=>{location.hash='#/app/connect';});
  await expect(page.locator('#v_connect')).toBeVisible();await page.locator('#pc-usb-title').click();await expect(page.locator('#pc-usb-check')).toBeVisible();await expect(page.locator('#pc-usb-check')).toBeEnabled();
  await page.locator('#pc-usb-check').click();await expect(page.locator('#pc-usb-status')).toContainText('No camera selected');
  await expect(page.locator('#pc-usb-check')).toBeEnabled();await expect(page.locator('#cx')).toBeVisible();
  expect(await page.evaluate(()=>window.__usbFilters)).toEqual([{classCode:6,subclassCode:1,protocolCode:1}]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await page.evaluate(()=>{location.hash='#/app/overview';});await expect(page.locator('#v_connect')).toBeHidden();
  await page.evaluate(()=>{location.hash='#/app/connect';});await expect(page.locator('#pc-usb-status')).toContainText('Ready');
});
