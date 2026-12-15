// ── Verification serveur d'un jeton Cloudflare Turnstile ───────────────────
//
// Actif seulement si TURNSTILE_SECRET_KEY est posee (sinon : pas de captcha,
// comme avant). La cle de site, elle, est NEXT_PUBLIC_TURNSTILE_SITE_KEY,
// figee dans le bundle au build : si le secret est pose et pas la cle de
// site, la page n'a pas de widget et TOUTES les demandes arrivent sans jeton.
//
// Codes d'erreur Turnstile (champ `error-codes` de siteverify) :
// https://developers.cloudflare.com/turnstile/get-started/server-side-validation/
// ex. `timeout-or-duplicate` (jeton expire ou deja utilise),
// `invalid-input-response` (jeton forge ou tronque), `invalid-input-secret`
// (mauvaise cle serveur : panne de configuration, pas une attaque).

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify"

export type VerdictCaptcha =
  | { ok: true; raison: "desactive" | "valide" | "injoignable" }
  | { ok: false; raison: "absent" | "invalide"; codes: string[] }

export function captchaActif(): boolean {
  return !!process.env.TURNSTILE_SECRET_KEY
}

export async function verifierTurnstile(
  jeton: unknown,
  ip?: string,
): Promise<VerdictCaptcha> {
  const secret = process.env.TURNSTILE_SECRET_KEY
  if (!secret) return { ok: true, raison: "desactive" }
  if (typeof jeton !== "string" || !jeton) return { ok: false, raison: "absent", codes: [] }

  try {
    const corps = new URLSearchParams({ secret, response: jeton })
    if (ip && ip !== "unknown") corps.set("remoteip", ip)
    const res = await fetch(SITEVERIFY, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: corps.toString(),
    })
    const data: any = await res.json()
    if (data?.success) return { ok: true, raison: "valide" }
    const codes = Array.isArray(data?.["error-codes"]) ? data["error-codes"].map(String) : []
    return { ok: false, raison: "invalide", codes }
  } catch {
    // Cloudflare injoignable : on laisse passer (comportement inchange depuis
    // avril 2026) plutot que de couper toutes les connexions des studios
    // pendant une panne de Cloudflare. Le rate limit par IP reste en place.
    // L'appelant journalise.
    return { ok: true, raison: "injoignable" }
  }
}
