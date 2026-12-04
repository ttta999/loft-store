import { ADMIN, expect, test } from './fixture'

test('campaign draft keeps its private preview when the admin cancels closing the editor', async ({ page }) => {
  await page.goto(ADMIN + '/campaigns')
  await page.getByRole('button', { name: 'Новая рассылка', exact: true }).click()
  const editor = page.getByRole('dialog', { name: 'Редактор рассылки' })
  await editor.locator('input[type=file]').setInputFiles({
    name: 'fixture.png',
    mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9xBhcAAAAASUVORK5CYII=', 'base64'),
  })
  const photo = editor.getByRole('img', { name: 'Фото рассылки' })
  await expect(photo).toHaveAttribute('src', /^blob:/)
  const before = await photo.getAttribute('src')

  page.once('dialog', dialog => dialog.dismiss())
  await editor.getByRole('button', { name: 'Закрыть редактор' }).click()
  await expect(editor).toBeVisible()
  await expect(photo).toHaveAttribute('src', before!)

  page.once('dialog', dialog => dialog.accept())
  await editor.getByRole('button', { name: 'Закрыть редактор' }).click()
  await expect(editor).toHaveCount(0)
})

test('private campaign preview times out and can retry without opening a new tab', async ({ page, harness }) => {
  const id = 'a4d77796-3aee-4518-9d4f-44786a22dcf0'
  harness.db.campaigns = [{ id, status: 'draft', name: 'Private fixture', title: 'Private fixture', message: 'Fixture',
    image_ref: 'private:campaign-media/fixture/photo.png', button_label: 'Open', target_type: 'home', audience_type: 'all',
    content_language: 'ru', version: 1, created_at: new Date().toISOString() }]
  let calls = 0
  await page.route('**/api/privateFile?*', async route => {
    if (++calls === 1) return
    await route.fulfill({ contentType: 'image/png',
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9xBhcAAAAASUVORK5CYII=', 'base64') })
  })
  await page.clock.install()
  await page.goto(ADMIN + '/campaigns')
  await page.getByRole('button', { name: /Private fixture/ }).click()
  await page.getByRole('button', { name: 'Предпросмотр', exact: true }).click()
  await expect.poll(() => calls).toBe(1)
  await page.clock.fastForward(21_000)
  const retry = page.getByRole('button', { name: 'Повторить загрузку файла' })
  await expect(retry).toBeVisible()
  await retry.click()
  await expect(page.getByRole('img', { name: 'Фото рассылки' })).toHaveAttribute('src', /^blob:/)
  await expect(retry).toHaveCount(0)
  expect(page.context().pages()).toHaveLength(1)
})
