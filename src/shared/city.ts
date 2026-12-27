import { z } from 'zod'
import { Fault } from '../errors.ts'
import { cities, catalogOrigin } from '../data/config.ts'

export const city = z
  .string()
  .trim()
  .min(1)
  .max(50)
  .transform(value => {
    const key = value.toLowerCase()
    const normalized =
      key === 'bangalore'
        ? 'bengaluru'
        : ['delhi', 'new delhi'].includes(key)
          ? catalogOrigin === 'official'
            ? 'delhi'
            : 'new delhi'
          : key
    const result = Object.keys(cities).find(name => name.toLowerCase() === normalized)
    if (!result) throw new Fault('UNSUPPORTED_CITY')
    return result
  })
