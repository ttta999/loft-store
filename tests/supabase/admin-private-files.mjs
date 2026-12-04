import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { localAuth, sql } from './session-fixture.mjs'

const lab = await localAuth()
const { owner, url, anonKey, serviceKey, client, account, enroll } = lab
assert.equal(url, 'http://127.0.0.1:56421')
assert.equal(sql("select count(*) from cron.job where active and jobname like 'loft-%'"), '0')
const adminRoot = process.env.LOFT_ADMIN_ROOT
assert.ok(adminRoot)
const { default: handler } = await import(pathToFileURL(resolve(adminRoot, 'api/privateFile.ts')))
const { default: store } = await import('../../api/store.ts')
const { issueSession, sessionHash } = await import('../../server/auth.ts')
Object.assign(process.env, {
  SUPABASE_URL: url, VITE_SUPABASE_URL: url, SUPABASE_SECRET_KEY: serviceKey,
  VITE_SUPABASE_PUBLISHABLE_KEY: anonKey,
  TELEGRAM_BOT_TOKEN: randomBytes(32).toString('hex'),
})

const server = createServer((req, res) => void handler(req, res))
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const endpoint = `http://127.0.0.1:${server.address().port}/api/privateFile`
const originalFetch = globalThis.fetch
let order, refund, foreignOrder, campaign, request
const buyer = String(randomInt(920000000, 929999999))
const other = String(randomInt(930000000, 939999999))
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9xBhcAAAAASUVORK5CYII=', 'base64')
const prefix = randomUUID()
const path = `${buyer}/${prefix}.png`
const enforceStorage = enabled => sql(`update private.store_admin_private_storage_config set enforced=${enabled}`)
const deactivateSessions = () => sql('update private.store_admin_session_config set enforced_at=null')
const access = async api => (await api.auth.getSession()).data.session.access_token
const sessionId = token => JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).session_id

async function upload(api, bucket, key, bits, mime = 'image/png') {
  const { error } = await api.storage.from(bucket).upload(key, new Blob([bits], { type: mime }), { upsert: false })
  assert.ok(!error, `Synthetic upload to ${bucket}: ${error?.message ?? ''}`)
}
async function requestFile(token, kind, id, extra = '') {
  return fetch(`${endpoint}?kind=${kind}&id=${id}${extra}`, {
    headers: token ? { Authorization: 'Bearer ' + token } : undefined,
  })
}
async function file(token, kind, id, extra, expected = png) {
  const response = await requestFile(token, kind, id, extra)
  assert.equal(response.status, 200, kind)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('cdn-cache-control'), 'private, no-store')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(response.headers.get('location'), null)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected)
}
async function storefront(token) {
  let payload
  await store({ method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: { action: 'requests' } }, {
    setHeader() {}, status(code) { assert.equal(code, 200); return this }, json(value) { payload = value },
  })
  return payload
}

try {
  assert.equal(sql('select enforced from private.store_admin_private_storage_config'), 'f')
  assert.equal(sql('select enforced_at is null from private.store_admin_session_config'), 't')
  const admin = await account()
  const approved = await enroll(admin.api)
  const approval = sql(`select private.store_approve_admin('${admin.id}','${approved.factorId}')`)
  sql(`select private.store_activate_admin('${admin.id}','${approval}')`)
  const token = await access(admin.api)
  const aal1 = client()
  assert.ok(!(await aal1.auth.signInWithPassword({ email: admin.email, password: admin.password })).error)
  const wrongAdmin = await account()
  const firstFactor = await enroll(wrongAdmin.api)
  const wrongApproval = sql(`select private.store_approve_admin('${wrongAdmin.id}','${firstFactor.factorId}')`)
  sql(`select private.store_activate_admin('${wrongAdmin.id}','${wrongApproval}')`)
  await enroll(wrongAdmin.api)
  const buyerAuth = await account()

  await upload(owner, 'payment-screenshots', path, png)
  await upload(owner, 'china-requests', path, png)
  const old = await admin.api.storage.from('payment-screenshots').createSignedUrl(path, 86400)
  assert.ok(old.data?.signedUrl)

  request = sql(`insert into public.china_requests(user_id,product_name,link,status,image_url)
    values('${buyer}','Private file fixture','https://fixture.example.test','На оценке','private:china-requests/${path}') returning id`)
  order = sql(`insert into public.orders(user_id,client_name,client_phone,status,total_price_usd,items,payment_screenshot_url)
    values('${buyer}','Fixture','000000000','Отменён',1,'[{"isSpecialOrder":true,"specialRequestId":"${request}"}]',
    'private:payment-screenshots/${path}') returning id`)
  foreignOrder = sql(`insert into public.orders(user_id,client_name,client_phone,status,total_price_usd,items)
    values('${other}','Fixture','000000000','Отменён',1,'[{"isSpecialOrder":true,"specialRequestId":"${request}"}]') returning id`)
  refund = sql(`insert into public.refunds(order_id,user_id,status,amount,currency,assigned_to)
    values(${order},'${buyer}','Ожидает возврата',1,'USD','${admin.id}') returning id`)

  assert.equal((await requestFile(null, 'receipt', order)).status, 401)
  for (const api of [aal1, wrongAdmin.api, buyerAuth.api]) {
    assert.equal((await requestFile(await access(api), 'receipt', order)).status, 403)
  }
  assert.equal((await requestFile(token, 'receipt', order, '&path=foreign')).status, 400)
  assert.equal((await requestFile(token, 'receipt', order, '&id=42')).status, 400)
  assert.equal((await requestFile(token, 'order-photo', order, '&item=-1')).status, 400)
  assert.equal((await requestFile(token, 'receipt', foreignOrder)).status, 404)
  assert.equal((await requestFile(token, 'order-photo', foreignOrder, '&item=0')).status, 404)
  let privilegedReads = 0
  globalThis.fetch = async (target, options) => {
    if (String(target).startsWith(url + '/storage/v1/object/authenticated/')) privilegedReads++
    return originalFetch(target, options)
  }
  try {
    // All rows and object references in this test are synthetic.
    sql(`update public.orders set payment_screenshot_url='private:payment-screenshots/${other}/fixture.png' where id=${order}`)
    assert.equal((await requestFile(token, 'receipt', order)).status, 404)
    sql(`update public.orders set payment_screenshot_url='private:payment-screenshots/${buyer}/${foreignOrder}/fixture.png' where id=${order}`)
    assert.equal((await requestFile(token, 'receipt', order)).status, 404)
    sql(`update public.orders set payment_screenshot_url='private:payment-screenshots/${path}' where id=${order}`)
    sql(`update public.china_requests set image_url='private:china-requests/${other}/fixture.png' where id=${request}`)
    assert.equal((await requestFile(token, 'request', request)).status, 404)
    assert.equal((await requestFile(token, 'order-photo', order, '&item=0')).status, 404)
    sql(`update public.china_requests set image_url='private:china-requests/${path}' where id=${request}`)
    assert.equal(privilegedReads, 0)
    sql(`update public.orders set items=jsonb_set(items,'{0,image}',to_jsonb('private:china-requests/${other}/fixture.png'::text)) where id=${order}`)
    await file(token, 'order-photo', order, '&item=0')
    assert.equal(privilegedReads, 1)
  } finally { globalThis.fetch = originalFetch }
  console.log('PASS record/file ownership checked before privileged Storage and linked request is authoritative')
  await file(token, 'receipt', order)
  console.log('PASS old policy staging, actual key, per-record resolution, denied AAL1, buyer and unapproved TOTP')

  enforceStorage(true)
  for (const bucket of ['payment-screenshots', 'china-requests']) {
    assert.ok((await admin.api.storage.from(bucket).createSignedUrl(path, 86400)).error)
    const batch = await admin.api.storage.from(bucket).createSignedUrls([path], 86400)
    assert.ok(batch.error || (batch.data?.length === 1 && batch.data.every(entry => entry.error && !entry.signedUrl)))
    assert.ok((await admin.api.storage.from(bucket).download(path)).error)
    assert.deepEqual((await admin.api.storage.from(bucket).list(buyer)).data, [])
  }
  const oldFile = await fetch(old.data.signedUrl)
  assert.equal(oldFile.status, 200)
  assert.deepEqual(Buffer.from(await oldFile.arrayBuffer()), png)
  await Promise.all([file(token, 'receipt', order), file(token, 'request', request), file(token, 'order-photo', order, '&item=0')])

  const campaignPath = `${randomUUID()}/${randomUUID()}.png`
  await upload(admin.api, 'campaign-media', campaignPath, png)
  campaign = sql(`insert into public.campaigns(name,title,message,button_label,target_type,audience_type,created_by,image_ref)
    values('Fixture','Fixture','Fixture','Open','home','all','${admin.id}','private:campaign-media/${campaignPath}') returning id`)
  await file(token, 'campaign', campaign)
  assert.ok((await admin.api.storage.from('campaign-media').createSignedUrl(campaignPath, 60)).error)
  const nextPath = `${randomUUID()}/${randomUUID()}.png`
  assert.ok((await admin.api.storage.from('campaign-media').createSignedUploadUrl(nextPath)).error)
  assert.ok(!(await admin.api.storage.from('campaign-media').update(campaignPath, new Blob([png], { type: 'image/png' }))).error)
  assert.ok((await admin.api.storage.from('campaign-media').copy(campaignPath, nextPath, { destinationBucket: 'product-images' })).error)
  assert.ok((await admin.api.storage.from('campaign-media').move(campaignPath, nextPath, { destinationBucket: 'product-images' })).error)
  const publicVariant = new URL(owner.storage.from('campaign-media').getPublicUrl(campaignPath).data.publicUrl)
  assert.ok(!(await fetch(publicVariant)).ok)
  await file(token, 'campaign', campaign)
  const trackedOperation = sql(`begin;
    set local role authenticated;
    set local request.jwt.claims to '${Buffer.from(token.split('.')[1], 'base64url').toString('utf8')}';
    select set_config('storage.operation','storage.object.delete_many',true);
    select count(*) from storage.objects where bucket_id='campaign-media' and name='${campaignPath}';
    rollback;`)
  assert.equal(trackedOperation.split('\n').at(-1), '1', 'Delete visibility follows the pre-existing campaign policy')

  function fixturePdf(padding) {
    const header = '%PDF-1.4\n'
    const bodies = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>',
      `<< /Length ${padding} >>\nstream\n${' '.repeat(padding)}\nendstream`,
    ]
    let content = header
    const positions = []
    for (const [index, body] of bodies.entries()) {
      positions.push(content.length)
      content += `${index + 1} 0 obj\n${body}\nendobj\n`
    }
    const start = content.length
    const xref = positions.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')
    return Buffer.from(content + `xref\n0 5\n0000000000 65535 f \n${xref}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`)
  }
  const maxBytes = 8 * 1024 * 1024
  let padding = maxBytes - 512
  for (let attempt = 0; attempt < 4; attempt++) {
    const candidate = fixturePdf(padding)
    if (candidate.length === maxBytes) break
    padding += maxBytes - candidate.length
  }
  const pdf = fixturePdf(padding)
  assert.equal(pdf.length, maxBytes)
  const proofPath = () => `${refund}/${admin.id}/${randomUUID()}.pdf`
  const proof = proofPath()
  await upload(admin.api, 'refund-proofs', proof, pdf, 'application/pdf')
  const attach = async key => {
    const { error } = await admin.api.rpc('store_admin_refund_action', {
      p_id: Number(refund), p_action: 'proof', p_key: randomUUID(), p_proof: 'private:refund-proofs/' + key,
    })
    assert.ok(!error, error?.message)
  }
  await attach(proof)
  await file(token, 'refund', refund, '', pdf)
  assert.ok((await admin.api.storage.from('refund-proofs').createSignedUrl(proof, 86400)).error)
  const replacement = proofPath()
  assert.ok((await admin.api.storage.from('refund-proofs').createSignedUploadUrl(replacement)).error)
  await upload(admin.api, 'refund-proofs', replacement, pdf, 'application/pdf')
  await attach(replacement)
  await file(token, 'refund', refund, '', pdf)

  const buyerTokens = [buyer, other].map(id => issueSession({ id: Number(id), first_name: 'Fixture' }, process.env.TELEGRAM_BOT_TOKEN))
  for (const [i, id] of [buyer, other].entries()) {
    const { error } = await owner.rpc('store_register_session', { p_hash: sessionHash(buyerTokens[i]), p_user: id })
    assert.ok(!error)
  }
  const mine = JSON.stringify(await storefront(buyerTokens[0]))
  const theirs = JSON.stringify(await storefront(buyerTokens[1]))
  assert.ok(mine.includes('/object/sign/china-requests/'))
  assert.ok(!theirs.includes(prefix))
  console.log('PASS native download/upload signing denied, buyer isolation, retained old URL, direct upload, update and 8 MiB PDF replacement')

  const begun = await admin.api.rpc('store_admin_begin_session')
  assert.equal(begun.data, true)
  const current = sessionId(token)
  sql(`select private.store_enable_admin_session_limits('${current}')`)
  await file(token, 'receipt', order)
  sql(`update private.store_admin_session_activity set last_activity_at=now()-interval '30 minutes'+interval '3 seconds' where session_id='${current}'`)
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith(url + '/storage/v1/object/authenticated/payment-screenshots/')) {
      // Controlled transport supplies a delayed second chunk, while authorization
      // and the deadline still come from the real local GoTrue/PostgREST stack.
      let timer
      return new Response(new ReadableStream({
        start(stream) {
          stream.enqueue(png.subarray(0, 20))
          timer = setTimeout(() => { stream.enqueue(png.subarray(20)); stream.close() }, 5000)
        },
        cancel() { clearTimeout(timer) },
      }), { headers: { 'Content-Type': 'image/png', 'Content-Length': String(png.length) } })
    }
    return originalFetch(input, init)
  }
  const slow = await requestFile(token, 'receipt', order)
  assert.equal(slow.status, 200)
  await assert.rejects(() => slow.arrayBuffer())
  globalThis.fetch = originalFetch
  assert.equal((await requestFile(token, 'receipt', order)).status, 403)
  assert.equal((await admin.api.rpc('store_admin_touch_session')).data, false)
  console.log('PASS active stream interrupted on deadline, expired request and heartbeat denied')

  deactivateSessions()
  enforceStorage(false)
  assert.ok(!(await admin.api.storage.from('payment-screenshots').createSignedUrl(path, 60)).error)
  assert.ok((await aal1.storage.from('payment-screenshots').createSignedUrl(path, 60)).error)
  await file(token, 'receipt', order)
  console.log('PASS compatibility rollback preserves Security 1')
} finally {
  globalThis.fetch = originalFetch
  deactivateSessions()
  enforceStorage(false)
  server.closeAllConnections()
  server.close()
  // Keep the synthetic records and blobs in the isolated lab for inspection.
}
