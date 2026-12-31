const {test,expect}=require('@playwright/test');
const origin=`http://127.0.0.1:${Number(process.env.PIC_BROWSER_PORT||18191)}`;
test('SFTP search shows only documented models and hosted setup remains disabled',async({page,context})=>{
 await context.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
 await page.goto('/camera-compatibility');const publicList=page.locator('#pc-sftp-public-list');await expect(publicList).toContainText('Sony A7 V');await publicList.getByRole('searchbox').fill('Canon R5');await expect(publicList).toContainText('No documented direct SFTP match');await publicList.getByRole('searchbox').fill('ILCE-7M5');await expect(publicList).toContainText('Sony A7 V');await expect(publicList).not.toContainText('Sony A9 III');
 await page.goto('/admin#/login');const essential=page.getByRole('button',{name:'Essential only'});if(await essential.isVisible())await essential.click();
 await page.locator('#l_e').fill('fixture@piccatchy.test');await page.locator('#l_p').fill('fixture-password-123');await page.locator('#l_go').click();await expect(page.locator('#p_app')).toBeVisible();await page.evaluate(()=>{location.hash='#/app/connect';});await expect(page.locator('#v_connect')).toBeVisible();
 await page.locator('#pc-sftp-title').click();const list=page.locator('#pc-sftp-model-list');await list.getByRole('searchbox').fill('Sony A9 III');await expect(list).toContainText('Sony A9 III');await expect(list).not.toContainText('Sony A7 V');await page.locator('#pc-sftp-check').click();await expect(page.locator('#pc-sftp-info')).toContainText('Direct cloud is not enabled');await expect(page.getByRole('button',{name:'Generate connection details'})).toHaveCount(0);await expect(page.locator('#cx')).toBeVisible();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
});
