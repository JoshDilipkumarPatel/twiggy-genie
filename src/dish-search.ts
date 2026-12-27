// Bounded Damerau distance of one. Short words and numbers stay exact.
function near(a:string,b:string) {
  if(a===b) return true
  if(Math.min(a.length,b.length)<4 || Math.abs(a.length-b.length)>1) return false
  let i=0
  while(a[i]===b[i]) i++
  if(a.length!==b.length) {
    const [short,long]=a.length<b.length?[a,b]:[b,a]
    return short.slice(i)===long.slice(i+1)
  }
  return a.slice(i+1)===b.slice(i+1) ||
    (a[i]===b[i+1] && a[i+1]===b[i] && a.slice(i+2)===b.slice(i+2))
}

// Match a contiguous phrase in one dish name. Never infer a restaurant,
// dietary filter or allergen from approximate text. Reject ambiguous spellings.
export function correctedDish(query:string,names:Iterable<string>) {
  const tokens=query.trim().toLowerCase().split(/\s+/)
  if(tokens.length>6 || tokens.some(t=>!(/^[a-z]{2,30}$/).test(t)))return
  let best=3
  const corrections=new Set<string>()
  for(const name of new Set(names)){
    const words=name.split(' (')[0].split(/\s+/)
    for(let i=0;i<=words.length-tokens.length;i++){
      const phrase=words.slice(i,i+tokens.length)
      let errors=0
      for(let j=0;j<tokens.length;j++){
        const word=phrase[j].toLowerCase()
        if(word===tokens[j])continue
        if(!near(tokens[j],word)){errors=3;break}
        errors++
      }
      if(!errors)return
      if(errors>2 || errors>best)continue
      if(errors<best)corrections.clear()
      best=errors
      corrections.add(phrase.join(' '))
    }
  }
  if(corrections.size===1)return [...corrections][0]
}
