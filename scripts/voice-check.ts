import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'

const base = new URL(process.argv[2])
assert.ok(base.protocol==='https:' || base.hostname==='127.0.0.1')
// Synthetic microphone signal, simulated browser recognition and playback callbacks.
// The actual web interface, commerce calls, quotes and sessions are unmodified.
const browser=await chromium.launch({channel:'chrome',args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']})
const page=await browser.newPage({viewport:{width:1320,height:860}})
page.setDefaultTimeout(16000)
const errors:string[]=[]
page.on('pageerror',e=>errors.push(e.message))
await page.addInitScript(()=>{
  type Result = {results:Array<{0:{transcript:string},isFinal:boolean}>}
  class Speech {
    onresult?: (event:Result)=>void
    start(){
      document.body.dataset.listening='1'
      window.addEventListener('transcript',this.dispatch)
    }
    abort(){
      delete document.body.dataset.listening
      window.removeEventListener('transcript',this.dispatch)
    }
    dispatch=(event:Event)=>{
      const {text,final}=(event as CustomEvent).detail
      this.onresult?.({results:[{0:{transcript:text},isFinal:final}]})
    }
  }
  Object.defineProperty(window,'SpeechRecognition',{value:Speech})
  window.speechSynthesis.speak=line=>{
    document.body.dataset.spoken=line.text
    setTimeout(()=>line.dispatchEvent(new Event('end')),100)
  }
})
async function utter(text:string,final=true){
  await page.waitForFunction(()=>document.body.dataset.listening==='1')
  await page.evaluate(detail=>window.dispatchEvent(new CustomEvent('transcript',{detail})),{text,final})
}
const btn=(name:string)=>page.getByRole('button',{name,exact:true})
const orders=()=>page.evaluate(async()=> (await (await fetch('/api/orders')).json()).length)
try{
  await page.goto(base.origin)
  await btn('Create account').click()
  await page.locator('input[name=email]').fill(randomUUID()+'@twiggy.test')
  await page.locator('input[name=password]').fill(randomUUID())
  await page.locator('input[name=budget]').fill('3000')
  await page.locator('input[name=allergens][value=peanut]').check()
  await btn('Create account').last().click()
  await btn('Start voice chat').click()
  await utter('Pav Bhaji from Royal Darbar',false)
  await page.locator('.voice-panel').getByText('Pav Bhaji from Royal Darbar').waitFor()
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('.voice-wave i')).some(i=>i.clientHeight>4))
  assert.equal(await page.locator('.basket .count').innerText(),'0')
  await page.screenshot({path:'test-results/live-wave.png'})
  await utter('Could I get Pav Bhaji from Royal Darbar 61?')
  await btn('Confirm order').waitFor()
  await utter('Can you also add Mysore Masala Dosa please')
  await page.locator('.review').getByText('2 separate deliveries').waitFor()
  await page.locator('.reply').filter({hasText:'for a separate delivery'}).last().waitFor()
  await utter('create a group link')
  await page.getByLabel('Group link',{exact:true}).waitFor()
  await page.waitForFunction(()=>document.body.dataset.spoken?.includes('group link is ready'))
  await page.locator('.voice-panel').waitFor({state:'hidden'})
  await btn('Close').click()
  await btn('Start voice chat').click()
  await utter('press order')
  await utter('yes')
  await page.waitForFunction(()=>document.body.dataset.spoken?.startsWith('Please say yes place order'))
  assert.equal(await orders(),0)
  await utter('yes place order')
  await page.getByText(/Placed 2 simulated orders/).first().waitFor()
  await page.locator('.timeline').nth(1).waitFor()
  assert.equal(await orders(),2)
  await utter('end call')
  await page.locator('.voice-panel').waitFor({state:'hidden'})
  await page.setViewportSize({width:390,height:844})
  assert.equal(await btn('Dictate message').count(),0)
  assert.equal(await btn('Read last reply').count(),0)
  await btn('Start voice chat').click()
  await utter('where are my orders',false)
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth))
  await page.screenshot({path:'test-results/mobile-wave.png'})
  await utter('end call')
  await page.locator('.voice-panel').waitFor({state:'hidden'})
  assert.equal(await page.locator('textarea').inputValue(),'')
  assert.equal(await orders(),2)
  assert.deepEqual(errors,[])
  console.log('Passed waveform, interim transcript, split review, voice group link, explicit approval, two timelines, mobile and voice-only controls.')
} finally {await browser.close()}
