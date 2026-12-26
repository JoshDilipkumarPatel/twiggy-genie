import {useState} from 'react'
import {api,explain} from './api.ts'

export function Evidence({orderId,attached}:{orderId:string,attached:boolean}){
  const [thumb,setThumb]=useState('')
  const [exists,setExists]=useState(attached)
  const [busy,setBusy]=useState(false)
  const [status,setStatus]=useState('')
  const url='meals/photo/'+orderId
  async function upload(file:File){
    setBusy(true)
    setStatus('')
    try{
      if(!['image/jpeg','image/png','image/webp'].includes(file.type)||file.size>5000000){
        setStatus('Choose a JPEG, PNG or WebP up to 5 MB.')
        return
      }
      const image=await createImageBitmap(file)
      const canvas=document.createElement('canvas')
      const scale=Math.min(1,160/Math.max(image.width,image.height))
      canvas.width=Math.max(1,Math.round(image.width*scale))
      canvas.height=Math.max(1,Math.round(image.height*scale))
      canvas.getContext('2d')!.drawImage(image,0,0,canvas.width,canvas.height)
      image.close()
      const photo=canvas.toDataURL('image/jpeg',0.53)
      if(photo.length>28000){setStatus('Choose a simpler photo.');return}
      await api(url,{photo})
      setThumb(photo)
      setExists(true)
      setStatus('Photo attached to this delivery.')
    }catch(e){setStatus(explain(e))}
    finally{setBusy(false)}
  }
  return <details><summary>Delivery photo</summary>
    <small>Optional private thumbnail. Show the food only. Remove it here anytime.</small>
    <input aria-label="Attach delivery photo" disabled={busy} type="file" accept="image/jpeg,image/png,image/webp" onChange={e=>{
      const file=e.target.files?.[0]
      e.target.value=''
      if(file)void upload(file)
    }}/>
    {exists&&<div className="meal-row">
      {thumb?<img src={thumb} alt="Delivery attachment"/>:<button className="link" disabled={busy} onClick={async()=>{
        try{setThumb((await api<{photo:string}>(url)).photo)}catch(e){setStatus(explain(e))}
      }}>View photo</button>}
      <button className="link" disabled={busy} onClick={async()=>{
        setBusy(true)
        try{await api(url,{photo:null});setExists(false);setThumb('');setStatus('Photo removed.')}
        catch(e){setStatus(explain(e))}finally{setBusy(false)}
      }}>Remove photo</button>
    </div>}
    {status&&<small role="status">{status}</small>}
  </details>
}
