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
