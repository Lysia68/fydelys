import { describe, it, expect, vi, beforeEach } from "vitest"
import { createMockRequest } from "../helpers"
import { mockDb } from "../setup"

// ── Emails de réservation confiés à after() (15/12/2026) ─────────────────
// Avant : un `;(async () => {...})()` lancé sans être attendu. Sur Vercel la
// fonction est gelée dès la réponse partie : la confirmation n'était envoyée
// que si une autre requête réveillait l'instance (7 à 24 min plus tard), et
// perdue sinon (prod : 43 confirmations pour 63 réservations, 28/11 → 14/12).
// after() est le seul moyen de garder la fonction en vie après la réponse :
// le test exige que l'envoi passe par lui.

const { after, sendEmail } = vi.hoisted(() => ({
  after: vi.fn(),
  sendEmail: vi.fn(),
}))
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<any>()), after }))
vi.mock("@/lib/email", () => ({ sendEmail, emailProviderConfigured: () => true }))

beforeEach(() => {
  vi.clearAllMocks()
  // clearAllMocks ne vide pas les *Once : une réponse non consommée déborderait.
  mockDb._chain.single.mockReset()
  mockDb._chain.maybeSingle.mockReset()
  mockDb.from.mockReturnValue(mockDb._chain)
  mockDb._chain.eq.mockReturnValue(mockDb._chain)
  sendEmail.mockResolvedValue({ ok: true, provider: "brevo" })

  // maybeSingle, dans l'ordre : séance, membre (garde), réservation existante,
  // studio (mode de paiement), puis — dans after() — membre et studio.
  mockDb._chain.maybeSingle
    .mockResolvedValueOnce({ data: { studio_id: "studio-123" }, error: null })
    .mockResolvedValueOnce({ data: { studio_id: "studio-123" }, error: null })
    .mockResolvedValueOnce({ data: null, error: null })
    .mockResolvedValueOnce({ data: { payment_mode: "none" }, error: null })
    .mockResolvedValueOnce({ data: { first_name: "Bernard", last_name: "G", email: "adherent@exemple.fr" }, error: null })
    .mockResolvedValueOnce({ data: { id: "studio-123", name: "Studio", email: "studio@exemple.fr" }, error: null })
  // single, dans l'ordre : crédits du membre, séance, réservation insérée.
  mockDb._chain.single
    .mockResolvedValueOnce({ data: { credits: 3, credits_total: 10 }, error: null })
    .mockResolvedValueOnce({ data: { session_date: "2026-12-15", session_time: "17:30:00", spots: 10, disciplines: { name: "Yogalates" } }, error: null })
    .mockResolvedValueOnce({ data: { id: "booking-1" }, error: null })
})

const reserver = async () => {
  const { POST } = await import("@/app/api/bookings/route")
  return POST(createMockRequest("https://fydelys.fr/api/bookings", {
    method: "POST",
    body: { sessionId: "sess-1", memberId: "m-1", studioId: "studio-123" },
  }))
}

describe("POST /api/bookings — emails confiés à after()", () => {
  it("la réponse part sans attendre, l'envoi est remis à after()", async () => {
    const res = await reserver()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true, bookingId: "booking-1", status: "confirmed" })
    expect(after).toHaveBeenCalledTimes(1)
    // Rien n'est lancé hors after() : on laisse filer les microtâches.
    await new Promise(r => setTimeout(r, 0))
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it("after() envoie la confirmation à l'adhérent et la notification au studio", async () => {
    await reserver()
    await after.mock.calls[0][0]()
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "adherent@exemple.fr", subject: expect.stringContaining("Réservation confirmée") }))
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "studio@exemple.fr", subject: expect.stringContaining("Nouvelle inscription") }))
  })

  it("un envoi refusé par le fournisseur est journalisé, pas avalé", async () => {
    sendEmail.mockResolvedValue({ ok: false, error: "Brevo 401" })
    const err = vi.spyOn(console, "error").mockImplementation(() => {})
    await reserver()
    await after.mock.calls[0][0]()
    expect(err).toHaveBeenCalledWith("[bookings] email de réservation non envoyé:", "Brevo 401")
    err.mockRestore()
  })
})
