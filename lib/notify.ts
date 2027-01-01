import { Resend } from "resend"

const FROM = process.env.NOTIFICATION_FROM_EMAIL ?? "resybot@resend.dev"

function resend() {
  return new Resend(process.env.RESEND_API_KEY ?? "placeholder")
}

// Restaurant names and API error text are untrusted; never let them inject markup.
function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

// Subjects are plain text: collapse line breaks and cap the length.
function subjectText(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 100)
}

export async function sendBookingSuccess(opts: {
  to: string
  restaurantName: string
  date: string
  time: string
  partySize: number
  platform?: string
}) {
  const { to, restaurantName, date, time, partySize, platform } = opts
  const account = platform === "OPENTABLE" ? "OpenTable" : "Resy"
  await resend().emails.send({
    from: FROM,
    to,
    subject: `✅ Reservation booked at ${subjectText(restaurantName)}!`,
    html: `
      <h2>Your reservation is confirmed!</h2>
      <p><strong>Restaurant:</strong> ${esc(restaurantName)}</p>
      <p><strong>Date:</strong> ${esc(date)}</p>
      <p><strong>Time:</strong> ${esc(time)}</p>
      <p><strong>Party size:</strong> ${esc(partySize)}</p>
      <p>Check your ${account} account for full details.</p>
    `,
  })
}

export async function sendBookingFailed(opts: {
  to: string
  restaurantName: string
  date: string
  error: string
  platform?: string
}) {
  const { to, restaurantName, date, error, platform } = opts
  const isOT = platform === "OPENTABLE"
  await resend().emails.send({
    from: FROM,
    to,
    subject: `❌ Could not book ${subjectText(restaurantName)}`,
    html: `
      <h2>Reservation attempt failed</h2>
      <p><strong>Restaurant:</strong> ${esc(restaurantName)}</p>
      <p><strong>Date:</strong> ${esc(date)}</p>
      <p><strong>Reason:</strong> ${esc(error)}</p>
      <p>No slots matched your preferences. You can try again manually on ${isOT ? "OpenTable" : "Resy"}.</p>
    `,
  })
}

// Sent when the OpenTable bearer token stops working (repeated 401s).
// Tells the user exactly what to do — recapture and paste a fresh token.
export async function sendOTTokenExpired(opts: { to: string; appUrl?: string; lastedDays?: number | null }) {
  const { to, lastedDays } = opts
  const appUrl = opts.appUrl ?? process.env.NEXTAUTH_URL ?? "https://resybot.vercel.app"
  await resend().emails.send({
    from: FROM,
    to,
    subject: "⚠️ Your OpenTable connection expired — action needed",
    html: `
      <h2>OpenTable disconnected</h2>
      <p>Your OpenTable bearer token stopped working, so ResyBot has paused all your OpenTable snipes and watches.</p>
      ${lastedDays != null ? `<p>This token lasted about ${lastedDays} day${lastedDays === 1 ? "" : "s"}.</p>` : ""}
      <p><strong>To reconnect:</strong> capture a fresh bearer token from the OpenTable iOS app (Proxyman), then open ResyBot → account menu → <em>Connect OpenTable</em> and paste it in.</p>
      <p><a href="${appUrl}/dashboard">Open ResyBot</a></p>
      <p style="color:#888;font-size:12px">Your Resy snipes are unaffected.</p>
    `,
  })
}

// Sent once when OpenTable starts refusing the bot's requests.
export async function sendOTBlocked(opts: { to: string; appUrl?: string }) {
  const appUrl = opts.appUrl ?? process.env.NEXTAUTH_URL ?? "https://resybot.vercel.app"
  await resend().emails.send({
    from: FROM,
    to: opts.to,
    subject: "⚠️ OpenTable is blocking ResyBot, watches paused",
    html: `
      <h2>OpenTable watches paused</h2>
      <p>OpenTable is refusing ResyBot's requests, so it can't see or book tables there right now. A new token probably won't fix this.</p>
      <p>ResyBot will check once a day and resume by itself if OpenTable lets it through. Scheduled OpenTable snipes will still try at their set time, but will stop if they're refused.</p>
      <p><strong>In the meantime:</strong> set a Notify alert for these restaurants in the OpenTable app.</p>
      <p><a href="${appUrl}/dashboard">Open ResyBot</a></p>
      <p style="color:#888;font-size:12px">Your Resy snipes are unaffected.</p>
    `,
  })
}
