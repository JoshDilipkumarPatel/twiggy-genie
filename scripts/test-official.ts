import { spawnSync } from 'node:child_process'
const env={...process.env,NODE_ENV:'test',TWIGGY_DATASET:'official'}
for(const args of [['src/setup.ts','--test'],['--test','--test-concurrency=1','tests/official.integration.ts','tests/genie.integration.ts','tests/sharing.integration.ts','tests/deliveries.integration.ts','tests/meal-list.integration.ts','tests/genie-discovery.integration.ts','tests/meals.integration.ts','tests/hybrid.integration.ts','tests/readiness.test.ts','tests/provider.test.ts']]){
  const result=spawnSync(process.execPath,args,{env,stdio:'inherit',windowsHide:true})
  if(result.status!==0)process.exit(result.status??1)
}
