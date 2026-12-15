import { describe, it, expect, vi, beforeEach } from "vitest"
import { createMockRequest } from "../helpers"
import { mockDb } from "../setup"
import { checkAuth } from "@/lib/auth-check"

beforeEach(() => {
  vi.clearAllMocks()
  // clearAllMocks ne vide PAS les mockResolvedValueOnce : une réponse non
  // consommée par un test déborderait sur le suivant.
  mockDb._chain.single.mockReset()
  mockDb._chain.single.mockResolvedValue({ data: null, error: null })
  mockDb._chain.maybeSingle.mockResolvedValue({ data: null, error: null })
  mockDb.from.mockReturnValue(mockDb._chain)

  // Mock global fetch for magic link call
  global.fetch = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) })
})

describe("GET /api/members", () => {
  it("rejects missing studioId", async () => {
    const { GET } = await import("@/app/api/members/route")
    const req = createMockRequest("https://fydelys.fr/api/members")
    const res = await GET(req)
    expect(res.status).toBe(400)
  })

  it("returns members for valid studioId", async () => {
    const members = [
      { id: "m1", first_name: "Marie", last_name: "Test", email: "m@test.com" },
    ]
    mockDb._chain.order.mockResolvedValueOnce({ data: members, error: null })

    const { GET } = await import("@/app/api/members/route")
    const req = createMockRequest("https://fydelys.fr/api/members?studioId=studio-123")
    const res = await GET(req)
    const json = await res.json()
    expect(res.status).toBe(200)
    expect(json.members).toBeDefined()
  })

  it("supports search parameter", async () => {
    mockDb._chain.limit.mockResolvedValueOnce({ data: [], error: null })

    const { GET } = await import("@/app/api/members/route")
    const req = createMockRequest("https://fydelys.fr/api/members?studioId=studio-123&search=Marie")
    const res = await GET(req)
    const json = await res.json()
    expect(res.status).toBe(200)
    expect(json.members).toBeDefined()
  })
})

describe("POST /api/members", () => {
  it("rejects missing studioId", async () => {
    const { POST } = await import("@/app/api/members/route")
    const req = createMockRequest("https://fydelys.fr/api/members", {
      method: "POST",
      body: { first_name: "Test", last_name: "User", email: "t@t.com" },
    })
    const res = await POST(req)
    expect(res.status).toBe(400)
  })

  it("rejects duplicate email in same studio", async () => {
    mockDb._chain.single.mockResolvedValueOnce({ data: { id: "existing" }, error: null })

    const { POST } = await import("@/app/api/members/route")
    const req = createMockRequest("https://fydelys.fr/api/members", {
      method: "POST",
      body: { studioId: "s1", first_name: "Test", last_name: "User", email: "existing@test.com" },
    })
    const res = await POST(req)
    expect(res.status).toBe(409)
    const json = await res.json()
    expect(json.error).toBe("EMAIL_EXISTS")
  })

  it("creates member and sends invitation", async () => {
    // No existing member
    mockDb._chain.single.mockResolvedValueOnce({ data: null, error: { code: "PGRST116" } })
    // Insert succeeds
    mockDb._chain.single.mockResolvedValueOnce({ data: { id: "new-member-id" }, error: null })
    // Studio lookup for magic link
    mockDb._chain.single.mockResolvedValueOnce({ data: { slug: "teststudio", name: "Test Studio" }, error: null })

    const { POST } = await import("@/app/api/members/route")
    const req = createMockRequest("https://teststudio.fydelys.fr/api/members", {
      method: "POST",
      body: { studioId: "s1", first_name: "New", last_name: "Member", email: "new@member.com" },
    })
    const res = await POST(req)
    const json = await res.json()
    expect(json.id).toBe("new-member-id")
  })
})

describe("PATCH /api/members", () => {
  it("rejects missing id", async () => {
    const { PATCH } = await import("@/app/api/members/route")
    const req = createMockRequest("https://fydelys.fr/api/members", {
      method: "PATCH",
      body: { first_name: "Updated" },
    })
    const res = await PATCH(req)
    expect(res.status).toBe(400)
  })

  it("creates member_payments when subscription is assigned", async () => {
    // Current member (no subscription) — 1st .single()
    mockDb._chain.single.mockResolvedValueOnce({
      // studio de l'admin simule (tests/setup.ts) : la garde refuse tout autre studio
      data: { subscription_id: null, studio_id: "studio-123", first_name: "Test", last_name: "User" },
      error: null,
    })
    // Subscription lookup — 2nd .single()
    mockDb._chain.single.mockResolvedValueOnce({
      data: { name: "Mensuel illimité", price: 89, period: "mois", credits: null },
      error: null,
    })
    // .eq() calls: 1st (member select) → chain, 2nd (update) → resolves, 3rd (sub select) → chain
    mockDb._chain.eq
      .mockReturnValueOnce(mockDb._chain)
      .mockResolvedValueOnce({ error: null })
      .mockReturnValueOnce(mockDb._chain)
    // Insert payment
    mockDb._chain.insert.mockReturnValueOnce({ error: null })

    const { PATCH } = await import("@/app/api/members/route")
    const req = createMockRequest("https://fydelys.fr/api/members", {
      method: "PATCH",
      body: { id: "member-123", subscription_id: "sub-456" },
    })
    const res = await PATCH(req)
    const json = await res.json()
    expect(json.ok).toBe(true)
  })
})

// ── Renouvellement de la même carte (03/12/2026) ─────────────────────────
// Avant : seul un CHANGEMENT de formule créditait. Renouveler la même carte
// depuis la fiche enregistrait le paiement sans ajouter une seule séance
// (prod : 31/03 et 07/04, carnet de 10, aucun crédit).
describe("PATCH /api/members — renouvellement de la même formule", () => {
  const renouveler = async (body: any, facture = true) => {
    // 1) membre courant : il a DÉJÀ la carte
    mockDb._chain.single.mockResolvedValueOnce({ data: { studio_id: "studio-123", subscription_id: "sub-carte", credits: 3, credits_total: 20 }, error: null })
    // 2) à 4) seulement si la requête facture : une réponse non consommée
    // déborderait sur le test suivant
    if (facture) {
    // 2) formule facturée
    mockDb._chain.single.mockResolvedValueOnce({ data: { name: "Carte 20", price: 260, period: "carnet", credits: 20 }, error: null })
    // 3) solde avant ajout
    mockDb._chain.single.mockResolvedValueOnce({ data: { credits: 3, credits_total: 20 }, error: null })
    // 4) formule relue pour le paiement
    mockDb._chain.single.mockResolvedValueOnce({ data: { name: "Carte 20", price: 260 }, error: null })
    }
    const { PATCH } = await import("@/app/api/members/route")
    return PATCH(createMockRequest("https://fydelys.fr/api/members", { method: "PATCH", body }))
  }

  it("même formule + mode de paiement : séances ET total cumulés, paiement enregistré", async () => {
    const res = await renouveler({ id: "member-123", subscription_id: "sub-carte", payment_mode: "Espèces" })
    const json = await res.json()
    expect(res.status).toBe(200)
    expect(mockDb._chain.update).toHaveBeenCalledWith({ credits: 23, credits_total: 40 })
    expect(json).toMatchObject({ credits: 23, credits_total: 40 })
    expect(mockDb._chain.insert).toHaveBeenCalledWith(expect.objectContaining({ amount: 260, payment_type: "Espèces", member_id: "member-123" }))
  })

  it("même formule SANS mode de paiement : rien n'est crédité ni facturé", async () => {
    const res = await renouveler({ id: "member-123", subscription_id: "sub-carte" }, false)
    expect(res.status).toBe(200)
    expect(mockDb._chain.update).not.toHaveBeenCalledWith(expect.objectContaining({ credits_total: expect.anything() }))
    expect(mockDb._chain.insert).not.toHaveBeenCalled()
  })
})

// ── Garde d'acces du PATCH (15/11/2026) ──────────────────────────────────
// Avant : tout compte connecte (autre studio, adherent) pouvait modifier
// n'importe quel membre — un adherent pouvait s'attribuer des credits.
describe("PATCH /api/members — garde d'acces", () => {
  const patcher = async (body: any) => {
    const { PATCH } = await import("@/app/api/members/route")
    return PATCH(createMockRequest("https://fydelys.fr/api/members", { method: "PATCH", body }))
  }

  it("adherent : 403, rien n'est ecrit", async () => {
    vi.mocked(checkAuth).mockResolvedValueOnce({ user: { id: "a" }, profile: { studio_id: "studio-123", role: "adherent" }, studioId: "studio-123" } as any)
    const res = await patcher({ id: "member-123", credits: 999 })
    expect(res.status).toBe(403)
    expect(mockDb._chain.update).not.toHaveBeenCalled()
  })

  it("membre d'un autre studio : 404, rien n'est ecrit", async () => {
    mockDb._chain.single.mockResolvedValueOnce({ data: { studio_id: "autre-studio", credits: 2 }, error: null })
    const res = await patcher({ id: "member-autre", credits: 999 })
    expect(res.status).toBe(404)
    expect(mockDb._chain.update).not.toHaveBeenCalled()
  })

  it("membre inexistant : 404", async () => {
    mockDb._chain.single.mockResolvedValueOnce({ data: null, error: null })
    expect((await patcher({ id: "fantome", credits: 1 })).status).toBe(404)
  })

  it("DELETE par un adherent : 403, rien n'est supprime", async () => {
    vi.mocked(checkAuth).mockResolvedValueOnce({ user: { id: "a" }, profile: { studio_id: "studio-123", role: "adherent" }, studioId: "studio-123" } as any)
    // Membre du MEME studio : seule la garde de role peut bloquer (sans ce
    // membre, la verification de studio repondait 403 et le test ne prouvait rien).
    mockDb._chain.single.mockResolvedValueOnce({ data: { studio_id: "studio-123", auth_user_id: "u-x" }, error: null })
    const { DELETE } = await import("@/app/api/members/route")
    const res = await DELETE(createMockRequest("https://fydelys.fr/api/members?id=member-123", { method: "DELETE" }))
    expect(res.status).toBe(403)
    expect(mockDb._chain.update).not.toHaveBeenCalled()
    expect(mockDb.auth.admin.deleteUser).not.toHaveBeenCalled()
  })

  it("admin du studio : le solde est ecrit ; studio_id n'est jamais modifiable", async () => {
    mockDb._chain.single.mockResolvedValueOnce({ data: { studio_id: "studio-123", credits: 2, credits_total: 10 }, error: null })
    const res = await patcher({ id: "member-123", credits: 5, studio_id: "autre-studio" })
    expect(res.status).toBe(200)
    expect(mockDb._chain.update).toHaveBeenCalledWith({ credits: 5 })
  })
})
