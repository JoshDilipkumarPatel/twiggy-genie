import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chromium, type Browser, type Page } from 'playwright'
import { mkdirSync } from 'node:fs'

Object.assign(process.env,{NODE_ENV:'test',TWIGGY_DATASET:'official',GENIE_PROVIDER:'offline',PORT:'4352'})
const setup=spawnSync(process.execPath,['src/setup.ts','--test'],{env:process.env,stdio:'inherit',windowsHide:true})
if(setup.status!==0)process.exit(setup.status??1)
const { startServer } = await import('../src/server.ts')
const { pool } = await import('../src/db.ts')
const base='http://127.0.0.1:4352'
const errors:string[]=[]
mkdirSync('test-results',{recursive:true})
const email=randomUUID()+'@twiggy.test'
const guestEmail=randomUUID()+'@twiggy.test'
const headers={Origin:base,'X-Twiggy-Request':'1'}
let server:Awaited<ReturnType<typeof startServer>>|undefined
let browser:Browser|undefined
let page:Page|undefined
const shot=(name:string)=>page!.screenshot({path:'test-results/delivery-'+name+'.png'})
const button=(name:string)=>page!.getByRole('button',{name,exact:true})
try {
  server=await startServer()
  browser=await chromium.launch({channel:'chrome'})
  page=await browser.newPage({viewport:{width:1390,height:900}})
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(22000)
  await page.goto(base)
  await button('Create account').click()
  await page.locator('input[name=email]').fill(email)
  await page.locator('input[name=password]').fill(randomUUID())
  await page.locator('input[name=budget]').fill('2000')
  await page.locator('input[name=allergens][value=peanut]').check()
  await button('Create account').last().click()
  const location=page.locator('.header-location')
  await location.click()
  await page.locator('.address-choice').filter({hasText:'Work'}).click()
  await page.getByRole('dialog').waitFor({state:'hidden'})
  await location.click()
  await page.locator('.address-choice.selected').filter({hasText:'Work'}).waitFor()
  await shot('location')
  await page.locator('.address-choice').filter({hasText:'Home'}).click()
  await page.getByRole('dialog').waitFor({state:'hidden'})
  assert.equal(await page.locator('header.workspace-header select').count(),0)
  await button('Browse').click()
  await page.getByPlaceholder('Search dish or restaurant…').fill('Pav Bhaji')
  const kitchen=page.locator('.kitchen-card').filter({hasText:'Royal Darbar 61'})
  const row=kitchen.locator('li').filter({has:page.getByText('Pav Bhaji',{exact:true})})
  await row.locator('.add').click()
  const plus=row.locator('button[aria-label^=Increase]')
  const minus=row.locator('button[aria-label^=Decrease]')
  await plus.click()
  await row.locator('output').filter({hasText:'2'}).waitFor()
  assert.equal(await page.locator('.basket .count').innerText(),'2')
  await shot('browse')
  await minus.click()
  await row.locator('output').filter({hasText:'1'}).waitFor()
  await minus.click()
  await row.locator('.add').click()
  await plus.click()
  await button('Review cart').click()
  await button('Confirm order').click()
  const card=page.locator('.timeline').first()
  const toggle=card.locator('.delivery-toggle')
  await toggle.waitFor()
  assert.match(await toggle.innerText(),/2 × Pav Bhaji/)
  assert.equal(await toggle.getAttribute('aria-expanded'),'false')
  await toggle.click()
  await card.locator('ol').waitFor()
  assert.match(await card.locator('.delivery-lines').innerText(),/₹286/)
  await page.mouse.move(0,0)
  await shot('expanded')
  await toggle.click()
  const tick=async (stage:string)=>{
    const result=await pool.query(`UPDATE orders SET next_transition_at=clock_timestamp()-interval '1 second'
      WHERE user_id=(SELECT id FROM users WHERE email=$1) AND next_transition_at IS NOT NULL`,[email])
    assert.equal(result.rowCount,1)
    await card.locator('.rider-bubble b').filter({hasText:stage}).waitFor()
    assert.equal(await toggle.getAttribute('aria-expanded'),'false')
  }
  await tick('Accepted')
  await tick('Preparing')
  await tick('On the way')
  await shot('rider')
  await page.setViewportSize({width:390,height:844})
  await page.waitForFunction(()=>{
    const card=document.querySelector('.delivery-preview')!.getBoundingClientRect()
    const log=document.querySelector('.log')!.getBoundingClientRect()
    return card.bottom<=log.bottom+2 && card.top>=log.top-2
  },undefined,{timeout:3500})
  await shot('mobile')
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth))
  await tick('Delivered')
  await page.reload()
  await toggle.waitFor()
  assert.match(await toggle.innerText(),/Pav Bhaji/)
  await page.locator('textarea').fill('Order Vada Pav for my friend')
  await button('Send message').click()
  await button('Copy dish search link').click()
  const url=await page.getByLabel('Dish search link').inputValue()
  assert.equal(url,base+'/#dish=vada%20pav')
  assert.equal(await page.locator('.review').count(),0)
  await page.goto(url)
  await page.getByText('No open dishes match those filters.').waitFor()
  assert.equal(await page.locator('.kitchen-card').count(),0)
  await shot('filtered')
  const guest=await browser.newPage()
  guest.on('pageerror',e=>errors.push(e.message))
  guest.setDefaultTimeout(10000)
  const registration=await guest.request.post(base+'/api/auth/register',{headers,data:{
    email:guestEmail,password:randomUUID(),
    profile:{city:'Bengaluru',address:'Guest test address',latitude:12.9716,longitude:77.5946,
      diet:'veg',allergens:[],budget:2000,remember:false}
  }})
  assert.ok(registration.ok(),String(registration.status()))
  await guest.goto(url)
  const vada=guest.locator('.kitchen-card li').filter({hasText:'Vada Pav'}).first()
  await vada.waitFor()
  assert.equal(await guest.locator('.basket .count').innerText(),'0')
  const hostCart=await (await page.request.post(base+'/api/cart/edit',{headers,data:{dish_id:'D1504'}})).json()
  const invite=await (await page.request.post(base+'/api/group/create',{headers,data:{cart_version:hostCart.cart_version}})).json()
  assert.ok(invite.token)
  await guest.goto(base+'/#group='+invite.token)
  await guest.getByLabel('Find a dish across restaurants').fill('Vada Pav')
  await guest.getByText('No matching dishes fit the shared limits.').waitFor()
  await guest.getByText('Browse in my own cart').click()
  await vada.locator('.add').click()
  await vada.locator('output').filter({hasText:'1'}).waitFor()
  assert.deepEqual(await (await page.request.get(base+'/api/cart')).json(),hostCart)
  assert.deepEqual(errors,[])
  console.log('Verified saved addresses, Browse quantities and removal, order lines, five live stages, reload, mobile and allergy-filtered sharing.')
} catch(error) {
  if(page)await shot('failure').catch(()=>{})
  throw error
} finally {
  await browser?.close()
  await pool.query('DELETE FROM users WHERE email IN ($1,$2)',[email,guestEmail]).catch(()=>{})
  await server?.[Symbol.asyncDispose]()
  await pool.end()
}
