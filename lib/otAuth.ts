import { prisma } from "@/lib/db"
import { sendOTBlocked, sendOTTokenExpired } from "@/lib/notify"

const DAY_MS = 24 * 60 * 60 * 1000

export function tokenAgeDays(savedAt: Date | null, until: Date = new Date()): number | null {
  return savedAt ? Math.max(0, Math.round((until.getTime() - savedAt.getTime()) / DAY_MS)) : null
}

// Called when an OpenTable call still returns 401 after a retry (OTAuthError).
// Sets bearerExpiredAt and emails the user. The conditional updateMany means only
// the first 401 flags the profile; the second one limits the email to once per day,
// so a token that flickers between working and failing can't spam the user.
export async function flagOTTokenExpired(userId: string, notificationEmail: string | null) {
  const now = new Date()
  const flagged = await prisma.oTGuestProfile.updateMany({
    where: { userId, bearerExpiredAt: null },
    data: { bearerExpiredAt: now },
  })
  if (flagged.count === 0) return // already flagged

  const profile = await prisma.oTGuestProfile.findUnique({ where: { userId } })
  const lastedDays = tokenAgeDays(profile?.bearerSavedAt ?? null, now)
  console.error("[otAuth] OpenTable token expired", { userId, lastedDays })
  if (!notificationEmail) return

  const alert = await prisma.oTGuestProfile.updateMany({
    where: {
      userId,
      OR: [{ bearerAlertedAt: null }, { bearerAlertedAt: { lt: new Date(now.getTime() - DAY_MS) } }],
    },
    data: { bearerAlertedAt: now },
  })
  if (alert.count === 0) return
  await sendOTTokenExpired({ to: notificationEmail, lastedDays }).catch((e) =>
    console.error("[otAuth] expiry email send failed", e)
  )
}

// Called when a saved token works. If it had been flagged as expired, that was a
// false alarm, so clear the flag (and the dashboard banner) without a reconnect.
export async function clearOTTokenExpired(userId: string) {
  const res = await prisma.oTGuestProfile.updateMany({
    where: { userId, bearerExpiredAt: { not: null } },
    data: { bearerExpiredAt: null },
  })
  if (res.count > 0) console.log("[otAuth] token works again, cleared expiry flag", { userId })
}

// How long OpenTable watches stay paused after a block before one more check.
export const OT_BLOCK_PAUSE_MS = DAY_MS

// Called on OTBlockedError. Pauses the user's OpenTable watches for a day and emails
// them once per blocked stretch (blockedAlertedAt resets when OpenTable works again).
export async function flagOTBlocked(userId: string, notificationEmail: string | null) {
  const now = new Date()
  await prisma.oTGuestProfile.updateMany({
    where: { userId },
    data: { blockedUntil: new Date(now.getTime() + OT_BLOCK_PAUSE_MS) },
  })
  const alert = await prisma.oTGuestProfile.updateMany({
    where: { userId, blockedAlertedAt: null },
    data: { blockedAlertedAt: now },
  })
  if (alert.count === 0) return // already told them
  console.error("[otAuth] OpenTable is blocking requests, watches paused", { userId })
  if (!notificationEmail) return
  await sendOTBlocked({ to: notificationEmail }).catch((e) => console.error("[otAuth] block email send failed", e))
}

// Call after any successful OpenTable request with the saved token.
export async function markOTWorking(profile: {
  userId: string
  bearerExpiredAt: Date | null
  blockedUntil: Date | null
  blockedAlertedAt: Date | null
}) {
  try {
    if (profile.bearerExpiredAt) await clearOTTokenExpired(profile.userId)
    if (profile.blockedUntil || profile.blockedAlertedAt) {
      await prisma.oTGuestProfile.updateMany({
        where: { userId: profile.userId },
        data: { blockedUntil: null, blockedAlertedAt: null },
      })
    }
  } catch (e) {
    console.error("[otAuth] could not clear OpenTable status", e)
  }
}
