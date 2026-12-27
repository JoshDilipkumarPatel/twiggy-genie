import { z } from 'zod'
import { city as citySchema, getProfile, updateProfile } from './accounts.ts'
import { cities } from './data/config.ts'
import { pool, tx } from './db.ts'
import { Fault } from './errors.ts'
import { normalizeAllergens } from './policy.ts'

const dietSchema = z.enum(['jain', 'veg', 'eggetarian', 'nonveg'])
import { DIET_RANK as dietRank } from './policy-constants.ts'
export const paymentMethodSchema = z.enum(['cod', 'upi_on_delivery', 'simulated_wallet'])
export type PaymentMethod = z.infer<typeof paymentMethodSchema>

export const savedProfileSchema = z.strictObject({
  id: z.string().trim().min(1).max(40).regex(/^[a-zA-Z0-9_-]+$/),
  name: z.string().trim().min(1).max(40),
  diet: dietSchema,
  allergens: z.array(z.string().trim().min(1).max(48)).max(24).default([]),
  budget: z.number().positive().max(100_000).refine(n => n === Math.round(n * 100) / 100, 'Maximum two decimal places'),
})

export const savedAddressSchema = z.strictObject({
  id: z.string().trim().min(1).max(40).regex(/^[a-zA-Z0-9_-]+$/),
  label: z.string().trim().min(1).max(40),
  city: z.string().trim().min(1).max(50),
  address: z.string().trim().min(3).max(240).regex(/^[^\p{Cc}\p{Cf}]+$/u),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
})

export const tasteNoteSchema = z.strictObject({
  dish_id: z.string().trim().min(1).max(60),
  dish_name: z.string().trim().min(1).max(100),
  sentiment: z.enum(['liked', 'too_spicy', 'too_mild']),
})

export const preferencesPatchSchema = z.strictObject({
  saved_profiles: z.array(savedProfileSchema).max(6).optional(),
  saved_addresses: z.array(savedAddressSchema).max(6).optional(),
  payment_method: paymentMethodSchema.optional(),
  taste_notes: z.array(tasteNoteSchema).max(20).optional(),
})

export type SavedProfile = z.infer<typeof savedProfileSchema>
export type SavedAddress = z.infer<typeof savedAddressSchema>
export type TasteNote = z.infer<typeof tasteNoteSchema>
export type UserPreferences = {
  saved_profiles: SavedProfile[]
  saved_addresses: SavedAddress[]
  payment_method: PaymentMethod
  taste_notes: TasteNote[]
}

function validateCityCoords(entry: SavedAddress): SavedAddress {
  const canonical = citySchema.parse(entry.city)
  const [lat, lon] = cities[canonical]
  if (Math.abs(entry.latitude - lat) > 0.5 || Math.abs(entry.longitude - lon) > 0.5) {
    throw new Fault('OUTSIDE_CITY')
  }
  return { ...entry, city: canonical }
}

function defaultProfiles(current: { diet: string; allergens: string[]; budget: number }): SavedProfile[] {
  const safeDiet = (['jain', 'veg', 'eggetarian', 'nonveg'].includes(current.diet) ? current.diet : 'veg') as SavedProfile['diet']
  return [
    {
      id: 'just-me',
      name: 'Just Me',
      diet: safeDiet,
      allergens: normalizeAllergens(current.allergens),
      budget: current.budget,
    },
    {
      id: 'family-jain',
      name: 'Family Jain',
      diet: 'jain',
      allergens: normalizeAllergens([...current.allergens, 'peanut', 'tree_nut']),
      budget: 800,
    },
    {
      id: 'office-team',
      name: 'Office Team',
      diet: 'veg',
      allergens: normalizeAllergens(current.allergens),
      budget: 2500,
    },
  ]
}

function defaultAddresses(current: { city: string; address: string; latitude: number; longitude: number }): SavedAddress[] {
  const [lat, lon] = cities[current.city] ?? [current.latitude, current.longitude]
  return [
    {
      id: 'home',
      label: 'Home',
      city: current.city,
      address: current.address,
      latitude: current.latitude,
      longitude: current.longitude,
    },
    {
      id: 'work',
      label: 'Work',
      city: current.city,
      address: `Tech Park, ${current.city}`,
      latitude: Number((lat + 0.006).toFixed(5)),
      longitude: Number((lon + 0.005).toFixed(5)),
    },
  ]
}

export async function getPreferences(userId: string): Promise<UserPreferences> {
  const current = await getProfile(userId)
  const { rows: [row] } = await pool.query<{
    saved_profiles: SavedProfile[]
    saved_addresses: SavedAddress[]
    payment_method: PaymentMethod
    taste_notes: TasteNote[]
  }>(
    'SELECT saved_profiles, saved_addresses, payment_method, taste_notes FROM user_preferences WHERE user_id = $1',
    [userId]
  )
  const saved_profiles = row?.saved_profiles?.length ? row.saved_profiles : defaultProfiles(current)
  const saved_addresses = row?.saved_addresses?.length ? row.saved_addresses : defaultAddresses(current)
  return {
    saved_profiles,
    saved_addresses,
    payment_method: row?.payment_method ?? 'cod',
    taste_notes: row?.taste_notes ?? [],
  }
}

function dedupeBy<T>(items: T[], keyOf: (item: T) => string): T[] {
  const seen = new Map<string, T>()
  for (const item of items) seen.set(keyOf(item), item)
  return [...seen.values()]
}

export async function savePreferences(userId: string, raw: unknown): Promise<UserPreferences> {
  const patch = preferencesPatchSchema.parse(raw)
  return tx(async db => {
    const { rows: [profileRow] } = await db.query(
      'SELECT city, address, latitude, longitude, diet, allergens, budget_paise / 100.0::float8 AS budget FROM profiles WHERE user_id = $1 FOR UPDATE',
      [userId]
    )
    if (!profileRow) throw new Fault('UNAUTHORIZED', 401)
    const { rows: [row] } = await db.query<{
      saved_profiles: SavedProfile[]
      saved_addresses: SavedAddress[]
      payment_method: PaymentMethod
      taste_notes: TasteNote[]
    }>(
      'SELECT saved_profiles, saved_addresses, payment_method, taste_notes FROM user_preferences WHERE user_id = $1 FOR UPDATE',
      [userId]
    )
    const current: UserPreferences = {
      saved_profiles: row?.saved_profiles?.length ? row.saved_profiles : defaultProfiles(profileRow),
      saved_addresses: row?.saved_addresses?.length ? row.saved_addresses : defaultAddresses(profileRow),
      payment_method: row?.payment_method ?? 'cod',
      taste_notes: row?.taste_notes ?? [],
    }
    const next: UserPreferences = {
      saved_profiles: patch.saved_profiles
        ? dedupeBy(patch.saved_profiles.map(p => ({ ...p, allergens: normalizeAllergens(p.allergens) })), p => p.id)
        : current.saved_profiles,
      saved_addresses: patch.saved_addresses
        ? dedupeBy(patch.saved_addresses.map(validateCityCoords), a => a.id)
        : current.saved_addresses,
      payment_method: patch.payment_method ?? current.payment_method,
      taste_notes: patch.taste_notes
        ? dedupeBy(patch.taste_notes, n => n.dish_id)
        : current.taste_notes,
    }
    await db.query(
      `INSERT INTO user_preferences (user_id, saved_profiles, saved_addresses, payment_method, taste_notes, updated_at)
       VALUES ($1, $2::jsonb, $3::jsonb, $4, $5::jsonb, now())
       ON CONFLICT (user_id) DO UPDATE SET
         saved_profiles = excluded.saved_profiles,
         saved_addresses = excluded.saved_addresses,
         payment_method = excluded.payment_method,
         taste_notes = excluded.taste_notes,
         updated_at = now()`,
      [
        userId,
        JSON.stringify(next.saved_profiles),
        JSON.stringify(next.saved_addresses),
        next.payment_method,
        JSON.stringify(next.taste_notes),
      ]
    )
    return next
  })
}

export const applyPreferenceSchema = z.strictObject({
  profile_id: z.string().trim().min(1).max(40).optional(),
  address_id: z.string().trim().min(1).max(40).optional(),
}).refine(v => Boolean(v.profile_id || v.address_id), 'Select a profile or address')

async function syncPersonalPresetInTx(
  db: import('pg').PoolClient,
  userId: string,
  profile: {
    city: string
    address: string
    latitude: number
    longitude: number
    diet: string
    allergens: string[]
    budget: number
  }
) {
  const { rows: [row] } = await db.query<{
    saved_profiles: SavedProfile[]
    saved_addresses: SavedAddress[]
  }>(
    'SELECT saved_profiles, saved_addresses FROM user_preferences WHERE user_id = $1 FOR UPDATE',
    [userId]
  )
  if (!row) return
  const safeDiet = (['jain', 'veg', 'eggetarian', 'nonveg'].includes(profile.diet) ? profile.diet : 'veg') as SavedProfile['diet']
  const updatedProfiles = (row.saved_profiles ?? []).map(p =>
    p.id === 'just-me'
      ? { ...p, diet: safeDiet, allergens: normalizeAllergens(profile.allergens), budget: profile.budget }
      : p
  )
  const [cityLat, cityLon] = cities[profile.city] ?? [profile.latitude, profile.longitude]
  const updatedAddresses = (row.saved_addresses ?? []).map(a => {
    if (a.id === 'home') {
      return {
        ...a,
        city: profile.city,
        address: profile.address,
        latitude: profile.latitude,
        longitude: profile.longitude,
      }
    }
    if (
      a.id === 'work' &&
      a.city !== profile.city &&
      /^Tech Park, .+?(?: \(fictional\))?$/.test(a.address)
    ) {
      return {
        ...a,
        city: profile.city,
        address: `Tech Park, ${profile.city}`,
        latitude: Number((cityLat + 0.006).toFixed(5)),
        longitude: Number((cityLon + 0.005).toFixed(5)),
      }
    }
    return a
  })
  await db.query(
    'UPDATE user_preferences SET saved_profiles = $2::jsonb, saved_addresses = $3::jsonb, updated_at = now() WHERE user_id = $1',
    [userId, JSON.stringify(updatedProfiles), JSON.stringify(updatedAddresses)]
  )
}

export async function updateProfileAndSync(
  userId: string,
  profile: {
    city: string
    address: string
    latitude: number
    longitude: number
    diet: 'jain' | 'veg' | 'eggetarian' | 'nonveg'
    allergens: string[]
    budget: number
    remember?: boolean
  }
) {
  await tx(async db => {
    const locked = await db.query('SELECT 1 FROM profiles WHERE user_id = $1 FOR UPDATE', [userId])
    if (!locked.rowCount) throw new Fault('UNAUTHORIZED', 401)
    await updateProfile(userId, profile, db)
    await syncPersonalPresetInTx(db, userId, profile)
  })
}

export async function applySavedPreference(userId: string, raw: unknown) {
  const { profile_id, address_id } = applyPreferenceSchema.parse(raw)
  await tx(async db => {
    const { rows: [current] } = await db.query<{
      city: string
      address: string
      latitude: number
      longitude: number
      diet: keyof typeof dietRank
      allergens: string[]
      budget: number
      remember: boolean
    }>(
      `SELECT city, address, latitude, longitude, diet, allergens,
              budget_paise / 100.0::float8 AS budget, remember
         FROM profiles
        WHERE user_id = $1
          FOR UPDATE`,
      [userId]
    )
    if (!current) throw new Fault('UNAUTHORIZED', 401)
    const { rows: [prefRow] } = await db.query<{
      saved_profiles: SavedProfile[]
      saved_addresses: SavedAddress[]
    }>(
      'SELECT saved_profiles, saved_addresses FROM user_preferences WHERE user_id = $1 FOR UPDATE',
      [userId]
    )
    const savedProfiles = prefRow?.saved_profiles?.length ? prefRow.saved_profiles : defaultProfiles(current)
    const savedAddresses = prefRow?.saved_addresses?.length ? prefRow.saved_addresses : defaultAddresses(current)
    let next = {
      city: current.city,
      address: current.address,
      latitude: Number(current.latitude),
      longitude: Number(current.longitude),
      diet: current.diet,
      allergens: current.allergens ?? [],
      budget: Number(current.budget),
      remember: Boolean(current.remember),
    }
    if (profile_id) {
      const found = savedProfiles.find(p => p.id === profile_id)
      if (!found) throw new Fault('PROFILE_NOT_FOUND', 404)
      // Household presets only tighten safety restrictions; relaxing requires a deliberate Edit Profile save.
      const stricterDiet =
        (dietRank[found.diet] ?? 3) < (dietRank[next.diet] ?? 3) ? found.diet : next.diet
      next = {
        ...next,
        diet: stricterDiet,
        allergens: normalizeAllergens([...next.allergens, ...found.allergens]),
        budget: Math.min(next.budget, found.budget),
      }
    }
    if (address_id) {
      const found = savedAddresses.find(a => a.id === address_id)
      if (!found) throw new Fault('ADDRESS_NOT_FOUND', 404)
      next = {
        ...next,
        city: found.city,
        address: found.address,
        latitude: found.latitude,
        longitude: found.longitude,
      }
    }
    // Preserve the initial Home and Just Me choices before changing active defaults.
    await db.query(
      `INSERT INTO user_preferences (user_id, saved_profiles, saved_addresses)
       VALUES ($1, $2::jsonb, $3::jsonb)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId, JSON.stringify(savedProfiles), JSON.stringify(savedAddresses)]
    )
    await updateProfile(userId, next, db)
  })
  return getProfile(userId)
}
