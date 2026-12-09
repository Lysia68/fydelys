import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { createMockRequest } from "../helpers"
import { mockDb } from "../setup"
import { checkAuth } from "@/lib/auth-check"

// ── send-magic-link : captcha Turnstile ───────────────────────────────────
//
// Releve en production le 09/12/2026 (12:39 UTC, fydelys.fr) :
//   POST /api/send-magic-link → « [send-magic-link] No captcha token for … »
// La route exigeait un jeton Turnstile de TOUS ses appelants, alors que deux
// d'entre eux ne pouvaient pas en fournir : le bouton « Renvoyer lien » de la
// fiche adherente (equipe connectee) et l'invitation envoyee a la creation
// d'un membre (fetch serveur -> serveur). Les deux recevaient un 403.
//
// Regles testees ici :
// - public (pas de session d'equipe) : jeton Turnstile valide obligatoire ;
// - equipe du studio, ou super-admin : pas de captcha (session + role) ;
// - aucun refus ne laisse fuiter de jeton ni de lien dans les logs.

const SECRET = "secret-turnstile-test"
const JETON_CAPTCHA = "JETON-CAPTCHA-abcdef"
const JETON_LIEN = "JETON-LIEN-0123456789"
const ACTION_LINK = `https://test.supabase.co/auth/v1/verify?token_hash=${JETON_LIEN}&type=magiclink`
const STUDIO = { id: "studio-123", name: "Studio Test", slug: "studiotest", email: "studio@test.fr" }
const COOKIE_SESSION = { "sb-test-auth-token": "session" }

const sendEmail = vi.fn()
vi.mock("@/lib/email", () => ({
  sendEmail: (...a: any[]) => sendEmail(...a),
  emailProviderConfigured: () => true,
}))

const generateLink = vi.fn()
const fetchMock = vi.fn()
let spies: ReturnType<typeof vi.spyOn>[] = []
let ip = 0

beforeEach(() => {
  vi.clearAllMocks()
  process.env.TURNSTILE_SECRET_KEY = SECRET
  vi.stubGlobal("fetch", fetchMock)
  mockDb.from.mockReturnValue(mockDb._chain)
  mockDb._chain.eq.mockReturnValue(mockDb._chain)
  mockDb._chain.single.mockResolvedValue({ data: STUDIO, error: null })
  ;(mockDb.auth.admin as any).generateLink = generateLink
  ;(mockDb.auth.admin as any).updateUserById = vi.fn().mockResolvedValue({ error: null })
  mockDb.auth.admin.listUsers.mockResolvedValue({ data: { users: [] } })
  mockDb.auth.admin.createUser.mockResolvedValue({ data: { user: { id: "u1" } }, error: null })
  generateLink.mockResolvedValue({ data: { properties: { action_link: ACTION_LINK } }, error: null })
  sendEmail.mockResolvedValue({ ok: true, provider: "brevo" })
  spies = (["log", "info", "warn", "error", "debug"] as const).map(m =>
    vi.spyOn(console, m).mockImplementation(() => {}))
})

afterEach(() => {
  delete process.env.TURNSTILE_SECRET_KEY
  vi.unstubAllGlobals()
  spies.forEach(s => s.mockRestore())
})

function journal(): string {
  return spies.flatMap(s => s.mock.calls).map(args =>
    args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" ")).join("\n")
}

function siteverifyRepond(data: any) {
  fetchMock.mockResolvedValueOnce({ json: () => Promise.resolve(data) })
}

const appelsSiteverify = () =>
  fetchMock.mock.calls.filter(([url]) => String(url).includes("turnstile/v0/siteverify"))

const demande = (body: any, opts: { cookies?: Record<string, string> } = {}) =>
  createMockRequest("https://studiotest.fydelys.fr/api/send-magic-link", {
    method: "POST",
    body,
    headers: { "x-forwarded-for": `10.1.0.${++ip}` }, // rate limit : une IP par test
    cookies: opts.cookies,
  })

const route = async () => (await import("@/app/api/send-magic-link/route")).POST

function expectAucunEnvoi() {
  expect(generateLink).not.toHaveBeenCalled()
  expect(sendEmail).not.toHaveBeenCalled()
}

function expectAucunSecretDansLesLogs() {
  const j = journal()
  expect(j).not.toContain(JETON_CAPTCHA)
  expect(j).not.toContain(JETON_LIEN)
  expect(j).not.toContain(SECRET)
  expect(j).not.toMatch(/token_hash=/)
}

// ── Refus ────────────────────────────────────────────────────────────────

describe("send-magic-link — refus (captcha actif)", () => {
  it("public sans jeton : 403 captcha_absent, message clair, log explicite, aucun envoi", async () => {
    const res = await (await route())(demande({ email: "adh@test.fr", tenantSlug: "studiotest" }))
    expect(res.status).toBe(403)
    const json = await res.json()
    expect(json.code).toBe("captcha_absent")
    expect(json.error).toMatch(/Rechargez la page ou essayez un autre navigateur/)
    expectAucunEnvoi()
    expect(appelsSiteverify()).toHaveLength(0)
    expect(journal()).toMatch(/captcha refusé : jeton absent \(studio=studiotest/)
    expectAucunSecretDansLesLogs()
  })

  it("public, jeton rejete par Cloudflare : 403 captcha_invalide, codes Turnstile dans le log, jamais le jeton", async () => {
    siteverifyRepond({ success: false, "error-codes": ["invalid-input-response"] })
    const res = await (await route())(demande({ email: "adh@test.fr", tenantSlug: "studiotest", captchaToken: JETON_CAPTCHA }))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("captcha_invalide")
    expectAucunEnvoi()
    expect(journal()).toMatch(/codes Turnstile=invalid-input-response/)
    expectAucunSecretDansLesLogs()
  })

  it("public, jeton expire ou deja utilise : 403 et message « a expire »", async () => {
    siteverifyRepond({ success: false, "error-codes": ["timeout-or-duplicate"] })
    const res = await (await route())(demande({ email: "adh@test.fr", tenantSlug: "studiotest", captchaToken: JETON_CAPTCHA }))
    expect(res.status).toBe(403)
    expect((await res.json()).error).toMatch(/expiré/)
    expectAucunEnvoi()
    expect(journal()).toMatch(/timeout-or-duplicate/)
  })

  it("session d'une ADHERENTE : pas une dispense, captcha exige", async () => {
    vi.mocked(checkAuth).mockResolvedValueOnce({ user: { id: "a" }, profile: { studio_id: "studio-123", role: "adherent" }, studioId: "studio-123" } as any)
    const res = await (await route())(demande({ email: "autre@test.fr", tenantSlug: "studiotest" }, { cookies: COOKIE_SESSION }))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("captcha_absent")
    expectAucunEnvoi()
  })

  it("admin d'un AUTRE studio : pas une dispense, captcha exige", async () => {
    vi.mocked(checkAuth).mockResolvedValueOnce({ user: { id: "a" }, profile: { studio_id: "autre-studio", role: "admin" }, studioId: "autre-studio" } as any)
    const res = await (await route())(demande({ email: "adh@test.fr", tenantSlug: "studiotest" }, { cookies: COOKIE_SESSION }))
    expect(res.status).toBe(403)
    expectAucunEnvoi()
  })

  it("cookie present mais session invalide : captcha exige", async () => {
    vi.mocked(checkAuth).mockResolvedValueOnce({ error: "Non authentifié", status: 401 } as any)
    const res = await (await route())(demande({ email: "adh@test.fr", tenantSlug: "studiotest" }, { cookies: COOKIE_SESSION }))
    expect(res.status).toBe(403)
    expectAucunEnvoi()
  })

  it("sans cookie de session, on n'interroge meme pas Supabase pour l'identite", async () => {
    await (await route())(demande({ email: "adh@test.fr", tenantSlug: "studiotest" }))
    expect(checkAuth).not.toHaveBeenCalled()
  })
})

// ── Cas legitimes ────────────────────────────────────────────────────────

describe("send-magic-link — cas legitimes", () => {
  it("public avec jeton valide : verifie aupres de Cloudflare (secret, jeton, IP), puis lien envoye", async () => {
    siteverifyRepond({ success: true })
    const res = await (await route())(demande({ email: "adh@test.fr", tenantSlug: "studiotest", captchaToken: JETON_CAPTCHA }))
    expect(res.status).toBe(200)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    const [[, init]] = appelsSiteverify()
    const corps = new URLSearchParams(init.body)
    expect(corps.get("secret")).toBe(SECRET)
    expect(corps.get("response")).toBe(JETON_CAPTCHA)
    expect(corps.get("remoteip")).toMatch(/^10\.1\.0\./)
    expectAucunSecretDansLesLogs()
  })

  it.each(["admin", "coach", "staff"])("%s du studio, connecte, SANS jeton : lien envoye, pas de captcha", async (role) => {
    vi.mocked(checkAuth).mockResolvedValueOnce({ user: { id: "e" }, profile: { studio_id: "studio-123", role }, studioId: "studio-123" } as any)
    const res = await (await route())(demande({ email: "adh@test.fr", tenantSlug: "studiotest" }, { cookies: COOKIE_SESSION }))
    expect(res.status).toBe(200)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(appelsSiteverify()).toHaveLength(0)
  })

  it("super-admin (vue studio depuis fydelys.fr), SANS jeton : lien envoye", async () => {
    vi.mocked(checkAuth).mockResolvedValueOnce({ user: { id: "sa" }, profile: { studio_id: null, role: "superadmin" }, studioId: null } as any)
    const res = await (await route())(demande({ email: "sylvia@test.fr", tenantSlug: "studiotest" }, { cookies: COOKIE_SESSION }))
    expect(res.status).toBe(200)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(appelsSiteverify()).toHaveLength(0)
  })

  it("captcha non configure (pas de TURNSTILE_SECRET_KEY) : envoi sans jeton, comme avant", async () => {
    delete process.env.TURNSTILE_SECRET_KEY
    const res = await (await route())(demande({ email: "adh@test.fr", tenantSlug: "studiotest" }))
    expect(res.status).toBe(200)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(appelsSiteverify()).toHaveLength(0)
  })

  it("Cloudflare injoignable : envoi autorise (inchange) et avertissement explicite", async () => {
    fetchMock.mockRejectedValueOnce(new Error("ECONNRESET"))
    const res = await (await route())(demande({ email: "adh@test.fr", tenantSlug: "studiotest", captchaToken: JETON_CAPTCHA }))
    expect(res.status).toBe(200)
    expect(journal()).toMatch(/siteverify injoignable/)
    expectAucunSecretDansLesLogs()
  })
})

// ── Invitation a la creation d'un membre ─────────────────────────────────

describe("POST /api/members — invitation, captcha actif", () => {
  it("le lien part (appel direct), sans fetch interne vers /api/send-magic-link", async () => {
    mockDb._chain.single
      .mockResolvedValueOnce({ data: null, error: { code: "PGRST116" } })       // pas de doublon
      .mockResolvedValueOnce({ data: { id: "new-member-id" }, error: null })    // insertion
      .mockResolvedValueOnce({ data: { slug: "studiotest", name: "Studio Test" }, error: null }) // studio
    const { POST } = await import("@/app/api/members/route")
    const res = await POST(createMockRequest("https://studiotest.fydelys.fr/api/members", {
      method: "POST",
      body: { studioId: "studio-123", first_name: "Sylvia", last_name: "J", email: "sylvia@test.fr" },
      headers: { "x-forwarded-for": `10.2.0.${++ip}`, origin: "https://attaquant.example" },
    }))
    expect((await res.json()).id).toBe("new-member-id")
    expect(fetchMock).not.toHaveBeenCalled()
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail.mock.calls[0][0].to).toBe("sylvia@test.fr")
    expectAucunSecretDansLesLogs()
  })
})
