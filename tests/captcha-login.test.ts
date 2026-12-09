import { describe, it, expect, afterEach } from "vitest"
import "./setup"
import {
  etatInitialCaptcha, peutEnvoyer, messageCaptcha,
  MSG_CAPTCHA_ECHEC, MSG_CAPTCHA_ATTENTE,
} from "@/lib/captcha-login"

// ── /login d'un studio : plus jamais de demande sans jeton captcha ─────────
//
// Avant le 09/12/2026 : widget absent, en erreur ou expire -> bouton actif,
// demande envoyee sans jeton, refus 403 « Vérification requise. Rechargez la
// page. » et aucune explication sur ce qui bloquait.

describe("captcha /login — regles d'envoi", () => {
  it("sans cle de site : captcha inactif, envoi libre", () => {
    expect(etatInitialCaptcha(undefined)).toBe("inactif")
    expect(peutEnvoyer("inactif", "")).toBe(true)
    expect(messageCaptcha("inactif")).toBeNull()
  })

  it("avec cle de site : on demarre en attente, sans pouvoir envoyer", () => {
    expect(etatInitialCaptcha("0x4AAA")).toBe("chargement")
    expect(peutEnvoyer("chargement", "")).toBe(false)
    expect(messageCaptcha("chargement")).toBe(MSG_CAPTCHA_ATTENTE)
  })

  it("widget en echec (non charge, erreur, delai) : bloque, avec le message demande", () => {
    expect(peutEnvoyer("echec", "")).toBe(false)
    expect(messageCaptcha("echec")).toBe(MSG_CAPTCHA_ECHEC)
    expect(MSG_CAPTCHA_ECHEC).toBe("Vérification impossible, rechargez la page ou essayez un autre navigateur.")
  })

  it("« pret » n'autorise l'envoi qu'avec un jeton reel", () => {
    expect(peutEnvoyer("pret", "jeton")).toBe(true)
    expect(peutEnvoyer("pret", "")).toBe(false)
    expect(messageCaptcha("pret")).toBeNull()
  })
})

describe("captcha /login — HTML servi", () => {
  const CLE = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY
  afterEach(() => {
    if (CLE === undefined) delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY
    else process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = CLE
  })

  const rendre = async (props: Record<string, unknown>) => {
    const { renderToStaticMarkup } = await import("react-dom/server")
    const { createElement } = await import("react")
    const LoginClient = (await import("@/app/login/LoginClient")).default
    return renderToStaticMarkup(createElement(LoginClient as any, props as any))
  }

  it("sous-domaine, captcha configure : « verification en cours » affichee des le premier octet", async () => {
    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = "0x4AAA-test"
    const html = await rendre({ ctx: "tenant-login", slug: "yogalatestudio", studioName: "Yogalate Studio" })
    expect(html).toContain(MSG_CAPTCHA_ATTENTE)
  })

  it("sous-domaine, captcha non configure : aucun message de verification", async () => {
    delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY
    const html = await rendre({ ctx: "tenant-login", slug: "yogalatestudio", studioName: "Yogalate Studio" })
    expect(html).not.toContain(MSG_CAPTCHA_ATTENTE)
  })

  it("fydelys.fr (pas de slug, connexion sans captcha) : rien a attendre", async () => {
    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = "0x4AAA-test"
    const html = await rendre({ ctx: "superadmin", slug: "" })
    expect(html).not.toContain(MSG_CAPTCHA_ATTENTE)
  })
})
