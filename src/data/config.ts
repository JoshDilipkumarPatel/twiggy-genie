import { runtime } from '../config.ts'
import { cities as syntheticCities } from './schema.ts'
import { officialCities } from './official.ts'
export const catalogOrigin=process.env.TWIGGY_DATASET ?? (runtime.test?'synthetic':'official')
if(catalogOrigin!=='official' && (catalogOrigin!=='synthetic'||!runtime.test))throw Error('Invalid catalog environment')
export const cities:Record<string,[number,number]>=catalogOrigin==='official'?officialCities:syntheticCities
