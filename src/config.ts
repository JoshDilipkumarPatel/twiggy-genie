// Keep config reads lazy. The test harness sets its environment before loading the app.
function integer(key:string, fallback:number, max:number) {
  const value = Number(process.env[key]?.trim() || fallback)
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw Error('Invalid ' + key)
  return value
}

export const runtime = {
  get test() { return process.env.NODE_ENV === 'test' },
  get production() { return process.env.NODE_ENV === 'production' },
  get onDemand() { return process.env.TWIGGY_ON_DEMAND === '1' },
  get offlineWeather() { return this.test || process.env.TWIGGY_WEATHER_OFFLINE === '1' },
  get fallback() { return process.env.GENIE_FALLBACK_OFFLINE === '1' || (this.production && process.env.GENIE_FALLBACK_OFFLINE !== '0') },
  get localInspector() { return process.env.MCP_ALLOW_LOCAL_INSPECTOR === '1' || (!this.production && process.env.MCP_ALLOW_LOCAL_INSPECTOR !== '0') },
  get streamDelayMs() { return this.test ? 0 : 14 },
  get paceInference() { return this.test && process.env.TWIGGY_PACE_NVIDIA === '1' },
  get memoryQuota() { return this.test && process.env.TWIGGY_TEST_PG_QUOTA !== '1' },
  get quotaWindowMs() { return this.test && !process.env.GENIE_HOSTED_WINDOW_MS ? 0 : integer('GENIE_HOSTED_WINDOW_MS', 3600000, 2147483647) },
  get poolSize() {
    const size = integer('PG_POOL_MAX', this.production ? 8 : 20, 100)
    if (size < 2) throw Error('PG_POOL_MAX must be at least 2')
    return size
  },
  get chatLimit() { return Math.min(integer('GENIE_MAX_CONCURRENT_CHATS', 6, 1000), this.poolSize - 1) },
  get maxEvalUsers() { return integer('MAX_EVAL_USERS',2000,1000000) }
}
