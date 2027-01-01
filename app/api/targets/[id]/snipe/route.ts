import { NextRequest, NextResponse } from "next/server"
import { auth } from "@/lib/auth"
import { prisma } from "@/lib/db"
import { decrypt, encrypt } from "@/lib/crypto"
import { resyLogin, findSlots, pickBestSlot, bookSlot } from "@/lib/resy"
import { findOTSlots, pickBestOTSlot, bookOTSlot, OTOverlapError, OTAuthError, OTBlockedError } from "@/lib/opentable"
import { sendBookingSuccess, sendBookingFailed } from "@/lib/notify"
import { flagOTTokenExpired, flagOTBlocked, markOTWorking } from "@/lib/otAuth"

// A scheduled snipe about to fire belongs to the cron (it claims targets up to 65s
// early), so Try Now stays out of its way inside this window.
const SNIPE_LOCKOUT_MS = 90_000

// Where a target goes when an on-demand attempt doesn't book. A scheduled snipe whose
// time hasn't come yet goes back to PENDING so it still fires at the drop.
type MissState = { status: "PENDING" | "WATCHING" | "FAILED"; mode?: "WATCH" }

// Release our SNIPING claim. Conditional, so it never overwrites a cancellation
// made while the attempt was running.
async function releaseTarget(id: string, missState: MissState) {
  await prisma.reservationTarget.updateMany({ where: { id, status: "SNIPING" }, data: missState })
}

function missResponse(missState: MissState) {
  const message =
    missState.status === "PENDING" ? "No slots right now — your scheduled snipe is still set"
    : missState.status === "WATCHING" ? "No slots right now — switched to Watch mode"
    : "No matching slots available right now"
  return NextResponse.json({
    success: false,
    fallbackToWatch: missState.status === "WATCHING",
    stillScheduled: missState.status === "PENDING",
    message,
  })
}

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

  const { id } = await params
  const target = await prisma.reservationTarget.findFirst({
    where: { id, userId: session.user.id },
  })
  if (!target) return NextResponse.json({ error: "Target not found" }, { status: 404 })
  if (target.status === "BOOKED") return NextResponse.json({ error: "Already booked" }, { status: 400 })

  const dateStr = target.date.toISOString().split("T")[0]
  const stillFuture = new Date(target.date) > new Date()

  const msToSnipe = target.snipeAt.getTime() - Date.now()
  const isScheduled = target.mode === "SNIPE" && target.status === "PENDING" && msToSnipe > 0
  if (isScheduled && msToSnipe < SNIPE_LOCKOUT_MS) {
    return NextResponse.json({ error: "Your scheduled snipe is about to run" }, { status: 409 })
  }
  const missState: MissState = isScheduled ? { status: "PENDING" }
    : stillFuture ? { status: "WATCHING", mode: "WATCH" }
    : { status: "FAILED" }

  // Atomic claim: only proceed if we successfully transition to SNIPING
  // Prevents concurrent cron + on-demand from double-booking the same target
  const claimed = await prisma.reservationTarget.updateMany({
    where: { id, userId: session.user.id, status: { not: "SNIPING" }, NOT: { status: "BOOKED" } },
    data: { status: "SNIPING", lastAttemptAt: new Date() },
  })
  if (claimed.count === 0) {
    return NextResponse.json({ error: "Already being processed" }, { status: 409 })
  }

  // Route to correct platform handler
  // Only ever email the account owner, whatever address an older row holds
  const args = { id, target: { ...target, notificationEmail: session.user.email ?? null }, dateStr, missState, userId: session.user.id }
  try {
    return await (target.platform === "OPENTABLE" ? handleOTSnipe(args) : handleResySnipe(args))
  } catch (err: unknown) {
    const error = err instanceof Error ? err.message : String(err)
    console.error("[snipe] unexpected error", { targetId: id, error })
    return NextResponse.json({ success: false, message: error }, { status: 500 })
  } finally {
    // Covers every exit that didn't book (missing credentials, failed login,
    // expired token) so a target is never left stuck in SNIPING. No-op otherwise.
    await releaseTarget(id, missState)
  }
}

async function handleResySnipe({ id, target, dateStr, missState, userId }: {
  id: string
  target: { venueId: number; partySize: number; preferredTimes: string[]; notificationEmail: string | null; venueName: string; date: Date }
  dateStr: string
  missState: MissState
  userId: string
}) {
  const cred = await prisma.resyCredential.findUnique({ where: { userId } })
  if (!cred) {
    console.error("[snipe/resy] no credentials on file", { targetId: id, userId })
    return NextResponse.json({ error: "No Resy credentials on file" }, { status: 400 })
  }

  let authToken: string
  const tokenValid = cred.encryptedAuthToken && cred.tokenExpiresAt && cred.tokenExpiresAt > new Date()
  if (tokenValid && cred.encryptedAuthToken) {
    authToken = decrypt(cred.encryptedAuthToken)
  } else {
    const freshAuth = await resyLogin(decrypt(cred.encryptedEmail), decrypt(cred.encryptedPassword))
    authToken = freshAuth.token
    await prisma.resyCredential.update({
      where: { userId },
      data: {
        encryptedAuthToken: encrypt(authToken),
        paymentMethodId: freshAuth.paymentMethodId,
        tokenExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    })
  }

  const paymentMethodId = cred.paymentMethodId
  if (!paymentMethodId) return NextResponse.json({ error: "No payment method on file" }, { status: 400 })

  try {
    const slots = await findSlots(target.venueId, dateStr, target.partySize, authToken)
    const best = pickBestSlot(slots, target.preferredTimes, dateStr)

    if (!best) {
      await releaseTarget(id, missState)
      await prisma.snipeAttempt.create({ data: { targetId: id, success: false, error: "No matching slots available right now" } })
      return missResponse(missState)
    }

    await bookSlot(authToken, paymentMethodId, best.config.token, dateStr, target.partySize)
    const slot = best.date.start
    const time = slot.split(" ")[1]?.substring(0, 5) ?? ""

    await prisma.reservationTarget.update({ where: { id }, data: { status: "BOOKED", bookedSlot: slot, lastAttemptAt: new Date() } })
    await prisma.snipeAttempt.create({ data: { targetId: id, success: true, slot } })
    if (target.notificationEmail) {
      await sendBookingSuccess({ to: target.notificationEmail, restaurantName: target.venueName, date: dateStr, time, partySize: target.partySize, platform: "RESY" }).catch((e) => console.error("[notify] email send failed", e))
    }
    return NextResponse.json({ success: true, slot, time })
  } catch (err: unknown) {
    const error = err instanceof Error ? err.message : String(err)
    console.error("[snipe/resy] booking error", { targetId: id, error })
    await releaseTarget(id, missState)
    await prisma.snipeAttempt.create({ data: { targetId: id, success: false, error } })
    if (target.notificationEmail) {
      await sendBookingFailed({ to: target.notificationEmail, restaurantName: target.venueName, date: dateStr, error, platform: "RESY" }).catch((e) => console.error("[notify] email send failed", e))
    }
    return NextResponse.json({ success: false, message: error }, { status: 500 })
  }
}

async function handleOTSnipe({ id, target, dateStr, missState, userId }: {
  id: string
  target: { venueId: number; partySize: number; preferredTimes: string[]; notificationEmail: string | null; venueName: string; date: Date }
  dateStr: string
  missState: MissState
  userId: string
}) {
  const profile = await prisma.oTGuestProfile.findUnique({ where: { userId } })
  if (!profile) {
    console.error("[snipe/ot] no OT profile on file", { targetId: id, userId })
    return NextResponse.json({ error: "No OpenTable profile on file — connect your account in settings" }, { status: 400 })
  }
  if (!profile.encryptedBearerToken) return NextResponse.json({ error: "No OpenTable Bearer token on file — reconnect your account" }, { status: 400 })

  const bearerToken = decrypt(profile.encryptedBearerToken)
  const guestEmail = target.notificationEmail ?? ""

  try {
    const slots = await findOTSlots(target.venueId, dateStr, target.partySize, bearerToken)
    await markOTWorking(profile)
    const skipSlots = new Set<string>()
    const guestInfo = {
      firstName: profile.firstName,
      lastName: decrypt(profile.encryptedLastName),
      email: guestEmail,
      phone: decrypt(profile.encryptedPhone),
      gpid: profile.gpid,
      customerId: profile.customerId,
      cardToken: profile.encryptedCardToken ? decrypt(profile.encryptedCardToken) : "",
      cardLast4: profile.cardLast4,
    }

    let best = pickBestOTSlot(slots, target.preferredTimes, skipSlots)
    while (best) {
      try {
        await bookOTSlot(target.venueId, best, target.partySize, guestInfo, bearerToken)
        break
      } catch (bookErr) {
        if (bookErr instanceof OTOverlapError) {
          skipSlots.add(best.dateTime)
          best = pickBestOTSlot(slots, target.preferredTimes, skipSlots)
          continue
        }
        throw bookErr
      }
    }

    if (!best) {
      await releaseTarget(id, missState)
      await prisma.snipeAttempt.create({ data: { targetId: id, success: false, error: "No matching slots available right now" } })
      return missResponse(missState)
    }

    const slot = best.dateTime
    const time = slot.split("T")[1]?.substring(0, 5) ?? ""

    await prisma.reservationTarget.update({ where: { id }, data: { status: "BOOKED", bookedSlot: slot, lastAttemptAt: new Date() } })
    await prisma.snipeAttempt.create({ data: { targetId: id, success: true, slot } })
    if (target.notificationEmail) {
      await sendBookingSuccess({ to: target.notificationEmail, restaurantName: target.venueName, date: dateStr, time, partySize: target.partySize, platform: "OPENTABLE" }).catch((e) => console.error("[notify] email send failed", e))
    }
    return NextResponse.json({ success: true, slot, time })
  } catch (err: unknown) {
    if (err instanceof OTAuthError) {
      console.error("[snipe/ot] auth error — token expired", { targetId: id, userId })
      // Leave the target as-is (don't mark FAILED — expiry isn't the target's
      // fault). Flag the profile + email the user once so they reconnect.
      await prisma.snipeAttempt.create({ data: { targetId: id, success: false, error: err.message } })
      await flagOTTokenExpired(userId, target.notificationEmail)
      return NextResponse.json({ success: false, message: err.message, code: "ot_token_expired" }, { status: 401 })
    }
    if (err instanceof OTBlockedError) {
      await prisma.snipeAttempt.create({ data: { targetId: id, success: false, error: err.message } })
      await flagOTBlocked(userId, target.notificationEmail)
      return NextResponse.json({ success: false, message: "OpenTable is blocking the bot right now. Try the OpenTable app.", code: "ot_blocked" }, { status: 503 })
    }
    const error = err instanceof Error ? err.message : String(err)
    console.error("[snipe/ot] booking error", { targetId: id, error })
    await releaseTarget(id, missState)
    await prisma.snipeAttempt.create({ data: { targetId: id, success: false, error } })
    if (target.notificationEmail) {
      await sendBookingFailed({ to: target.notificationEmail, restaurantName: target.venueName, date: dateStr, error, platform: "OPENTABLE" }).catch((e) => console.error("[notify] email send failed", e))
    }
    return NextResponse.json({ success: false, message: error }, { status: 500 })
  }
}
